package com.nynu.nanshitong;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 从一条通知里认出「物流进度 / 取件码 / 运单号 / 地点」。
 *
 * 保持纯 Java（只依赖 java.util.*），方便直接在电脑上 javac 单测。
 * 支持六个状态：
 *   collected  揽收
 *   transit    运输中
 *   delivering 派件中
 *   ready      待取件（有取件码或明确到站待取）
 *   signed     已签收
 *   picked     已取件
 * 另外支持主动输入单号创建的 tracking（查询中）状态。
 */
final class ParcelParse {

    static final String STAGE_TRACKING = "tracking";
    static final String STAGE_COLLECTED = "collected";
    static final String STAGE_TRANSIT = "transit";
    static final String STAGE_DELIVERING = "delivering";
    static final String STAGE_READY = "ready";
    static final String STAGE_SIGNED = "signed";
    static final String STAGE_PICKED = "picked";

    private ParcelParse() {
    }

    /** 取件码解析结果（向后兼容旧调用点）。 */
    static final class Hit {
        final List<String> codes;
        final String code;
        final String cell;
        final String site;
        final String brand;

        Hit(List<String> codes, String cell, String site, String brand) {
            this.codes = Collections.unmodifiableList(codes);
            this.code = codes.get(0);
            this.cell = cell;
            this.site = site;
            this.brand = brand;
        }
    }

    /** 统一物流事件（覆盖 揽收 / 运输中 / 派件中 / 待取件 / 已签收 / 已取件）。 */
    static final class Event {
        final String stage;
        final String brand;
        final String trackNo;
        final String tailNo;
        final List<String> codes;
        final String code;
        final String cell;
        final String site;

        Event(String stage, String brand, String trackNo, String tailNo,
              List<String> codes, String cell, String site) {
            this.stage = stage;
            this.brand = (brand == null || brand.trim().isEmpty()) ? "快递" : brand.trim();
            this.trackNo = (trackNo == null) ? "" : trackNo.trim().toUpperCase(Locale.ROOT);
            this.tailNo = (tailNo == null) ? "" : tailNo.trim();
            List<String> cs = (codes == null) ? Collections.<String>emptyList() : codes;
            this.codes = Collections.unmodifiableList(cs);
            this.code = cs.isEmpty() ? "" : cs.get(0);
            this.cell = (cell == null) ? "" : cell.trim();
            this.site = (site == null) ? "" : site.trim();
        }
    }

    /** 快递公司自动识别结果（用于主动查单）。 */
    static final class Carrier {
        final String code;
        final String name;

        Carrier(String code, String name) {
            this.code = code;
            this.name = name;
        }
    }

    static boolean isValidStage(String s) {
        return STAGE_TRACKING.equals(s)
                || STAGE_COLLECTED.equals(s)
                || STAGE_TRANSIT.equals(s)
                || STAGE_DELIVERING.equals(s)
                || STAGE_READY.equals(s)
                || STAGE_SIGNED.equals(s)
                || STAGE_PICKED.equals(s);
    }

    static boolean isDoneStage(String s) {
        return STAGE_SIGNED.equals(s) || STAGE_PICKED.equals(s);
    }

    static int stageOrder(String s) {
        if (STAGE_TRACKING.equals(s)) return 0;
        if (STAGE_COLLECTED.equals(s)) return 1;
        if (STAGE_TRANSIT.equals(s)) return 2;
        if (STAGE_DELIVERING.equals(s)) return 3;
        if (STAGE_READY.equals(s)) return 4;
        if (STAGE_SIGNED.equals(s) || STAGE_PICKED.equals(s)) return 5;
        return 0;
    }

    static String stageLabel(String s) {
        if (STAGE_COLLECTED.equals(s)) return "揽收";
        if (STAGE_TRANSIT.equals(s)) return "运输中";
        if (STAGE_DELIVERING.equals(s)) return "派件中";
        if (STAGE_READY.equals(s)) return "待取件";
        if (STAGE_SIGNED.equals(s) || STAGE_PICKED.equals(s)) return "已签收";
        return "查询中";
    }

    // ---------------------------------------------------------------- 取件码规则

    private static final Pattern PING = Pattern.compile(
            "凭\\s*(?:码\\s*)?([0-9A-Za-z「」『』【】\\[\\]\\-—–·,，、;；\\s]{2,60}?)\\s*到"
                    + "([^，。；;\\n]{2,40}?)\\s*取件");

    private static final Pattern TOKEN = Pattern.compile("[0-9A-Za-z][0-9A-Za-z\\-—–·]{1,19}");
    private static final Pattern CELL = Pattern.compile("([A-Z]{1,2}\\d{1,3})\\s*$");

    private static final Pattern HEAD = Pattern.compile(
            "(?:取件码|取货码|取件号|提货码|开箱码|取件口令|凭码|提取码|取件密码|柜机码|格口码)"
                    + "[^0-9A-Za-z]{0,8}?([0-9A-Za-z][0-9A-Za-z\\-—–·]{2,19})");

    private static final Pattern SEG = Pattern.compile(
            "\\d{1,4}[-—–·.]\\d{1,4}(?:[-—–·.]\\d{1,4})?");
    private static final Pattern DATE = Pattern.compile(
            "\\d{4}[-—–·.]\\d{1,2}[-—–·.]\\d{1,2}");
    private static final Pattern DIGITS = Pattern.compile("(?<!\\d)\\d{4,8}(?!\\d)");
    private static final Pattern YEAR = Pattern.compile("1[89]\\d{2}|20\\d{2}");

    // ---------------------------------------------------------------- 运单号 / 尾号规则

    private static final Pattern TRACK_HEAD = Pattern.compile(
            "(?:运单(?:编号|号)?|快递单号|包裹单号|物流单号|单号)"
                    + "[^0-9A-Za-z]{0,6}?([A-Za-z0-9]{8,24})");

    private static final Pattern TRACK_PREFIXED = Pattern.compile(
            "(?<![0-9A-Za-z])((?:SF|YT|JT|JD[A-Z]{0,2}|STO|ZTO|YD|DPK|EMS)[0-9]{8,18})(?![0-9A-Za-z])",
            Pattern.CASE_INSENSITIVE);

    private static final Pattern TAIL_NO = Pattern.compile(
            "(?:尾号|后四位|后4位)\\s*[：:]?\\s*(\\d{4})(?!\\d)");

    private static final Pattern PHONE_11 = Pattern.compile("^1[3-9]\\d{9}$");

    // ---------------------------------------------------------------- 地点 / 品牌规则

    private static final String SITE_SUFFIX =
            "近邻宝|驿站|快递柜|丰巢|柜机|格口|自提点|自提柜|提货点|服务点|服务站|服务部|营业点|门店|超市|便利店|药房|代收点|代收|中心|站点";

    private static final Pattern ADDR = Pattern.compile(
            "地址\\s*[：:]\\s*([^，。；;\\n]{4,60})");

    private static final Pattern SITE_MARK = Pattern.compile(
            "(?:已到|已到达|已送至|已送达|已放入|已放至|已投柜|已投递|已投放|已存放|已入柜|已放|到达|抵达|已从|发往"
                    + "|请到|请前往|请至|请去|前往|送至|送往|放到|投至)"
                    + "([^，。！!？?；;\\s]{2,60}?(?:" + SITE_SUFFIX + "))");

    private static final Pattern HUB_MARK = Pattern.compile(
            "(?:到达|抵达|已发往|发往|已离开|离开|已从|从)\\s*([^，。！!？?；;]{2,24}?(?:转运中心|分拨中心|集散中心|处理中心|中转站|分拣中心|营业部|站点|网点|市|县|区))");

    private static final String[][] BRANDS = {
            {"近邻宝", "近邻宝"},
            {"菜鸟", "菜鸟"},
            {"丰巢", "丰巢"},
            {"京东", "京东"},
            {"顺丰", "顺丰"},
            {"中通", "中通"},
            {"圆通", "圆通"},
            {"申通", "申通"},
            {"韵达", "韵达"},
            {"极兔", "极兔"},
            {"德邦", "德邦"},
            {"邮政", "邮政"},
            {"EMS", "邮政"},
            {"拼多多", "拼多多"},
            {"兔喜", "兔喜"},
            {"妈妈驿站", "妈妈驿站"},
            {"百世", "百世"},
    };

    private static final Pattern SIGN = Pattern.compile("^\\s*[【\\[]([^】\\]]{2,10})[】\\]]");

    // ---------------------------------------------------------------- 五阶段状态词

    private static final Pattern PICKED = Pattern.compile(
            "已取出|已完成取件|完成取件|您已从.{0,20}取出|已领走|已成功取件|取件成功|已取件");

    private static final Pattern RECIPIENT_PICKED = Pattern.compile(
            "已取出|已完成取件|完成取件|取件完成|已取走|您已从.{0,20}取出|已领走|已成功取件|取件成功"
                    + "|您已.{0,12}(?:取件|取出|领取)|凭.{0,24}(?:已取件|取件成功)");

    private static final Pattern COURIER_PICKUP = Pattern.compile(
            "快递员|小哥|揽收员|取件员|揽收|揽件|上门取件|已收取|正在发往|等待发出"
                    + "|等待揽收|待揽收|已寄出|商家已发货|已发货|已收件|收件完成|已打包|打包完成");

    private static final Pattern PICKED_CODE = Pattern.compile(
            "凭\\s*(?:码\\s*)?[「『【\\[]?([0-9A-Za-z][0-9A-Za-z\\-—–·]{2,19})[」』】\\]]?");

    private static final Pattern HUB_WORD = Pattern.compile("转运中心|分拨中心|集散中心|分拣中心|中转站");

    private static final Pattern SIGNED = Pattern.compile(
            "已签收|签收成功|已完成签收|完成签收|本人签收|他人签收|家人签收|前台签收|门卫签收|已代签|已妥投|妥投成功");

    private static final Pattern SURROGATE_SIGN = Pattern.compile("代签|代收");

    private static final Pattern DELIVERING = Pattern.compile(
            "派送中|派件中|正在派送|正在为您派送|正在派件|派送员|快递员.{0,12}派送|即将派送|准备派送|开始派送|预计.{0,12}送达");

    private static final Pattern TRANSIT = Pattern.compile(
            "运输中|正在运输|已发出|已离开|已发往|发往|已出库|转运中心|分拨中心|集散中心|分拣中心|中转站|中转|干线运输|正在发往|到达.{0,14}(?:转运|分拨|集散|分拣|中转)");

    private static final Pattern COLLECTED = Pattern.compile(
            "已揽收|已揽件|揽收成功|已收寄|已交寄|快递员已揽收|已发货|商家已发货|揽收完成");

    private static final Pattern PROGRESS = Pattern.compile(
            "揽收|已收寄|已发货|待发货|已出库|运输中|运输|途中|中转|分拨|转运中心|集散"
                    + "|派送中|派件中|正在派送|派送员|即将派送|准备派送"
                    + "|预计送达|预计\\s*\\d|已签收|已代签|已取出|已取件|已完成取件"
                    + "|拒收|已退回|退回中");

    private static final Pattern ARRIVE = Pattern.compile(
            "已到站|已到达|已到|已送达|已放入|已放至|已投柜|已投递|已入柜|已存放"
                    + "|到达|抵达|到站|请凭|请及时取件|请尽快取件|请于.{0,12}前取件"
                    + "|可以取件|可取件|待取件|请到|请前往|请至");

    private static final Pattern LOGISTICS_KW = Pattern.compile(
            "快递|快件|包裹|运单|单号|物流|驿站|近邻宝|丰巢|兔喜|妈妈驿站"
                    + "|顺丰|中通|圆通|申通|韵达|极兔|京东|德邦|邮政|EMS|百世|菜鸟"
                    + "|取件|取货|提货|派送|派件|揽收|揽件|收寄|签收|妥投|转运中心|分拨中心|集散中心|分拣中心|快递柜|自提");

    private static final Pattern OTP_KW = Pattern.compile("验证码|动态码|校验码|登录码|安全码|支付密码");

    // ---------------------------------------------------------------- 对外入口

    /**
     * 完整物流事件解析（支持 揽收 / 运输中 / 派件中 / 待取件 / 已签收 / 已取件）。
     * 返回 null 表示与快递物流无关（私聊、验证码、广告等直接丢弃）。
     */
    static Event parseEvent(String text) {
        if (text == null) return null;
        String t = normalize(text);
        if (t.length() < 6) return null;
        if (!isLogisticsText(t)) return null;

        String brand = brandOf(t);
        String trackNo = trackNoOf(t);
        String tailNo = tailNoOf(t, trackNo);

        // ① 收件人已取件（统一为「已签收」；注意区分「快递员已取件/揽件」！）
        boolean isCourierPickup = COURIER_PICKUP.matcher(t).find()
                && !RECIPIENT_PICKED.matcher(t).find();
        if (PICKED.matcher(t).find() && !isCourierPickup
                && !t.contains("待取件") && !t.contains("请及时取件")) {
            Hit h = parsePickupRaw(t, true);
            String site = (h != null && h.site != null) ? h.site : siteOf(t);
            List<String> codes = (h != null && h.codes != null) ? h.codes : Collections.<String>emptyList();
            if (codes.isEmpty()) {
                Matcher pm = PICKED_CODE.matcher(t);
                if (pm.find()) {
                    String pc = tidy(pm.group(1));
                    if (plausible(pc)) codes = Collections.singletonList(pc);
                }
            }
            String cell = (h != null && h.cell != null) ? h.cell : "";
            return new Event(STAGE_SIGNED, brand, trackNo, tailNo, codes, cell, site);
        }

        // ② 已签收（注意：如果同时明确给了取件码 / 「请凭…取件」，归为「待取件」，避免代签误判为完结）
        if (SIGNED.matcher(t).find()) {
            Hit maybePickup = parsePickupRaw(t, true);
            boolean hasPickupInstruction = t.contains("凭") || t.contains("取件码")
                    || t.contains("取货码") || t.contains("开箱码") || t.contains("请及时取件");
            if (SURROGATE_SIGN.matcher(t).find() && maybePickup != null && hasPickupInstruction) {
                return new Event(STAGE_READY, brand, trackNo, tailNo,
                        maybePickup.codes, maybePickup.cell, maybePickup.site);
            }
            String site = (maybePickup != null && maybePickup.site != null) ? maybePickup.site : siteOf(t);
            return new Event(STAGE_SIGNED, brand, trackNo, tailNo,
                    Collections.<String>emptyList(), "", site);
        }

        // ③ 待取件（有取件码）
        if (!PROGRESS.matcher(t).find()) {
            Hit h = parsePickupRaw(t, false);
            if (h != null) {
                return new Event(STAGE_READY, brand, trackNo, tailNo, h.codes, h.cell, h.site);
            }
        }

        // ④ 派件中
        if (DELIVERING.matcher(t).find()) {
            return new Event(STAGE_DELIVERING, brand, trackNo, tailNo,
                    Collections.<String>emptyList(), "", siteOrHubOf(t));
        }

        // ⑤ 揽收（先于「发往」判断，避免「已揽收，正在发往郑州」被误归为运输中；若已明确到转运/分拨中心则归为运输中）
        if ((COLLECTED.matcher(t).find() || isCourierPickup) && !HUB_WORD.matcher(t).find()
                && !t.contains("已到达") && !t.contains("已离开")) {
            return new Event(STAGE_COLLECTED, brand, trackNo, tailNo,
                    Collections.<String>emptyList(), "", siteOrHubOf(t));
        }

        // ⑥ 运输中
        if (TRANSIT.matcher(t).find()) {
            return new Event(STAGE_TRANSIT, brand, trackNo, tailNo,
                    Collections.<String>emptyList(), "", siteOrHubOf(t));
        }

        // ⑦ 无码到件提醒
        if (isParcelNotice(t)) {
            return new Event(STAGE_READY, brand, trackNo, tailNo,
                    Collections.<String>emptyList(), "", siteOf(t));
        }

        return null;
    }

    /** 兼容旧接口：只解析带取件码的待取通知。 */
    static Hit parse(String text) {
        if (text == null) return null;
        String t = normalize(text);
        if (t.length() < 6) return null;
        if (!looksLikeParcel(t)) return null;
        if (PROGRESS.matcher(t).find()) return null;
        return parsePickupRaw(t, false);
    }

    static boolean isParcelNotice(String text) {
        if (text == null) return false;
        String t = normalize(text);
        if (t.length() < 6) return false;
        if (!looksLikeParcel(t)) return false;
        if (PROGRESS.matcher(t).find()) return false;
        return ARRIVE.matcher(t).find();
    }

    static boolean progressNotice(String text) {
        if (text == null) return false;
        return PROGRESS.matcher(normalize(text)).find();
    }

    static String brandOfText(String text) {
        if (text == null) return "快递";
        return brandOf(normalize(text));
    }

    static String siteOfText(String text) {
        if (text == null) return null;
        return siteOf(normalize(text));
    }

    static String pendingKey(String brand, String site) {
        String b = brand == null || brand.trim().isEmpty() ? "快递" : brand.trim();
        String s = site == null ? "" : site.trim();
        return b + "|" + s;
    }

    /** 根据单号前缀自动识别快递公司（用于主动查询与快递100 H5 跳转）。 */
    static Carrier detectCarrier(String rawNo) {
        String no = cleanTrackNo(rawNo);
        if (no.isEmpty()) return new Carrier("auto", "快递");
        if (no.startsWith("SF")) return new Carrier("shunfeng", "顺丰");
        if (no.startsWith("JD")) return new Carrier("jd", "京东");
        if (no.startsWith("YT")) return new Carrier("yuantong", "圆通");
        if (no.startsWith("JT")) return new Carrier("jtexpress", "极兔");
        if (no.startsWith("STO")) return new Carrier("shentong", "申通");
        if (no.startsWith("ZTO")) return new Carrier("zhongtong", "中通");
        if (no.startsWith("YD")) return new Carrier("yunda", "韵达");
        if (no.startsWith("DPK") || no.startsWith("DP")) return new Carrier("debangkuaidi", "德邦");
        if (no.startsWith("BSHT") || no.startsWith("HTKY")) return new Carrier("huitongkuaidi", "百世");
        if (no.matches("^E[A-Z]\\d{9}[A-Z]{2}$")) return new Carrier("ems", "邮政EMS");
        if (no.matches("^(73|75|78)\\d{12}$")) return new Carrier("zhongtong", "中通");
        if (no.matches("^77\\d{13}$")) return new Carrier("shentong", "申通");
        if (no.matches("^(43|46)\\d{13}$")) return new Carrier("yunda", "韵达");
        if (no.matches("^(10|11)\\d{11}$")) return new Carrier("ems", "邮政");
        return new Carrier("auto", "快递");
    }

    static String cleanTrackNo(String raw) {
        if (raw == null) return "";
        String s = raw.trim().toUpperCase(Locale.ROOT).replaceAll("[\\s\\-]", "");
        if (!s.matches("^[A-Z0-9]{6,30}$")) return "";
        int digits = 0;
        for (int i = 0; i < s.length(); i++) {
            if (Character.isDigit(s.charAt(i))) digits++;
        }
        if (digits < 5) return "";
        if (PHONE_11.matcher(s).matches()) return "";
        return s;
    }

    // ---------------------------------------------------------------- 内部实现

    private static String normalize(String text) {
        return text.replace('\u00a0', ' ').trim();
    }

    static boolean isLogisticsText(String t) {
        if (OTP_KW.matcher(t).find()
                && !t.contains("取件") && !t.contains("快递") && !t.contains("包裹")
                && !t.contains("运单") && !t.contains("驿站")) {
            return false;
        }
        return LOGISTICS_KW.matcher(t).find();
    }

    private static final Pattern TRANSIT_HUB_TAIL = Pattern.compile(
            "(?:已到达|到达|抵达|已抵达).{0,24}(?:转运|分拨|集散|分拣|中转|营业部|营业点|网点|分部|处理中心|站点|市|县|区)");

    private static final Pattern TRANSIT_EXTRA = Pattern.compile(
            "装车|卸车|扫描|快件离开|离开.*?(?:中心|网点|营业部|营业点|站点)|在途|运输");

    private static final Pattern COLLECTED_EXTRA = Pattern.compile(
            "已收件|收件完成|已收取|揽件|揽收|已取件|已打包|打包完成|等待揽收|待揽收|已寄出|已打单");

    private static final Pattern STATION_WORD = Pattern.compile(
            "驿站|近邻宝|丰巢|快递柜|自提点|自提柜|代收点|代收|菜鸟|兔喜|妈妈驿站|暂存");

    /** 给远程轨迹节点（已确认属于快递）分类阶段，仅在文本无明确阶段词时才用 apiState 兜底。 */
    static String classifyRemoteStage(String rawText, String apiState) {
        String t = (rawText == null) ? "" : normalize(rawText);
        if (!t.isEmpty()) {
            boolean isCourierPickup = COURIER_PICKUP.matcher(t).find()
                    && !RECIPIENT_PICKED.matcher(t).find();
            if (RECIPIENT_PICKED.matcher(t).find()
                    && !t.contains("待取件") && !t.contains("请及时取件")) {
                return STAGE_SIGNED;
            }
            if (PICKED.matcher(t).find() && !isCourierPickup
                    && STATION_WORD.matcher(t).find()
                    && !t.contains("待取件") && !t.contains("请及时取件")) {
                return STAGE_SIGNED;
            }
            if (SIGNED.matcher(t).find()) {
                boolean hasCode = parsePickupRaw(t, true) != null
                        && (t.contains("凭") || t.contains("取件码") || t.contains("取货码") || t.contains("开箱码"));
                boolean stationPending = t.contains("待取件") || t.contains("请及时取件") || t.contains("暂存")
                        || (SURROGATE_SIGN.matcher(t).find() && (hasCode || STATION_WORD.matcher(t).find()));
                if (stationPending) return STAGE_READY;
                return STAGE_SIGNED;
            }
            if (!PROGRESS.matcher(t).find() && parsePickupRaw(t, false) != null) {
                return STAGE_READY;
            }
            if (DELIVERING.matcher(t).find()) return STAGE_DELIVERING;
            if ((ARRIVE.matcher(t).find() || STATION_WORD.matcher(t).find())
                    && (t.contains("取件") || t.contains("取货") || t.contains("待取") || t.contains("暂存")
                    || (ARRIVE.matcher(t).find() && (t.contains("驿站") || t.contains("近邻宝") || t.contains("丰巢") || t.contains("快递柜"))))) {
                return STAGE_READY;
            }
            if ((COLLECTED.matcher(t).find() || COLLECTED_EXTRA.matcher(t).find() || isCourierPickup)
                    && !HUB_WORD.matcher(t).find()
                    && !t.contains("已到达") && !t.contains("已离开")) {
                return STAGE_COLLECTED;
            }
            if (TRANSIT.matcher(t).find() || TRANSIT_HUB_TAIL.matcher(t).find() || TRANSIT_EXTRA.matcher(t).find()) {
                return STAGE_TRANSIT;
            }
        }
        if ("3".equals(apiState)) return STAGE_SIGNED;
        if ("5".equals(apiState)) return STAGE_DELIVERING;
        if ("1".equals(apiState)) return STAGE_COLLECTED;
        return STAGE_TRANSIT;
    }

    /** 从远程节点文本里尽量提取取件码/格口/站点。 */
    static Hit parsePickupFromRemote(String rawText) {
        if (rawText == null) return null;
        String t = normalize(rawText);
        if (PROGRESS.matcher(t).find() && !t.contains("取件码") && !t.contains("凭")) return null;
        return parsePickupRaw(t, false);
    }

    private static Hit parsePickupRaw(String t, boolean allowLoose) {
        if (!allowLoose && !looksLikeParcel(t)) return null;
        String brand = brandOf(t);
        List<String> codes = null;
        String cell = null;
        String site = null;

        // ① 「凭…到…取件」
        Matcher m = PING.matcher(t);
        if (m.find()) {
            List<String> cs = scanCodes(m.group(1));
            if (!cs.isEmpty()) {
                codes = cs;
                String loc = m.group(2).trim();
                Matcher cm = CELL.matcher(loc);
                if (cm.find()) {
                    cell = cm.group(1);
                    site = loc.substring(0, cm.start()).trim();
                } else {
                    site = loc;
                }
                if (site != null && site.isEmpty()) site = null;
            }
        }

        // ② 带前缀词
        if (codes == null) {
            m = HEAD.matcher(t);
            while (m.find()) {
                String c = tidy(m.group(1));
                if (plausible(c)) {
                    codes = Collections.singletonList(c);
                    break;
                }
            }
        }

        // ③ 分段数字
        if (codes == null && !allowLoose) {
            m = SEG.matcher(t);
            while (m.find()) {
                String v = m.group();
                if (DATE.matcher(v).matches()) continue;
                if (v.replaceAll("[^0-9]", "").length() < 4) continue;
                if (isAmount(t, m.start(), m.end())) continue;
                codes = Collections.singletonList(tidy(v));
                break;
            }
        }

        // ④ 纯数字兜底
        if (codes == null && !allowLoose) {
            List<String> cand = new ArrayList<>();
            m = DIGITS.matcher(t);
            while (m.find()) {
                String v = m.group();
                if (YEAR.matcher(v).matches()) continue;
                if (isAmount(t, m.start(), m.end())) continue;
                if (isTailContext(t, m.start())) continue;
                cand.add(v);
            }
            if (!cand.isEmpty()) {
                int max = 0;
                for (String v : cand) max = Math.max(max, v.length());
                String best = null;
                int n = 0;
                for (String v : cand) {
                    if (v.length() == max) {
                        n++;
                        best = v;
                    }
                }
                if (n == 1) codes = Collections.singletonList(best);
            }
        }

        if (codes == null) return null;
        String code = codes.get(0);
        if (site == null) site = siteOf(t);
        if (cell == null) cell = cellOf(t, code);
        return new Hit(codes, cell, site, brand);
    }

    private static boolean isTailContext(String t, int start) {
        int from = Math.max(0, start - 6);
        String before = t.substring(from, start);
        return before.contains("尾号") || before.contains("后四位") || before.contains("后4位");
    }

    private static String trackNoOf(String t) {
        Matcher h = TRACK_HEAD.matcher(t);
        while (h.find()) {
            String c = cleanTrackNo(h.group(1));
            if (!c.isEmpty()) return c;
        }
        Matcher p = TRACK_PREFIXED.matcher(t);
        while (p.find()) {
            String c = cleanTrackNo(p.group(1));
            if (!c.isEmpty()) return c;
        }
        return "";
    }

    private static String tailNoOf(String t, String trackNo) {
        Matcher m = TAIL_NO.matcher(t);
        if (m.find()) return m.group(1);
        if (trackNo != null && trackNo.length() >= 4) {
            return trackNo.substring(trackNo.length() - 4);
        }
        return "";
    }

    private static boolean looksLikeParcel(String t) {
        if (t.contains("取件") || t.contains("取货") || t.contains("提货")
                || t.contains("领取") || t.contains("到站") || t.contains("到柜")
                || t.contains("入柜") || t.contains("代收") || t.contains("驿站")) {
            return true;
        }
        return t.contains("取件码") || t.contains("格口码") || t.contains("开箱码");
    }

    private static List<String> scanCodes(String seg) {
        List<String> out = new ArrayList<>();
        Matcher m = TOKEN.matcher(seg);
        while (m.find()) {
            String v = tidy(m.group());
            if (!plausible(v)) continue;
            if (v.replaceAll("[^0-9]", "").length() < 3) continue;
            if (!out.contains(v)) out.add(v);
        }
        return out;
    }

    private static String brandOf(String t) {
        Matcher s = SIGN.matcher(t);
        if (s.find()) {
            String sig = s.group(1);
            for (String[] b : BRANDS) {
                if (sig.contains(b[0])) return b[1];
            }
        }
        for (String[] b : BRANDS) {
            if (t.contains(b[0])) return b[1];
        }
        return "快递";
    }

    private static String siteOrHubOf(String t) {
        String s = siteOf(t);
        if (s != null && !s.isEmpty()) return s;
        Matcher h = HUB_MARK.matcher(t);
        if (h.find()) {
            String v = h.group(1).trim().replaceAll("^[：:\\s]+", "");
            if (v.length() >= 2) return v;
        }
        return null;
    }

    private static String siteOf(String t) {
        Matcher a = ADDR.matcher(t);
        if (a.find()) {
            String v = a.group(1).trim();
            int cut = -1;
            int p1 = v.indexOf('(');
            int p2 = v.indexOf('（');
            if (p1 >= 0) cut = p1;
            if (p2 >= 0) cut = (cut < 0) ? p2 : Math.min(cut, p2);
            if (cut >= 4) v = v.substring(0, cut).trim();
            if (v.length() >= 4) return v;
        }
        Matcher m = SITE_MARK.matcher(t);
        if (m.find()) {
            String v = m.group(1).trim().replaceAll("^[：:\\s]+", "");
            if (v.length() >= 2) return v;
        }
        return null;
    }

    private static String cellOf(String t, String code) {
        Matcher m = Pattern.compile("([A-Z]{1,2}\\d{1,3})(?![0-9A-Za-z])").matcher(t);
        while (m.find()) {
            String v = m.group(1);
            if (!v.equals(code)) return v;
        }
        return null;
    }

    private static boolean isAmount(String t, int from, int to) {
        int i = to;
        while (i < t.length() && t.charAt(i) == ' ') i++;
        if (i < t.length() && "元块圆".indexOf(t.charAt(i)) >= 0) return true;
        if (from > 0) {
            char b = t.charAt(from - 1);
            return b == '¥' || b == '￥';
        }
        return false;
    }

    private static boolean plausible(String c) {
        if (c == null) return false;
        for (int i = 0; i < c.length(); i++) {
            if (Character.isDigit(c.charAt(i))) return true;
        }
        return false;
    }

    private static String tidy(String raw) {
        String v = raw == null ? "" : raw.trim();
        v = trimChars(v, "【】[]（）()「」\"'‘’");
        int end = v.length();
        while (end > 0 && "。.，,！!？?；;、：:".indexOf(v.charAt(end - 1)) >= 0) end--;
        v = v.substring(0, end);
        return v.replace('·', '-').replace('—', '-').replace('–', '-').trim();
    }

    private static String trimChars(String v, String chars) {
        int s = 0, e = v.length();
        while (s < e && chars.indexOf(v.charAt(s)) >= 0) s++;
        while (e > s && chars.indexOf(v.charAt(e - 1)) >= 0) e--;
        return v.substring(s, e);
    }
}
