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
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 免 Key 后台静默快递查询器（三通道依次兜底，绝不造假数据）：
 *   1. 百度快递新版接口（alayn.baidu.com/express/appdetail/get_detail）—— 主通道，无快递100每日次数弹窗限制
 *   2. 爱查快递（biz.trace.ickd.cn）—— 备用通道，识别公司准、可明确提示需要手机尾号
 *   3. 快递100 公开接口（www.kuaidi100.com/query）—— 最后兜底
 *
 * 注意：
 *   - 严格过滤「查无结果」等占位节点及已知蜜罐假轨迹，绝不把异常返回误判成「已签收」。
 *   - 支持传入可选手机后 4 位（phone），解决顺丰/中通等隐私单查不到的问题。
 *   - 已移除 m.kuaidi.com 免鉴权 AJAX 通道（实测会返回固定假轨迹）。
 */
final class ParcelTracker {

    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

    private static final String BAIDU_SEARCH_URL =
            "https://www.baidu.com/baidu?isource=infinity&iname=baidu&itype=web"
                    + "&tn=02003390_42_hao_pg&ie=utf-8&wd=%E5%BF%AB%E9%80%92";
    private static final String BAIDU_MOBILE_URL =
            "https://m.baidu.com/s?word=%E5%BF%AB%E9%80%92";
    private static final Pattern BAIDU_TOKEN_RE = Pattern.compile("tokenV2=([A-Za-z0-9%+/_=-]{20,})");
    private static final Pattern JSONP_RE = Pattern.compile("_jqjsp\\((\\{.*\\})\\)\\s*;?\\s*$", Pattern.DOTALL);
    private static final String RAND_ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789";

    private static final ExecutorService EXEC = Executors.newSingleThreadExecutor();
    private static final Set<String> IN_FLIGHT = ConcurrentHashMap.newKeySet();

    private static final int TIMEOUT_MS = 12000;
    private static volatile String sBdCookie = "";
    private static volatile String sBdToken = "";
    private static volatile String sBdUa = DESKTOP_UA;
    private static volatile String sBdLastErr = "";
    private static volatile long sBdAt = 0L;
    private static final long BD_TTL_MS = 15L * 60L * 1000L;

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
        queryAsync(ctx, id, rawNo, carrierHint, "");
    }

    static void queryAsync(final Context ctx, final String id, final String rawNo,
                           final String carrierHint, final String rawPhone) {
        final String cleanNo = ParcelParse.cleanTrackNo(rawNo);
        if (ctx == null || id == null || id.isEmpty() || cleanNo.isEmpty()) return;
        if (!IN_FLIGHT.add(id)) return;
        final String phone = cleanPhoneTail(rawPhone);
        final Context app = ctx.getApplicationContext();
        final String brandHint = resolveBrandHint(cleanNo, carrierHint);

        ParcelStore.setSyncStatus(app, id, true, "正在后台打开百度查询…");
        MainActivity.notifyParcelUpdated();

        // 优先走真实隐藏 WebView（和「网页查看」完全相同的浏览器环境，不会被反爬拦截）
        boolean queued = ParcelWebFetcher.enqueue(app, id, cleanNo, brandHint, carrierHint, phone,
                new ParcelWebFetcher.Callback() {
                    @Override
                    public void onDone(TraceResult r) {
                        try {
                            if (r != null && r.ok && r.nodes != null && !r.nodes.isEmpty()) {
                                ParcelStore.applyRemoteTrace(app, id, r);
                            } else {
                                String msg = (r != null && !r.err.isEmpty()) ? r.err : "未查到物流轨迹";
                                ParcelStore.setSyncStatus(app, id, false, msg);
                            }
                        } catch (Throwable t) {
                            ParcelStore.setSyncStatus(app, id, false, "查询失败：异常");
                        } finally {
                            IN_FLIGHT.remove(id);
                            MainActivity.notifyParcelUpdated();
                        }
                    }
                });
        if (queued) return;

        EXEC.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    TraceResult r = fetchSync(cleanNo, carrierHint, phone);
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
            final String brand = o.optString("brand", "");
            final String phone = cleanPhoneTail(o.optString("phone", ""));
            if (id.isEmpty() || trackNo.isEmpty()) continue;
            if (!IN_FLIGHT.add(id)) continue;
            queued++;
            ParcelStore.setSyncStatus(app, id, true, "正在后台查询…");
            String bHint = (!brand.isEmpty() && !"快递".equals(brand)) ? brand : resolveBrandHint(trackNo, com);
            boolean webQueued = ParcelWebFetcher.enqueue(app, id, trackNo, bHint, com, phone,
                    new ParcelWebFetcher.Callback() {
                        @Override
                        public void onDone(TraceResult r) {
                            try {
                                if (r != null && r.ok && r.nodes != null && !r.nodes.isEmpty()) {
                                    ParcelStore.applyRemoteTrace(app, id, r);
                                } else {
                                    String msg = (r != null && !r.err.isEmpty()) ? r.err : "未查到物流轨迹";
                                    ParcelStore.setSyncStatus(app, id, false, msg);
                                }
                            } catch (Throwable t) {
                                ParcelStore.setSyncStatus(app, id, false, "查询失败：异常");
                            } finally {
                                IN_FLIGHT.remove(id);
                                MainActivity.notifyParcelUpdated();
                            }
                        }
                    });
            if (webQueued) continue;

            final int idx = queued;
            EXEC.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (idx > 1) {
                            try { Thread.sleep(350); } catch (InterruptedException ignored) {}
                        }
                        TraceResult r = fetchSync(trackNo, com, phone);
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

    private static String resolveBrandHint(String cleanNo, String carrierHint) {
        String name = carrierName(carrierHint == null ? "" : carrierHint.trim().toLowerCase(Locale.ROOT));
        if (!name.isEmpty()) return name;
        ParcelParse.Carrier c = ParcelParse.detectCarrier(cleanNo);
        return (c != null && !"快递".equals(c.name)) ? c.name : "";
    }

    static String cleanPhoneTail(String raw) {
        if (raw == null) return "";
        String d = raw.replaceAll("[^0-9]", "");
        if (d.length() > 4) d = d.substring(d.length() - 4);
        return d.length() == 4 ? d : "";
    }

    private static TraceResult fetchSync(String cleanNo, String carrierHint, String phone) {
        String com = (carrierHint == null) ? "" : carrierHint.trim().toLowerCase(Locale.ROOT);
        if (com.isEmpty() || "auto".equals(com) || "baidu".equals(com)) {
            ParcelParse.Carrier local = ParcelParse.detectCarrier(cleanNo);
            com = (local != null && !"auto".equals(local.code)) ? local.code : "";
        }

        String errBd = "";
        String errIckd = "";
        String errKd = "";

        // 通道 1：百度快递新版接口（无快递100每日免费次数限制）
        try {
            TraceResult rBd = baiduFetch(cleanNo, com, phone);
            if (rBd.ok) return rBd;
            errBd = rBd.err;
            if (!rBd.carrierCode.isEmpty() && com.isEmpty()) com = rBd.carrierCode;
        } catch (Throwable t) {
            errBd = "百度接口连接失败";
        }

        // 通道 2：爱查快递（biz.trace.ickd.cn）
        try {
            TraceResult rIckd = ickdQuery(cleanNo, com, phone);
            if (rIckd.ok) return rIckd;
            errIckd = rIckd.err;
            if (!rIckd.carrierCode.isEmpty() && com.isEmpty()) com = rIckd.carrierCode;
        } catch (Throwable t) {
            errIckd = "爱查快递连接失败";
        }

        // 通道 3：快递100 公开查询接口兜底
        try {
            ensureKuaidi100Cookie(cleanNo);
            String kdCom = com;
            if (kdCom.isEmpty()) {
                kdCom = kuaidi100AutoCom(cleanNo);
            }
            if (!kdCom.isEmpty()) {
                TraceResult r1 = kuaidi100Query(cleanNo, kdCom, phone);
                if (r1.ok) return r1;
                errKd = r1.err;
                String autoCom = kuaidi100AutoCom(cleanNo);
                if (!autoCom.isEmpty() && !autoCom.equalsIgnoreCase(kdCom)) {
                    TraceResult rRetry = kuaidi100Query(cleanNo, autoCom, phone);
                    if (rRetry.ok) return rRetry;
                    if (!rRetry.err.isEmpty()) errKd = rRetry.err;
                }
            }
        } catch (Throwable t) {
            errKd = "快递100连接失败";
        }

        // 优先展示最具体可操作的提示（需要手机后4位 > 未查到真实轨迹 > 具体异常原因）
        if (errIckd.contains("后4位") || errBd.contains("后4位") || errKd.contains("后4位")) {
            return new TraceResult(false, com, "", "", null,
                    "需要手机后4位，请在查物流栏填尾号后重查", "");
        }
        String msg;
        if (errBd.contains("暂未查到") || errKd.contains("查无真实轨迹")) {
            msg = "暂未查到真实轨迹，可点「网页查看」";
        } else if (!errBd.isEmpty()) {
            msg = errBd + "，可点「网页查看」";
        } else if (!errIckd.isEmpty()) {
            msg = errIckd;
        } else if (!errKd.isEmpty()) {
            msg = errKd;
        } else {
            msg = "暂无真实轨迹，可点「网页查看」";
        }
        if (msg.contains("验证") && !msg.contains("网页查看")) {
            msg = msg + "，可点「网页查看」";
        }
        return new TraceResult(false, com, "", "", null, msg, "");
    }

    // ---------------------------------------------------------------- 通道 1：百度快递（alayn.baidu.com）

    private static boolean ensureBaiduSession(boolean forceRefresh) {
        long now = System.currentTimeMillis();
        if (!forceRefresh && !sBdToken.isEmpty() && !sBdCookie.isEmpty() && (now - sBdAt) < BD_TTL_MS) {
            return true;
        }
        // 先尝试 PC 搜索页（约 1.3 MB，tokenV2 在 910 KB 附近），失败再试手机端（tokenV2 在 2.1 MB 附近）
        if (fetchBaiduSessionOnce(BAIDU_SEARCH_URL, DESKTOP_UA, "PC")) {
            return true;
        }
        String err1 = sBdLastErr;
        if (fetchBaiduSessionOnce(BAIDU_MOBILE_URL, MOBILE_UA, "H5")) {
            return true;
        }
        if (!err1.isEmpty() && (sBdLastErr.isEmpty() || !sBdLastErr.contains("验证"))) {
            sBdLastErr = err1;
        }
        return false;
    }

    private static boolean fetchBaiduSessionOnce(String targetUrl, String ua, String tag) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(targetUrl);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", ua);
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,*/*;q=0.8");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            int code = conn.getResponseCode();
            String finalUrl = conn.getURL() != null ? conn.getURL().toString() : "";
            if (finalUrl.contains("wappass.baidu.com") || finalUrl.contains("verify")) {
                sBdLastErr = "百度" + tag + "触发安全验证";
                return false;
            }
            if (code < 200 || code >= 400) {
                sBdLastErr = "百度" + tag + "响应异常(HTTP " + code + ")";
                return false;
            }
            List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
            if (setCookies == null) setCookies = conn.getHeaderFields().get("set-cookie");
            String cookie = joinSetCookies(setCookies);
            InputStream is = conn.getInputStream();
            if (is == null) {
                sBdLastErr = "百度" + tag + "响应为空";
                return false;
            }
            String token = scanTokenStreaming(is, 4 * 1024 * 1024);
            if (token != null && !token.isEmpty()) {
                sBdToken = token;
                sBdUa = ua;
                if (!cookie.isEmpty()) sBdCookie = cookie;
                sBdAt = System.currentTimeMillis();
                sBdLastErr = "";
                return true;
            }
            sBdLastErr = "百度" + tag + "未提取到token(可能被限流/改版)";
            return false;
        } catch (Throwable t) {
            String ename = t.getClass().getSimpleName();
            if (ename.contains("Timeout")) sBdLastErr = "百度" + tag + "请求超时";
            else if (ename.contains("UnknownHost")) sBdLastErr = "无网络连接";
            else if (ename.contains("SSL")) sBdLastErr = "百度" + tag + "TLS连接失败";
            else sBdLastErr = "百度" + tag + "失败(" + ename + ")";
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** 流式查找 tokenV2：找到立刻停止读取，避免下载完整 1.3~2.5 MB 网页并降低内存与超时风险。 */
    private static String scanTokenStreaming(InputStream is, int maxBytes) throws Exception {
        byte[] buf = new byte[8192];
        String tail = "";
        int total = 0;
        try {
            int n;
            while ((n = is.read(buf)) >= 0) {
                total += n;
                String chunk = new String(buf, 0, n, "UTF-8");
                String window = tail + chunk;
                Matcher m = BAIDU_TOKEN_RE.matcher(window);
                if (m.find()) {
                    String tk = m.group(1);
                    // 防止 token 恰好跨在缓冲区边界被截断：若贴近末尾再多读一块确认
                    if (m.end() < window.length() - 2) {
                        return tk;
                    }
                    int n2 = is.read(buf);
                    if (n2 > 0) {
                        String w2 = window + new String(buf, 0, n2, "UTF-8");
                        Matcher m2 = BAIDU_TOKEN_RE.matcher(w2);
                        if (m2.find()) return m2.group(1);
                    }
                    return tk;
                }
                int keep = Math.min(256, window.length());
                tail = window.substring(window.length() - keep);
                if (total >= maxBytes) break;
            }
            return "";
        } finally {
            is.close();
        }
    }

    private static String baiduAutoCom(String cleanNo) {
        String url = "https://alayn.baidu.com/express/appdetail/get_com?num=" + urlEnc(cleanNo);
        String body = httpGetWithUa(url, "https://www.baidu.com/", sBdCookie, sBdUa, false);
        if (body == null || body.isEmpty() || !body.trim().startsWith("{")) return "";
        try {
            JSONObject obj = new JSONObject(body);
            JSONObject data = obj.optJSONObject("data");
            if (data != null) {
                return data.optString("company", "").trim();
            }
        } catch (Throwable ignored) {
        }
        return "";
    }

    private static TraceResult baiduFetch(String cleanNo, String comHint, String phone) {
        if (!ensureBaiduSession(false)) {
            String err = sBdLastErr.isEmpty() ? "百度会话获取失败" : sBdLastErr;
            return new TraceResult(false, comHint, "", "", null, err, "baidu");
        }
        String bdCom = mapToBaiduCom(comHint);
        if (bdCom.isEmpty()) {
            bdCom = baiduAutoCom(cleanNo);
        }
        TraceResult r = baiduQueryOnce(cleanNo, bdCom, phone);
        if (!r.ok && r.err.contains("过期")) {
            if (ensureBaiduSession(true)) {
                r = baiduQueryOnce(cleanNo, bdCom, phone);
            }
        }
        // 若按前缀猜的公司没查到，用百度识别接口再试一次
        if (!r.ok && !comHint.isEmpty() && !r.err.contains("后4位")) {
            String autoCom = baiduAutoCom(cleanNo);
            if (!autoCom.isEmpty() && !autoCom.equalsIgnoreCase(bdCom)) {
                TraceResult r2 = baiduQueryOnce(cleanNo, autoCom, phone);
                if (r2.ok) return r2;
            }
        }
        return r;
    }

    private static TraceResult baiduQueryOnce(String cleanNo, String bdCom, String phone) {
        StringBuilder sb = new StringBuilder();
        sb.append("https://alayn.baidu.com/express/appdetail/get_detail?query_from_srcid=51151");
        sb.append("&tokenV2=").append(sBdToken);
        sb.append("&nu=").append(urlEnc(cleanNo));
        if (bdCom != null && !bdCom.isEmpty()) {
            sb.append("&com=").append(urlEnc(bdCom));
        }
        if (phone != null && !phone.isEmpty()) {
            sb.append("&phone=").append(urlEnc(phone));
        }
        String body = httpGetWithUa(sb.toString(), "https://www.baidu.com/", sBdCookie, sBdUa, false);
        if (body == null || body.isEmpty()) {
            return new TraceResult(false, normalizeCom(bdCom), "", "", null, "百度接口无响应", "baidu");
        }
        String trim = body.trim();
        if (!trim.startsWith("{")) {
            return new TraceResult(false, normalizeCom(bdCom), "", "", null, "百度接口暂时需验证", "baidu");
        }
        try {
            JSONObject obj = new JSONObject(trim);
            String msg = obj.optString("msg", "").trim();
            JSONObject data = obj.optJSONObject("data");
            JSONObject info = (data != null && data.optJSONObject("info") != null)
                    ? data.optJSONObject("info") : data;
            JSONArray arr = info != null ? info.optJSONArray("context") : null;
            if (arr == null || arr.length() == 0) {
                if (msg.contains("过期")) {
                    return new TraceResult(false, normalizeCom(bdCom), "", "", null, "当前页面已过期", "baidu");
                }
                if (msg.contains("手机") || msg.contains("尾号") || msg.contains("后4位")) {
                    return new TraceResult(false, normalizeCom(bdCom), "", "", null,
                            "需要手机后4位，请在查物流栏填尾号后重查", "baidu");
                }
                return new TraceResult(false, normalizeCom(bdCom), "", "", null,
                        msg.isEmpty() ? "暂未查到真实物流信息" : msg, "baidu");
            }
            String retState = info.optString("state", "");
            String retCom = info.optString("com", bdCom);
            List<TraceNode> nodes = parseFlexibleArray(arr, retState);
            if (nodes.isEmpty()) {
                return new TraceResult(false, normalizeCom(retCom), "", "", null, "暂未查到真实物流信息", "baidu");
            }
            String overall = nodes.get(0).stage;
            String stdCom = normalizeCom(retCom);
            return new TraceResult(true, stdCom, carrierName(stdCom), overall, nodes, "", "baidu");
        } catch (Throwable t) {
            return new TraceResult(false, normalizeCom(bdCom), "", "", null, "百度结果解析失败", "baidu");
        }
    }

    // ---------------------------------------------------------------- 通道 2：爱查快递（biz.trace.ickd.cn）

    private static TraceResult ickdQuery(String cleanNo, String comHint, String phone) {
        String spell = mapToIckdCom(comHint);
        String tk = randCode(5);
        long tm = System.currentTimeMillis() / 1000L;
        StringBuilder sb = new StringBuilder();
        sb.append("https://biz.trace.ickd.cn/");
        sb.append(spell.isEmpty() ? "auto" : urlEnc(spell));
        sb.append("/").append(urlEnc(cleanNo));
        sb.append("?mailNo=").append(urlEnc(cleanNo));
        sb.append("&spellName=").append(urlEnc(spell));
        sb.append("&exp-textName=&tk=").append(tk);
        sb.append("&tm=").append(tm);
        sb.append("&callback=_jqjsp");
        if (phone != null && !phone.isEmpty()) {
            sb.append("&phone=").append(urlEnc(phone));
        }
        String body = httpGetWithUa(sb.toString(), "https://biz.trace.ickd.cn/", "", MOBILE_UA, false);
        if (body == null || body.isEmpty()) {
            return new TraceResult(false, comHint, "", "", null, "爱查快递无响应", "ickd");
        }
        String jsonStr = body.trim();
        if (!jsonStr.startsWith("{")) {
            Matcher m = JSONP_RE.matcher(jsonStr);
            if (!m.find()) {
                return new TraceResult(false, comHint, "", "", null, "爱查快递返回异常", "ickd");
            }
            jsonStr = m.group(1);
        }
        try {
            JSONObject obj = new JSONObject(jsonStr);
            int errCode = obj.optInt("errCode", 0);
            String msg = obj.optString("message", "").replace('\n', ' ').trim();
            String retCom = normalizeCom(obj.optString("expSpellName", comHint));
            String retName = obj.optString("expTextName", "");
            JSONArray data = obj.optJSONArray("data");
            if (errCode == 21 || msg.contains("后4位") || msg.contains("尾号")) {
                return new TraceResult(false, retCom, "", "", null,
                        "需要手机后4位，请在查物流栏填尾号后重查", "ickd");
            }
            if (errCode == 14 || msg.contains("验证码")) {
                return new TraceResult(false, retCom, "", "", null, "爱查快递需验证码", "ickd");
            }
            if (data == null || data.length() == 0) {
                return new TraceResult(false, retCom, "", "", null,
                        msg.isEmpty() ? "暂无物流轨迹" : msg, "ickd");
            }
            int st = obj.optInt("status", 0);
            // ickd 官方 status：0=无/失败, 1=正常(揽收/在途), 2=派送中, 3=已签收, 4=异常/退回
            String apiState = (st == 3) ? "3" : ((st == 2) ? "5" : "");
            List<TraceNode> nodes = parseFlexibleArray(data, apiState);
            if (nodes.isEmpty()) {
                return new TraceResult(false, retCom, "", "", null, "暂无真实物流轨迹", "ickd");
            }
            if ("ASC".equalsIgnoreCase(obj.optString("ord", "")) && nodes.size() >= 2) {
                Collections.reverse(nodes);
            } else if (nodes.size() >= 2 && nodes.get(0).ts < nodes.get(nodes.size() - 1).ts) {
                Collections.reverse(nodes);
            }
            String overall = nodes.get(0).stage;
            String brand = !retName.isEmpty() ? shortBrand(retName) : carrierName(retCom);
            return new TraceResult(true, retCom, brand, overall, nodes, "", "ickd");
        } catch (Throwable t) {
            return new TraceResult(false, comHint, "", "", null, "爱查快递解析失败", "ickd");
        }
    }

    // ---------------------------------------------------------------- 通道 3：快递100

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
            String ck = joinSetCookies(setCookies);
            if (!ck.isEmpty()) {
                sKdCookie = ck;
                sKdCookieAt = now;
            }
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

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

    private static TraceResult kuaidi100Query(String cleanNo, String com, String phone) {
        String url = "https://www.kuaidi100.com/query?type=" + urlEnc(com)
                + "&postid=" + urlEnc(cleanNo)
                + "&temp=" + System.currentTimeMillis()
                + "&phone=" + urlEnc(phone == null ? "" : phone);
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
            List<TraceNode> nodes = parseFlexibleArray(data, state);
            if (nodes.isEmpty()) {
                return new TraceResult(false, com, "", "", null,
                        "查无真实轨迹（可能未揽收、单号有误或需填手机尾号）", "kuaidi100");
            }
            String overall = nodes.get(0).stage;
            return new TraceResult(true, com, carrierName(com), overall, nodes, "", "kuaidi100");
        } catch (Throwable t) {
            return new TraceResult(false, com, "", "", null, "解析结果失败", "kuaidi100");
        }
    }

    /** 判断是否属于 m.kuaidi.com 蜜罐假轨迹（命中任意一条即视为整组轨迹不可信）。 */
    static boolean isHoneypotNode(String ctx) {
        if (ctx == null) return false;
        String s = ctx.trim();
        if (s.isEmpty()) return false;
        return s.contains("三方路由信息订阅成功")
                || s.contains("物流感恩与您共赴这一程")
                || s.contains("成都祥福集散分拣中心")
                || s.contains("郑州经南综合接货仓")
                || s.contains("郑州凤栖集货分拣中心")
                || s.contains("四川京成运达邮政快递")
                || s.contains("青城山风拂过竹林梢")
                || s.contains("借一缕青城仙气")
                || s.contains("分拣中心已收箱，箱号TA")
                || (s.contains("长途运输") && s.contains("距离下一站") && s.contains("KM。"))
                || s.equals("您的快件已揽收完成")
                || s.equals("您的快件已揽收完成。")
                || s.equals("打包完成");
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
                || isHoneypotNode(s)) {
            return true;
        }
        return false;
    }

    private static List<TraceNode> parseFlexibleArray(JSONArray data, String apiState) {
        List<TraceNode> nodes = new ArrayList<>();
        long now = System.currentTimeMillis();
        for (int i = 0; i < data.length() && nodes.size() < 20; i++) {
            JSONObject item = data.optJSONObject(i);
            if (item == null) continue;
            String ctx = item.optString("context", "").trim();
            if (ctx.isEmpty()) ctx = item.optString("desc", "").trim();
            if (isFakeOrPlaceholder(ctx)) continue;
            String tmStr = item.optString("ftime", "").trim();
            if (tmStr.isEmpty()) tmStr = item.optString("time", "").trim();
            long ts = parseTime(tmStr, now - i * 1000L);
            String stage = ParcelParse.classifyRemoteStage(ctx, nodes.isEmpty() ? apiState : "");
            nodes.add(new TraceNode(ts, ctx, stage));
        }
        return nodes;
    }

    private static long parseTime(String s, long fallback) {
        if (s == null || s.trim().isEmpty()) return fallback;
        String clean = s.trim();
        if (clean.matches("^\\d{10}$")) {
            try { return Long.parseLong(clean) * 1000L; } catch (Throwable ignored) {}
        }
        if (clean.matches("^\\d{13}$")) {
            try { return Long.parseLong(clean); } catch (Throwable ignored) {}
        }
        clean = clean.replace('/', '-');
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

    private static String mapToBaiduCom(String com) {
        if (com == null || com.isEmpty() || "auto".equals(com)) return "";
        if ("debangkuaidi".equals(com)) return "debangwuliu";
        if ("jtexpress".equals(com)) return "jt";
        if ("huitongkuaidi".equals(com)) return "baishiwuliu";
        return com;
    }

    private static String mapToIckdCom(String com) {
        if (com == null || com.isEmpty() || "auto".equals(com)) return "";
        if ("debangkuaidi".equals(com) || "debangwuliu".equals(com)) return "debang";
        if ("huitongkuaidi".equals(com) || "baishiwuliu".equals(com)) return "huitong";
        if ("jtexpress".equals(com) || "jt".equals(com)) return "jitu";
        return com;
    }

    private static String normalizeCom(String com) {
        if (com == null) return "";
        String c = com.trim().toLowerCase(Locale.ROOT);
        if ("debang".equals(c) || "debangwuliu".equals(c)) return "debangkuaidi";
        if ("jt".equals(c) || "jitu".equals(c)) return "jtexpress";
        if ("huitong".equals(c) || "baishiwuliu".equals(c)) return "huitongkuaidi";
        return c;
    }

    private static String randCode(int len) {
        Random r = new Random();
        StringBuilder sb = new StringBuilder(len);
        for (int i = 0; i < len; i++) {
            sb.append(RAND_ALPHA.charAt(r.nextInt(RAND_ALPHA.length())));
        }
        return sb.toString();
    }

    private static String joinSetCookies(List<String> setCookies) {
        if (setCookies == null || setCookies.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (String sc : setCookies) {
            if (sc == null) continue;
            int semi = sc.indexOf(';');
            String kv = (semi >= 0 ? sc.substring(0, semi) : sc).trim();
            if (kv.isEmpty() || !kv.contains("=")) continue;
            if (sb.length() > 0) sb.append("; ");
            sb.append(kv);
        }
        return sb.toString();
    }

    private static String readStream(InputStream is, int maxBytes) throws Exception {
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            int total = 0;
            while ((n = is.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) break;
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), "UTF-8");
        } finally {
            is.close();
        }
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
        return httpGetWithUa(urlStr, referer, cookie, MOBILE_UA, true);
    }

    private static String httpGetWithUa(String urlStr, String referer, String cookie, String ua, boolean xhr) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(urlStr);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", ua);
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            if (xhr) {
                conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
            }
            if (referer != null && !referer.isEmpty()) {
                conn.setRequestProperty("Referer", referer);
            }
            if (cookie != null && !cookie.isEmpty()) {
                conn.setRequestProperty("Cookie", cookie);
            }
            int code = conn.getResponseCode();
            InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) return "";
            return readStream(is, 512 * 1024);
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
