package com.nynu.nanshitong;

import android.app.Activity;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * 后台隐藏 WebView 快递抓取器（纯本机、零后端、无需 API Key）。
 *
 * 原理：
 *   在 MainActivity 顶层 FrameLayout 里临时挂一个 1×1 不可见 WebView，
 *   打开和「网页查看」完全相同的百度手机端链接（m.baidu.com/s?word=快递名+单号），
 *   复用真实浏览器 JS 环境与 Cookie（不再被 HttpURLConnection 1.4KB 反爬页拦截），
 *   自动点开「展开」、在需要时自动填入手机后 4 位，并提取百度物流卡片里的真实轨迹节点。
 *   队列处理完毕立即销毁临时 WebView，不常驻、不占内存。
 */
final class ParcelWebFetcher {

    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    private static final long POLL_MS = 650L;
    private static final long JOB_TIMEOUT_MS = 22000L;
    private static final long INTER_JOB_DELAY_MS = 280L;

    interface Callback {
        void onDone(ParcelTracker.TraceResult result);
    }

    private static final class Job {
        final Context app;
        final String id;
        final String trackNo;
        final String brand;
        final String comCode;
        final String phone;
        final Callback cb;
        long startedAt;
        int emptyHits;
        int expandedOnce;
        int phoneFilledOnce;
        int expandWaits;
        boolean sawCard;
        String lastDbg = "";
        List<ParcelTracker.TraceNode> bestNodes = new ArrayList<>();
        String bestCom = "";
        String bestBrand = "";

        Job(Context app, String id, String trackNo, String brand, String comCode, String phone, Callback cb) {
            this.app = app;
            this.id = id;
            this.trackNo = trackNo;
            this.brand = brand;
            this.comCode = comCode;
            this.phone = phone;
            this.cb = cb;
        }
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ArrayDeque<Job> QUEUE = new ArrayDeque<>();
    private static WebView sWeb = null;
    private static Job sCurrent = null;
    private static int sGen = 0;

    private static final Runnable POLL_RUN = new Runnable() {
        @Override
        public void run() {
            pollCurrent();
        }
    };

    private ParcelWebFetcher() {
    }

    static boolean enqueue(Context ctx, String id, String trackNo, String brand,
                           String comCode, String phone, Callback cb) {
        if (ctx == null || trackNo == null || trackNo.isEmpty() || cb == null) return false;
        final Activity act = MainActivity.currentActivity();
        if (act == null || act.isFinishing()) return false;

        final Job job = new Job(ctx.getApplicationContext(), id, trackNo,
                brand == null ? "" : brand,
                comCode == null ? "" : comCode,
                phone == null ? "" : phone,
                cb);
        MAIN.post(new Runnable() {
            @Override
            public void run() {
                QUEUE.addLast(job);
                if (sCurrent == null) {
                    pumpNext();
                }
            }
        });
        return true;
    }

    static void release() {
        MAIN.post(new Runnable() {
            @Override
            public void run() {
                sGen++;
                MAIN.removeCallbacks(POLL_RUN);
                QUEUE.clear();
                sCurrent = null;
                destroyWeb();
            }
        });
    }

    private static void pumpNext() {
        MAIN.removeCallbacks(POLL_RUN);
        if (sCurrent != null) return;
        Job next = QUEUE.pollFirst();
        if (next == null) {
            destroyWeb();
            return;
        }
        Activity act = MainActivity.currentActivity();
        if (act == null || act.isFinishing()) {
            next.cb.onDone(new ParcelTracker.TraceResult(false, next.comCode, "", "", null,
                    "请保持 App 在前台再点刷新", "baidu_web"));
            pumpNext();
            return;
        }
        WebView wv = ensureWeb(act);
        if (wv == null) {
            next.cb.onDone(new ParcelTracker.TraceResult(false, next.comCode, "", "", null,
                    "后台查询组件启动失败，请点「网页查看」", "baidu_web"));
            pumpNext();
            return;
        }
        sCurrent = next;
        sGen++;
        next.startedAt = System.currentTimeMillis();
        next.emptyHits = 0;
        next.expandedOnce = 0;
        next.phoneFilledOnce = 0;

        String b = next.brand.trim();
        if ("快递".equals(b) || "自动识别".equals(b)) b = "";
        String word = b.isEmpty() ? next.trackNo : (b + " " + next.trackNo);
        String url;
        try {
            url = "https://m.baidu.com/s?word=" + URLEncoder.encode(word, "UTF-8");
        } catch (Throwable t) {
            url = "https://m.baidu.com/s?word=" + next.trackNo;
        }
        try {
            wv.stopLoading();
            wv.loadUrl(url);
        } catch (Throwable t) {
            finishCurrent(new ParcelTracker.TraceResult(false, next.comCode, "", "", null,
                    "加载百度页面失败，请点「网页查看」", "baidu_web"));
            return;
        }
        MAIN.postDelayed(POLL_RUN, 1100L);
    }

    private static WebView ensureWeb(Activity act) {
        if (sWeb != null) {
            if (sWeb.getContext() == act && sWeb.getParent() != null) return sWeb;
            destroyWeb();
        }
        try {
            ViewGroup content = (ViewGroup) act.findViewById(android.R.id.content);
            if (content == null) return null;
            WebView wv = new WebView(act);
            wv.setVisibility(View.INVISIBLE);
            wv.setAlpha(0f);
            wv.setClickable(false);
            wv.setFocusable(false);
            wv.setFocusableInTouchMode(false);
            wv.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(360, 640);
            lp.gravity = Gravity.TOP | Gravity.START;
            content.addView(wv, lp);

            WebSettings s = wv.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setLoadsImagesAutomatically(false);
            s.setBlockNetworkImage(true);
            s.setMediaPlaybackRequiresUserGesture(true);
            s.setUseWideViewPort(true);
            s.setLoadWithOverviewMode(true);
            s.setCacheMode(WebSettings.LOAD_DEFAULT);
            s.setUserAgentString(MOBILE_UA);
            if (Build.VERSION.SDK_INT >= 21) {
                s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
            }
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            if (Build.VERSION.SDK_INT >= 21) {
                cm.setAcceptThirdPartyCookies(wv, true);
            }
            wv.setWebChromeClient(new WebChromeClient() {
                @Override
                public boolean onJsAlert(WebView v, String url, String msg, JsResult r) {
                    r.cancel();
                    return true;
                }

                @Override
                public boolean onJsConfirm(WebView v, String url, String msg, JsResult r) {
                    r.cancel();
                    return true;
                }

                @Override
                public boolean onJsPrompt(WebView v, String url, String msg, String def, JsPromptResult r) {
                    r.cancel();
                    return true;
                }
            });
            wv.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                    String scheme = req.getUrl() != null ? req.getUrl().getScheme() : "";
                    return !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme));
                }

                @SuppressWarnings("deprecation")
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, String url) {
                    return !(url != null && (url.startsWith("http://") || url.startsWith("https://")));
                }

                @Override
                public void onPageFinished(WebView v, String url) {
                    if (sCurrent != null) {
                        MAIN.removeCallbacks(POLL_RUN);
                        MAIN.postDelayed(POLL_RUN, 450L);
                    }
                }
            });
            sWeb = wv;
            return wv;
        } catch (Throwable t) {
            return null;
        }
    }

    private static void destroyWeb() {
        WebView wv = sWeb;
        sWeb = null;
        if (wv == null) return;
        try {
            wv.stopLoading();
            wv.loadUrl("about:blank");
            if (wv.getParent() instanceof ViewGroup) {
                ((ViewGroup) wv.getParent()).removeView(wv);
            }
            wv.destroy();
        } catch (Throwable ignored) {
        }
    }

    private static void pollCurrent() {
        final Job job = sCurrent;
        final WebView wv = sWeb;
        if (job == null || wv == null) return;
        final int gen = sGen;

        long elapsed = System.currentTimeMillis() - job.startedAt;
        if (elapsed > JOB_TIMEOUT_MS) {
            if (!job.bestNodes.isEmpty()) {
                String finalBrand = !job.bestBrand.isEmpty() ? job.bestBrand : job.brand;
                String finalCom = !job.bestCom.isEmpty() ? job.bestCom : job.comCode;
                finishCurrent(new ParcelTracker.TraceResult(true, finalCom, finalBrand,
                        job.bestNodes.get(0).stage, job.bestNodes, "", "baidu_web"));
                return;
            }
            String why = job.sawCard
                    ? ("已打开百度卡片但未抓到节点" + (job.lastDbg.isEmpty() ? "" : "(" + job.lastDbg + ")") + "，可点「网页查看」")
                    : "百度页面加载超时，可点「网页查看」";
            finishCurrent(new ParcelTracker.TraceResult(false, job.comCode, "", "", null,
                    why, "baidu_web"));
            return;
        }

        String js = buildExtractJs(job.trackNo, job.phone, job.expandedOnce == 0, job.phoneFilledOnce == 0);
        try {
            wv.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                @Override
                public void onReceiveValue(String raw) {
                    if (gen != sGen || sCurrent != job) return;
                    handleJsResult(job, raw);
                }
            });
        } catch (Throwable t) {
            finishCurrent(new ParcelTracker.TraceResult(false, job.comCode, "", "", null,
                    "后台读取失败，可点「网页查看」", "baidu_web"));
        }
    }

    private static void handleJsResult(Job job, String raw) {
        if (raw == null || raw.isEmpty() || "null".equals(raw)) {
            MAIN.postDelayed(POLL_RUN, POLL_MS);
            return;
        }
        String jsonStr = raw;
        try {
            // evaluateJavascript 会返回 JSON 转义过的字符串
            if (raw.startsWith("\"") && raw.endsWith("\"")) {
                jsonStr = new org.json.JSONTokener(raw).nextValue().toString();
            }
            JSONObject obj = new JSONObject(jsonStr);
            String state = obj.optString("state", "loading");
            if (obj.optBoolean("sawCard", false)) job.sawCard = true;
            String dbg = obj.optString("dbg", "").trim();
            if (!dbg.isEmpty()) job.lastDbg = dbg;
            if (obj.optBoolean("expanded", false)) job.expandedOnce = 1;
            if (obj.optBoolean("filledPhone", false)) job.phoneFilledOnce = 1;

            if ("captcha".equals(state)) {
                finishCurrent(new ParcelTracker.TraceResult(false, job.comCode, "", "", null,
                        "百度需要安全验证，请点「网页查看」过一次验证", "baidu_web"));
                return;
            }
            if ("need_phone".equals(state)) {
                finishCurrent(new ParcelTracker.TraceResult(false, job.comCode, "", "", null,
                        "需要手机后4位，请在查物流栏填尾号后重查", "baidu_web"));
                return;
            }
            if ("ok".equals(state)) {
                JSONArray items = obj.optJSONArray("items");
                List<ParcelTracker.TraceNode> nodes = parseExtractedNodes(items);
                if (!nodes.isEmpty()) {
                    String retCom = obj.optString("com", job.comCode);
                    String retBrand = obj.optString("brand", "");
                    if (nodes.size() >= job.bestNodes.size()) {
                        job.bestNodes = nodes;
                        if (!retCom.isEmpty()) job.bestCom = retCom;
                        if (!retBrand.isEmpty()) job.bestBrand = retBrand;
                    }
                    // 若刚刚点了「展开」，再多等最多 2 拍拿完整列表；否则立即返回避免超时
                    boolean justExpanded = obj.optBoolean("expanded", false);
                    if (justExpanded && job.expandWaits < 1) {
                        job.expandWaits++;
                        MAIN.postDelayed(POLL_RUN, 950L);
                        return;
                    }
                    String finalBrand = !job.bestBrand.isEmpty() ? job.bestBrand : job.brand;
                    String finalCom = !job.bestCom.isEmpty() ? job.bestCom : job.comCode;
                    finishCurrent(new ParcelTracker.TraceResult(true, finalCom, finalBrand,
                            job.bestNodes.get(0).stage, job.bestNodes, "", "baidu_web"));
                    return;
                }
            }
            if (!job.bestNodes.isEmpty() && job.expandedOnce == 1) {
                job.expandWaits++;
                if (job.expandWaits >= 2) {
                    String finalBrand = !job.bestBrand.isEmpty() ? job.bestBrand : job.brand;
                    String finalCom = !job.bestCom.isEmpty() ? job.bestCom : job.comCode;
                    finishCurrent(new ParcelTracker.TraceResult(true, finalCom, finalBrand,
                            job.bestNodes.get(0).stage, job.bestNodes, "", "baidu_web"));
                    return;
                }
            }
            if ("empty".equals(state)) {
                job.emptyHits++;
                if (job.emptyHits >= 3) {
                    String msg = obj.optString("msg", "暂未查到真实物流信息");
                    finishCurrent(new ParcelTracker.TraceResult(false, job.comCode, "", "", null,
                            msg + "，可点「网页查看」", "baidu_web"));
                    return;
                }
            }
            // 若刚点了「展开」或填了手机尾号，多等一拍让新节点渲染出来
            long wait = (obj.optBoolean("expanded", false) || obj.optBoolean("filledPhone", false))
                    ? 900L : POLL_MS;
            MAIN.postDelayed(POLL_RUN, wait);
        } catch (Throwable t) {
            MAIN.postDelayed(POLL_RUN, POLL_MS);
        }
    }

    private static void finishCurrent(ParcelTracker.TraceResult r) {
        Job job = sCurrent;
        sCurrent = null;
        sGen++;
        MAIN.removeCallbacks(POLL_RUN);
        if (job != null) {
            try {
                job.cb.onDone(r);
            } catch (Throwable ignored) {
            }
        }
        if (QUEUE.isEmpty()) {
            destroyWeb();
        } else {
            MAIN.postDelayed(new Runnable() {
                @Override
                public void run() {
                    pumpNext();
                }
            }, INTER_JOB_DELAY_MS);
        }
    }

    private static List<ParcelTracker.TraceNode> parseExtractedNodes(JSONArray items) {
        List<ParcelTracker.TraceNode> out = new ArrayList<>();
        if (items == null) return out;
        Set<String> seen = new HashSet<>();
        long now = System.currentTimeMillis();
        for (int i = 0; i < items.length() && out.size() < 20; i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            String text = it.optString("text", "").trim();
            // 清理因 10:43:22.0 毫秒小数部分未被剥离而残留的开头 ".0" / "0"
            text = text.replaceFirst("^[.。]\\d{1,3}\\s*", "").trim();
            text = text.replaceFirst("^\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?\\s*", "").trim();
            if (text.length() < 4) continue;
            if (ParcelTracker.isFakeOrPlaceholder(text)) continue;
            String key = text.replaceAll("\\s+", "");
            if (!seen.add(key)) continue;
            String tm = it.optString("time", "").trim();
            long ts = parseFlexibleTime(tm, now - i * 1000L);
            String stage = ParcelParse.classifyRemoteStage(text, "");
            out.add(new ParcelTracker.TraceNode(ts, text, stage));
        }
        if (out.size() >= 2 && out.get(0).ts < out.get(out.size() - 1).ts) {
            Collections.reverse(out);
        }
        return out;
    }

    static long parseFlexibleTime(String raw, long fallback) {
        if (raw == null || raw.isEmpty()) return fallback;
        String s = raw.trim()
                .replace('/', '-')
                .replace('年', '-')
                .replace('月', '-')
                .replace("日", " ")
                .replaceAll("\\s+", " ")
                .trim();
        // 去掉末尾毫秒小数部分，如 "2026-12-21 10:43:22.0" → "2026-12-21 10:43:22"
        s = s.replaceFirst("\\.\\d{1,3}$", "").trim();
        if (s.matches("^\\d{10}$")) {
            try { return Long.parseLong(s) * 1000L; } catch (Throwable ignored) {}
        }
        if (s.matches("^\\d{13}$")) {
            try { return Long.parseLong(s); } catch (Throwable ignored) {}
        }
        Calendar cal = Calendar.getInstance();
        int y = cal.get(Calendar.YEAR);
        if (s.startsWith("今天") || s.startsWith("昨天") || s.startsWith("前天")) {
            if (s.startsWith("昨天")) cal.add(Calendar.DAY_OF_YEAR, -1);
            if (s.startsWith("前天")) cal.add(Calendar.DAY_OF_YEAR, -2);
            String hm = s.substring(2).trim();
            String[] p = hm.split(":");
            if (p.length >= 2) {
                try {
                    cal.set(Calendar.HOUR_OF_DAY, Integer.parseInt(p[0].trim()));
                    cal.set(Calendar.MINUTE, Integer.parseInt(p[1].trim()));
                    cal.set(Calendar.SECOND, p.length >= 3 ? Integer.parseInt(p[2].trim()) : 0);
                    return cal.getTimeInMillis();
                } catch (Throwable ignored) {}
            }
        }
        if (s.matches("^\\d{1,2}-\\d{1,2} \\d{1,2}:\\d{2}(:\\d{2})?$")) {
            s = y + "-" + s;
        }
        String[] fmts = {"yyyy-M-d H:m:s", "yyyy-M-d H:m", "yyyy-M-d"};
        for (String f : fmts) {
            try {
                SimpleDateFormat sdf = new SimpleDateFormat(f, Locale.ROOT);
                sdf.setLenient(false);
                Date d = sdf.parse(s);
                if (d != null) return d.getTime();
            } catch (Throwable ignored) {}
        }
        return fallback;
    }

    private static String buildExtractJs(String trackNo, String phone, boolean canExpand, boolean canFillPhone) {
        String qNo = JSONObject.quote(trackNo == null ? "" : trackNo);
        String qPh = JSONObject.quote(phone == null ? "" : phone);
        return "(function(){"
                + "var trackNo=" + qNo + ",phone=" + qPh + ",canExp=" + canExpand + ",canFill=" + canFillPhone + ";"
                + "var href=String(location.href||'');"
                + "var bodyTxt=(document.body&&document.body.innerText)||'';"
                + "if(href.indexOf('wappass.baidu.com')>=0||/安全验证|拖动滑块|百度安全验证/.test(bodyTxt.slice(0,400))){"
                + "return JSON.stringify({state:'captcha'});}"
                // 选取文本最丰富的快递卡片（避免误命中顶部小输入条）
                + "var card=null,bestLen=0;"
                + "var cands=document.querySelectorAll('div[srcid=\"51151\"],div[tpl*=\"express\"],div[data-tpl*=\"express\"],div[data-module*=\"express\"]');"
                + "for(var ci=0;ci<cands.length;ci++){var cl=(cands[ci].innerText||'').length;if(cl>bestLen){bestLen=cl;card=cands[ci];}}"
                + "if(!card||bestLen<20){var rs=document.querySelectorAll('.c-result,.result,.result-op');"
                + "for(var i=0;i<Math.min(rs.length,6);i++){var rt=(rs[i].innerText||'');"
                + "if((trackNo&&rt.indexOf(trackNo)>=0)||(/快递|物流|运单/.test(rt)&&/已揽|揽收|揽件|运输|派送|派件|签收|暂未查到|暂无物流|手机尾号|后4位|后四位/.test(rt))){"
                + "if(rt.length>bestLen){bestLen=rt.length;card=rs[i];}}}}"
                + "if(!card){return JSON.stringify({state:'loading',sawCard:false});}"
                + "var cardTxt=(card.innerText||'');"
                // 自动填手机尾号（仅在有尾号且看到输入框时）
                + "var filledPhone=false;"
                + "if(phone&&canFill){var inps=card.querySelectorAll('input');"
                + "for(var k=0;k<inps.length;k++){var ph=(inps[k].placeholder||'')+(inps[k].name||'')+(inps[k].getAttribute('aria-label')||'');"
                + "if(/尾号|后4位|后四位|手机|phone/i.test(ph)||inps[k].maxLength===4){"
                + "var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;"
                + "if(setter)setter.call(inps[k],phone);else inps[k].value=phone;"
                + "inps[k].dispatchEvent(new Event('input',{bubbles:true}));"
                + "inps[k].dispatchEvent(new Event('change',{bubbles:true}));"
                + "var btns=card.querySelectorAll('button,a,div[role=\"button\"],span');"
                + "for(var b=0;b<btns.length;b++){var bt=(btns[b].innerText||'').trim();"
                + "if(/^(查询|查物流|确定|提交|验证)$/.test(bt)){btns[b].click();break;}}"
                + "filledPhone=true;break;}}}"
                + "if(!phone&&/后4位|后四位|手机尾号|填写收件人|输入收件人/.test(cardTxt)&&!/已揽|运输|派送|签收/.test(cardTxt)){"
                + "return JSON.stringify({state:'need_phone',sawCard:true});}"
                // 自动点展开
                + "var expanded=false;"
                + "if(canExp){var allE=card.querySelectorAll('button,a,div,span');"
                + "for(var e=0;e<allE.length;e++){var et=(allE[e].innerText||'').trim();"
                + "if(/^(展开|展开全部|查看全部|查看全部物流|更多物流|查看详情|全部轨迹|点击展开)$/.test(et)&&allE[e].children.length<=2){"
                + "try{allE[e].click();expanded=true;break;}catch(_){}}}}"
                + "var items=[];var seen={};"
                + "var tmSrc='(202\\\\d[-\\\\/.年]\\\\d{1,2}[-\\\\/.月]\\\\d{1,2}日?\\\\s*\\\\d{1,2}:\\\\d{2}(?::\\\\d{2}(?:\\\\.\\\\d{1,3})?)?|\\\\d{1,2}[-\\\\/.月]\\\\d{1,2}日?\\\\s*\\\\d{1,2}:\\\\d{2}(?::\\\\d{2}(?:\\\\.\\\\d{1,3})?)?|(?:今天|昨天|前天)\\\\s*\\\\d{1,2}:\\\\d{2}(?::\\\\d{2})?)';"
                + "var tmRe=new RegExp(tmSrc);"
                + "var tmReG=new RegExp(tmSrc,'g');"
                + "function cleanDesc(tx){"
                + "tx=String(tx||'').replace(/\\s+/g,' ').trim();"
                + "tx=tx.replace(tmReG,' ').replace(/^[.。]\\d{1,3}\\s*/,'').replace(/^[:：\\-—·\\s]+/,'');"
                + "tx=tx.replace(/(展开|收起|复制|复制单号|打电话|联系派送员|在线投诉|寄快递|去百度App查看|打开百度App|投诉|催件|查看地图)+$/g,'').trim();"
                + "return tx;}"
                + "function pushItem(tm,tx){tx=cleanDesc(tx);"
                + "if(!tx||tx.length<4||tx.length>260)return;"
                + "if(/^(查询|查物流|寄快递|在线客服|复制单号|已为您自动匹配|请输入|输入快递单号|百度快递|官方服务|全网比价)/.test(tx))return;"
                + "var key=tx.replace(/\\s+/g,'');if(seen[key])return;seen[key]=1;"
                + "var cleanTm=String(tm||'').replace(/\\.\\d{1,3}$/,'').trim();"
                + "items.push({time:cleanTm,text:tx});}"
                // A: 扫描整页 s-data 注释（含 context / info.context / list）
                + "var w=document.createTreeWalker(document.body||card,NodeFilter.SHOW_COMMENT,null,false),cm;"
                + "while((cm=w.nextNode())){var cv=cm.nodeValue||'';"
                + "if(cv.indexOf('s-data:')===0&&(cv.indexOf('\"context\"')>=0||cv.indexOf('\"expressCheck\"')>=0||cv.indexOf('\"51151\"')>=0)){"
                + "try{var d=JSON.parse(cv.slice(7));"
                + "var ctx=(d&&d.data&&d.data.info&&d.data.info.context)||(d&&d.data&&d.data.context)||(d&&d.info&&d.info.context)||(d&&d.context);"
                + "if(Array.isArray(ctx)&&ctx.length){for(var j=0;j<ctx.length;j++){var n=ctx[j];if(!n)continue;"
                + "pushItem(n.time||n.ftime||'',n.desc||n.context||n.content||'');}}}catch(_){}}}"
                // B: DOM 逐节点扫描（不限制 tx.length <= 36，允许日期/时间/文案同行）
                + "if(items.length===0){"
                + "var els=card.querySelectorAll('li,div,p');"
                + "for(var z=0;z<els.length;z++){var el=els[z];"
                + "var rtxt=(el.innerText||'').replace(/\\s+/g,' ').trim();"
                + "if(rtxt.length<10||rtxt.length>260)continue;"
                + "var allTm=rtxt.match(tmReG);"
                + "if(!allTm||allTm.length!==1)continue;"
                + "if(/已为您自动匹配|预计.*送达/.test(rtxt)&&!/已揽|揽收|揽件|到达|离开|派送|派件|签收/.test(rtxt))continue;"
                + "var desc=cleanDesc(rtxt);"
                + "if(desc.length>=4){pushItem(allTm[0],desc);}}}"
                // C: 行级扫描兜底（处理日期和时间分两行、或无标准年月的场景）
                + "if(items.length===0){"
                + "var lines=cardTxt.split(/[\\r\\n]+/).map(function(s){return s.trim();}).filter(Boolean);"
                + "var curTm='';"
                + "var logRe=/已揽|揽收|揽件|已收件|已发货|已到达|到达|抵达|已离开|离开|发往|运输|中转|分拨|派送|派件|签收|代签|暂存|驿站|丰巢|近邻宝|取件码|已取出|已取走/;"
                + "for(var li=0;li<lines.length;li++){var ln=lines[li];"
                + "var lm=ln.match(tmRe);if(lm){curTm=lm[1];var rest=cleanDesc(ln);if(rest.length>=6&&logRe.test(rest)){pushItem(curTm,rest);curTm='';}continue;}"
                + "if(/^(202\\d[-\\/.]\\d{1,2}[-\\/.]\\d{1,2}|\\d{1,2}[-\\/.]\\d{1,2})$/.test(ln)){curTm=ln;continue;}"
                + "if(/^\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?$/.test(ln)){curTm=(curTm?curTm+' ':'')+ln.replace(/\\.\\d{1,3}$/,'');continue;}"
                + "if(logRe.test(ln)&&ln.length>=6&&ln.length<=240){pushItem(curTm,ln);curTm='';}}}"
                + "if(items.length>0)return JSON.stringify({state:'ok',sawCard:true,items:items,expanded:expanded,filledPhone:filledPhone});"
                + "if(/暂未查到|暂无物流|查无结果|未查询到|无物流信息/.test(cardTxt)){"
                + "return JSON.stringify({state:'empty',sawCard:true,msg:'暂未查到真实物流信息',expanded:expanded,filledPhone:filledPhone});}"
                + "var pv=cardTxt.replace(/\\s+/g,' ').trim().slice(0,48);"
                + "return JSON.stringify({state:'loading',sawCard:true,dbg:'len='+cardTxt.length+' '+pv,expanded:expanded,filledPhone:filledPhone});"
                + "})();";
    }
}
