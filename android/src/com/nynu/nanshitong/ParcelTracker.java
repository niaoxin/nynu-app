package com.nynu.nanshitong;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 免 Key 后台静默快递查询器。
 *
 * 按顺序尝试公开 JSON 接口（不打开网页、不跳转）：
 *   1. 快递100 公开接口（autonumber 自动识别 + /query）
 *   2. 快递网手机端 AJAX（m.kuaidi.com/index-ajaxselectinfo-*.html）
 *
 * 如接口触发频控 / 验证码 / 暂无数据，会把可读原因写回本地条目 syncMsg，
 * 并通知前端自动刷新，由用户决定稍后重试或点「网页查看」兜底。
 */
final class ParcelTracker {

    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor();
    private static final Set<String> IN_FLIGHT = ConcurrentHashMap.newKeySet();

    private static final int TIMEOUT_MS = 10000;

    static final class TraceNode {
        final long ts;
        final String text;
        final String stage;

        TraceNode(long ts, String text, String stage) {
            this.ts = ts;
            this.text = text;
            this.stage = stage;
        }
    }

    static final class TraceResult {
        final boolean ok;
        final String carrierCode;
        final String carrierName;
        final String overallStage;
        final List<TraceNode> nodes;
        final String err;
        final String source;

        TraceResult(boolean ok, String carrierCode, String carrierName,
                    String overallStage, List<TraceNode> nodes, String err, String source) {
            this.ok = ok;
            this.carrierCode = carrierCode == null ? "" : carrierCode;
            this.carrierName = carrierName == null ? "" : carrierName;
            this.overallStage = overallStage == null ? "" : overallStage;
            this.nodes = nodes;
            this.err = err == null ? "" : err;
            this.source = source == null ? "" : source;
        }
    }

    private ParcelTracker() {
    }

    static void queryAsync(final Context ctx, final String id, final String rawNo, final String carrierHint) {
        final String cleanNo = ParcelParse.cleanTrackNo(rawNo);
        if (ctx == null || id == null || id.isEmpty() || cleanNo.isEmpty()) return;
        if (!IN_FLIGHT.add(id)) return;
        final Context app = ctx.getApplicationContext();

        ParcelStore.setSyncStatus(app, id, true, "正在后台查询…");
        MainActivity.notifyParcelUpdated();

        EXEC.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    TraceResult r = fetchSync(cleanNo, carrierHint);
                    if (r.ok && r.nodes != null && !r.nodes.isEmpty()) {
                        ParcelStore.applyRemoteTrace(app, id, r);
                    } else {
                        String msg = r.err.isEmpty() ? "未查到物流轨迹" : r.err;
                        ParcelStore.setSyncStatus(app, id, false, msg);
                    }
                } catch (Throwable t) {
                    ParcelStore.setSyncStatus(app, id, false, "查询失败：网络异常");
                } finally {
                    IN_FLIGHT.remove(id);
                    MainActivity.notifyParcelUpdated();
                }
            }
        });
    }

    static int refreshAllAsync(final Context ctx) {
        if (ctx == null) return 0;
        final Context app = ctx.getApplicationContext();
        final List<JSONObject> targets = ParcelStore.listTrackable(app);
        if (targets.isEmpty()) return 0;
        int queued = 0;
        for (int i = 0; i < targets.size(); i++) {
            final JSONObject o = targets.get(i);
            final String id = o.optString("id", "");
            final String trackNo = o.optString("trackNo", "");
            final String com = o.optString("carrierCode", "auto");
            if (id.isEmpty() || trackNo.isEmpty()) continue;
            if (!IN_FLIGHT.add(id)) continue;
            queued++;
            ParcelStore.setSyncStatus(app, id, true, "正在后台查询…");
            final int idx = queued;
            EXEC.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (idx > 1) {
                            try { Thread.sleep(350); } catch (InterruptedException ignored) {}
                        }
                        TraceResult r = fetchSync(trackNo, com);
                        if (r.ok && r.nodes != null && !r.nodes.isEmpty()) {
                            ParcelStore.applyRemoteTrace(app, id, r);
                        } else {
                            String msg = r.err.isEmpty() ? "未查到物流轨迹" : r.err;
                            ParcelStore.setSyncStatus(app, id, false, msg);
                        }
                    } catch (Throwable t) {
                        ParcelStore.setSyncStatus(app, id, false, "查询失败：网络异常");
                    } finally {
                        IN_FLIGHT.remove(id);
                        MainActivity.notifyParcelUpdated();
                    }
                }
            });
        }
        if (queued > 0) MainActivity.notifyParcelUpdated();
        return queued;
    }

    private static TraceResult fetchSync(String cleanNo, String carrierHint) {
        String com = (carrierHint == null) ? "" : carrierHint.trim().toLowerCase(Locale.ROOT);
        if (com.isEmpty() || "auto".equals(com) || "baidu".equals(com)) {
            ParcelParse.Carrier local = ParcelParse.detectCarrier(cleanNo);
            com = (local != null && !"auto".equals(local.code)) ? local.code : "";
        }

        String err1 = "";
        // 通道 1：快递100 公开查询接口
        try {
            String kdCom = com;
            if (kdCom.isEmpty()) {
                kdCom = kuaidi100AutoCom(cleanNo);
            }
            if (!kdCom.isEmpty()) {
                TraceResult r1 = kuaidi100Query(cleanNo, kdCom);
                if (r1.ok) return r1;
                err1 = r1.err;
            }
        } catch (Throwable t) {
            err1 = "快递100连接失败";
        }

        String err2 = "";
        // 通道 2：快递网公开 AJAX 接口
        try {
            TraceResult r2 = kuaidiComQuery(cleanNo, com);
            if (r2.ok) return r2;
            err2 = r2.err;
        } catch (Throwable t) {
            err2 = "快递网连接失败";
        }

        String msg = !err1.isEmpty() ? err1 : (!err2.isEmpty() ? err2 : "暂无轨迹或接口需验证");
        if (msg.contains("验证") || msg.contains("异常") || msg.contains("频繁") || msg.contains("拒绝")) {
            msg = "公开接口暂时限流/需验证，可点「网页查看」";
        }
        return new TraceResult(false, com, "", "", null, msg, "");
    }

    // ---------------------------------------------------------------- 通道 1：快递100

    private static String kuaidi100AutoCom(String cleanNo) {
        String url = "https://www.kuaidi100.com/autonumber/autoComNum?resultv2=1&text="
                + urlEnc(cleanNo);
        String body = httpGet(url, "https://m.kuaidi100.com/");
        if (body == null || body.isEmpty() || !body.trim().startsWith("{")) return "";
        try {
            JSONObject obj = new JSONObject(body);
            JSONArray auto = obj.optJSONArray("auto");
            if (auto != null && auto.length() > 0) {
                return auto.getJSONObject(0).optString("comCode", "");
            }
        } catch (Throwable ignored) {
        }
        return "";
    }

    private static TraceResult kuaidi100Query(String cleanNo, String com) {
        String url = "https://www.kuaidi100.com/query?type=" + urlEnc(com)
                + "&postid=" + urlEnc(cleanNo)
                + "&temp=" + System.currentTimeMillis()
                + "&phone=";
        String body = httpGet(url, "https://m.kuaidi100.com/");
        if (body == null || body.isEmpty()) {
            return new TraceResult(false, com, "", "", null, "网络无响应", "kuaidi100");
        }
        String trim = body.trim();
        if (!trim.startsWith("{")) {
            return new TraceResult(false, com, "", "", null, "接口暂时需验证", "kuaidi100");
        }
        try {
            JSONObject obj = new JSONObject(trim);
            String status = obj.optString("status", "");
            String state = obj.optString("state", "");
            String message = obj.optString("message", "");
            JSONArray data = obj.optJSONArray("data");
            if (!"200".equals(status) || data == null || data.length() == 0) {
                String why = (message != null && !message.isEmpty() && !"ok".equalsIgnoreCase(message))
                        ? message : "暂无物流轨迹";
                return new TraceResult(false, com, "", "", null, why, "kuaidi100");
            }
            List<TraceNode> nodes = parseDataArray(data, state);
            if (nodes.isEmpty()) {
                return new TraceResult(false, com, "", "", null, "暂无物流轨迹", "kuaidi100");
            }
            String overall = nodes.get(0).stage;
            if ("3".equals(state)
                    && !ParcelParse.STAGE_READY.equals(overall)
                    && ParcelParse.stageOrder(overall) < ParcelParse.stageOrder(ParcelParse.STAGE_SIGNED)) {
                overall = ParcelParse.STAGE_SIGNED;
            }
            return new TraceResult(true, com, carrierName(com), overall, nodes, "", "kuaidi100");
        } catch (Throwable t) {
            return new TraceResult(false, com, "", "", null, "解析结果失败", "kuaidi100");
        }
    }

    // ---------------------------------------------------------------- 通道 2：快递网

    private static TraceResult kuaidiComQuery(String cleanNo, String com) {
        String url;
        if (com != null && !com.isEmpty()) {
            url = "https://m.kuaidi.com/index-ajaxselectcourierinfo-"
                    + urlEnc(cleanNo) + "-" + urlEnc(com) + ".html";
        } else {
            url = "https://m.kuaidi.com/index-ajaxselectinfo-" + urlEnc(cleanNo) + ".html";
        }
        String body = httpGet(url, "https://m.kuaidi.com/");
        if (body == null || body.isEmpty()) {
            return new TraceResult(false, com, "", "", null, "网络无响应", "kuaidi.com");
        }
        String trim = body.trim();
        if (!trim.startsWith("{")) {
            return new TraceResult(false, com, "", "", null, "接口暂时需验证", "kuaidi.com");
        }
        try {
            JSONObject obj = new JSONObject(trim);
            boolean success = obj.optBoolean("success", false);
            JSONArray data = obj.optJSONArray("data");
            if (!success || data == null || data.length() == 0) {
                String msg = obj.optString("reason", "");
                if (msg.isEmpty()) msg = obj.optString("msg", "暂无物流轨迹");
                return new TraceResult(false, com, "", "", null, msg, "kuaidi.com");
            }
            String retCom = obj.optString("exname", "");
            String rawStatus = obj.optString("status", "");
            // 快递网 status 与快递100 state 编号语义不同：
            // 快递网 3=在途, 4=揽收, 5=疑难, 6=签收, 7=退签, 8=派件, 9=退回
            String state = mapKuaidiComState(rawStatus);
            List<TraceNode> nodes = parseDataArray(data, state);
            if (nodes.isEmpty()) {
                return new TraceResult(false, com, "", "", null, "暂无物流轨迹", "kuaidi.com");
            }
            if (nodes.size() >= 2 && nodes.get(0).ts < nodes.get(nodes.size() - 1).ts) {
                java.util.Collections.reverse(nodes);
            }
            String overall = nodes.get(0).stage;
            if ("6".equals(rawStatus)
                    && !ParcelParse.STAGE_READY.equals(overall)
                    && ParcelParse.stageOrder(overall) < ParcelParse.stageOrder(ParcelParse.STAGE_SIGNED)) {
                overall = ParcelParse.STAGE_SIGNED;
            }
            String finalCom = (com != null && !com.isEmpty()) ? com : "";
            String finalName = !retCom.isEmpty() ? shortBrand(retCom) : carrierName(finalCom);
            return new TraceResult(true, finalCom, finalName, overall, nodes, "", "kuaidi.com");
        } catch (Throwable t) {
            return new TraceResult(false, com, "", "", null, "解析结果失败", "kuaidi.com");
        }
    }

    /** 将快递网(kuaidi.com)的 status 映射为快递100语义的 state。 */
    private static String mapKuaidiComState(String rawStatus) {
        if ("3".equals(rawStatus)) return "0"; // 在途
        if ("4".equals(rawStatus)) return "1"; // 揽收
        if ("5".equals(rawStatus)) return "2"; // 疑难
        if ("6".equals(rawStatus)) return "3"; // 签收
        if ("7".equals(rawStatus)) return "4"; // 退签
        if ("8".equals(rawStatus)) return "5"; // 派件
        if ("9".equals(rawStatus)) return "6"; // 退回
        return "";
    }

    private static List<TraceNode> parseDataArray(JSONArray data, String apiState) {
        List<TraceNode> nodes = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (int i = 0; i < data.length() && nodes.size() < 20; i++) {
            JSONObject item = data.optJSONObject(i);
            if (item == null) continue;
            String ctx = item.optString("context", "").trim();
            if (ctx.isEmpty()) continue;
            String tmStr = item.optString("ftime", "");
            if (tmStr.isEmpty()) tmStr = item.optString("time", "");
            long ts = parseTime(tmStr, now - i * 1000L);
            String stage = ParcelParse.classifyRemoteStage(ctx, i == 0 ? apiState : "");
            nodes.add(new TraceNode(ts, ctx, stage));
        }
        return nodes;
    }

    private static long parseTime(String s, long fallback) {
        if (s == null || s.trim().isEmpty()) return fallback;
        String clean = s.trim().replace('/', '-');
        String[] fmts = {"yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd"};
        for (String f : fmts) {
            try {
                SimpleDateFormat sdf = new SimpleDateFormat(f, Locale.ROOT);
                sdf.setLenient(false);
                Date d = sdf.parse(clean);
                if (d != null) return d.getTime();
            } catch (Throwable ignored) {
            }
        }
        return fallback;
    }

    private static String carrierName(String com) {
        if ("shunfeng".equals(com)) return "顺丰";
        if ("jd".equals(com)) return "京东";
        if ("yuantong".equals(com)) return "圆通";
        if ("jtexpress".equals(com)) return "极兔";
        if ("shentong".equals(com)) return "申通";
        if ("zhongtong".equals(com)) return "中通";
        if ("yunda".equals(com)) return "韵达";
        if ("debangkuaidi".equals(com)) return "德邦";
        if ("huitongkuaidi".equals(com)) return "百世";
        if ("ems".equals(com) || "youzhengguonei".equals(com)) return "邮政";
        return "";
    }

    private static String shortBrand(String name) {
        String s = name.replace("快递", "").replace("速运", "").replace("速递", "")
                .replace("物流", "").trim();
        return s.isEmpty() ? name : s;
    }

    private static String httpGet(String urlStr, String referer) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(urlStr);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", MOBILE_UA);
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
            if (referer != null && !referer.isEmpty()) {
                conn.setRequestProperty("Referer", referer);
            }
            int code = conn.getResponseCode();
            InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) return "";
            try {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                int total = 0;
                while ((n = is.read(buf)) >= 0) {
                    total += n;
                    if (total > 512 * 1024) break;
                    bos.write(buf, 0, n);
                }
                return new String(bos.toByteArray(), "UTF-8");
            } finally {
                is.close();
            }
        } catch (Throwable t) {
            return "";
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String urlEnc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (Throwable t) {
            return s;
        }
    }
}
