/* ============================================================================
 * 南师通 · U净洗衣模块（https://phoenix.ujing.online）
 *
 * 接口协议与订单安全状态机参考并移植自 MIT 开源项目：
 *   JasonBeam/campus-daily (https://github.com/JasonBeam/campus-daily)
 *   Copyright (c) 2026 JasonBeam — MIT License
 *
 * 安全原则（与校日常保持一致）：
 *   1. 任何变更请求（下单 / 请求付款 / 取消 / 启动）前先落盘当前阶段，
 *      超时或异常绝不自动重试 POST / 付款 / 启动。
 *   2. 每次付款或启动前重新拉取订单详情，核对 orderId / deviceId / programId / 金额。
 *   3. 仅允许访问 phoenix.ujing.online 白名单路由；仅允许打开受校验的支付宝支付入口。
 *   4. 日志与界面不打印明文 token。
 * ============================================================================ */
(function (win) {
  'use strict';

  var BASE = 'https://phoenix.ujing.online';
  var APP_VER = '2.4.18';
  var UJING_PKG = 'com.midea.vm.washer';
  var KEY_ACC = 'nst.ujing.acc';
  var KEY_DEVS = 'nst.ujing.devs';
  var KEY_ORDER = 'nst.ujing.order';
  var KEY_HIST = 'nst.ujing.hist';
  var MAX_HIST = 30;
  var HIST_MS = 7 * 24 * 60 * 60 * 1000;
  var SNAP_FRESH_MS = 59 * 1000;
  var IMMED_WINDOW_MS = 10 * 60 * 1000;

  var S = {
    acc: null,
    devs: [],
    snaps: {},        // deviceId -> WasherSnapshot
    openDev: '',      // 当前展开程序的 deviceId
    pickProg: {},     // deviceId -> workModelId
    immMode: false,   // 立刻洗衣（试用）开关
    rec: null,        // CheckoutRecord（当前/最近未核对单）
    hist: [],         // 已结束订单摘要
    busy: false,
    codeWait: 0,
    codeTimer: 0,
    pollTimer: 0,
    cdTimer: 0,
    activeSince: 0,
    histOpen: false,
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function toastMsg(m, ms) {
    if (typeof win.toast === 'function') win.toast(m, ms);
  }
  function lsGet(k, def) {
    try {
      var raw = win.localStorage.getItem(k);
      return raw ? JSON.parse(raw) : def;
    } catch (e) { return def; }
  }
  function lsSet(k, v) {
    try {
      if (v === null || v === undefined) win.localStorage.removeItem(k);
      else win.localStorage.setItem(k, JSON.stringify(v));
      return true;
    } catch (e) { return false; }
  }
  function uuid() {
    if (win.crypto && typeof win.crypto.randomUUID === 'function') {
      return win.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }
  function maskPhone(p) {
    var s = String(p || '');
    return /^1\d{10}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : (s || '—');
  }
  function fmtFen(fen) {
    var n = Number(fen);
    if (!isFinite(n) || n < 0) return '—';
    return '¥' + (n / 100).toFixed(2);
  }
  function fmtSec(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + String(r).padStart(2, '0');
  }
  function validOrderId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9]{1,80}$/.test(id);
  }
  function isAllowedRoute(route) {
    var exact = {
      '/api/v1/captcha': 1,
      '/api/v1/login': 1,
      '/api/v1/devices/scanWasherCode': 1,
      '/api/v1/app/washer/devices/program/info': 1,
      '/api/v1/orders/create': 1,
      '/api/v1/payment/methods': 1,
      '/api/v1/payment/arguments': 1,
    };
    if (exact[route]) return true;
    if (/^\/api\/v1\/devices\/[A-Za-z0-9_-]{1,80}$/.test(route)) return true;
    if (/^\/api\/v1\/orders\/[A-Za-z0-9]{1,80}\/(detail|cancel)$/.test(route)) return true;
    if (/^\/api\/v1\/app\/orders\/[A-Za-z0-9]{1,80}\/(detail|control\/start)$/.test(route)) return true;
    return false;
  }

  function normQr(raw) {
    var s = String(raw || '').trim();
    if (!s || s.length > 2048) return '';
    if (/^[0-9]{18}$/.test(s)) {
      return 'https://q.ujing.com.cn/ucqrc/index.html?cd=' + s;
    }
    if (/^[0-9A-Za-z_-]{8,32}$/.test(s)) {
      return s;
    }
    try {
      var u = new URL(s);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        var host = String(u.hostname || '').toLowerCase();
        var isUjingHost = host === 'ujing.com.cn' || host.endsWith('.ujing.com.cn')
          || host === 'ujing.online' || host.endsWith('.ujing.online')
          || host === 'zhinengxiyifang.cn' || host.endsWith('.zhinengxiyifang.cn')
          || host === 'midea.com' || host.endsWith('.midea.com')
          || host === 'littleswan.com' || host.endsWith('.littleswan.com');
        if (isUjingHost) return s;
        // 其他域名但路径/参数里带有典型 U净识别参数，也交给服务端校验
        if (/ucqrc|washer|ujing|u_download/i.test(u.pathname)
          || u.searchParams.has('cd')
          || String(u.searchParams.get('type') || '').toLowerCase() === 'ujing') return s;
      } else if (u.protocol === 'ujing:') {
        return s;
      }
      return '';
    } catch (e) {
      return '';
    }
  }

  function decodeJwtPayload(token) {
    var parts = String(token || '').split('.');
    if (parts.length !== 3) throw new Error('U净令牌格式无效');
    var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    if (b64.length > 12000) throw new Error('U净令牌异常');
    var txt = decodeURIComponent(escape(win.atob(b64)));
    return JSON.parse(txt);
  }

  function uaStr() {
    var ver = 'Android';
    var m = String(navigator.userAgent || '').match(/Android\s+([0-9.]+)/i);
    if (m) ver = 'Android ' + m[1];
    return 'NanShiTong/0.1.21 (' + ver + ')';
  }
  function loginHeaders(clientId) {
    return {
      'x-app-code': 'ZI',
      'x-app-version': APP_VER,
      'x-mobile-id': clientId,
      'x-mobile-brand': 'android',
      'User-Agent': uaStr(),
      'Content-Type': 'application/json',
    };
  }
  function authHeaders(acc) {
    return {
      'Authorization': 'Bearer ' + acc.token,
      'x-app-code': 'BI',
      'x-app-version': APP_VER,
      'x-mobile-id': acc.clientId,
      'x-mobile-brand': 'android',
      'User-Agent': acc.userAgent || uaStr(),
      'Content-Type': 'application/json',
    };
  }

  async function apiReq(path, method, bodyObj, headers) {
    if (!path || path.indexOf('/api/v1/') !== 0 || path.indexOf('//') === 0) {
      throw new Error('非法的 U净接口地址');
    }
    var route = path.split('?')[0];
    if (!isAllowedRoute(route)) throw new Error('不在白名单的 U净接口');
    var url = BASE + path;
    var bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
    var status = 0;
    var text = '';

    if (win.NativeApi && typeof win.NativeApi.httpRaw === 'function') {
      var res = await win.NativeApi.httpRaw(method, url, bodyStr, headers);
      if (typeof res === 'string') {
        try { res = JSON.parse(res); } catch (e) { throw new Error('网络返回解析失败'); }
      }
      if (!res || res.error) throw new Error((res && res.error) || 'U净网络请求失败');
      status = Number(res.status) || 0;
      text = String(res.body || '');
    } else {
      var opts = { method: method, headers: headers };
      if (bodyStr) opts.body = bodyStr;
      var fr = await fetch(url, opts);
      status = fr.status;
      text = await fr.text();
    }

    if (status === 401 || status === 403) {
      var err = new Error('U净登录已失效，请重新登录');
      err.expired = true;
      throw err;
    }
    if (status !== 200) throw new Error('U净暂时无法连接（HTTP ' + status + '）');
    if (text.length > 1048576) throw new Error('U净响应过大');
    var root;
    try { root = JSON.parse(text); } catch (e) { throw new Error('U净响应不是有效 JSON'); }
    if (!root || Number(root.code) !== 0) {
      var msg = (root && (root.message || root.msg)) ? String(root.message || root.msg) : '';
      throw new Error(msg || 'U净未接受该请求');
    }
    return root;
  }

  function loadStore() {
    S.acc = lsGet(KEY_ACC, null);
    var devs = lsGet(KEY_DEVS, []);
    S.devs = Array.isArray(devs) ? devs : [];
    S.rec = lsGet(KEY_ORDER, null);
    var hist = lsGet(KEY_HIST, []);
    var now = Date.now();
    S.hist = Array.isArray(hist)
      ? hist.filter(function (x) { return x && now - (Number(x.createdAt) || 0) <= HIST_MS; }).slice(0, MAX_HIST)
      : [];
  }
  function saveAcc(acc) { S.acc = acc; lsSet(KEY_ACC, acc); }
  function saveDevs() { lsSet(KEY_DEVS, S.devs); }
  function saveRec(rec) {
    S.rec = rec;
    if (!lsSet(KEY_ORDER, rec)) {
      throw new Error('订单无法安全保存到本机，已暂停操作');
    }
  }
  function pushHist(rec) {
    if (!rec || !rec.orderId) return;
    var now = Date.now();
    var list = S.hist.filter(function (x) { return x && x.orderId !== rec.orderId && now - (Number(x.createdAt) || 0) <= HIST_MS; });
    list.unshift({
      orderId: rec.orderId,
      deviceId: rec.deviceId,
      deviceLabel: rec.deviceLabel || '',
      programName: rec.programName || '',
      priceFen: rec.priceFen,
      status: (rec.order && rec.order.status) || '',
      label: orderLabel(rec.order && rec.order.status),
      createdAt: rec.createdAt || now,
    });
    S.hist = list.slice(0, MAX_HIST);
    lsSet(KEY_HIST, S.hist);
  }

  function stateLabel(st, createEnabled, activeOrderId) {
    var s = Number(st);
    if (s === 1) return { txt: '洗衣中', cls: 'busy' };
    if (s === 11) return { txt: '已被预约', cls: 'warn' };
    if (s === 2) return { txt: '设备故障', cls: 'bad' };
    if (s === 8) return { txt: '设备离线', cls: 'off' };
    if (s === 7) return { txt: '尚未开通', cls: 'off' };
    if (s === 9) return { txt: '设备停用', cls: 'off' };
    if (activeOrderId) return { txt: '已有订单', cls: 'warn' };
    if (s === 0 && createEnabled) return { txt: '空闲', cls: 'ok' };
    return { txt: '暂不可用', cls: 'off' };
  }
  function orderTerminal(status) {
    return status === '50' || status === '51' || status === '52' || status === '53';
  }
  function orderUnpaid(o) {
    return !!o && (o.status === '10' || o.status === '17') && o.payFlag === '0';
  }
  function orderRunning(o) {
    if (!o) return false;
    return { 21: 1, 22: 1, 24: 1, 29: 1, 30: 1, 35: 1, 40: 1 }[o.status] === 1;
  }
  function orderLabel(status) {
    var map = {
      '10': '已预约 · 待付款',
      '17': '待付款',
      '20': '已付款，等待启动',
      '21': '正在启动',
      '40': '洗衣中',
      '50': '洗衣完成',
      '51': '付款已超时',
      '52': '启动失败，请在 U净核对',
      '53': '订单已取消',
    };
    return map[String(status || '')] || '订单状态待核对';
  }
  function parseOrder(j) {
    var id = String((j && j.orderId) || '');
    if (!validOrderId(id)) throw new Error('U净返回的订单编号无效');
    var sec = function (k) {
      if (!j || j[k] === null || j[k] === undefined || j[k] === '') return null;
      var n = Number(j[k]);
      return (isFinite(n) && n >= 0 && n <= 604800) ? Math.floor(n) : null;
    };
    var priceYuan = '';
    if (j.payPrice !== null && j.payPrice !== undefined && j.payPrice !== '') {
      var pv = Number(j.payPrice);
      if (isFinite(pv) && pv >= 0) priceYuan = pv.toFixed(2);
    }
    return {
      id: id,
      deviceId: String(j.deviceId || ''),
      status: String(j.status === undefined || j.status === null ? '' : j.status),
      payFlag: String(j.payFlag === undefined || j.payFlag === null ? '' : j.payFlag),
      programId: Number(j.deviceWashModelId != null ? j.deviceWashModelId : -1),
      priceYuan: priceYuan,
      remainSeconds: sec('remainTime'),
      countDown: sec('countDown'),
      createdAt: String(j.createAt || ''),
    };
  }
  function parseStartDetails(j) {
    var online = (!j || j.online === null || j.online === undefined)
      ? null
      : (String(j.online) === '1' || j.online === true);
    var hasDispenser = j && j.wp_order !== null && j.wp_order !== undefined;
    var cleanFinished = String((j && j.cleanSelfEndTime) || '').trim().length > 0;
    var cleanEnabled = j && (String(j.selfCleanEnable) === '1' || j.selfCleanEnable === true);
    var selfCleanPrice = Number((j && j.selfCleanPrice) || 0);
    return {
      order: parseOrder(j),
      moduleType: Number((j && j.moduleType != null) ? j.moduleType : -1),
      online: online,
      requiresPreparation: !!(hasDispenser || (!cleanFinished && cleanEnabled && selfCleanPrice > 0)),
    };
  }
  function verifyOrder(rec, o) {
    if (o.id !== rec.orderId || o.deviceId !== rec.deviceId || Number(o.programId) !== Number(rec.programId)) {
      throw new Error('订单信息与本次预约不匹配，请在官方 U净核对');
    }
  }

  function isValidCheckoutUrl(val) {
    if (typeof val !== 'string' || val.length > 16384) return false;
    try {
      var u = new URL(val);
      if (u.username || u.password || u.hash || u.port) return false;
      if (u.protocol === 'https:' && u.host === 'qr.alipay.com' && u.pathname.length > 1) return true;
      if (u.protocol === 'alipays:' && u.host === 'platformapi' && u.pathname === '/startApp') {
        if (u.searchParams.get('appId') !== '20000042') return false;
        if (u.searchParams.get('actionType') !== 'WebView') return false;
        if (u.searchParams.get('followType') !== 'PUBLIC') return false;
        var auth = new URL(u.searchParams.get('url') || '');
        if (auth.protocol !== 'https:' || auth.host !== 'openauth.alipay.com' || auth.pathname !== '/oauth2/publicAppAuthorize.htm') return false;
        var target = new URL(auth.searchParams.get('redirect_uri') || '');
        return target.protocol === 'https:' && target.host === 'wx.zhinengxiyifang.cn' && target.pathname === '/static/commonWasher/index.html';
      }
      return false;
    } catch (e) {
      return false;
    }
  }
  function findCheckoutUrl(val, depth) {
    if ((depth || 0) > 8 || val === null || val === undefined) return '';
    if (typeof val === 'string') return isValidCheckoutUrl(val) ? val : '';
    if (Array.isArray(val)) {
      for (var i = 0; i < val.length; i++) {
        var r = findCheckoutUrl(val[i], (depth || 0) + 1);
        if (r) return r;
      }
      return '';
    }
    if (typeof val === 'object') {
      var keys = Object.keys(val);
      for (var k = 0; k < keys.length; k++) {
        var r2 = findCheckoutUrl(val[keys[k]], (depth || 0) + 1);
        if (r2) return r2;
      }
    }
    return '';
  }
  function isValidSignedOrderInfo(val, maxFen) {
    if (typeof val !== 'string' || !val || val.length > 65536) return false;
    try {
      var q = new URLSearchParams(val);
      if (q.get('method') !== 'alipay.trade.app.pay' || !q.get('sign')) return false;
      var biz = JSON.parse(q.get('biz_content') || '');
      var amt = String(biz.total_amount || '');
      if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(amt)) return false;
      var fen = Math.round(Number(amt) * 100);
      return fen > 0 && fen <= maxFen;
    } catch (e) {
      return false;
    }
  }

  /* ---------------------- API Actions ---------------------- */
  async function sendCode(mobile) {
    var m = String(mobile || '').trim();
    if (!/^1[0-9]{10}$/.test(m)) throw new Error('请输入正确的 11 位手机号');
    var cid = (S.acc && S.acc.clientId) || uuid();
    await apiReq('/api/v1/captcha?mobile=' + encodeURIComponent(m) + '&type=1', 'GET', null, loginHeaders(cid));
    return cid;
  }
  async function doLogin(mobile, code, cid) {
    var m = String(mobile || '').trim();
    var c = String(code || '').trim();
    if (!/^1[0-9]{10}$/.test(m)) throw new Error('请输入正确的 11 位手机号');
    if (!/^[0-9]{4,8}$/.test(c)) throw new Error('请输入收到的短信验证码');
    var clientId = cid || uuid();
    var root = await apiReq('/api/v1/login', 'POST', { mobile: m, captcha: c }, loginHeaders(clientId));
    var d = root.data || {};
    if (d.isTempToken) throw new Error('U净要求额外安全验证，请先在官方 U净 App 登录一次');
    var token = String(d.token || '');
    var id = String(d.id || '');
    var bizId = String(d.userId || '');
    if (token.length < 21 || token.length > 4096 || !/^[0-9]{1,32}$/.test(id)) {
      throw new Error('U净登录响应无效');
    }
    var claims = decodeJwtPayload(token);
    if (String(claims.appUserId || '') !== id) {
      throw new Error('U净账号标识不匹配');
    }
    saveAcc({ id: id, businessUserId: bizId, token: token, mobile: m, clientId: clientId, userAgent: uaStr() });
    if (typeof win.paintAccCount === 'function') win.paintAccCount();
  }
  async function readWasherByQr(rawQr) {
    if (!S.acc) throw new Error('请先登录 U净');
    var qr = normQr(rawQr);
    if (!qr) throw new Error('暂未识别该二维码：' + String(rawQr || '').trim().slice(0, 64));
    var h = authHeaders(S.acc);
    var scanRoot = await apiReq('/api/v1/devices/scanWasherCode', 'POST', { qrCode: qr }, h);
    var scan = scanRoot.data && scanRoot.data.result;
    if (!scan || !scan.deviceId) throw new Error('U净未返回机器信息');
    var id = String(scan.deviceId);
    var moduleType = Number(scan.moduleType != null ? scan.moduleType : -1);
    var infoRoot = await apiReq('/api/v1/app/washer/devices/program/info?deviceId=' + encodeURIComponent(id), 'GET', null, h);
    var info = infoRoot.data;
    if (!info || String(info.deviceId) !== id) throw new Error('U净未返回洗衣程序');
    var arr = Array.isArray(info.deviceWashModel) ? info.deviceWashModel : [];
    var seen = {};
    var programs = [];
    for (var i = 0; i < arr.length; i++) {
      var p = arr[i];
      if (!p || Number(p.hide || 0) !== 0) continue;
      var price = Number(p.isPromotion) === 1 ? Number(p.promotionPrice) : Number(p.basePrice);
      var mins = Number(p.time || 0);
      var pid = Number(p.workModelId);
      if (!isFinite(price) || price < 0 || !isFinite(mins) || mins <= 0 || seen[pid]) continue;
      seen[pid] = 1;
      programs.push({ id: pid, name: String(p.workModelName || '洗涤'), minutes: mins, priceFen: Math.round(price) });
    }
    var oid = scan.orderId ? String(scan.orderId) : '';
    if (oid === '0' || oid === 'null') oid = '';
    // 当机器洗衣中且前面接口未给剩余时间时，补查 GET /api/v1/devices/{deviceId}（只读）
    var devDetail = null;
    if (Number(scan.status) === 1 && !extractRemainSeconds(scan, info)) {
      try {
        var devRoot = await apiReq('/api/v1/devices/' + encodeURIComponent(id), 'GET', null, h);
        if (devRoot && devRoot.data && typeof devRoot.data === 'object') devDetail = devRoot.data;
      } catch (e) {}
    }

    // 递归提取服务端返回的真实剩余时间（深入 devDetail.device 等嵌套对象）
    function extractRemainSeconds(a, b, c) {
      var secRe = /^(remain|remaining|left|surplus|residue|overplus|workRemain).*time$|^timeLeft$|^countdown$|^countDown$/i;
      var endRe = /^(end|expectEnd|estimateEnd|estimatedEnd|finish|stop|predictEnd|planEnd|orderEnd|expectFinish).*time$/i;
      var txtKeys = { reason: 1, listMsg: 1, warningMsg: 1, statusDesc: 1, statusText: 1, msg: 1, tip: 1, warmTip: 1 };
      var seen = [];
      function walk(obj, depth) {
        if (!obj || typeof obj !== 'object' || depth > 4) return null;
        if (seen.indexOf(obj) >= 0) return null;
        seen.push(obj);
        if (Array.isArray(obj)) {
          for (var ai = 0; ai < Math.min(obj.length, 6); ai++) {
            var ar = walk(obj[ai], depth + 1);
            if (ar !== null) return ar;
          }
          return null;
        }
        var keys = Object.keys(obj);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (k === 'deviceWashModel' || k === 'store' || k === 'skuConfig') continue;
          var v = obj[k];
          if (v === null || v === undefined || v === '') continue;
          if (typeof v === 'object') {
            var nested = walk(v, depth + 1);
            if (nested !== null) return nested;
            continue;
          }
          if (secRe.test(k) && isFinite(Number(v)) && Number(v) > 0) {
            var n = Number(v);
            // 若字段名为分钟则换算，默认按秒
            return /min/i.test(k) ? Math.floor(n * 60) : Math.floor(n);
          }
          if (endRe.test(k)) {
            var et = typeof v === 'number'
              ? (v > 1e12 ? v : (v > 1e9 ? v * 1000 : NaN))
              : Date.parse(String(v).replace(/-/g, '/'));
            if (isFinite(et) && et > Date.now()) return Math.floor((et - Date.now()) / 1000);
          }
          if (txtKeys[k] && typeof v === 'string') {
            var hm = v.match(/(?:剩余|还剩)[^0-9]{0,6}(\d{1,2})\s*(?:小时|时)\s*(\d{1,2})\s*分/);
            if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60;
            var mm = v.match(/(?:剩余|还剩|大约|预计)[^0-9]{0,6}(\d{1,3})\s*分/);
            if (mm) return Number(mm[1]) * 60;
          }
        }
        return null;
      }
      var r = walk(c, 0);
      if (r !== null) return r;
      r = walk(a, 0);
      if (r !== null) return r;
      return walk(b, 0);
    }
    var remSec = extractRemainSeconds(scan, info, devDetail);
    var safeKeys = [];
    if (Number(scan.status) === 1 && remSec === null) {
      try {
        var filterKey = function (x) { return !/token|phone|mobile|user|openid|orderid|qr|secret|mac/i.test(x); };
        var ddObj = devDetail && devDetail.device && typeof devDetail.device === 'object' ? devDetail.device : null;
        var ddKeys = ddObj ? Object.keys(ddObj).filter(filterKey).map(function (x) {
          var val = ddObj[x];
          var show = (val === null || val === undefined || val === '' || typeof val === 'object') ? '' : '=' + String(val).slice(0, 18);
          return 'dd:' + x + show;
        }) : [];
        var hints = [];
        if (devDetail && devDetail.listMsg) hints.push('d:listMsg=' + String(devDetail.listMsg).slice(0, 24));
        if (devDetail && devDetail.warningMsg) hints.push('d:warningMsg=' + String(devDetail.warningMsg).slice(0, 24));
        if (info.warmTip) hints.push('i:warmTip=' + String(info.warmTip).slice(0, 24));
        safeKeys = hints.concat(ddKeys.slice(0, 26));
      } catch (e) {}
    }
    var snap = {
      id: id,
      qr: qr,
      number: String(info.deviceNo || ''),
      title: String(info.deviceTypeName || '洗衣机'),
      store: String(info.storeName || ''),
      storeId: String(info.storeId || ''),
      deviceTypeId: Number(info.deviceTypeId != null ? info.deviceTypeId : -1),
      moduleType: moduleType,
      state: Number(scan.status != null ? scan.status : -1),
      createEnabled: !!scan.createOrderEnabled,
      activeOrderId: oid,
      remainSeconds: remSec,
      timeDiag: safeKeys.join(', '),
      programs: programs,
      fetchedAt: Date.now(),
    };
    snap.available = snap.state === 0 && snap.createEnabled && !snap.activeOrderId;
    S.snaps[id] = snap;

    // 同步到常用列表
    var idx = -1;
    for (var j = 0; j < S.devs.length; j++) { if (S.devs[j].id === id) { idx = j; break; } }
    var entry = { id: id, qr: qr, number: snap.number, title: snap.title, store: snap.store, storeId: snap.storeId, deviceTypeId: snap.deviceTypeId, moduleType: moduleType };
    if (idx >= 0) S.devs[idx] = entry; else S.devs.unshift(entry);
    saveDevs();
    return snap;
  }

  async function refreshAllDevs() {
    if (!S.acc || !S.devs.length) return;
    for (var i = 0; i < S.devs.length; i++) {
      var d = S.devs[i];
      if (!d || !d.qr) continue;
      try {
        await readWasherByQr(d.qr);
      } catch (e) {
        if (e && e.expired) {
          toastMsg('U净登录已失效，请重新登录');
          break;
        }
      }
    }
    if (win.CUR_PAGE === 'wash') paint();
  }

  async function createOrder(snap, prog, immediate) {
    if (!S.acc) throw new Error('请先登录 U净');
    if (S.rec && S.rec.stage !== 'COMPLETED') {
      throw new Error('当前还有一笔待核对订单，请先在顶部处理');
    }
    if (!snap || !snap.available || Date.now() - snap.fetchedAt > SNAP_FRESH_MS) {
      throw new Error('设备状态可能已变化，请先点刷新再下单');
    }
    if (immediate && snap.moduleType !== 7) {
      throw new Error('该机型不支持立刻洗衣，请改为正常预约');
    }
    var rec = {
      accountId: S.acc.id,
      deviceId: snap.id,
      deviceLabel: [snap.store, snap.number || snap.title].filter(Boolean).join(' · '),
      programId: prog.id,
      programName: prog.name,
      priceFen: prog.priceFen,
      createdAt: Date.now(),
      stage: 'CREATING',
      orderId: '',
      order: null,
      updatedAt: 0,
      immediateStart: !!immediate,
      startAttempt: '',
      startMessage: '',
    };
    // 先落盘再发下单 POST，防止网络超时导致用户重复下单
    saveRec(rec);
    paint();

    var created = await apiReq('/api/v1/orders/create', 'POST', {
      type: 1,
      deviceTypeId: snap.deviceTypeId,
      deviceId: snap.id,
      deviceWashModelId: prog.id,
      storeId: snap.storeId,
      additionParams: {},
    }, authHeaders(S.acc));
    var data = created.data;
    var oid = (data && typeof data === 'object') ? String(data.orderId || data.id || '') : String(data || '');
    if (!validOrderId(oid)) {
      throw new Error('下单结果尚未确认，请勿重复下单，前往官方 U净核对');
    }
    rec.orderId = oid;
    saveRec(rec);

    var detailRoot = await apiReq('/api/v1/orders/' + oid + '/detail?additional=price', 'GET', null, authHeaders(S.acc));
    var detail = parseOrder(detailRoot.data);
    verifyOrder(rec, detail);
    rec.order = detail;
    rec.updatedAt = Date.now();
    rec.stage = orderTerminal(detail.status) ? 'COMPLETED' : 'CREATED';
    saveRec(rec);
    if (rec.stage === 'COMPLETED') pushHist(rec);
    S.activeSince = Date.now();
    paint();
    startPoll();
  }

  async function refreshOrder() {
    if (!S.acc || !S.rec) return;
    var rec = S.rec;
    if (rec.accountId !== S.acc.id) throw new Error('请登录创建此订单的 U净账号');
    if (!rec.orderId) throw new Error('下单结果未确认，请先到官方 U净查看，勿重复预约');

    var h = authHeaders(S.acc);
    var needStartCheck = rec.immediateStart && !rec.startAttempt && rec.stage !== 'COMPLETED' && (Date.now() - rec.createdAt <= IMMED_WINDOW_MS);
    var sd = null;
    var detail;
    if (needStartCheck) {
      var sr = await apiReq('/api/v1/app/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
      sd = parseStartDetails(sr.data);
      detail = sd.order;
    } else {
      var dr = await apiReq('/api/v1/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
      detail = parseOrder(dr.data);
    }
    verifyOrder(rec, detail);
    rec.order = detail;
    rec.updatedAt = Date.now();
    if (orderTerminal(detail.status)) rec.stage = 'COMPLETED';
    else if (rec.stage === 'CREATING') rec.stage = 'CREATED';
    if (orderRunning(detail) && rec.startAttempt) {
      rec.startAttempt = 'confirmed';
      rec.startMessage = '';
    }
    saveRec(rec);
    if (rec.stage === 'COMPLETED') pushHist(rec);

    // 立刻洗衣（仅限付款成功 + status 20 + moduleType 7 + 无需预处理 + 未发过启动）
    if (rec.immediateStart && !rec.startAttempt && detail.payFlag === '1' && detail.status === '20') {
      if (Date.now() - rec.createdAt > IMMED_WINDOW_MS) {
        rec.startAttempt = 'blocked';
        rec.startMessage = '本单自动启动已超过 10 分钟，请在官方 U净手动启动';
        saveRec(rec);
      } else if (!sd || sd.moduleType !== 7 || sd.online === false || sd.requiresPreparation) {
        rec.startAttempt = 'blocked';
        rec.startMessage = '该机器需要启动前检查或当前离线，请在官方 U净手动启动';
        saveRec(rec);
      } else {
        rec.startAttempt = 'requested';
        rec.startMessage = '启动结果待核对，请勿重复启动';
        saveRec(rec);
        paint();
        try {
          await apiReq('/api/v1/app/orders/' + rec.orderId + '/control/start', 'GET', null, h);
          rec.startAttempt = 'accepted';
          rec.startMessage = '启动指令已提交，等待机器响应';
        } catch (e) {
          rec.startMessage = '启动结果未确认，请刷新或到官方 U净核对；不会重复发送';
        }
        saveRec(rec);
        try {
          var dr2 = await apiReq('/api/v1/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
          var d2 = parseOrder(dr2.data);
          verifyOrder(rec, d2);
          rec.order = d2;
          rec.updatedAt = Date.now();
          if (orderRunning(d2)) { rec.startAttempt = 'confirmed'; rec.startMessage = ''; }
          if (orderTerminal(d2.status)) { rec.stage = 'COMPLETED'; pushHist(rec); }
          saveRec(rec);
        } catch (e2) {}
      }
    }
    paint();
  }

  async function payOrder() {
    if (!S.acc || !S.rec || !S.rec.orderId) return;
    var rec = S.rec;
    if (rec.accountId !== S.acc.id) throw new Error('请登录创建此订单的 U净账号');
    if (rec.stage !== 'CREATED' && rec.stage !== 'PAYMENT_REQUESTED') {
      throw new Error('当前状态不能发起付款，请先刷新订单');
    }
    var h = authHeaders(S.acc);
    var dr = await apiReq('/api/v1/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
    var fresh = parseOrder(dr.data);
    verifyOrder(rec, fresh);
    var priceFen = fresh.priceYuan ? Math.round(Number(fresh.priceYuan) * 100) : -1;
    if (!orderUnpaid(fresh) || priceFen < 0 || priceFen > rec.priceFen) {
      rec.order = fresh;
      rec.updatedAt = Date.now();
      saveRec(rec);
      paint();
      throw new Error('订单金额或付款状态已变化，请刷新后核对');
    }
    rec.order = fresh;
    rec.updatedAt = Date.now();
    rec.stage = 'PAYMENT_REQUESTED';
    saveRec(rec);
    paint();

    var pm = await apiReq('/api/v1/payment/methods?orderId=' + rec.orderId + '&include=alipay', 'GET', null, h);
    var channels = (pm.data && Array.isArray(pm.data.channels)) ? pm.data.channels : [];
    var sel = channels.filter(function (c) { return c.channel === 'alipay'; })[0]
      || channels.filter(function (c) { return c.channel === 'alipayF2F'; })[0];
    if (!sel) throw new Error('该订单暂未提供支付宝付款方式，请到官方 U净付款');
    var path = '/api/v1/payment/arguments?channel=' + encodeURIComponent(sel.channel)
      + '&orderId=' + encodeURIComponent(rec.orderId) + '&payVersion=1';
    if (sel.branchType !== undefined && sel.branchType !== null) path += '&branchType=' + encodeURIComponent(sel.branchType);
    if (sel.channel === 'alipayF2F') path += '&alipayF2FNoAds=true';
    var pa = await apiReq(path, 'GET', null, h);
    var pd = pa.data || {};
    if (String(pd.skipPay) === 'true' || String(pd.skipPay) === '1' || String(pd.jumpToQuery) === 'true' || String(pd.jumpToQuery) === '1') {
      toastMsg('正在核对订单付款状态…');
      await refreshOrder();
      return;
    }

    var checkoutUrl = findCheckoutUrl(pd, 0);
    if (checkoutUrl) {
      var opened = false;
      if (win.Android && typeof win.Android.openAlipayUrl === 'function') {
        try { opened = !!win.Android.openAlipayUrl(checkoutUrl); } catch (e) { opened = false; }
      } else {
        var bridge = checkoutUrl.indexOf('https://') === 0
          ? checkoutUrl
          : 'https://ds.alipay.com/?scheme=' + encodeURIComponent(checkoutUrl);
        win.open(bridge, '_blank');
        opened = true;
      }
      if (!opened) toastMsg('没打开支付宝，订单已保留，可稍后重试或去官方 U净付款', 4000);
      else toastMsg('已拉起支付宝，付完回来点「刷新订单」', 3500);
      return;
    }

    var signed = (pd.payInfo && pd.payInfo.orderInfo) || pd.orderInfo || '';
    if (isValidSignedOrderInfo(signed, rec.priceFen)) {
      var ok = false;
      if (win.Android && typeof win.Android.payAlipay === 'function') {
        try { ok = !!win.Android.payAlipay(signed); } catch (e) { ok = false; }
      }
      if (!ok) toastMsg('没打开支付宝，订单已保留，可去官方 U净付款', 4000);
      else toastMsg('已拉起支付宝，付完回来点「刷新订单」', 3500);
      return;
    }
    throw new Error('未返回可用支付宝入口，请到官方 U净付款');
  }

  async function cancelOrder() {
    if (!S.acc || !S.rec || !S.rec.orderId) return;
    var rec = S.rec;
    if (rec.accountId !== S.acc.id) throw new Error('请登录创建此订单的 U净账号');
    var h = authHeaders(S.acc);
    var dr = await apiReq('/api/v1/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
    var fresh = parseOrder(dr.data);
    verifyOrder(rec, fresh);
    if (orderTerminal(fresh.status)) {
      rec.order = fresh;
      rec.stage = 'COMPLETED';
      rec.updatedAt = Date.now();
      saveRec(rec);
      pushHist(rec);
      paint();
      return;
    }
    if (!orderUnpaid(fresh)) throw new Error('订单已付款或已开始，不能取消');
    rec.order = fresh;
    rec.stage = 'CANCELLATION_REQUESTED';
    rec.updatedAt = Date.now();
    saveRec(rec);
    paint();
    try { await apiReq('/api/v1/orders/' + rec.orderId + '/cancel', 'POST', { orderId: rec.orderId }, h); } catch (e) {}
    var dr2 = await apiReq('/api/v1/orders/' + rec.orderId + '/detail?additional=price', 'GET', null, h);
    var fin = parseOrder(dr2.data);
    verifyOrder(rec, fin);
    rec.order = fin;
    rec.updatedAt = Date.now();
    rec.stage = orderTerminal(fin.status) ? 'COMPLETED' : 'CANCELLATION_REQUESTED';
    saveRec(rec);
    if (rec.stage === 'COMPLETED') pushHist(rec);
    paint();
    if (rec.stage !== 'COMPLETED') throw new Error('取消尚未确认，请刷新订单，勿重复操作');
    toastMsg('订单已取消');
  }

  function clearStuckRecord() {
    if (!S.rec) return;
    if (S.rec.stage === 'COMPLETED') { saveRec(null); paint(); return; }
    if (!confirm('确认已在官方 U净核对完这笔订单？清除本机记录不会取消服务器订单。')) return;
    saveRec(null);
    paint();
  }

  function openUjingApp() {
    if (win.Android && typeof win.Android.openApp === 'function') {
      var r = String(win.Android.openApp(UJING_PKG) || '');
      if (r === 'notinstalled') toastMsg('手机上还没安装 U净 App');
      return;
    }
    toastMsg('请在手机上打开 U净 App');
  }

  function logout() {
    if (S.rec && S.rec.stage !== 'COMPLETED') {
      if (!confirm('当前还有未结束的洗衣订单，退出后将无法在本机自动跟踪，确定退出？')) return;
    }
    stopPoll();
    saveAcc(null);
    S.snaps = {};
    if (typeof win.paintAccCount === 'function') win.paintAccCount();
    paint();
  }

  /* ---------------------- Polling & Countdown ---------------------- */
  function liveRemainForDev(did, snap) {
    // 优先使用本人当前正在运行的订单剩余时间
    if (S.rec && S.rec.deviceId === did && S.rec.order && orderRunning(S.rec.order) && S.rec.order.remainSeconds != null) {
      var elapsedOrd = Math.max(0, Math.floor((Date.now() - (Number(S.rec.updatedAt) || Date.now())) / 1000));
      return Math.max(0, S.rec.order.remainSeconds - elapsedOrd);
    }
    if (snap && snap.remainSeconds != null) {
      var elapsedSnap = Math.max(0, Math.floor((Date.now() - (Number(snap.fetchedAt) || Date.now())) / 1000));
      return Math.max(0, snap.remainSeconds - elapsedSnap);
    }
    return null;
  }
  function stopPoll() {
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = 0; }
    if (S.cdTimer) { clearInterval(S.cdTimer); S.cdTimer = 0; }
  }
  function ensureCdTimer() {
    if (S.cdTimer) return;
    if (win.CUR_PAGE !== 'wash') return;
    var hasRunningCd = false;
    if (S.rec && S.rec.order && orderRunning(S.rec.order) && S.rec.order.remainSeconds != null) hasRunningCd = true;
    for (var i = 0; i < S.devs.length && !hasRunningCd; i++) {
      var sn = S.snaps[S.devs[i].id];
      if (sn && sn.state === 1 && liveRemainForDev(S.devs[i].id, sn) !== null) hasRunningCd = true;
    }
    if (!hasRunningCd) return;
    S.cdTimer = setInterval(function () {
      if (win.CUR_PAGE !== 'wash') { clearInterval(S.cdTimer); S.cdTimer = 0; return; }
      var cdEls = document.querySelectorAll('[data-uj-cd]');
      if (!cdEls.length) { clearInterval(S.cdTimer); S.cdTimer = 0; return; }
      for (var j = 0; j < cdEls.length; j++) {
        var el = cdEls[j];
        var did = el.getAttribute('data-uj-cd');
        var sec = liveRemainForDev(did, S.snaps[did]);
        if (sec === null) continue;
        el.textContent = el.getAttribute('data-uj-prefix') + fmtSec(sec);
      }
    }, 1000);
  }
  function startPoll() {
    stopPoll();
    if (win.CUR_PAGE !== 'wash' || !S.acc || !S.rec || S.rec.stage === 'COMPLETED') return;
    var rec = S.rec;
    var needImm = rec.immediateStart && rec.startAttempt !== 'blocked' && !orderRunning(rec.order) && (Date.now() - rec.createdAt <= IMMED_WINDOW_MS);
    var ms = needImm ? (Date.now() - S.activeSince < 20000 ? 2000 : 4000) : 10000;
    S.pollTimer = setTimeout(async function () {
      if (win.CUR_PAGE !== 'wash' || !S.acc || !S.rec || S.rec.stage === 'COMPLETED') return;
      try { await refreshOrder(); } catch (e) {}
      startPoll();
    }, ms);
  }

  /* ---------------------- Scanner & Manual Input ---------------------- */
  var SCAN_JOB_UJING = {
    head: '扫码添加 U净洗衣机',
    pasteText: '粘贴二维码或 18 位编号',
    tip: '对准洗衣机上的 U净二维码',
    miss: '这不是 U净洗衣机的二维码',
    match: function (text) {
      var qr = normQr(text);
      if (!qr) {
        var preview = String(text || '').trim().slice(0, 100);
        SCAN_JOB_UJING.miss = '暂未识别：' + (preview || '空内容') + '（可点下方手动粘贴或截图发开发者适配）';
        return null;
      }
      SCAN_JOB_UJING.miss = '这不是 U净洗衣机的二维码';
      return qr;
    },
    done: function (qr) {
      toastMsg('正在读取洗衣机信息…');
      readWasherByQr(qr).then(function (snap) {
        S.openDev = snap.id;
        paint();
        toastMsg('已添加：' + (snap.number || snap.title));
      }).catch(function (e) {
        toastMsg((e && e.message) || '读取洗衣机失败');
      });
    },
    paste: function () { promptManualAdd(); },
  };
  function openScan() {
    if (!S.acc) { toastMsg('请先登录 U净'); return; }
    if (typeof win.wtScanOpen === 'function') {
      win.wtScanOpen(SCAN_JOB_UJING);
    } else {
      promptManualAdd();
    }
  }
  function promptManualAdd() {
    if (!S.acc) { toastMsg('请先登录 U净'); return; }
    var raw = win.prompt('粘贴 U净二维码链接（https://q.ujing.com.cn/...）或 18 位编号：', '');
    if (!raw) return;
    readWasherByQr(raw).then(function (snap) {
      S.openDev = snap.id;
      paint();
      toastMsg('已添加：' + (snap.number || snap.title));
    }).catch(function (e) {
      toastMsg((e && e.message) || '添加失败');
    });
  }

  /* ---------------------- Render ---------------------- */
  function setLoginMsg(txt, bad) {
    var el = $('ujMsg');
    if (!el) return;
    el.hidden = !txt;
    el.textContent = txt || '';
    el.classList.toggle('bad', !!bad);
  }
  function renderOrderCard() {
    var box = $('ujOrderBox');
    if (!box) return;
    var rec = S.rec;
    if (!rec) { box.hidden = true; box.innerHTML = ''; return; }
    var o = rec.order;
    var statusTxt = rec.stage === 'CREATING' && !rec.orderId
      ? '下单结果待核对（请勿重复下单）'
      : (o ? orderLabel(o.status) : '正在同步订单…');
    var subParts = [rec.deviceLabel, rec.programName, o && o.priceYuan ? '¥' + o.priceYuan : fmtFen(rec.priceFen)].filter(Boolean);
    var cdLine = '';
    var cdAttr = '';
    if (o && o.remainSeconds != null && orderRunning(o)) {
      var remO = liveRemainForDev(rec.deviceId, null);
      cdLine = '剩余约 ' + fmtSec(remO != null ? remO : o.remainSeconds);
      cdAttr = ' data-uj-cd="' + esc(rec.deviceId) + '" data-uj-prefix="剩余约 "';
    } else if (o && o.countDown != null && orderUnpaid(o)) cdLine = '付款倒计时 ' + fmtSec(o.countDown);
    var note = rec.startMessage || '';

    var btns = '';
    if (rec.stage !== 'COMPLETED') {
      btns += '<button type="button" class="btn" id="ujOrdRefresh">刷新</button>';
      if (rec.orderId && o && orderUnpaid(o)) {
        btns += '<button type="button" class="btn primary" id="ujOrdPay">去支付宝付款</button>';
        btns += '<button type="button" class="btn" id="ujOrdCancel">取消订单</button>';
      }
      if (!rec.orderId || rec.startAttempt === 'blocked' || (rec.order && rec.order.status === '52')) {
        btns += '<button type="button" class="btn" id="ujOrdApp">打开 U净</button>';
      }
    } else {
      btns += '<button type="button" class="btn" id="ujOrdDismiss">收起</button>';
    }

    box.hidden = false;
    box.innerHTML =
      '<div class="card wtpad uj-order">' +
        '<div class="uj-ord-hd"><b>' + esc(statusTxt) + '</b>' +
        (cdLine ? '<span class="uj-cd"' + cdAttr + '>' + esc(cdLine) + '</span>' : '') + '</div>' +
        '<p class="sub">' + esc(subParts.join(' · ')) + '</p>' +
        (note ? '<p class="tip note">' + esc(note) + '</p>' : '') +
        '<div class="uj-btns">' + btns + '</div>' +
        (rec.stage !== 'COMPLETED'
          ? '<button type="button" class="uj-link" id="ujOrdClear">我已在官方 U净核对，清除本机记录</button>'
          : '') +
      '</div>';

    var bRef = $('ujOrdRefresh');
    if (bRef) bRef.onclick = function () {
      bRef.disabled = true;
      refreshOrder().catch(function (e) { toastMsg(e.message || '刷新失败'); }).finally(function () { bRef.disabled = false; });
    };
    var bPay = $('ujOrdPay');
    if (bPay) bPay.onclick = function () {
      bPay.disabled = true;
      payOrder().catch(function (e) { toastMsg(e.message || '拉起付款失败', 3500); }).finally(function () { bPay.disabled = false; });
    };
    var bCan = $('ujOrdCancel');
    if (bCan) bCan.onclick = function () {
      if (!confirm('确认取消这笔未付款订单？')) return;
      bCan.disabled = true;
      cancelOrder().catch(function (e) { toastMsg(e.message || '取消未确认'); }).finally(function () { bCan.disabled = false; });
    };
    var bApp = $('ujOrdApp');
    if (bApp) bApp.onclick = openUjingApp;
    var bDis = $('ujOrdDismiss');
    if (bDis) bDis.onclick = function () { saveRec(null); paint(); };
    var bClr = $('ujOrdClear');
    if (bClr) bClr.onclick = clearStuckRecord;
  }

  function renderDevs() {
    var box = $('ujDevs');
    if (!box) return;
    if (!S.devs.length) {
      box.innerHTML = '<div class="card uj-empty">还没有保存常用洗衣机。<br>点上方「扫码添加」扫一次宿舍楼下的 U净二维码即可。</div>';
      return;
    }
    box.innerHTML = S.devs.map(function (d) {
      var snap = S.snaps[d.id];
      var st = snap ? stateLabel(snap.state, snap.createEnabled, snap.activeOrderId) : { txt: '点刷新获取状态', cls: 'off' };
      // 空闲时不显示时间；洗衣中且拿到真实剩余时间时显示实时倒计时
      var isRunning = !!snap && (snap.state === 1 || (S.rec && S.rec.deviceId === d.id && orderRunning(S.rec.order)));
      var rem = isRunning ? liveRemainForDev(d.id, snap) : null;
      var badgeTxt = (isRunning && rem !== null) ? ('洗衣中 · ' + fmtSec(rem)) : st.txt;
      var badgeAttr = (isRunning && rem !== null)
        ? (' data-uj-cd="' + esc(d.id) + '" data-uj-prefix="洗衣中 · "') : '';
      var open = S.openDev === d.id;
      var progsHtml = '';
      if (open) {
        if (!snap || !snap.programs || !snap.programs.length) {
          progsHtml = '<p class="tip note">尚未读取到洗涤程序，请点击「刷新」</p>';
        } else {
          var picked = S.pickProg[d.id] || snap.programs[0].id;
          var pObj = snap.programs.filter(function (x) { return x.id === picked; })[0] || snap.programs[0];
          progsHtml =
            '<div class="uj-progs">' + snap.programs.map(function (p) {
              var on = p.id === pObj.id;
              return '<button type="button" class="uj-prog' + (on ? ' on' : '') + '" data-did="' + esc(d.id) + '" data-pid="' + p.id + '">' +
                '<b>' + esc(p.name) + '</b>' +
                '<span>' + p.minutes + ' 分钟 · ' + esc(fmtFen(p.priceFen)) + '</span>' +
              '</button>';
            }).join('') + '</div>' +
            (snap.moduleType === 7
              ? '<label class="uj-imm"><input type="checkbox" class="uj-imm-chk"' + (S.immMode ? ' checked' : '') + '><span>付款后立刻启动（仅限联网机型试用）</span></label>'
              : '') +
            (isRunning && rem === null && snap.timeDiag
              ? '<p class="tip note">服务端当前未返回剩余时间（字段：' + esc(snap.timeDiag) + '）</p>'
              : '') +
            '<div class="uj-btns">' +
              '<button type="button" class="btn primary uj-book" data-did="' + esc(d.id) + '"' + (snap.available ? '' : ' disabled') + '>' +
                (snap.available ? ('预约 · ' + esc(fmtFen(pObj.priceFen))) : esc(st.txt)) +
              '</button>' +
              '<button type="button" class="btn uj-refone" data-did="' + esc(d.id) + '">刷新</button>' +
              '<button type="button" class="btn uj-del" data-did="' + esc(d.id) + '">移除</button>' +
            '</div>';
        }
      }
      return '<div class="card uj-dev">' +
        '<button type="button" class="uj-dev-hd" data-did="' + esc(d.id) + '">' +
          '<span class="uj-dev-t"><b>' + esc(d.number || d.title || '洗衣机') + '</b>' +
          '<i>' + esc([d.store, d.title].filter(Boolean).join(' · ')) + '</i></span>' +
          '<span class="uj-badge ' + st.cls + '"' + badgeAttr + '>' + esc(badgeTxt) + '</span>' +
        '</button>' +
        (open ? '<div class="uj-dev-bd">' + progsHtml + '</div>' : '') +
      '</div>';
    }).join('');
  }

  function renderHist() {
    var box = $('ujHist');
    if (!box) return;
    if (!S.hist.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = '<div class="card pclist">' +
      '<button type="button" class="row tap" id="ujHistToggle">' +
        '<span class="k">最近订单（7 天内）</span>' +
        '<span class="rowend"><span class="v muted">' + S.hist.length + ' 笔</span>' +
        '<svg class="rowico cpchev' + (S.histOpen ? ' open' : '') + '" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></span>' +
      '</button>' +
      (S.histOpen
        ? '<div class="uj-hist-list">' + S.hist.map(function (h) {
            var dt = new Date(h.createdAt || 0);
            var ts = (dt.getMonth() + 1) + '/' + dt.getDate() + ' ' + String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0');
            return '<div class="uj-hi"><b>' + esc(h.programName || '洗衣') + ' · ' + esc(fmtFen(h.priceFen)) + '</b>' +
              '<span>' + esc([h.deviceLabel, h.label, ts].filter(Boolean).join(' · ')) + '</span></div>';
          }).join('') + '</div>'
        : '') +
    '</div>';
    $('ujHistToggle').onclick = function () { S.histOpen = !S.histOpen; renderHist(); };
  }

  function paint() {
    var lg = $('ujLogin');
    var bd = $('ujBoard');
    if (!lg || !bd) return;
    var on = !!(S.acc && S.acc.token);
    lg.hidden = on;
    bd.hidden = !on;
    if (!on) return;
    var ph = $('ujPhoneShown');
    if (ph) ph.textContent = maskPhone(S.acc.mobile);
    renderOrderCard();
    renderDevs();
    renderHist();
    ensureCdTimer();
  }

  function startCodeTimer() {
    if (S.codeTimer) clearInterval(S.codeTimer);
    S.codeWait = 60;
    var btn = $('ujSendCode');
    var tick = function () {
      if (!btn) return;
      if (S.codeWait <= 0) {
        clearInterval(S.codeTimer);
        S.codeTimer = 0;
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.disabled = true;
        btn.textContent = S.codeWait + ' 秒后重发';
        S.codeWait--;
      }
    };
    tick();
    S.codeTimer = setInterval(tick, 1000);
  }

  function bindOnce() {
    if (!$('ujBoard') || $('ujBoard').dataset.bound) return;
    $('ujBoard').dataset.bound = '1';

    var lastCid = '';
    var bSend = $('ujSendCode');
    if (bSend) bSend.addEventListener('click', async function () {
      var m = ($('ujPhone').value || '').trim();
      if (!/^1[0-9]{10}$/.test(m)) { setLoginMsg('请输入正确的 11 位手机号', true); return; }
      setLoginMsg('');
      bSend.disabled = true;
      try {
        lastCid = await sendCode(m);
        setLoginMsg('验证码已发送，请查收短信', false);
        startCodeTimer();
      } catch (e) {
        bSend.disabled = false;
        setLoginMsg(e.message || '发送验证码失败', true);
      }
    });
    var bGo = $('ujGo');
    if (bGo) bGo.addEventListener('click', async function () {
      var m = ($('ujPhone').value || '').trim();
      var c = ($('ujCode').value || '').trim();
      setLoginMsg('');
      bGo.disabled = true; bGo.textContent = '登录中…';
      try {
        await doLogin(m, c, lastCid);
        $('ujCode').value = '';
        paint();
        if (S.devs.length) refreshAllDevs();
      } catch (e) {
        setLoginMsg(e.message || '登录失败', true);
      } finally {
        bGo.disabled = false; bGo.textContent = '登录';
      }
    });
    var bScan = $('ujScanBtn');
    if (bScan) bScan.addEventListener('click', openScan);
    var bMan = $('ujManualBtn');
    if (bMan) bMan.addEventListener('click', promptManualAdd);
    var bOut = $('ujLogout');
    if (bOut) bOut.addEventListener('click', logout);
    var bOpen1 = $('ujOpenAppLogin');
    if (bOpen1) bOpen1.addEventListener('click', openUjingApp);
    var bOpen2 = $('ujOpenApp');
    if (bOpen2) bOpen2.addEventListener('click', openUjingApp);

    var devsBox = $('ujDevs');
    if (devsBox) devsBox.addEventListener('click', function (ev) {
      var t = ev.target;
      var immChk = t.closest ? t.closest('.uj-imm-chk') : null;
      if (immChk) { S.immMode = !!immChk.checked; return; }
      var progBtn = t.closest ? t.closest('.uj-prog') : null;
      if (progBtn) {
        S.pickProg[progBtn.dataset.did] = Number(progBtn.dataset.pid);
        renderDevs();
        return;
      }
      var delBtn = t.closest ? t.closest('.uj-del') : null;
      if (delBtn) {
        var did = delBtn.dataset.did;
        S.devs = S.devs.filter(function (x) { return x.id !== did; });
        delete S.snaps[did];
        if (S.openDev === did) S.openDev = '';
        saveDevs();
        renderDevs();
        return;
      }
      var refBtn = t.closest ? t.closest('.uj-refone') : null;
      if (refBtn) {
        var rDid = refBtn.dataset.did;
        var dev = S.devs.filter(function (x) { return x.id === rDid; })[0];
        if (dev && dev.qr) {
          refBtn.disabled = true;
          readWasherByQr(dev.qr).then(function () { renderDevs(); toastMsg('状态已更新'); })
            .catch(function (e) { toastMsg(e.message || '刷新失败'); })
            .finally(function () { refBtn.disabled = false; });
        }
        return;
      }
      var bookBtn = t.closest ? t.closest('.uj-book') : null;
      if (bookBtn) {
        var bDid = bookBtn.dataset.did;
        var snap = S.snaps[bDid];
        if (!snap || !snap.programs || !snap.programs.length) return;
        var pid = S.pickProg[bDid] || snap.programs[0].id;
        var pObj = snap.programs.filter(function (x) { return x.id === pid; })[0] || snap.programs[0];
        var tip = '确认预约「' + (snap.number || snap.title) + '」\n模式：' + pObj.name + '（' + pObj.minutes + ' 分钟）\n费用：' + fmtFen(pObj.priceFen)
          + (S.immMode && snap.moduleType === 7 ? '\n模式：付款后尝试立刻启动（试用）' : '\n（下单后跳转支付宝付款）');
        if (!confirm(tip)) return;
        bookBtn.disabled = true;
        createOrder(snap, pObj, S.immMode && snap.moduleType === 7)
          .catch(function (e) { toastMsg(e.message || '下单失败', 4000); paint(); })
          .finally(function () { bookBtn.disabled = false; });
        return;
      }
      var hd = t.closest ? t.closest('.uj-dev-hd') : null;
      if (hd) {
        var hDid = hd.dataset.did;
        S.openDev = (S.openDev === hDid) ? '' : hDid;
        renderDevs();
        if (S.openDev === hDid && !S.snaps[hDid]) {
          var hDev = S.devs.filter(function (x) { return x.id === hDid; })[0];
          if (hDev && hDev.qr) readWasherByQr(hDev.qr).then(renderDevs).catch(function (e) { toastMsg(e.message || '读取失败'); });
        }
      }
    });
  }

  function enter() {
    loadStore();
    bindOnce();
    paint();
    if (S.acc) {
      if (S.rec && S.rec.stage !== 'COMPLETED') refreshOrder().catch(function () {});
      if (S.devs.length) refreshAllDevs();
      startPoll();
    }
  }
  function refreshAll() {
    if (!S.acc) return;
    toastMsg('正在刷新 U净状态…');
    if (S.rec && S.rec.stage !== 'COMPLETED') refreshOrder().catch(function () {});
    refreshAllDevs();
  }
  function accRow() {
    if (!S.acc) loadStore();
    var on = !!(S.acc && S.acc.token);
    return {
      id: 'ujing',
      k: 'U净洗衣',
      on: on,
      text: on ? maskPhone(S.acc.mobile) + ' · 已登录' : '还没登录 · 查洗衣机与预约要用它',
      act: on ? '退出' : '登录',
    };
  }

  loadStore();
  win.Ujing = {
    enter: enter,
    refreshAll: refreshAll,
    stopPoll: stopPoll,
    logout: logout,
    accRow: accRow,
    openApp: openUjingApp,
  };
})(window);
