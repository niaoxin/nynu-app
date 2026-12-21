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
 * 使用快递100 公开查询接口（自动携带会话 Cookie）：
 *   1. autonumber 自动识别快递公司（如单号前缀不确定）
 *   2. /query 拉取真实物流节点
 *
 * 注意：
 *   - 严格过滤「查无结果」等占位节点，绝不把 status=200 + state=3 +「查无结果」误判成「已签收」。
 *   - 已移除 m.kuaidi.com 免鉴权 AJAX 通道（实测该接口对假单号也会返回固定蜜罐假轨迹）。
 *   - 如接口暂无真实轨迹 / 需验证 / 需手机号尾号，会写回可读原因 syncMsg，可点「网页查看」核对。
 */
final class ParcelTracker {

    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor();
    private static final Set<String> IN_FLIGHT = ConcurrentHashMap.newKeySet();

    private static final int TIMEOUT_MS = 10000;
    private static volatile String sKdCookie = "";
    private static volatile long sKdCookieAt = 0L;
    private static final long COOKIE_TTL_MS = 10L * 60L * 1000L;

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
        // 通道 1：快递100 公开查询接口（先确保拿到正常会话 Cookie）
        try {
            ensureKuaidi100Cookie(cleanNo);
            String kdCom = com;
            if (kdCom.isEmpty()) {
                kdCom = kuaidi100AutoCom(cleanNo);
            }
            if (!kdCom.isEmpty()) {
                TraceResult r1 = kuaidi100Query(cleanNo, kdCom);
                if (r1.ok) return r1;
                err1 = r1.err;
                // 若按前缀猜的公司查无结果，再用官方 autonumber 复核一次
                String autoCom = kuaidi100AutoCom(cleanNo);
                if (!autoCom.isEmpty() && !autoCom.equalsIgnoreCase(kdCom)) {
                    TraceResult rRetry = kuaidi100Query(cleanNo, autoCom);
                    if (rRetry.ok) return rRetry;
                    if (!rRetry.err.isEmpty()) err1 = rRetry.err;
                }
            } else {
                err1 = "未识别到快递公司，可点「网页查看」";
            }
        } catch (Throwable t) {
            err1 = "快递100连接失败";
        }

        String msg = !err1.isEmpty() ? err1 : "暂无真实轨迹，可点「网页查看」";
        if (msg.contains("验证") || msg.contains("异常") || msg.contains("频繁") || msg.contains("拒绝")) {
            msg = "接口暂时限流/需验证，可点「网页查看」";
        }
        return new TraceResult(false, com, "", "", null, msg, "");
    }

    /** 预热 m.kuaidi100.com 拿到基础会话 Cookie（csrftoken / WWWID）。 */
    private static void ensureKuaidi100Cookie(String cleanNo) {
        long now = System.currentTimeMillis();
        if (!sKdCookie.isEmpty() && (now - sKdCookieAt) < COOKIE_TTL_MS) return;
        HttpURLConnection conn = null;
        try {
            URL u = new URL("https://m.kuaidi100.com/result.jsp?nu=" + urlEnc(cleanNo));
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(6000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", MOBILE_UA);
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,*/*;q=0.8");
            conn.getResponseCode();
            List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
            if (setCookies == null) setCookies = conn.getHeaderFields().get("set-cookie");
            if (setCookies != null && !setCookies.isEmpty()) {
                StringBuilder sb = new StringBuilder();
                for (String sc : setCookies) {
                    if (sc == null) continue;
                    int semi = sc.indexOf(';');
                    String kv = (semi >= 0 ? sc.substring(0, semi) : sc).trim();
                    if (kv.isEmpty() || !kv.contains("=")) continue;
                    if (sb.length() > 0) sb.append("; ");
                    sb.append(kv);
                }
                if (sb.length() > 0) {
                    sKdCookie = sb.toString();
                    sKdCookieAt = now;
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // ---------------------------------------------------------------- 通道 1：快递100

    private static String kuaidi100AutoCom(String cleanNo) {
        String url = "https://www.kuaidi100.com/autonumber/autoComNum?resultv2=1&text="
                + urlEnc(cleanNo);
        String body = httpGet(url, "https://m.kuaidi100.com/", sKdCookie);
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
        String body = httpGet(url, "https://m.kuaidi100.com/result.jsp?nu=" + urlEnc(cleanNo), sKdCookie);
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
                return new TraceResult(false, com, "", "", null,
                        "查无真实轨迹（可能未揽收、单号有误或需在「网页查看」输入手机尾号）", "kuaidi100");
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

    /** 过滤「查无结果」占位节点与已知第三方蜜罐假轨迹。 */
    static boolean isFakeOrPlaceholder(String ctx) {
        if (ctx == null) return true;
        String s = ctx.trim();
        if (s.isEmpty()) return true;
        if (s.equals("查无结果") || s.equals("暂无结果") || s.equals("无记录")
                || s.contains("查无结果") || s.contains("查询无结果")
                || s.contains("暂无物流信息") || s.contains("单号不存在")
                || s.contains("快递公司参数异常") || s.contains("参数错误")
                || s.contains("三方路由信息订阅成功")
                || s.contains("物流感恩与您共赴这一程")
                || s.contains("成都祥福集散分拣中心")
                || s.contains("郑州经南综合接货仓")) {
            return true;
        }
        return false;
    }

    private static List<TraceNode> parseDataArray(JSONArray data, String apiState) {
        List<TraceNode> nodes = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (int i = 0; i < data.length() && nodes.size() < 20; i++) {
            JSONObject item = data.optJSONObject(i);
            if (item == null) continue;
            String ctx = item.optString("context", "").trim();
            if (isFakeOrPlaceholder(ctx)) continue;
            String tmStr = item.optString("ftime", "");
            if (tmStr.isEmpty()) tmStr = item.optString("time", "");
            long ts = parseTime(tmStr, now - i * 1000L);
            String stage = ParcelParse.classifyRemoteStage(ctx, nodes.isEmpty() ? apiState : "");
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

    private static String httpGet(String urlStr, String referer, String cookie) {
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
            if (cookie != null && !cookie.isEmpty()) {
                conn.setRequestProperty("Cookie", cookie);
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
