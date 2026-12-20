/* 南师通 · 南阳师范学院（NYNU）数据适配层
   ------------------------------------------------------------------
   基于开源项目「航院通」（MIT License, Copyright (c) 2026 Hobson）改造。
   当前维护开发者：niaoxin（https://github.com/niaoxin/nynu-app）
   已根据南阳师范学院青果教务（KINGOSOFT，G_SCHOOL_CODE=10481，charset=GBK）
   实测页面结构完成个人课表解析与查询链路适配。

   职责边界：
   1. 保留原项目跨校通用能力（继续交给 native.js）：
      - 超星学习通（/api/cx/*）
      - 中国大学 MOOC（/api/mooc/*）
      - 慧生活798（/api/water/*）
   2. 接管并适配南阳师范学院专属能力：
      - 统一身份认证：https://authserver.nynu.edu.cn/authserver/login
      - 青果教务系统：http://nysyjw.nynu.edu.cn/nysfjw
      - 个人课表（已实测）：student/xkjg.wdkb.jsp?menucode=S20301
                           → student/wsxk.xskcb10319.jsp?params=<BASE64>
      - 校内通知公告（仅允许 *.nynu.edu.cn）
   3. 显式下线/替换郑航专属能力（绝不向 zua.edu.cn 或 hobson.cc 发请求）：
      - 财务处电费接口（/api/cw/*）→ 提示使用南阳师范学院电费微信小程序
      - 智慧门户 / 学工 / 场馆接口（/api/portal/*, /api/school/*）→ 提示尚未适配
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  var CONFIG_KEY = 'nst.config.v1';
  var META_KEY = 'nst.jwmeta.v1';

  var DEFAULT_CONFIG = {
    // 南阳师范学院青果教务系统基址（已由用户实测确认，charset=GBK）
    jwBase: 'http://nysyjw.nynu.edu.cn/nysfjw',
    jwHome: 'http://nysyjw.nynu.edu.cn/nysfjw/frame/homes.action',
    jwTimetableMenu: 'http://nysyjw.nynu.edu.cn/nysfjw/student/xkjg.wdkb.jsp?menucode=S20301',
    jwTimetableGrid: 'http://nysyjw.nynu.edu.cn/nysfjw/student/wsxk.xskcb10319.jsp',
    jwTimetableList: 'http://nysyjw.nynu.edu.cn/nysfjw/wsxk/xkjg.ckdgxsxdkchj_data10319.jsp',
    jwGradesPage: 'http://nysyjw.nynu.edu.cn/nysfjw/student/xscj.chjfb.jsp',
    jwCasLogin: 'https://authserver.nynu.edu.cn/authserver/login?service=http%3A%2F%2Fnysyjw.nynu.edu.cn%2Fnysfjw%2Fcaslogin%3Floflag%3D12',
    authBase: 'https://authserver.nynu.edu.cn/authserver',
    // 南阳师范学院校外 WrdVPN（默认开启，校内外均可统一访问；用户也可在账号管理中手动切回校内直连）
    webvpnBase: 'https://vpn.nynu.edu.cn',
    useWebvpn: true
  };

  var NYNU_NOTICE_SOURCES = [
    ['学校官网', 'https://www.nynu.edu.cn/', '学校'],
    ['教务处', 'https://www2.nynu.edu.cn/xzbm/jwch/', '教务处']
  ];
  var NYNU_NOTICE_HOSTS = ['nynu.edu.cn'];

  var NYNU_APPS = {
    cpdaily: 'com.wisedu.cpdaily',          // 今日校园
    ding: 'com.alibaba.android.rimet',      // 钉钉（通用版）
    dingWork: 'com.alibaba.work.android',   // 钉钉专属版
    ilife: 'com.cloudora.android',          // 慧生活798
    waterWidget: 'com.water.widget',        // WaterWidget
    ujing: 'com.midea.vm.washer',           // U净洗衣（南阳师范学院宿舍洗衣机）
    wechat: 'com.tencent.mm'                // 微信（宿舍电费查询/充值小程序）
  };

  // ------------------------------------------------------------------ 配置与元数据

  // 已用用户实测链接反解校验：authserver.nynu.edu.cn 与 nysyjw.nynu.edu.cn 均为标准 WrdVPN AES-128-CFB（wrdvpnisthebest!）
  var DEFAULT_WEBVPN_LOGIN = 'https://vpn.nynu.edu.cn/login?cas_login=true';
  var DEFAULT_WEBVPN_JW_BASE = 'https://vpn.nynu.edu.cn/http/77726476706e69737468656265737421feee52852d27265e67069ce29d51367b58d2/nysfjw';

  function loadConfig() {
    var out = {};
    var k;
    for (k in DEFAULT_CONFIG) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, k)) {
        out[k] = DEFAULT_CONFIG[k];
      }
    }
    try {
      var raw = localStorage.getItem(CONFIG_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          if (typeof saved.webvpnBase === 'string') {
            var wb = saved.webvpnBase.trim().replace(/\/+$/, '');
            // 自动迁移 0.1.23 的旧占位地址 webvpn.nynu.edu.cn -> 实测地址 vpn.nynu.edu.cn
            if (/^https?:\/\/webvpn\.nynu\.edu\.cn$/i.test(wb)) {
              wb = DEFAULT_CONFIG.webvpnBase;
            }
            out.webvpnBase = wb || DEFAULT_CONFIG.webvpnBase;
          }
          if (typeof saved.useWebvpn === 'boolean') {
            // 仅当用户曾手动切换过开关（vpnPrefSet=true）时保留 false；否则默认开启 WebVPN
            if (saved.useWebvpn || saved.vpnPrefSet === true) {
              out.useWebvpn = saved.useWebvpn;
            }
          }
          if (typeof saved.jwBase === 'string' && /^https?:\/\/[^/]*nynu\.edu\.cn/i.test(saved.jwBase)) {
            out.jwBase = saved.jwBase.trim().replace(/\/+$/, '');
          }
        }
      }
    } catch (e) { /* 退回默认配置 */ }
    return out;
  }

  function hostOf(url) {
    try {
      var m = String(url || '').match(/^https?:\/\/([^/:?#]+)/i);
      return m ? m[1].toLowerCase() : '';
    } catch (e) { return ''; }
  }

  function originOf(url) {
    try {
      var m = String(url || '').match(/^(https?:\/\/[^/:?#]+(?::\d+)?)/i);
      return m ? (m[1] + '/') : '';
    } catch (e) { return ''; }
  }

  function isValidJwBase(url) {
    var u = String(url || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/[^/?#]+\/.*\/nysfjw$/i.test(u) || /^https?:\/\/[^/?#]+\/nysfjw$/i.test(u);
  }

  function syncNativeWebvpnHost(webvpnUrl) {
    if (window.Android && typeof window.Android.setWebvpnHost === 'function') {
      try { window.Android.setWebvpnHost(String(webvpnUrl || '')); } catch (e) { /* ignore */ }
    }
  }

  function saveConfig(patch) {
    var prev = loadConfig();
    var cur = loadConfig();
    if (patch && typeof patch === 'object') {
      if (typeof patch.webvpnBase === 'string') {
        var u = patch.webvpnBase.trim().replace(/\/+$/, '');
        if (u && !/^https?:\/\/[a-zA-Z0-9.-]+/i.test(u)) {
          return { ok: false, error: 'WebVPN 地址需以 http:// 或 https:// 开头' };
        }
        cur.webvpnBase = u || DEFAULT_CONFIG.webvpnBase;
      }
      if (typeof patch.useWebvpn === 'boolean') {
        cur.useWebvpn = patch.useWebvpn;
      }
    }
    try {
      var prevRaw = localStorage.getItem(CONFIG_KEY);
      var prevObj = prevRaw ? JSON.parse(prevRaw) : {};
      var prefSet = (patch && typeof patch.vpnPrefSet === 'boolean')
        ? patch.vpnPrefSet
        : !!(prevObj && prevObj.vpnPrefSet);
      localStorage.setItem(CONFIG_KEY, JSON.stringify({
        jwBase: cur.jwBase,
        webvpnBase: cur.webvpnBase,
        useWebvpn: cur.useWebvpn,
        vpnPrefSet: prefSet
      }));
      // 切换 WebVPN 主机或显式清缓存时，清掉旧代理前缀，避免请求发往旧主机
      if ((hostOf(prev.webvpnBase) !== hostOf(cur.webvpnBase)) || (patch && patch.clearWebvpnCache)) {
        var m = loadMeta();
        if (m && m.webvpnJwBase) {
          delete m.webvpnJwBase;
          saveMeta(m);
        }
      }
      syncNativeWebvpnHost(cur.useWebvpn ? cur.webvpnBase : '');
    } catch (e) {
      return { ok: false, error: '配置保存失败：' + ((e && e.message) || e) };
    }
    return { ok: true, config: cur };
  }

  function loadMeta() {
    try {
      var raw = localStorage.getItem(META_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  function saveMeta(obj) {
    try { localStorage.setItem(META_KEY, JSON.stringify(obj || {})); }
    catch (e) { /* ignore */ }
  }

  function isAllowedHost(url, allowList) {
    try {
      var m = String(url || '').match(/^https?:\/\/([^/:?#]+)/i);
      if (!m) return false;
      var host = m[1].toLowerCase();
      for (var i = 0; i < allowList.length; i++) {
        var d = allowList[i];
        if (host === d || host.slice(-(d.length + 1)) === '.' + d) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function activeJwLogin(cfg) {
    cfg = cfg || loadConfig();
    if (cfg.useWebvpn && cfg.webvpnBase) {
      if (/^https?:\/\/vpn\.nynu\.edu\.cn$/i.test(cfg.webvpnBase)) {
        return DEFAULT_WEBVPN_LOGIN;
      }
      return cfg.webvpnBase;
    }
    return cfg.jwCasLogin;
  }

  function activeJwEndpoints(cfg, meta) {
    cfg = cfg || loadConfig();
    meta = meta || loadMeta();
    if (cfg.useWebvpn) {
      var vpnBase = String(meta.webvpnJwBase || '').trim().replace(/\/+$/, '');
      if (!vpnBase && /^https?:\/\/vpn\.nynu\.edu\.cn$/i.test(cfg.webvpnBase)) {
        vpnBase = DEFAULT_WEBVPN_JW_BASE;
      }
      if (!vpnBase || !isValidJwBase(vpnBase)) {
        return { viaWebvpn: true, ready: false, jwBase: '', jwHome: '', jwTimetableMenu: '', jwTimetableGrid: '' };
      }
      return {
        viaWebvpn: true,
        ready: true,
        jwBase: vpnBase,
        jwHome: vpnBase + '/frame/homes.action',
        jwTimetableMenu: vpnBase + '/student/xkjg.wdkb.jsp?menucode=S20301',
        jwTimetableGrid: vpnBase + '/student/wsxk.xskcb10319.jsp'
      };
    }
    return {
      viaWebvpn: false,
      ready: true,
      jwBase: cfg.jwBase,
      jwHome: cfg.jwHome,
      jwTimetableMenu: cfg.jwTimetableMenu,
      jwTimetableGrid: cfg.jwTimetableGrid
    };
  }

  function webvpnStatus() {
    var cfg = loadConfig();
    var meta = loadMeta();
    var vpnBase = String(meta.webvpnJwBase || '');
    return {
      useWebvpn: !!cfg.useWebvpn,
      webvpnBase: cfg.webvpnBase || DEFAULT_CONFIG.webvpnBase,
      host: hostOf(cfg.webvpnBase || DEFAULT_CONFIG.webvpnBase),
      ready: !!(cfg.useWebvpn && vpnBase && isValidJwBase(vpnBase)),
      cachedJwBase: vpnBase
    };
  }

  // ------------------------------------------------------------------ 原生桥工具

  function b64Encode(str) {
    if (typeof btoa === 'function') return btoa(unescape(encodeURIComponent(str)));
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
    throw new Error('缺少 Base64 编码器');
  }

  function hasAndroidBridge() {
    return typeof window !== 'undefined' && window.Android && typeof window.Android.req === 'function';
  }

  function loadCredObj() {
    if (!window.Android || typeof window.Android.loadCred !== 'function') return null;
    try {
      var raw = String(window.Android.loadCred() || '');
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && obj.u) ? obj : null;
    } catch (e) { return null; }
  }

  function getCredState() {
    if (!window.Android || typeof window.Android.credState !== 'function') return '';
    try { return String(window.Android.credState() || ''); }
    catch (e) { return ''; }
  }

  function httpReq(method, url, body, referer) {
    if (window.NativeApi && typeof window.NativeApi.httpRaw === 'function') {
      // pfHttp 第 4 个参数是 headers 对象（不是 referer 字符串）！
      // 传字符串会被 JSON.stringify 成纯字符串，导致 applyHeaders 静默丢弃 Referer，
      // 青果 wsxk.xskcb10319.jsp 校验不到 Referer 会拒绝返回课表表格。
      var headers = referer ? { Referer: referer } : null;
      return window.NativeApi.httpRaw(method, url, body || '', headers);
    }
    return Promise.reject(new Error('当前环境不支持原生 HTTP 请求'));
  }

  function openWebLogin(url) {
    var target = url || activeJwLogin();
    // 必须调 openWebLogin（带 EXTRA_GOAL=GOAL_EAMS 和 startActivityForResult），
    // 这样 WebActivity 登录进教务后才会自动关闭并回调 window.__eamsWeb(1) 触发同步！
    if (window.Android && typeof window.Android.openWebLogin === 'function') {
      try {
        var err = String(window.Android.openWebLogin(target, '南阳师范学院教务登录') || '');
        if (err) return { ok: false, error: '无法打开内置登录页：' + err };
        return { ok: true, url: target };
      } catch (e) {
        return { ok: false, error: '无法打开内置登录页：' + ((e && e.message) || e) };
      }
    }
    if (window.Android && typeof window.Android.openWeb === 'function') {
      try {
        var err2 = String(window.Android.openWeb(target, '南阳师范学院教务登录') || '');
        if (err2) return { ok: false, error: '无法打开内置登录页：' + err2 };
        return { ok: true, url: target };
      } catch (e2) {
        return { ok: false, error: '无法打开内置登录页：' + ((e2 && e2.message) || e2) };
      }
    }
    return { ok: false, error: '请在南师通安卓端中打开内置登录页', url: target };
  }

  function notAdapted(what, detail) {
    return {
      ok: false,
      kind: 'need_capture',
      error: what + '尚未完成南阳师范学院（青果教务）接口适配。' + (detail ? ' ' + detail : '')
    };
  }

  // ------------------------------------------------------------------ HTML 工具

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); })
      .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
      .replace(/&nbsp;/gi, ' ')
      .replace(/&ensp;/gi, ' ')
      .replace(/&emsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }

  function stripTags(s) {
    return decodeEntities(String(s || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  }

  // ------------------------------------------------------------------ 青果（KINGOSOFT）解析器

  /** 解析青果周次表达式，如 "1-18", "1-18 单", "1-18 双", "1-11,13-18", "13"。 */
  function parseWeeks(spec) {
    var text = String(spec || '').trim();
    var parity = 0; // 0=全部 1=单周 2=双周
    if (/单/.test(text)) parity = 1;
    else if (/双/.test(text)) parity = 2;

    var weeks = [];
    var seen = {};
    var parts = text.replace(/[周单双\s]/g, '').split(/[,，、]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p) continue;
      var rm = /^(\d+)-(\d+)$/.exec(p);
      if (rm) {
        var a = parseInt(rm[1], 10);
        var b = parseInt(rm[2], 10);
        if (a > b) { var tmp = a; a = b; b = tmp; }
        for (var w = a; w <= b; w++) {
          if (parity === 1 && w % 2 === 0) continue;
          if (parity === 2 && w % 2 === 1) continue;
          if (w >= 1 && !seen[w]) { seen[w] = 1; weeks.push(w); }
        }
      } else if (/^\d+$/.test(p)) {
        var one = parseInt(p, 10);
        if (one >= 1 && !seen[one]) { seen[one] = 1; weeks.push(one); }
      }
    }
    weeks.sort(function (x, y) { return x - y; });
    return weeks;
  }

  /** 解析节次范围，如 "1-2", "7-8", "9-10"，返回 0-indexed 节次数组。 */
  function parsePeriods(spec) {
    var text = String(spec || '').replace(/[节\s]/g, '');
    var out = [];
    var seen = {};
    var parts = text.split(/[,，、]+/);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var rm = /^(\d+)-(\d+)$/.exec(p);
      if (rm) {
        var a = parseInt(rm[1], 10);
        var b = parseInt(rm[2], 10);
        if (a > b) { var tmp = a; a = b; b = tmp; }
        for (var k = a; k <= b; k++) {
          var idx = k - 1;
          if (idx >= 0 && !seen[idx]) { seen[idx] = 1; out.push(idx); }
        }
      } else if (/^\d+$/.test(p)) {
        var idx1 = parseInt(p, 10) - 1;
        if (idx1 >= 0 && !seen[idx1]) { seen[idx1] = 1; out.push(idx1); }
      }
    }
    out.sort(function (x, y) { return x - y; });
    return out;
  }

  /** 从 wsxk.xskcb10319.jsp HTML 提取隐藏参数（xn / xq_m / 内部 xh）及个人信息。 */
  function parseHiddenParams(html) {
    var s = String(html || '');
    function pick(name) {
      var re = new RegExp('<input[^>]*name=["\']?' + name + '["\']?[^>]*value=["\']([^"\']*)["\']', 'i');
      var m = re.exec(s);
      if (m) return m[1].trim();
      var re2 = new RegExp('<input[^>]*id=["\']?' + name + '["\']?[^>]*value=["\']([^"\']*)["\']', 'i');
      var m2 = re2.exec(s);
      return m2 ? m2[1].trim() : '';
    }
    return {
      xn: pick('xn'),
      xq: pick('xq_m') || pick('xq'),
      xh: pick('xh')
    };
  }

  function parseProfile(html) {
    var s = String(html || '');
    var out = {};
    var plain = stripTags(s.replace(/<\/td>/gi, ' | ').replace(/<\/tr>/gi, '\n'));
    var mId = /学号[：:]\s*([A-Za-z0-9]+)/.exec(plain);
    var mName = /姓名[：:]\s*([^\s|]+)/.exec(plain);
    var mCls = /所在班级[：:]\s*([^|\n]+?)(?=\s*\|\s*|\s*课程门数|$)/.exec(plain);
    var mCred = /本学期修读总学分[：:]\s*([\d.]+)/.exec(plain);
    if (mId) out.studentId = mId[1].trim();
    if (mName) out.name = mName[1].trim();
    if (mCls) out.klass = mCls[1].trim();
    if (mCred) out.termCredits = mCred[1].trim();
    return out;
  }

  function formatSemesterLabel(xn, xq) {
    var y = parseInt(xn, 10);
    if (!isNaN(y) && y >= 2000) {
      var termNo = (String(xq) === '0') ? '1' : ((String(xq) === '1') ? '2' : String(parseInt(xq, 10) + 1 || '1'));
      return y + '-' + (y + 1) + ' 学年第 ' + termNo + ' 学期';
    }
    return '';
  }

  /** 解析单个课程 <div> 块：
   *  <font style="font-weight: bolder">课程名</font><br>教师 <br>1-18 单 [1-2]<br>教室
   */
  function parseCourseDiv(divHtml, day, fallbackPeriods) {
    if (!divHtml || /class=["']?div_nokb["']?/i.test(divHtml)) return null;
    var lines = String(divHtml)
      .split(/<br\s*\/?>/i)
      .map(stripTags)
      .filter(function (x) { return x.length > 0; });
    if (lines.length < 2) return null;

    var name = lines[0];
    var teacher = '';
    var room = '';
    var weeks = [];
    var periods = [];

    for (var i = 1; i < lines.length; i++) {
      var ln = lines[i];
      var wm = /^([0-9,\-，、\s单双周]+)\[([0-9,\-，、\s节]+)\]$/.exec(ln);
      if (wm) {
        weeks = parseWeeks(wm[1]);
        periods = parsePeriods(wm[2]);
        continue;
      }
      if (!weeks.length && i === 1) {
        teacher = ln;
      } else if (weeks.length && !room) {
        room = ln;
      } else if (!teacher) {
        teacher = ln;
      } else {
        room = room ? (room + ' ' + ln) : ln;
      }
    }

    if (!periods.length && fallbackPeriods && fallbackPeriods.length) {
      periods = fallbackPeriods.slice();
    }
    if (!name || !periods.length) return null;

    var slots = periods.map(function (p) { return { day: day, period: p }; });
    return {
      name: name,
      code: '',
      teacher: teacher,
      room: room,
      weeks: weeks,
      slots: slots
    };
  }

  var DAY_MAP = {
    '星期一': 0, '周一': 0,
    '星期二': 1, '周二': 1,
    '星期三': 2, '周三': 2,
    '星期四': 3, '周四': 3,
    '星期五': 4, '周五': 4,
    '星期六': 5, '周六': 5,
    '星期日': 6, '星期天': 6, '周日': 6
  };

  /** 解析 wsxk.xskcb10319.jsp 的 #mytable 个人课表（纯正则切表，WebView 与 Node.js 通用）。 */
  function parseTimetable(html) {
    var s = String(html || '');
    var tm = /<table[^>]*id=["']?mytable["']?[^>]*>([\s\S]*?)<\/table>/i.exec(s);
    if (!tm) {
      throw new Error('未在响应中找到青果课表表格（#mytable），可能登录已过期或页面改版');
    }
    var hidden = parseHiddenParams(s);
    var tableHtml = tm[1];
    var rows = [];
    var trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    var mTr;
    while ((mTr = trRe.exec(tableHtml)) !== null) {
      rows.push(mTr[1]);
    }
    if (rows.length < 2) {
      throw new Error('青果课表表格行数异常');
    }

    // 表头列映射：第 0 行 tr.H 中每个星期单元格对应其位置（跳过左上角 colspan=2 空白格）
    var dayCols = [];
    var tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    var mTd;
    while ((mTd = tdRe.exec(rows[0])) !== null) {
      var label = stripTags(mTd[1]);
      if (Object.prototype.hasOwnProperty.call(DAY_MAP, label)) {
        dayCols.push(DAY_MAP[label]);
      }
    }
    if (dayCols.length < 5) {
      dayCols = [0, 1, 2, 3, 4, 5, 6];
    }

    var raw = [];
    var maxPeriod = 0;
    var rowPeriodIdx = 0; // 青果默认 5 个大节（一=1-2, 二=3-4, 三=5-6, 四=7-8, 五=9-10）

    for (var r = 1; r < rows.length; r++) {
      var cells = [];
      var cRe = /<td([^>]*)>([\s\S]*?)<\/td>/gi;
      var mC;
      while ((mC = cRe.exec(rows[r])) !== null) {
        cells.push({ attrs: mC[1], inner: mC[2] });
      }
      if (cells.length < dayCols.length) continue;
      // 数据格永远是最后 dayCols.length 列（前面 1~2 列是“上午/下午/晚上”与“一/二/三/四/五”）
      var dataStart = cells.length - dayCols.length;
      var fallback = [rowPeriodIdx * 2, rowPeriodIdx * 2 + 1];
      rowPeriodIdx++;

      for (var dIdx = 0; dIdx < dayCols.length; dIdx++) {
        var day = dayCols[dIdx];
        var cellInner = cells[dataStart + dIdx].inner;
        var divRe = /<div[^>]*>([\s\S]*?)<\/div>/gi;
        var mDiv;
        var foundDiv = false;
        while ((mDiv = divRe.exec(cellInner)) !== null) {
          foundDiv = true;
          var parsed = parseCourseDiv(mDiv[1], day, fallback);
          if (parsed) raw.push(parsed);
        }
        if (!foundDiv) {
          var direct = parseCourseDiv(cellInner, day, fallback);
          if (direct) raw.push(direct);
        }
      }
    }

    // 合并同课程/教师/教室/周次的多节槽位（与原项目 parseTimetable 行为一致）
    var merged = {};
    var order = [];
    var maxWeek = 0;
    for (var ci = 0; ci < raw.length; ci++) {
      var c = raw[ci];
      for (var si = 0; si < c.slots.length; si++) {
        maxPeriod = Math.max(maxPeriod, c.slots[si].period + 1);
      }
      for (var wi = 0; wi < c.weeks.length; wi++) {
        maxWeek = Math.max(maxWeek, c.weeks[wi]);
      }
      var key = [c.name, c.teacher, c.room, c.weeks.join(',')].join('\u0001');
      if (merged[key]) {
        c.slots.forEach(function (sl) {
          var dup = merged[key].slots.some(function (x) { return x.day === sl.day && x.period === sl.period; });
          if (!dup) merged[key].slots.push(sl);
        });
      } else {
        merged[key] = c;
        order.push(key);
      }
    }

    var courses = order.map(function (k) {
      merged[k].slots.sort(function (a, b) { return (a.day - b.day) || (a.period - b.period); });
      return merged[k];
    });
    courses.sort(function (a, b) {
      return (a.slots[0].day - b.slots[0].day) || (a.slots[0].period - b.slots[0].period);
    });

    return {
      unitCount: Math.max(10, maxPeriod),
      courses: courses,
      totalWeeks: maxWeek || 18,
      weekStart: 1,
      semester: formatSemesterLabel(hidden.xn, hidden.xq),
      xn: hidden.xn,
      xq: hidden.xq,
      internalXh: hidden.xh,
      profile: parseProfile(s)
    };
  }

  var KingoParser = {
    parseWeeks: parseWeeks,
    parsePeriods: parsePeriods,
    parseHiddenParams: parseHiddenParams,
    parseProfile: parseProfile,
    parseTimetable: parseTimetable,
    parseGrades: function () { throw new Error('NYNU 青果成绩解析规则待实测补充'); },
    parseExams: function () { throw new Error('NYNU 青果考试解析规则待实测补充'); },
    parseFreeRooms: function () { throw new Error('NYNU 青果空教室解析规则待实测补充'); }
  };

  // ------------------------------------------------------------------ 在线同步（使用已登录 Cookie）

  function looksLoggedOut(r) {
    if (!r) return true;
    var url = String(r.url || '');
    var body = String(r.body || '');
    if (r.status === 401 || r.status === 403) return true;
    if (/authserver\.nynu\.edu\.cn|caslogin|login\.jsp|login\.action|\/users\/sign_in|wrdvpn\/login|lyuapserver|vpn\.nynu\.edu\.cn\/login|cas_login=true/i.test(url)) return true;
    // 页面本身已有课表表单 / 表格 / 隐藏学号参数，绝不是未登录页！
    if (/id=["']?mytable["']?|id=["']?ActionForm["']?|name=["']?menucode_current["']?|G_USER_CODE\s*=/i.test(body)) {
      return false;
    }
    // 去掉 <script>/<style> 再检查可见文本，避免页面内 JS 提示模板（如 alert("登录超时")）误判！
    var visible = body
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ');
    if (/<input[^>]*type=["']?password["']?/i.test(visible)) return true;
    if (/统一身份认证/.test(visible)) return true;
    if (visible.length < 4000 && /重新登录|登录超时|会话已失效|请先登录/.test(visible)) return true;
    return false;
  }

  function diagTag(r, step) {
    if (!r) return '[' + step + ':empty]';
    var u = String(r.url || '').replace(/\?.*$/, '');
    return '[' + step + ' HTTP ' + (r.status || 0) + ' ' + u + ' len=' + String(r.body || '').length + ']';
  }

  async function fetchTimetableLive(xnOverride, xqOverride) {
    var cfg = loadConfig();
    var meta = loadMeta();
    var ep = activeJwEndpoints(cfg, meta);

    if (ep.viaWebvpn && !ep.ready) {
      var eNeedVpn = new Error('尚未完成校外 WebVPN 登录，请先点击「网页登录」登录 WebVPN 并进入教务系统');
      eNeedVpn.kind = 'auth';
      throw eNeedVpn;
    }

    // 1. 先探测个人课表菜单页拿最新内部 xh 与默认 xn/xq（如有缓存且没指定覆盖则仍先轻量校验）
    var menuRes = await httpReq('GET', ep.jwTimetableMenu, '', ep.jwHome);
    if (!menuRes || menuRes.status === 0) {
      var netHint = ep.viaWebvpn
        ? '请检查网络或重新通过校外 WebVPN 登录'
        : '请确认已连接校园网，或前往「我的 → 账号管理 → 校外 WebVPN」开启校外访问';
      throw new Error('连不上学校教务系统（' + ((menuRes && menuRes.error) || netHint) + '）');
    }
    if (looksLoggedOut(menuRes)) {
      var eAuth = new Error((ep.viaWebvpn ? 'WebVPN 或教务登录态已过期' : '教务登录态已过期') + '，请重新点击「网页登录」 ' + diagTag(menuRes, 'menu'));
      eAuth.kind = 'auth';
      throw eAuth;
    }

    var hidden = parseHiddenParams(menuRes.body);
    // 兜底：若 hidden input 为空，从 <option value="2026-0" selected> 中读取当前学年学期
    if (!hidden.xn || hidden.xq === '') {
      var optM = /<option[^>]*value=["']?(\d{4})-(\d+)["']?[^>]*selected/i.exec(String(menuRes.body || ''));
      if (optM) {
        if (!hidden.xn) hidden.xn = optM[1];
        if (hidden.xq === '') hidden.xq = optM[2];
      }
    }
    var xh = hidden.xh || meta.internalXh || '';
    var xn = xnOverride || hidden.xn || meta.xn || String(new Date().getFullYear());
    var xq = (xqOverride !== undefined && xqOverride !== '') ? String(xqOverride) : (hidden.xq !== '' ? hidden.xq : (meta.xq || '0'));

    // 如果菜单页不含内部 xh，尝试直连 SetRootPath.jsp 读取 G_USER_CODE
    if (!xh) {
      var rootRes = await httpReq('GET', ep.jwBase + '/custom/js/SetRootPath.jsp', '', ep.jwHome);
      if (rootRes && rootRes.body) {
        var mCode = /G_USER_CODE\s*=\s*['"]([^'"]+)['"]/.exec(rootRes.body);
        if (mCode) xh = mCode[1].trim();
      }
    }
    if (!xh) {
      throw new Error('未能从教务系统读取内部学号参数（xh） ' + diagTag(menuRes, 'menu'));
    }

    var rawParams = 'xn=' + xn + '&xq=' + xq + '&xh=' + xh;
    var gridUrl = ep.jwTimetableGrid + '?params=' + b64Encode(rawParams);
    var gridRes = await httpReq('GET', gridUrl, '', ep.jwTimetableMenu);
    if (!gridRes || gridRes.status === 0) {
      throw new Error('读取课表失败（' + ((gridRes && gridRes.error) || '网络异常') + '）');
    }
    if (looksLoggedOut(gridRes)) {
      var eAuth2 = new Error('教务登录态已过期，请重新登录 ' + diagTag(gridRes, 'grid'));
      eAuth2.kind = 'auth';
      throw eAuth2;
    }

    var parsed;
    try {
      parsed = parseTimetable(gridRes.body);
    } catch (pe) {
      var snippet = stripTags(
        String(gridRes.body || '')
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      ).replace(/\d{6,}/g, '***').slice(0, 120);
      var err = new Error(
        ((pe && pe.message) || String(pe)) + ' ' + diagTag(gridRes, 'grid') +
        ' [xn=' + xn + ',xq=' + xq + ',hasXh=' + (xh ? 1 : 0) + ']' +
        (snippet ? ' 摘要：' + snippet : '')
      );
      throw err;
    }
    var nextMeta = {
      xn: parsed.xn || xn,
      xq: parsed.xq || xq,
      internalXh: parsed.internalXh || xh,
      studentId: (parsed.profile && parsed.profile.studentId) || meta.studentId || ''
    };
    if (meta.webvpnJwBase) nextMeta.webvpnJwBase = meta.webvpnJwBase;
    saveMeta(nextMeta);
    return parsed;
  }

  async function doSyncLive(loginUser, loginPwd, jwBaseFromWeb) {
    var cfg = loadConfig();
    var meta = loadMeta();
    // 接收 WebActivity 自动识别到的教务基址（兼容校内直连与任意高校 WebVPN 代理前缀）
    if (typeof jwBaseFromWeb === 'string' && isValidJwBase(jwBaseFromWeb)) {
      var cleanBase = jwBaseFromWeb.trim().replace(/\/+$/, '');
      var jbHost = hostOf(cleanBase);
      if (jbHost && jbHost !== 'nysyjw.nynu.edu.cn') {
        meta.webvpnJwBase = cleanBase;
        saveMeta(meta);
        syncNativeWebvpnHost(jbHost);
        if (!cfg.useWebvpn) {
          saveConfig({ useWebvpn: true, webvpnBase: originOf(cleanBase).replace(/\/+$/, '') });
          cfg = loadConfig();
        }
      } else if (jbHost === 'nysyjw.nynu.edu.cn' && meta.webvpnJwBase) {
        delete meta.webvpnJwBase;
        saveMeta(meta);
      }
    }

    var ep = activeJwEndpoints(cfg, loadMeta());
    // 同步前主动从 WebView CookieManager 再搬一次当前教务域 cookie，避免漏搬
    if (window.Android && typeof window.Android.syncCookies === 'function') {
      try {
        if (ep.viaWebvpn && ep.ready) {
          var o = originOf(ep.jwBase);
          if (o) window.Android.syncCookies(o);
          window.Android.syncCookies(ep.jwBase + '/');
        } else {
          window.Android.syncCookies('http://nysyjw.nynu.edu.cn/nysfjw/');
        }
      } catch (e0) { /* ignore */ }
    }
    var tt = await fetchTimetableLive();
    var prof = tt.profile || {};
    var cred = loadCredObj();
    var user = (prof.studentId || loginUser || (cred && cred.u) || '').trim();
    if (!prof.studentId && user) prof.studentId = user;
    var pwd = (typeof loginPwd === 'string' && loginPwd) ? loginPwd : ((cred && cred.p) || '');
    var saved = '';
    if (user && window.Android && typeof window.Android.saveCred === 'function') {
      try {
        // NativeBridge.saveCred 契约：空串 "" 表示成功，"soft" 表示备用加密成功，其他字符串表示失败原因！
        saved = String(window.Android.saveCred(user, pwd || '') || '');
      } catch (e) {
        saved = 'fail: ' + ((e && e.message) || e);
      }
    }

    return {
      ok: true,
      saved: saved,
      syncedAt: Math.floor(Date.now() / 1000),
      profile: prof,
      semester: tt.semester,
      unitCount: tt.unitCount,
      totalWeeks: tt.totalWeeks,
      courses: tt.courses,
      grades: {
        summary: [],
        overall: null,
        courses: [],
        error: '成绩页面（student/xscj.chjfb.jsp）尚未提供脱敏样本完成解析'
      },
      exams: {
        exams: [],
        published: false,
        semesters: [],
        error: '考试安排页面尚未提供脱敏样本完成解析'
      },
      plan: {
        total: 0,
        cats: [],
        courses: [],
        subs: [],
        error: '培养计划页面尚未适配'
      }
    };
  }

  // ------------------------------------------------------------------ 路由分发

  var EXACT_ROUTES = {
    '/api/nynu/config': true,
    '/api/nynu/apps': true,
    '/api/nynu/parse-timetable': true,
    '/api/state': true,
    '/api/login': true,
    '/api/eams/web': true,
    '/api/sync': true,
    '/api/unbind': true,
    '/api/exams': true,
    '/api/semesters': true,
    '/api/timetable': true,
    '/api/todo': true,
    '/api/room-options': true,
    '/api/free-rooms': true,
    '/api/notice': true,
    '/api/notice/detail': true
  };

  function handles(path) {
    if (!path) return false;
    if (EXACT_ROUTES[path]) return true;
    if (path.indexOf('/api/cw/') === 0) return true;
    if (path.indexOf('/api/portal/') === 0) return true;
    if (path.indexOf('/api/school/') === 0) return true;
    return false;
  }

  async function handle(path, body, q) {
    body = body || {};
    q = q || {};

    if (path === '/api/nynu/config') {
      if (body && (Object.prototype.hasOwnProperty.call(body, 'webvpnBase') ||
                   Object.prototype.hasOwnProperty.call(body, 'useWebvpn') ||
                   Object.prototype.hasOwnProperty.call(body, 'vpnPrefSet') ||
                   Object.prototype.hasOwnProperty.call(body, 'clearWebvpnCache'))) {
        var sv = saveConfig(body);
        if (sv && sv.ok) sv.webvpn = webvpnStatus();
        return sv;
      }
      return {
        ok: true,
        config: loadConfig(),
        webvpn: webvpnStatus(),
        noticeSources: NYNU_NOTICE_SOURCES
      };
    }

    if (path === '/api/nynu/apps') {
      return { ok: true, apps: NYNU_APPS };
    }

    if (path === '/api/nynu/parse-timetable') {
      try {
        return { ok: true, data: parseTimetable(String(body.html || '')) };
      } catch (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      }
    }

    // 电费：南阳师范学院在微信小程序查询和充值
    if (path.indexOf('/api/cw/') === 0) {
      if (path === '/api/cw/state') {
        return {
          ok: true,
          bound: false,
          user: '',
          miniProgram: true,
          note: '南阳师范学院宿舍电费查询与充值请前往微信小程序'
        };
      }
      if (path === '/api/cw/logout') return { ok: true };
      return {
        ok: false,
        kind: 'external_mp',
        error: '南阳师范学院宿舍电费查询与充值在微信小程序内办理，本应用不接入原郑航财务处接口。'
      };
    }

    // 智慧门户与学工：暂未接入南阳师范门户
    if (path.indexOf('/api/portal/') === 0) {
      if (path === '/api/portal/status') {
        return {
          ok: true,
          state: 'none',
          saved: false,
          savedUser: '',
          pwdState: '',
          note: '暂未接入南阳师范学院门户；常用通知与事务可前往今日校园或钉钉'
        };
      }
      if (path === '/api/portal/logout') return { ok: true };
      return notAdapted('校园门户', '已移除郑航门户接口，常用校园事务可先从今日校园或钉钉打开。');
    }

    if (path.indexOf('/api/school/') === 0) {
      return notAdapted('校内办事入口', '已移除郑航学工接口，请等待按南阳师范学院门户或今日校园适配。');
    }

    // 教务登录状态
    if (path === '/api/state') {
      var cred = loadCredObj();
      var meta = loadMeta();
      var ws = webvpnStatus();
      var user = (cred && cred.u) || meta.studentId || '';
      return {
        ok: true,
        bound: !!user,
        username: user,
        credState: getCredState(),
        adapter: 'nynu-kingosoft',
        useWebvpn: ws.useWebvpn,
        webvpnBase: ws.webvpnBase,
        webvpnReady: ws.ready
      };
    }

    if (path === '/api/eams/web') {
      var targetUrl = activeJwLogin();
      if (loadConfig().useWebvpn) syncNativeWebvpnHost(targetUrl);
      return openWebLogin(targetUrl);
    }

    if (path === '/api/login') {
      // 网页登录兜底成功后（trusted=true），直接带着 Cookie 拉取真实课表并保存绑定状态！
      if (body.trusted) {
        try {
          return await doSyncLive(body.username, body.password, body.jwBase || '');
        } catch (e) {
          return { ok: false, kind: (e && e.kind) || 'net', error: (e && e.message) || String(e) };
        }
      }
      // 统一身份认证平台（authserver.nynu.edu.cn）表单加密需校内抓包登录页 HTML，引导使用内置网页登录
      return {
        ok: false,
        kind: 'use_web_login',
        loginUrl: activeJwLogin(),
        error: '请点下方「改成在网页里登录」完成南阳师范学院统一身份认证，登完会自动返回并同步课表。'
      };
    }

    if (path === '/api/unbind') {
      try {
        if (window.Android && typeof window.Android.clearCred === 'function') {
          window.Android.clearCred();
        }
      } catch (e) { /* ignore */ }
      try { localStorage.removeItem(META_KEY); } catch (e) { /* ignore */ }
      return { ok: true };
    }

    if (path === '/api/sync') {
      if (!hasAndroidBridge()) {
        return { ok: false, error: '请在南师通安卓端中同步课表' };
      }
      try {
        return await doSyncLive();
      } catch (e) {
        return { ok: false, kind: (e && e.kind) || 'net', error: (e && e.message) || String(e) };
      }
    }

    if (path === '/api/timetable') {
      if (!hasAndroidBridge()) {
        return { ok: false, error: '请在南师通安卓端中查询课表' };
      }
      try {
        var tt = await fetchTimetableLive(body.xn || q.xn || '', body.xq !== undefined ? body.xq : q.xq);
        return { ok: true, timetable: tt };
      } catch (e) {
        return { ok: false, kind: (e && e.kind) || 'net', error: (e && e.message) || String(e) };
      }
    }

    if (path === '/api/exams') {
      return notAdapted('考试安排', '待提供南阳师范青果考试安排页面脱敏样本。');
    }

    if (path === '/api/semesters') {
      return notAdapted('学期列表', '待补充学期切换下拉解析。');
    }

    if (path === '/api/todo') {
      return notAdapted('教务待办', '待提供选课/评教状态页面样本。');
    }

    if (path === '/api/room-options' || path === '/api/free-rooms') {
      return notAdapted('空闲教室', '待提供南阳师范青果空闲教室查询页面脱敏样本。');
    }

    if (path === '/api/notice') {
      return {
        ok: false,
        kind: 'need_capture',
        sources: NYNU_NOTICE_SOURCES.map(function (s) {
          return { name: s[0], url: s[1], dept: s[2] };
        }),
        error: '公告源已指向南阳师范学院官网与教务处，待按实际列表 HTML 补齐解析规则。'
      };
    }

    if (path === '/api/notice/detail') {
      var targetUrl = String(q.u || body.u || '').trim();
      if (!isAllowedHost(targetUrl, NYNU_NOTICE_HOSTS)) {
        return { ok: false, error: '仅允许读取南阳师范学院（nynu.edu.cn）域内公告' };
      }
      return notAdapted('公告正文抓取', '仅允许 *.nynu.edu.cn，待补充正文容器选择器。');
    }

    return notAdapted(path);
  }

  var api = {
    CONFIG_KEY: CONFIG_KEY,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    NYNU_NOTICE_SOURCES: NYNU_NOTICE_SOURCES,
    NYNU_APPS: NYNU_APPS,
    KingoParser: KingoParser,
    loadConfig: loadConfig,
    saveConfig: saveConfig,
    webvpnStatus: webvpnStatus,
    handles: handles,
    handle: handle
  };

  if (typeof window !== 'undefined') window.NynuAdapter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
