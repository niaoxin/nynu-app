package com.nynu.nanshitong;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * 快递进度与取件码本地库（parcel_v1）。
 * 全程只存本机 SharedPreferences 私有目录，不上传、不上报。
 * 支持：
 *   - 揽收 / 运输中 / 派件中 / 待取件 / 已签收 / 已取件 / 查询中（主动单号）
 *   - 同一包裹自动合并进度并维护 timeline 时间轴（最多 20 条，新的在前）
 *   - 兼容读取旧版记录（自动补齐 stage / timeline）
 */
final class ParcelStore {

    private static final String SP = "parcel_v1";
    private static final String K = "items";

    private static final int CAP = 100;
    private static final int MAX_TIMELINE = 20;

    private static final long DEDUPE_SAME_EVENT_MS = 2L * 60 * 60 * 1000;
    private static final long MERGE_TRACK_MS = 14L * 24 * 60 * 60 * 1000;
    private static final long MERGE_CODE_MS = 7L * 24 * 60 * 60 * 1000;
    private static final long MERGE_TAIL_MS = 7L * 24 * 60 * 60 * 1000;
    private static final long MERGE_BRAND_SITE_MS = 12L * 60 * 60 * 1000;
    private static final long MERGE_OPEN_SINGLE_MS = 3L * 24 * 60 * 60 * 1000;

    private ParcelStore() {
    }

    private static SharedPreferences sp(Context c) {
        return c.getApplicationContext().getSharedPreferences(SP, Context.MODE_PRIVATE);
    }

    /** 全量列表（兼容老记录，自动补齐 stage/timeline）。 */
    static synchronized JSONArray list(Context c) {
        String raw = sp(c).getString(K, "");
        if (raw == null || raw.isEmpty()) return new JSONArray();
        try {
            JSONArray arr = new JSONArray(raw);
            JSONArray out = new JSONArray();
            boolean healed = false;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (normalizeItem(o)) healed = true;
                out.put(o);
            }
            if (healed) save(c, out);
            return out;
        } catch (Throwable t) {
            return new JSONArray();
        }
    }

    /** 兼容旧调用：直接保存取件码 Hit。 */
    static synchronized boolean add(Context c, ParcelParse.Hit h, String pkg, String raw) {
        if (h == null) return false;
        ParcelParse.Event ev = new ParcelParse.Event(
                ParcelParse.STAGE_READY, h.brand, "", "", h.codes, h.cell, h.site);
        return addEvent(c, ev, pkg, raw);
    }

    /** 兼容旧调用：无码到件提醒。 */
    static synchronized boolean addPending(Context c, String brand, String site, String raw) {
        ParcelParse.Event ev = new ParcelParse.Event(
                ParcelParse.STAGE_READY, brand, "", "", null, "", site);
        return addEvent(c, ev, "", raw);
    }

    /**
     * 收录一条物流事件。返回 true = 新增或有实质更新（状态推进 / 时间轴新增 / 字段补全）。
     */
    static synchronized boolean addEvent(Context c, ParcelParse.Event ev, String pkg, String raw) {
        if (ev == null) return false;
        long now = System.currentTimeMillis();
        String text = cut(raw, 300);
        JSONArray arr = list(c);

        // 先按匹配优先级找同一包裹
        int matchIdx = findMatchIndex(arr, ev, now);
        if (matchIdx >= 0) {
            JSONObject existing = arr.optJSONObject(matchIdx);
            if (existing == null) return false;
            boolean changed = mergeInto(existing, ev, pkg, text, now);
            if (!changed) return false;

            // 将更新后的条目提到最前
            JSONArray out = new JSONArray();
            out.put(existing);
            for (int i = 0; i < arr.length(); i++) {
                if (i == matchIdx) continue;
                JSONObject o = arr.optJSONObject(i);
                if (o != null) out.put(o);
            }
            save(c, trim(out));
            return true;
        }

        // 新增条目
        JSONObject o = new JSONObject();
        try {
            String keySeed = ev.trackNo + "|" + join(ev.codes) + "|" + ev.site + "|" + ev.brand;
            o.put("id", Long.toString(now) + "-" + Math.abs(keySeed.hashCode() % 9973));
            o.put("stage", ev.stage);
            o.put("done", ParcelParse.isDoneStage(ev.stage));
            o.put("code", ev.code);
            JSONArray cs = new JSONArray();
            for (String v : ev.codes) cs.put(v == null ? "" : v);
            o.put("codes", cs);
            o.put("cell", ev.cell);
            o.put("site", ev.site);
            o.put("brand", ev.brand);
            o.put("trackNo", ev.trackNo);
            o.put("tailNo", ev.tailNo);
            if (!ev.trackNo.isEmpty()) {
                ParcelParse.Carrier carrier = ParcelParse.detectCarrier(ev.trackNo);
                o.put("carrierCode", carrier.code);
                if ("快递".equals(ev.brand) && !"快递".equals(carrier.name)) {
                    o.put("brand", carrier.name);
                }
            } else {
                o.put("carrierCode", "");
            }
            o.put("pkg", pkg == null ? "" : pkg);
            o.put("ts", now);
            if (ParcelParse.isDoneStage(ev.stage)) o.put("doneTs", now);
            o.put("raw", text);
            JSONArray tl = new JSONArray();
            tl.put(makeTimelineNode(ev.stage, text, now));
            o.put("timeline", tl);
        } catch (Throwable t) {
            return false;
        }

        JSONArray out = new JSONArray();
        out.put(o);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item != null) out.put(item);
        }
        save(c, trim(out));
        return true;
    }

    /**
     * 主动添加一条运单号查询记录。同单号已存在则复用原记录。
     */
    static synchronized JSONObject addQuery(Context c, String rawNo, String brandHint) {
        return addQuery(c, rawNo, brandHint, "");
    }

    static synchronized JSONObject addQuery(Context c, String rawNo, String brandHint, String rawPhone) {
        String trackNo = ParcelParse.cleanTrackNo(rawNo);
        if (trackNo.isEmpty()) return null;
        String phone = ParcelTracker.cleanPhoneTail(rawPhone);
        ParcelParse.Carrier carrier = ParcelParse.detectCarrier(trackNo);
        String brand = (brandHint != null && !brandHint.trim().isEmpty())
                ? brandHint.trim() : carrier.name;
        long now = System.currentTimeMillis();
        JSONArray arr = list(c);

        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (trackNo.equalsIgnoreCase(o.optString("trackNo", ""))) {
                try {
                    if (o.optString("carrierCode", "").isEmpty()) {
                        o.put("carrierCode", carrier.code);
                    }
                    if ("快递".equals(o.optString("brand", "")) && !"快递".equals(brand)) {
                        o.put("brand", brand);
                    }
                    if (!phone.isEmpty()) {
                        o.put("phone", phone);
                    }
                    o.put("ts", now);
                } catch (Throwable ignored) {
                }
                JSONArray out = new JSONArray();
                out.put(o);
                for (int j = 0; j < arr.length(); j++) {
                    if (j == i) continue;
                    JSONObject item = arr.optJSONObject(j);
                    if (item != null) out.put(item);
                }
                save(c, trim(out));
                return o;
            }
        }

        String tail = trackNo.length() >= 4 ? trackNo.substring(trackNo.length() - 4) : "";
        String note = "主动查询单号 " + trackNo + "（正在后台查询，通知栏后续进展也会自动同步）";
        JSONObject o = new JSONObject();
        try {
            o.put("id", Long.toString(now) + "-q" + Math.abs(trackNo.hashCode() % 997));
            o.put("stage", ParcelParse.STAGE_TRACKING);
            o.put("done", false);
            o.put("code", "");
            o.put("codes", new JSONArray());
            o.put("cell", "");
            o.put("site", "");
            o.put("brand", brand);
            o.put("trackNo", trackNo);
            o.put("tailNo", tail);
            o.put("phone", phone);
            o.put("carrierCode", carrier.code);
            o.put("pkg", "query");
            o.put("ts", now);
            o.put("raw", note);
            JSONArray tl = new JSONArray();
            tl.put(makeTimelineNode(ParcelParse.STAGE_TRACKING, note, now));
            o.put("timeline", tl);
        } catch (Throwable t) {
            return null;
        }
        JSONArray out = new JSONArray();
        out.put(o);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject item = arr.optJSONObject(i);
            if (item != null) out.put(item);
        }
        save(c, trim(out));
        return o;
    }

    /** 标已取 / 撤销。 */
    static synchronized void setDone(Context c, String id, boolean done) {
        if (id == null || id.isEmpty()) return;
        JSONArray arr = list(c);
        long now = System.currentTimeMillis();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null || !id.equals(o.optString("id"))) continue;
            try {
                if (done) {
                    o.put("done", true);
                    o.put("manualDone", true);
                    o.put("stage", ParcelParse.STAGE_SIGNED);
                    o.put("doneTs", now);
                    prependTimeline(o, ParcelParse.STAGE_SIGNED, "手动标记已签收", now);
                } else {
                    String fallback = !o.optString("code", "").isEmpty()
                            ? ParcelParse.STAGE_READY : ParcelParse.STAGE_TRANSIT;
                    o.put("done", false);
                    o.put("manualDone", false);
                    o.put("stage", fallback);
                    o.remove("doneTs");
                    prependTimeline(o, fallback, "撤销完成状态，恢复为" + ParcelParse.stageLabel(fallback), now);
                }
                o.put("ts", now);
            } catch (Throwable ignored) {
            }
        }
        save(c, arr);
    }

    /** 手动调整包裹状态（揽收 / 运输中 / 派件中 / 待取件 / 已签收 / 已取件）。 */
    static synchronized boolean setStage(Context c, String id, String stage) {
        if (id == null || id.isEmpty() || !ParcelParse.isValidStage(stage)) return false;
        JSONArray arr = list(c);
        long now = System.currentTimeMillis();
        boolean found = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null || !id.equals(o.optString("id"))) continue;
            try {
                o.put("stage", stage);
                boolean done = ParcelParse.isDoneStage(stage);
                o.put("done", done);
                o.put("manualDone", done);
                if (done) {
                    o.put("doneTs", now);
                } else {
                    o.remove("doneTs");
                }
                o.put("ts", now);
                prependTimeline(o, stage, "手动更新状态为「" + ParcelParse.stageLabel(stage) + "」", now);
                found = true;
            } catch (Throwable ignored) {
            }
            break;
        }
        if (found) save(c, arr);
        return found;
    }

    static synchronized void del(Context c, String id) {
        JSONArray arr = list(c);
        JSONArray out = new JSONArray();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (id != null && id.equals(o.optString("id"))) continue;
            out.put(o);
        }
        save(c, out);
    }

    static synchronized int clearDone(Context c) {
        JSONArray arr = list(c);
        JSONArray out = new JSONArray();
        int n = 0;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (o.optBoolean("done", false)) {
                n++;
                continue;
            }
            out.put(o);
        }
        save(c, out);
        return n;
    }

    /** 列出所有含单号且需要同步的包裹（供「刷新」批量静默查单，也会重刷旧版误判的已签收）。 */
    static synchronized List<JSONObject> listTrackable(Context c) {
        List<JSONObject> out = new ArrayList<>();
        JSONArray arr = list(c);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            if (o.optString("trackNo", "").isEmpty()) continue;
            if (o.optBoolean("manualDone", false)) continue;
            boolean done = o.optBoolean("done", false);
            boolean oldUnverified = !"remote_v6".equals(o.optString("stageSource", ""));
            if (!done || oldUnverified) {
                out.add(o);
            }
        }
        return out;
    }

    /** 更新单条包裹的后台同步状态（不改动轨迹内容）。 */
    static synchronized void setSyncStatus(Context c, String id, boolean syncing, String msg) {
        if (id == null || id.isEmpty()) return;
        JSONArray arr = list(c);
        boolean found = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null || !id.equals(o.optString("id"))) continue;
            try {
                o.put("syncing", syncing);
                o.put("syncMsg", msg == null ? "" : msg);
                if (!syncing) o.put("syncAt", System.currentTimeMillis());
                found = true;
            } catch (Throwable ignored) {
            }
            break;
        }
        if (found) save(c, arr);
    }

    /** 将后台静默查到的物流节点合并进本地卡片，并保留本地已提取的取件码与手动「已取」状态。 */
    static synchronized boolean applyRemoteTrace(Context c, String id, ParcelTracker.TraceResult r) {
        if (id == null || id.isEmpty() || r == null || !r.ok || r.nodes == null || r.nodes.isEmpty()) {
            return false;
        }
        JSONArray arr = list(c);
        long now = System.currentTimeMillis();
        boolean updated = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null || !id.equals(o.optString("id"))) continue;
            try {
                o.put("syncing", false);
                o.put("syncAt", now);
                String srcLabel = ("baidu".equals(r.source) || "baidu_web".equals(r.source)) ? "百度"
                        : ("ickd".equals(r.source) ? "爱查快递"
                        : ("kuaidi100".equals(r.source) ? "快递100" : "远程"));
                o.put("syncMsg", "已更新 " + r.nodes.size() + " 条进度（" + srcLabel + "）");
                if (!r.carrierCode.isEmpty() && !"auto".equals(r.carrierCode)) {
                    o.put("carrierCode", r.carrierCode);
                }
                if (!r.carrierName.isEmpty() && "快递".equals(o.optString("brand", "快递"))) {
                    o.put("brand", r.carrierName);
                }

                // 尽量从远程轨迹中提取取件码 / 格口 / 站点（若本地还没有）
                for (ParcelTracker.TraceNode n : r.nodes) {
                    if (o.optString("code", "").isEmpty()) {
                        ParcelParse.Hit h = ParcelParse.parsePickupFromRemote(n.text);
                        if (h != null) {
                            o.put("code", h.code);
                            JSONArray cs = new JSONArray();
                            for (String v : h.codes) cs.put(v);
                            o.put("codes", cs);
                            if (h.cell != null && !h.cell.isEmpty() && o.optString("cell", "").isEmpty()) {
                                o.put("cell", h.cell);
                            }
                            if (h.site != null && !h.site.isEmpty() && o.optString("site", "").isEmpty()) {
                                o.put("site", h.site);
                            }
                        }
                    }
                }

                // 构建新时间轴（远程节点 + 保留本地非查询占位的通知节点）
                JSONArray tl = new JSONArray();
                for (ParcelTracker.TraceNode n : r.nodes) {
                    if (tl.length() >= MAX_TIMELINE) break;
                    tl.put(makeTimelineNode(n.stage, cut(n.text, 300), n.ts));
                }
                o.put("timeline", tl);

                ParcelTracker.TraceNode top = r.nodes.get(0);
                o.put("raw", cut(top.text, 300));
                if (top.ts > 0) o.put("ts", top.ts);

                // 状态更新：除非用户手动标记「已签收」，否则以最新远程轨迹为准（可自动纠正旧版误判的已签收）
                String newStage = r.overallStage;
                o.put("stageSource", "remote_v6");
                if (ParcelParse.isValidStage(newStage) && !o.optBoolean("manualDone", false)) {
                    o.put("stage", newStage);
                    boolean done = ParcelParse.isDoneStage(newStage);
                    o.put("done", done);
                    if (done) {
                        if (!o.has("doneTs")) o.put("doneTs", now);
                    } else {
                        o.remove("doneTs");
                    }
                }
                updated = true;
            } catch (Throwable ignored) {
            }
            break;
        }
        if (updated) save(c, arr);
        return updated;
    }

    // ---------------------------------------------------------------- 合并与去重

    private static int findMatchIndex(JSONArray arr, ParcelParse.Event ev, long now) {
        // 1. 运单号完全一致（最强匹配）
        if (!ev.trackNo.isEmpty()) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (now - o.optLong("ts", 0) > MERGE_TRACK_MS) continue;
                String tn = o.optString("trackNo", "");
                if (!tn.isEmpty() && ev.trackNo.equalsIgnoreCase(tn)) return i;
            }
        }

        // 2. 取件码一致（且站点不冲突）
        if (!ev.codes.isEmpty()) {
            String evCodes = join(ev.codes);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (now - o.optLong("ts", 0) > MERGE_CODE_MS) continue;
                String oc = joinCodes(o);
                if (oc.isEmpty() || !oc.equals(evCodes)) continue;
                String os = o.optString("site", "");
                if (ev.site.isEmpty() || os.isEmpty() || os.equals(ev.site)
                        || os.contains(ev.site) || ev.site.contains(os)) {
                    return i;
                }
            }
        }

        // 3. 尾号 + 品牌匹配
        if (!ev.tailNo.isEmpty()) {
            int fallback = -1;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                if (now - o.optLong("ts", 0) > MERGE_TAIL_MS) continue;
                String ot = o.optString("tailNo", "");
                if (ot.isEmpty() || !ev.tailNo.equals(ot)) continue;
                String ob = o.optString("brand", "");
                if (sameBrand(ev.brand, ob)) {
                    return i;
                }
                if (fallback < 0 && !o.optBoolean("done", false)) {
                    fallback = i;
                }
            }
            if (fallback >= 0) return fallback;
        }

        // 4. 无单号/无码事件：与未完成的同品牌+同地点合并（避免刷屏）
        if (ev.codes.isEmpty() && !ev.site.isEmpty()) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null || o.optBoolean("done", false)) continue;
                if (now - o.optLong("ts", 0) > MERGE_BRAND_SITE_MS) continue;
                if (sameBrand(ev.brand, o.optString("brand", ""))
                        && sameSite(ev.site, o.optString("site", ""))) {
                    return i;
                }
            }
        }

        // 5. 「已取件 / 已签收」无码无单号时，仅当同站点唯一待取时才自动核销
        if (ParcelParse.isDoneStage(ev.stage) && ev.codes.isEmpty()
                && ev.trackNo.isEmpty() && ev.tailNo.isEmpty() && !ev.site.isEmpty()) {
            int candidate = -1;
            int count = 0;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null || o.optBoolean("done", false)) continue;
                if (now - o.optLong("ts", 0) > MERGE_OPEN_SINGLE_MS) continue;
                if (sameSite(ev.site, o.optString("site", ""))) {
                    candidate = i;
                    count++;
                }
            }
            if (count == 1) return candidate;
        }

        return -1;
    }

    private static boolean mergeInto(JSONObject o, ParcelParse.Event ev, String pkg, String text, long now) {
        String oldStage = o.optString("stage", ParcelParse.STAGE_READY);
        long oldTs = o.optLong("ts", 0);
        boolean sameEventRecent = oldStage.equals(ev.stage)
                && text.equals(o.optString("raw", ""))
                && (now - oldTs < DEDUPE_SAME_EVENT_MS);
        if (sameEventRecent) return false;

        boolean changed = false;
        try {
            // 字段补全（不覆盖已有更具体的信息）
            if (!ev.trackNo.isEmpty() && o.optString("trackNo", "").isEmpty()) {
                o.put("trackNo", ev.trackNo);
                ParcelParse.Carrier c = ParcelParse.detectCarrier(ev.trackNo);
                if (o.optString("carrierCode", "").isEmpty()) o.put("carrierCode", c.code);
                changed = true;
            }
            if (!ev.tailNo.isEmpty() && o.optString("tailNo", "").isEmpty()) {
                o.put("tailNo", ev.tailNo);
                changed = true;
            }
            if (!ev.codes.isEmpty() && o.optString("code", "").isEmpty()) {
                o.put("code", ev.code);
                JSONArray cs = new JSONArray();
                for (String v : ev.codes) cs.put(v);
                o.put("codes", cs);
                changed = true;
            }
            if (!ev.cell.isEmpty() && o.optString("cell", "").isEmpty()) {
                o.put("cell", ev.cell);
                changed = true;
            }
            if (!ev.site.isEmpty() && (o.optString("site", "").isEmpty()
                    || (ParcelParse.STAGE_READY.equals(ev.stage) && !ParcelParse.STAGE_READY.equals(oldStage)))) {
                o.put("site", ev.site);
                changed = true;
            }
            String oldBrand = o.optString("brand", "快递");
            if (shouldReplaceBrand(oldBrand, ev.brand)) {
                o.put("brand", ev.brand);
                changed = true;
            }
            if (pkg != null && !pkg.isEmpty() && o.optString("pkg", "").isEmpty()) {
                o.put("pkg", pkg);
            }

            // 状态推进（允许「代签后马上出取件码」从 signed 回到 ready）
            int oldOrder = ParcelParse.stageOrder(oldStage);
            int newOrder = ParcelParse.stageOrder(ev.stage);
            boolean promoteToReady = ParcelParse.STAGE_SIGNED.equals(oldStage)
                    && ParcelParse.STAGE_READY.equals(ev.stage)
                    && !ev.codes.isEmpty();
            if (newOrder > oldOrder || promoteToReady) {
                o.put("stage", ev.stage);
                boolean done = ParcelParse.isDoneStage(ev.stage);
                o.put("done", done);
                if (done) {
                    o.put("doneTs", now);
                } else {
                    o.remove("doneTs");
                }
                changed = true;
            }

            // 时间轴追加
            boolean addedNode = prependTimelineIfNew(o, ev.stage, text, now);
            if (addedNode) {
                o.put("raw", text);
                o.put("ts", now);
                changed = true;
            }
        } catch (Throwable ignored) {
        }
        return changed;
    }

    private static boolean shouldReplaceBrand(String oldB, String newB) {
        if (newB == null || newB.isEmpty() || "快递".equals(newB)) return false;
        if (oldB == null || oldB.isEmpty() || "快递".equals(oldB)) return true;
        // 站点品牌（近邻宝）不覆盖具体快递公司（京东/顺丰/圆通...）
        if ("近邻宝".equals(newB) && !"近邻宝".equals(oldB)) return false;
        if ("近邻宝".equals(oldB) && !"近邻宝".equals(newB)) return true;
        return false;
    }

    private static boolean sameBrand(String a, String b) {
        if (a == null || b == null) return false;
        if (a.equals(b)) return true;
        if ("快递".equals(a) || "快递".equals(b)) return true;
        if ("菜鸟".equals(a) || "菜鸟".equals(b)) return true;
        return false;
    }

    private static boolean sameSite(String a, String b) {
        if (a == null || b == null || a.isEmpty() || b.isEmpty()) return false;
        return a.equals(b) || a.contains(b) || b.contains(a);
    }

    private static boolean normalizeItem(JSONObject o) {
        boolean healed = false;
        try {
            boolean done = o.optBoolean("done", false);
            String stage = o.optString("stage", "");
            if (!ParcelParse.isValidStage(stage)) {
                stage = done ? ParcelParse.STAGE_SIGNED : ParcelParse.STAGE_READY;
                o.put("stage", stage);
            } else if (ParcelParse.STAGE_PICKED.equals(stage)) {
                stage = ParcelParse.STAGE_SIGNED;
                o.put("stage", stage);
            }
            if (o.optJSONArray("timeline") == null) {
                JSONArray tl = new JSONArray();
                String raw = o.optString("raw", "");
                long ts = o.optLong("ts", 0);
                if (!raw.isEmpty() || ts > 0) {
                    tl.put(makeTimelineNode(stage, raw, ts));
                }
                o.put("timeline", tl);
            }
            if (!o.has("trackNo")) o.put("trackNo", "");
            if (!o.has("tailNo")) o.put("tailNo", "");
            if (!o.has("carrierCode")) o.put("carrierCode", "");
            if (!o.has("phone")) o.put("phone", "");
            if (!o.has("syncing")) o.put("syncing", false);
            if (!o.has("syncMsg")) o.put("syncMsg", "");
            if (!o.has("syncAt")) o.put("syncAt", 0L);
            if (!o.has("manualDone")) o.put("manualDone", false);

            // 自愈：彻底清空任何来自旧版 m.kuaidi.com 蜜罐假轨迹（哪怕部分节点之前被漏删，或 syncMsg 已被覆盖）
            String src = o.optString("stageSource", "");
            String syncMsg = o.optString("syncMsg", "");
            String rawTxt = o.optString("raw", "");
            boolean hasHoneypot = ParcelTracker.isHoneypotNode(rawTxt) || syncMsg.contains("快递网");
            boolean hasPlaceholder = ParcelTracker.isFakeOrPlaceholder(rawTxt);
            JSONArray tlCheck = o.optJSONArray("timeline");
            if (tlCheck != null) {
                for (int i = 0; i < tlCheck.length(); i++) {
                    JSONObject n = tlCheck.optJSONObject(i);
                    if (n == null) continue;
                    String nt = n.optString("text", "");
                    if (ParcelTracker.isHoneypotNode(nt)) {
                        hasHoneypot = true;
                        hasPlaceholder = true;
                        break;
                    }
                    if (ParcelTracker.isFakeOrPlaceholder(nt)) {
                        hasPlaceholder = true;
                    }
                }
            }
            if (!o.optBoolean("manualDone", false)
                    && !"remote_v6".equals(src)
                    && !"cleaned_v5".equals(src)) {
                if (hasHoneypot) {
                    // 整组轨迹来自蜜罐假接口，全部清空，绝不残留哪怕一条假揽件/假中转节点
                    String cleanNote = "已清除旧接口虚假轨迹，请点右上角刷新重新查询";
                    JSONArray cleanTl = new JSONArray();
                    cleanTl.put(makeTimelineNode(ParcelParse.STAGE_TRACKING, cleanNote, System.currentTimeMillis()));
                    o.put("stage", ParcelParse.STAGE_TRACKING);
                    o.put("done", false);
                    o.remove("doneTs");
                    o.put("raw", cleanNote);
                    o.put("syncMsg", "已清除旧版假轨迹，请刷新");
                    o.put("timeline", cleanTl);
                    o.put("stageSource", "cleaned_v5");
                    healed = true;
                } else {
                    JSONArray cleanTl = new JSONArray();
                    if (tlCheck != null) {
                        for (int i = 0; i < tlCheck.length(); i++) {
                            JSONObject n = tlCheck.optJSONObject(i);
                            if (n == null) continue;
                            String nt = n.optString("text", "");
                            if (ParcelTracker.isFakeOrPlaceholder(nt)) continue;
                            n.put("stage", ParcelParse.classifyRemoteStage(nt, ""));
                            cleanTl.put(n);
                        }
                    }
                    if (hasPlaceholder) {
                        String fallbackNote = "暂未查到真实轨迹，请点刷新或「网页查看」";
                        if (cleanTl.length() == 0) {
                            cleanTl.put(makeTimelineNode(ParcelParse.STAGE_TRACKING, fallbackNote, System.currentTimeMillis()));
                            o.put("stage", ParcelParse.STAGE_TRACKING);
                            o.put("done", false);
                            o.remove("doneTs");
                            o.put("raw", fallbackNote);
                        } else {
                            JSONObject top = cleanTl.optJSONObject(0);
                            String fixed = top != null ? top.optString("stage", ParcelParse.STAGE_TRACKING) : ParcelParse.STAGE_TRACKING;
                            o.put("stage", fixed);
                            boolean nowDone = ParcelParse.isDoneStage(fixed);
                            o.put("done", nowDone);
                            if (!nowDone) o.remove("doneTs");
                            if (top != null) o.put("raw", top.optString("text", ""));
                        }
                        o.put("timeline", cleanTl);
                        o.put("stageSource", "cleaned_v5");
                        healed = true;
                    } else if (cleanTl.length() > 0 && ParcelParse.STAGE_SIGNED.equals(stage)) {
                        JSONObject top = cleanTl.optJSONObject(0);
                        String fixed = top != null ? top.optString("stage", stage) : stage;
                        if (ParcelParse.isValidStage(fixed) && !ParcelParse.STAGE_SIGNED.equals(fixed)) {
                            o.put("stage", fixed);
                            o.put("done", ParcelParse.isDoneStage(fixed));
                            o.remove("doneTs");
                            o.put("timeline", cleanTl);
                            o.put("stageSource", "cleaned_v5");
                            healed = true;
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return healed;
    }

    private static JSONObject makeTimelineNode(String stage, String text, long ts) {
        JSONObject n = new JSONObject();
        try {
            n.put("stage", stage);
            n.put("text", text == null ? "" : text);
            n.put("ts", ts);
        } catch (Throwable ignored) {
        }
        return n;
    }

    private static void prependTimeline(JSONObject o, String stage, String text, long ts) {
        try {
            JSONArray old = o.optJSONArray("timeline");
            JSONArray tl = new JSONArray();
            tl.put(makeTimelineNode(stage, text, ts));
            if (old != null) {
                for (int i = 0; i < old.length() && tl.length() < MAX_TIMELINE; i++) {
                    JSONObject item = old.optJSONObject(i);
                    if (item != null) tl.put(item);
                }
            }
            o.put("timeline", tl);
        } catch (Throwable ignored) {
        }
    }

    private static boolean prependTimelineIfNew(JSONObject o, String stage, String text, long now) {
        JSONArray old = o.optJSONArray("timeline");
        if (old != null && old.length() > 0) {
            for (int i = 0; i < Math.min(old.length(), 6); i++) {
                JSONObject item = old.optJSONObject(i);
                if (item == null) continue;
                if (stage.equals(item.optString("stage"))
                        && text.equals(item.optString("text"))
                        && (now - item.optLong("ts", 0) < DEDUPE_SAME_EVENT_MS)) {
                    return false;
                }
            }
        }
        prependTimeline(o, stage, text, now);
        return true;
    }

    // ---------------------------------------------------------------- 内部工具

    private static String joinCodes(JSONObject o) {
        JSONArray cs = o.optJSONArray("codes");
        if (cs != null && cs.length() > 0) {
            List<String> v = new ArrayList<>();
            for (int i = 0; i < cs.length(); i++) v.add(cs.optString(i, ""));
            return join(v);
        }
        return o.optString("code", "");
    }

    private static String join(List<String> v) {
        if (v == null || v.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (String s : v) {
            if (s == null || s.isEmpty()) continue;
            if (sb.length() > 0) sb.append(',');
            sb.append(s);
        }
        return sb.toString();
    }

    private static JSONArray trim(JSONArray arr) {
        if (arr.length() <= CAP) return arr;
        JSONArray keep = new JSONArray();
        int over = arr.length() - CAP;
        for (int i = arr.length() - 1; i >= 0 && over > 0; i--) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null && o.optBoolean("done", false)) {
                arr.remove(i);
                over--;
            }
        }
        while (arr.length() > CAP) arr.remove(arr.length() - 1);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null) keep.put(o);
        }
        return keep;
    }

    private static void save(Context c, JSONArray arr) {
        try {
            sp(c).edit().putString(K, arr.toString()).apply();
        } catch (Throwable ignored) {
        }
    }

    private static String cut(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(0, n);
    }
}
