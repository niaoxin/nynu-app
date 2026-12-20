/* 南师通 · 宿舍电费查询模块（支持校内直连 CAS + 校外 WrdVPN 双通道）
   ------------------------------------------------------------------
   基于南阳师范学院「随行校园」电费页面实测接口结构：
   - 认证：统一身份认证 CAS（与教务共用 CASTGC）
     直连：https://authserver.nynu.edu.cn/authserver/login?service=https%3A%2F%2Fdk.nynu.edu.cn%2FoutIndex%2Fpower
     WebVPN：https://vpn.nynu.edu.cn/login?cas_login=true → 自动进入 dk 代理前缀 /outIndex/power
   - 接口（明文 JSON，schoolId = "4"，code === 1 表示成功）：
     GET  <base>/member/power/selectArea
     POST <base>/member/power/buildings  (schoolId, areaId)
     POST <base>/member/power/floor      (schoolId, areaId, buildId, compCode)
     POST <base>/member/power/rooms      (schoolId, areaId, buildId, compCode, floorId)
          rooms[].value 格式为 "roomId,剩余电量"
   - 长期记录：按房间在本地保存每日剩余电量快照（最多保留 365 天，每天 1 条），
     基于相邻记录差值计算日消耗 / 本月累计消耗，自动识别充值上涨避免负值失真。
   - 充值操作仅跳转官方网页，不在本地构造支付参数。
   ------------------------------------------------------------------ */
(function (win) {
  'use strict';

  var STORE_KEY = 'nst.power.v1';
  var HIST_KEY = 'nst.power.hist.v1';
  var AUTO_TRY_KEY = 'nst.power.autotried.v1';
  var MAX_DAYS = 365;
  var SCHOOL_ID = '4';
  var DIRECT_BASE = 'https://dk.nynu.edu.cn';
  var DIRECT_LOGIN = 'https://authserver.nynu.edu.cn/authserver/login?service=' +
    encodeURIComponent(DIRECT_BASE + '/outIndex/power');
  var VPN_BASE = 'https://vpn.nynu.edu.cn/https/77726476706e69737468656265737421f4fc0f923e3e7d1e7b0c9ce29b5b';
  var VPN_LOGIN = 'https://vpn.nynu.edu.cn/login?cas_login=true';

  var S = {
    mode: 'auto',      // 'auto' | 'vpn' | 'direct'
    activeBase: '',
    channel: '',       // 'vpn' | 'direct'
    loggedIn: false,
    busy: false,
    autoRunning: false,
    areas: [],
    buildings: [],
    floors: [],
    rooms: [],
    saved: null,
    curRoomRem: '',
    curRoomKey: '',
    inited: false,
    err: ''
  };

  function $(id) { return document.getElementById(id); }

  function toastMsg(msg, ms) {
    if (typeof win.toast === 'function') win.toast(msg, ms);
  }

  function todayKey(ts) {
    var d = ts ? new Date(ts) : new Date();
    var y = d.getFullYear();
    var m = ('0' + (d.getMonth() + 1)).slice(-2);
    var day = ('0' + d.getDate()).slice(-2);
    return y + '-' + m + '-' + day;
  }

  function dayDiff(d1, d2) {
    var t1 = Date.parse(d1 + 'T00:00:00');
    var t2 = Date.parse(d2 + 'T00:00:00');
    if (isNaN(t1) || isNaN(t2)) return 0;
    return Math.round((t2 - t1) / 86400000);
  }

  function roomKeyOf(obj) {
    if (!obj || !obj.areaId || !obj.buildId || !obj.roomId) return '';
    return [obj.areaId, obj.buildId, obj.compCode || '', obj.floorId || '', obj.roomId].join('|');
  }

  function loadSaved() {
    try {
      var raw = win.localStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveState(obj) {
    S.saved = obj || null;
    try {
      if (obj) win.localStorage.setItem(STORE_KEY, JSON.stringify(obj));
      else win.localStorage.removeItem(STORE_KEY);
    } catch (e) { /* ignore */ }
    updateBrief();
  }

  function loadAllHist() {
    try {
      var raw = win.localStorage.getItem(HIST_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) { return {}; }
  }

  function saveAllHist(map) {
    try { win.localStorage.setItem(HIST_KEY, JSON.stringify(map || {})); }
    catch (e) { /* ignore */ }
  }

  function parseNum(v) {
    var n = parseFloat(String(v == null ? '' : v).replace(/[^\d.\-]/g, ''));
    return isNaN(n) ? null : n;
  }

  /** 记录某房间当日剩余电量（同一天重复查询仅更新当日最新读数，保留最近 365 天）。 */
  function recordSnapshot(roomInfo, remRaw, ts) {
    var key = roomKeyOf(roomInfo);
    var val = parseNum(remRaw);
    if (!key || val === null) return false;
    var now = ts || Date.now();
    var dk = todayKey(now);
    var all = loadAllHist();
    var list = Array.isArray(all[key]) ? all[key] : [];
    var found = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].d === dk) {
        list[i].rem = Math.round(val * 100) / 100;
        list[i].ts = now;
        found = true;
        break;
      }
    }
    if (!found) {
      list.push({ d: dk, rem: Math.round(val * 100) / 100, ts: now });
    }
    list.sort(function (a, b) { return a.d < b.d ? -1 : (a.d > b.d ? 1 : 0); });
    if (list.length > MAX_DAYS) {
      list = list.slice(list.length - MAX_DAYS);
    }
    all[key] = list;
    saveAllHist(all);
    return true;
  }

  function getRoomHist(roomKey) {
    if (!roomKey) return [];
    var all = loadAllHist();
    var list = Array.isArray(all[roomKey]) ? all[roomKey].slice() : [];
    list.sort(function (a, b) { return a.d < b.d ? -1 : (a.d > b.d ? 1 : 0); });
    return list;
  }

  function clearRoomHist(roomKey) {
    if (!roomKey) return;
    var all = loadAllHist();
    if (Object.prototype.hasOwnProperty.call(all, roomKey)) {
      delete all[roomKey];
      saveAllHist(all);
    }
  }

  /** 计算某个房间的日消耗、本月消耗与逐日明细（忽略充值上涨跳变）。 */
  function computeStats(roomKey, nowTs) {
    var list = getRoomHist(roomKey);
    var curMonth = todayKey(nowTs).slice(0, 7);
    var days = list.length;
    var rows = [];
    var monthUsed = 0;
    var monthSpanDays = 0;
    var monthHasRecharge = false;
    var latestDelta = null; // { value, perDay, span, recharged }

    for (var i = 0; i < list.length; i++) {
      var cur = list[i];
      if (i === 0) {
        rows.push({ d: cur.d, rem: cur.rem, ts: cur.ts, kind: 'first', diff: 0, span: 0 });
        continue;
      }
      var prev = list[i - 1];
      var span = Math.max(1, dayDiff(prev.d, cur.d));
      var drop = Math.round((prev.rem - cur.rem) * 100) / 100;
      if (drop < 0) {
        rows.push({ d: cur.d, rem: cur.rem, ts: cur.ts, kind: 'recharge', diff: Math.abs(drop), span: span });
        if (cur.d.slice(0, 7) === curMonth) monthHasRecharge = true;
        if (i === list.length - 1) {
          latestDelta = { value: Math.abs(drop), perDay: null, span: span, recharged: true };
        }
      } else {
        rows.push({ d: cur.d, rem: cur.rem, ts: cur.ts, kind: 'use', diff: drop, span: span });
        if (cur.d.slice(0, 7) === curMonth) {
          monthUsed += drop;
          monthSpanDays += span;
        }
        if (i === list.length - 1) {
          latestDelta = { value: drop, perDay: drop / span, span: span, recharged: false };
        }
      }
    }
    monthUsed = Math.round(monthUsed * 100) / 100;
    var monthEst = null;
    if (monthSpanDays >= 2 && monthUsed >= 0) {
      var dObj = nowTs ? new Date(nowTs) : new Date();
      var daysInMonth = new Date(dObj.getFullYear(), dObj.getMonth() + 1, 0).getDate();
      monthEst = Math.round((monthUsed / monthSpanDays) * daysInMonth * 10) / 10;
    }

    rows.reverse(); // 最新在最前
    return {
      days: days,
      rows: rows,
      latestDelta: latestDelta,
      monthUsed: monthUsed,
      monthSpanDays: monthSpanDays,
      monthHasRecharge: monthHasRecharge,
      monthEst: monthEst
    };
  }

  function hasTodayRecord(roomKey) {
    if (!roomKey) return false;
    var dk = todayKey();
    var list = getRoomHist(roomKey);
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].d === dk) return true;
    }
    return false;
  }

  function encForm(obj) {
    var parts = [];
    for (var k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== null) {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(obj[k])));
      }
    }
    return parts.join('&');
  }

  function httpReq(method, url, body, referer) {
    if (win.NativeApi && typeof win.NativeApi.httpRaw === 'function') {
      var headers = referer ? { Referer: referer } : null;
      return win.NativeApi.httpRaw(method, url, body || '', headers);
    }
    return Promise.reject(new Error('请在南师通安卓端中使用电费查询'));
  }

  function syncCookiesFor(base) {
    if (win.Android && typeof win.Android.syncCookies === 'function') {
      try {
        win.Android.syncCookies('https://authserver.nynu.edu.cn/authserver/');
        win.Android.syncCookies('https://dk.nynu.edu.cn/');
        if (base && base.indexOf('vpn.nynu.edu.cn') >= 0) {
          win.Android.syncCookies('https://vpn.nynu.edu.cn/');
        }
        if (base) win.Android.syncCookies(base + '/');
      } catch (e) { /* ignore */ }
    }
  }

  function parseJsonRes(r) {
    if (!r || !r.status) return { ok: false, kind: 'net', error: (r && r.error) || '网络连接失败' };
    var url = String(r.url || '');
    var body = String(r.body || '').trim();
    if (/authserver\.nynu\.edu\.cn|vpn\.nynu\.edu\.cn\/login|cas_login=true|\/users\/sign_in/i.test(url)) {
      return { ok: false, kind: 'auth', error: '登录态已过期' };
    }
    if (!body || body.charAt(0) === '<') {
      if (r.status === 401 || r.status === 403 || /统一身份认证|登录/.test(body)) {
        return { ok: false, kind: 'auth', error: '需要登录' };
      }
      return { ok: false, kind: 'parse', error: '返回不是 JSON（HTTP ' + r.status + '）' };
    }
    try {
      var j = JSON.parse(body);
      if (j && (j.code === 1 || j.code === '1')) return { ok: true, data: j.data || [] };
      return { ok: false, kind: 'api', error: (j && j.msg) || '接口返回异常' };
    } catch (e) {
      return { ok: false, kind: 'parse', error: '解析失败' };
    }
  }

  function candidateChannels() {
    var preferVpn = true;
    try {
      if (win.NynuAdapter && typeof win.NynuAdapter.loadConfig === 'function') {
        preferVpn = !!win.NynuAdapter.loadConfig().useWebvpn;
      }
    } catch (e) { /* ignore */ }
    var vpnBase = (S.saved && S.saved.channel === 'vpn' && S.saved.base) ? S.saved.base : VPN_BASE;
    var vpn = { ch: 'vpn', base: vpnBase, loginUrl: VPN_LOGIN, entry: vpnBase + '/outIndex/power' };
    var dir = { ch: 'direct', base: DIRECT_BASE, loginUrl: DIRECT_LOGIN, entry: DIRECT_LOGIN };
    if (S.mode === 'vpn') return [vpn];
    if (S.mode === 'direct') return [dir];
    return preferVpn ? [vpn, dir] : [dir, vpn];
  }

  var _exSeq = 1;
  var _exWait = {};
  win.__powerExDone = function (id, raw) {
    var cb = _exWait[id];
    if (!cb) return;
    delete _exWait[id];
    try { cb.resolve(typeof raw === 'string' ? JSON.parse(raw) : raw); }
    catch (e) { cb.resolve({ ok: false, status: 0, error: '解析换票结果失败' }); }
  };

  function powerExchangeNative(entryUrl, baseUrl) {
    if (!win.Android || typeof win.Android.powerExchange !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var id = _exSeq++;
      var timer = setTimeout(function () {
        if (_exWait[id]) {
          delete _exWait[id];
          resolve({ ok: false, status: 0, error: '换票超时' });
        }
      }, 25000);
      _exWait[id] = {
        resolve: function (v) { clearTimeout(timer); resolve(v); }
      };
      try {
        win.Android.powerExchange(id, entryUrl, baseUrl || '');
      } catch (e) {
        clearTimeout(timer);
        delete _exWait[id];
        resolve({ ok: false, status: 0, error: (e && e.message) || String(e) });
      }
    });
  }

  async function tryProbeChannel(cand) {
    syncCookiesFor(cand.base);
    var apiUrl = cand.base + '/member/power/selectArea';
    var ref = cand.base + '/member/power';
    var r = parseJsonRes(await httpReq('GET', apiUrl, '', ref));
    if (r.ok) return { ok: true, cand: cand, areas: r.data };
    if (r.kind === 'auth') {
      // 优先走原生多跳换票（纯 HttpURLConnection，不带 WebView 的 X-Requested-With，避免 Nginx 403）
      var ex = await powerExchangeNative(cand.entry, cand.base);
      if (ex && !ex.ok && ex.status >= 400) {
        return { ok: false, kind: 'http', error: ex.error || ('HTTP ' + ex.status), cand: cand };
      }
      if (!ex) {
        await httpReq('GET', cand.entry, '', cand.base + '/');
      }
      syncCookiesFor(cand.base);
      r = parseJsonRes(await httpReq('GET', apiUrl, '', ref));
      if (r.ok) return { ok: true, cand: cand, areas: r.data };
    }
    return { ok: false, kind: r.kind, error: r.error, cand: cand };
  }

  async function ensureSession() {
    var cands = candidateChannels();
    var lastErr = { kind: 'auth', error: '请先登录统一身份认证' };
    for (var i = 0; i < cands.length; i++) {
      try {
        var p = await tryProbeChannel(cands[i]);
        if (p.ok) {
          S.activeBase = p.cand.base;
          S.channel = p.cand.ch;
          S.loggedIn = true;
          S.areas = p.areas || [];
          S.err = '';
          return { ok: true, areas: S.areas };
        }
        lastErr = p;
      } catch (e) {
        lastErr = { kind: 'net', error: (e && e.message) || String(e) };
      }
    }
    S.loggedIn = false;
    S.err = lastErr.error || '暂时连不上电费系统';
    return { ok: false, kind: lastErr.kind || 'auth', error: S.err };
  }

  async function fetchBuildings(areaId) {
    var r = await httpReq(
      'POST',
      S.activeBase + '/member/power/buildings',
      encForm({ schoolId: SCHOOL_ID, areaId: areaId }),
      S.activeBase + '/member/power'
    );
    return parseJsonRes(r);
  }

  async function fetchFloors(areaId, buildId, compCode) {
    var r = await httpReq(
      'POST',
      S.activeBase + '/member/power/floor',
      encForm({ schoolId: SCHOOL_ID, areaId: areaId, buildId: buildId, compCode: compCode }),
      S.activeBase + '/member/power'
    );
    return parseJsonRes(r);
  }

  async function fetchRooms(areaId, buildId, compCode, floorId) {
    var r = await httpReq(
      'POST',
      S.activeBase + '/member/power/rooms',
      encForm({ schoolId: SCHOOL_ID, areaId: areaId, buildId: buildId, compCode: compCode, floorId: floorId }),
      S.activeBase + '/member/power'
    );
    return parseJsonRes(r);
  }

  function formatTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    var hh = ('0' + d.getHours()).slice(-2);
    var mm = ('0' + d.getMinutes()).slice(-2);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
  }

  function activeRoomKey() {
    if (S.curRoomKey) return S.curRoomKey;
    return roomKeyOf(S.saved);
  }

  function updateBrief() {
    var el = $('nstPowerBrief');
    if (!el) return;
    if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      var st = computeStats(roomKeyOf(S.saved));
      var extra = '';
      if (st.latestDelta && !st.latestDelta.recharged) {
        extra = ' · ' + (st.latestDelta.span === 1 ? '今日约 ' : '日均约 ') + st.latestDelta.perDay.toFixed(2);
      }
      el.textContent = (S.saved.roomName ? S.saved.roomName + ' · ' : '') + '剩 ' + S.saved.lastRem + ' 度' + extra;
    } else {
      el.textContent = '查剩余电量 · 直连 / WebVPN';
    }
  }

  function renderHistoryAndStats() {
    var rk = activeRoomKey();
    var st = computeStats(rk);
    var dLbl = $('pwStatDayLbl');
    var dVal = $('pwStatDay');
    var mVal = $('pwStatMonth');
    var mNote = $('pwStatNote');
    var cVal = $('pwStatCount');
    var listEl = $('pwHistList');
    var clearBtn = $('pwHistClear');

    if (dLbl && dVal) {
      if (!st.latestDelta) {
        dLbl.textContent = '每日消耗';
        dVal.textContent = '记录中';
      } else if (st.latestDelta.recharged) {
        dLbl.textContent = '最近变动';
        dVal.textContent = '已充值';
      } else if (st.latestDelta.span === 1) {
        dLbl.textContent = '今日消耗';
        dVal.textContent = st.latestDelta.value.toFixed(2) + ' 度';
      } else {
        dLbl.textContent = '日均消耗';
        dVal.textContent = st.latestDelta.perDay.toFixed(2) + ' 度';
      }
    }

    if (mVal) {
      if (st.monthSpanDays >= 1) {
        mVal.textContent = st.monthUsed.toFixed(2) + ' 度';
      } else {
        mVal.textContent = '记录中';
      }
    }
    if (cVal) cVal.textContent = st.days + ' 天';

    if (mNote) {
      var notes = [];
      if (st.days < 2) {
        notes.push('明天再次查询后自动计算每日与每月消耗');
      } else {
        if (st.monthEst !== null) notes.push('按当前日均估算约 ' + st.monthEst + ' 度/月');
        if (st.monthHasRecharge) notes.push('已自动剔除充值上涨区间');
      }
      notes.push('每天自动记录 1 次，数据仅存本机');
      mNote.textContent = notes.join(' · ');
    }

    if (clearBtn) clearBtn.hidden = st.rows.length === 0;
    if (!listEl) return;
    if (!st.rows.length) {
      listEl.innerHTML = '<div class="pw-hist-empty">暂无该房间的电费记录，选择房间后将自动长期保存。</div>';
      return;
    }
    var showRows = st.rows.slice(0, 30);
    var html = '';
    for (var i = 0; i < showRows.length; i++) {
      var r = showRows[i];
      var deltaHtml = '';
      if (r.kind === 'first') {
        deltaHtml = '<span class="pw-delta pw-delta-muted">首次记录</span>';
      } else if (r.kind === 'recharge') {
        deltaHtml = '<span class="pw-delta pw-delta-add">+' + r.diff.toFixed(2) + ' 充值</span>';
      } else if (r.span > 1) {
        deltaHtml = '<span class="pw-delta">-' + r.diff.toFixed(2) + '（' + r.span + '天）</span>';
      } else {
        deltaHtml = '<span class="pw-delta">-' + r.diff.toFixed(2) + ' 度</span>';
      }
      html += '<div class="pw-hist-row">' +
        '<span class="pw-hist-date">' + r.d + '</span>' +
        '<span class="pw-hist-rem">' + r.rem.toFixed(2) + ' 度</span>' +
        deltaHtml +
      '</div>';
    }
    listEl.innerHTML = html;
  }

  function renderUI() {
    var loginBox = $('pwLoginBox');
    var mainBox = $('pwMainBox');
    var chTag = $('pwChannelTag');
    var balVal = $('pwBalVal');
    var balRoom = $('pwBalRoom');
    var balTime = $('pwBalTime');
    var msgEl = $('pwStatusMsg');

    if (chTag) {
      chTag.textContent = S.channel === 'vpn' ? 'WebVPN' : (S.channel === 'direct' ? '校内直连' : '双通道自动');
    }

    if (S.curRoomRem && (!S.saved || S.curRoomKey !== roomKeyOf(S.saved))) {
      if (balVal) balVal.textContent = S.curRoomRem;
      if (balRoom) balRoom.textContent = '当前选中房间（点「保存为默认宿舍」长期跟踪）';
      if (balTime) balTime.textContent = '';
    } else if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      if (balVal) balVal.textContent = S.saved.lastRem;
      if (balRoom) balRoom.textContent = [S.saved.areaName, S.saved.buildName, S.saved.roomName].filter(Boolean).join(' · ') || '已保存宿舍';
      if (balTime) balTime.textContent = S.saved.lastAt ? ('更新于 ' + formatTime(S.saved.lastAt)) : '';
    } else {
      if (balVal) balVal.textContent = '--';
      if (balRoom) balRoom.textContent = '请选择并保存宿舍';
      if (balTime) balTime.textContent = '';
    }

    if (msgEl) msgEl.textContent = S.err || '';
    if (loginBox) loginBox.hidden = S.loggedIn;
    if (mainBox) mainBox.hidden = !S.loggedIn;
    renderHistoryAndStats();
  }

  function fillSelect(sel, list, placeholder, getVal, getText, selectedVal) {
    if (!sel) return;
    sel.innerHTML = '';
    var opt0 = document.createElement('option');
    opt0.value = '';
    opt0.textContent = placeholder;
    sel.appendChild(opt0);
    for (var i = 0; i < (list || []).length; i++) {
      var item = list[i];
      var op = document.createElement('option');
      op.value = String(getVal(item));
      op.textContent = String(getText(item));
      if (selectedVal !== undefined && String(selectedVal) === op.value) op.selected = true;
      sel.appendChild(op);
    }
  }

  async function onAreaChange(preset) {
    var areaId = preset ? preset.areaId : (($('pwArea') && $('pwArea').value) || '');
    S.buildings = []; S.floors = []; S.rooms = [];
    fillSelect($('pwBuild'), [], '请选择楼栋', function () {}, function () {});
    fillSelect($('pwFloor'), [], '请选择楼层', function () {}, function () {});
    fillSelect($('pwRoom'), [], '请选择房间', function () {}, function () {});
    if (!areaId) return;
    var r = await fetchBuildings(areaId);
    if (!r.ok) { toastMsg(r.error || '加载楼栋失败'); return; }
    S.buildings = r.data || [];
    var selVal = preset ? (preset.buildId + ',' + preset.compCode) : '';
    fillSelect($('pwBuild'), S.buildings, '请选择楼栋',
      function (x) { return x.value; }, function (x) { return x.title; }, selVal);
    if (selVal && $('pwBuild').value === selVal) await onBuildChange(preset);
  }

  async function onBuildChange(preset) {
    var areaId = preset ? preset.areaId : (($('pwArea') && $('pwArea').value) || '');
    var raw = preset ? (preset.buildId + ',' + preset.compCode) : (($('pwBuild') && $('pwBuild').value) || '');
    S.floors = []; S.rooms = [];
    fillSelect($('pwFloor'), [], '请选择楼层', function () {}, function () {});
    fillSelect($('pwRoom'), [], '请选择房间', function () {}, function () {});
    if (!areaId || !raw) return;
    var parts = raw.split(',');
    var r = await fetchFloors(areaId, parts[0], parts[1] || '');
    if (!r.ok) { toastMsg(r.error || '加载楼层失败'); return; }
    S.floors = r.data || [];
    var selFloor = preset ? preset.floorId : '';
    fillSelect($('pwFloor'), S.floors, '请选择楼层',
      function (x) { return x.floorId; }, function (x) { return x.floorName; }, selFloor);
    if (selFloor && $('pwFloor').value === selFloor) await onFloorChange(preset);
  }

  async function onFloorChange(preset) {
    var areaId = preset ? preset.areaId : (($('pwArea') && $('pwArea').value) || '');
    var raw = preset ? (preset.buildId + ',' + preset.compCode) : (($('pwBuild') && $('pwBuild').value) || '');
    var floorId = preset ? preset.floorId : (($('pwFloor') && $('pwFloor').value) || '');
    S.rooms = [];
    fillSelect($('pwRoom'), [], '请选择房间', function () {}, function () {});
    if (!areaId || !raw || !floorId) return;
    var parts = raw.split(',');
    var r = await fetchRooms(areaId, parts[0], parts[1] || '', floorId);
    if (!r.ok) { toastMsg(r.error || '加载房间失败'); return; }
    S.rooms = r.data || [];
    var targetVal = '';
    if (preset && preset.roomId) {
      for (var i = 0; i < S.rooms.length; i++) {
        if (String(S.rooms[i].value || '').split(',')[0] === String(preset.roomId)) {
          targetVal = S.rooms[i].value;
          break;
        }
      }
    }
    fillSelect($('pwRoom'), S.rooms, '请选择房间',
      function (x) { return x.value; }, function (x) { return x.title; }, targetVal);
    if (targetVal) {
      var rem = String(targetVal).split(',')[1] || '';
      S.curRoomRem = rem;
      if (preset) {
        var now = Date.now();
        S.curRoomKey = roomKeyOf(preset);
        recordSnapshot(preset, rem, now);
        var next = Object.assign({}, preset, {
          lastRem: rem,
          lastAt: now,
          channel: S.channel,
          base: S.activeBase
        });
        saveState(next);
      }
      renderUI();
    }
  }

  function onRoomChange() {
    var aSel = $('pwArea'), bSel = $('pwBuild'), fSel = $('pwFloor'), rSel = $('pwRoom');
    var rv = (rSel && rSel.value) || '';
    if (!rv) { S.curRoomRem = ''; S.curRoomKey = ''; renderUI(); return; }
    var rp = rv.split(',');
    var bp = ((bSel && bSel.value) || '').split(',');
    var rem = rp[1] || '';
    var info = {
      areaId: (aSel && aSel.value) || '',
      buildId: bp[0] || '',
      compCode: bp[1] || '',
      floorId: (fSel && fSel.value) || '',
      roomId: rp[0] || ''
    };
    S.curRoomRem = rem;
    S.curRoomKey = roomKeyOf(info);
    // 选中房间即记录当日电费快照（长期保留每个查过的房间记录）
    recordSnapshot(info, rem, Date.now());
    renderUI();
  }

  function saveCurrentRoom() {
    var aSel = $('pwArea'), bSel = $('pwBuild'), fSel = $('pwFloor'), rSel = $('pwRoom');
    if (!aSel || !aSel.value || !bSel.value || !fSel.value || !rSel.value) {
      toastMsg('请先完整选择校区、楼栋、楼层与房间');
      return;
    }
    var bp = bSel.value.split(',');
    var rp = rSel.value.split(',');
    var now = Date.now();
    var next = {
      areaId: aSel.value,
      areaName: aSel.options[aSel.selectedIndex].textContent,
      buildId: bp[0],
      compCode: bp[1] || '',
      buildName: bSel.options[bSel.selectedIndex].textContent,
      floorId: fSel.value,
      floorName: fSel.options[fSel.selectedIndex].textContent,
      roomId: rp[0],
      roomName: rSel.options[rSel.selectedIndex].textContent,
      lastRem: rp[1] || '',
      lastAt: now,
      channel: S.channel,
      base: S.activeBase
    };
    S.curRoomKey = roomKeyOf(next);
    S.curRoomRem = next.lastRem;
    recordSnapshot(next, next.lastRem, now);
    saveState(next);
    renderUI();
    toastMsg('已保存默认宿舍，当前剩余 ' + (next.lastRem || '--') + ' 度');
  }

  async function refresh(quiet) {
    if (S.busy) return;
    S.busy = true;
    S.err = '';
    if (!quiet) renderUI();
    try {
      var ses = await ensureSession();
      if (!ses.ok) {
        S.busy = false;
        renderUI();
        if (!quiet) toastMsg(ses.error || '请先登录');
        return;
      }
      fillSelect($('pwArea'), S.areas, '请选择校区',
        function (x) { return x.areaID; }, function (x) { return x.areaName; },
        S.saved ? S.saved.areaId : '');
      if (S.saved && S.saved.areaId && $('pwArea') && $('pwArea').value === String(S.saved.areaId)) {
        await onAreaChange(S.saved);
      }
      renderUI();
    } catch (e) {
      S.err = (e && e.message) || String(e);
      renderUI();
    } finally {
      S.busy = false;
    }
  }

  /** 每天静默自动查询 1 次已保存宿舍电量（无弹窗打扰，失败至少间隔 1 小时再试）。 */
  async function autoCheckDaily() {
    if (S.autoRunning || S.busy) return;
    S.saved = loadSaved();
    var rk = roomKeyOf(S.saved);
    if (!rk || hasTodayRecord(rk)) return;
    var dk = todayKey();
    try {
      var raw = win.localStorage.getItem(AUTO_TRY_KEY);
      if (raw) {
        var meta = JSON.parse(raw);
        if (meta && meta.d === dk && (Date.now() - (meta.at || 0)) < 3600 * 1000) {
          return;
        }
      }
    } catch (e) { /* ignore */ }
    if (!win.NativeApi || typeof win.NativeApi.httpRaw !== 'function') return;

    S.autoRunning = true;
    try {
      win.localStorage.setItem(AUTO_TRY_KEY, JSON.stringify({ d: dk, at: Date.now() }));
      var ses = await ensureSession();
      if (!ses.ok) return;
      var rr = await fetchRooms(S.saved.areaId, S.saved.buildId, S.saved.compCode || '', S.saved.floorId);
      if (!rr.ok) return;
      var list = rr.data || [];
      for (var i = 0; i < list.length; i++) {
        var parts = String(list[i].value || '').split(',');
        if (parts[0] === String(S.saved.roomId)) {
          var rem = parts[1] || '';
          var now = Date.now();
          recordSnapshot(S.saved, rem, now);
          saveState(Object.assign({}, S.saved, {
            lastRem: rem,
            lastAt: now,
            channel: S.channel,
            base: S.activeBase
          }));
          if ($('page-power') && !$('page-power').hidden) renderUI();
          break;
        }
      }
    } catch (e) { /* silent */ }
    finally { S.autoRunning = false; }
  }

  function openLogin(prefer) {
    var url = prefer === 'direct' ? DIRECT_LOGIN : VPN_LOGIN;
    var title = prefer === 'direct' ? '宿舍电费登录（校内直连）' : '宿舍电费登录（WebVPN）';
    if (win.Android && typeof win.Android.openPowerLogin === 'function') {
      var err = String(win.Android.openPowerLogin(url, title) || '');
      if (err) toastMsg('打不开登录页：' + err);
      else toastMsg(prefer === 'direct' ? '正在打开统一身份认证…' : '正在打开 WebVPN，登完自动进入电费页');
      return;
    }
    toastMsg('请在南师通安卓端中打开电费登录');
  }

  function openRechargePage() {
    var base = S.activeBase || ((S.saved && S.saved.base) ? S.saved.base : '');
    if (!base) {
      base = (win.NynuAdapter && win.NynuAdapter.loadConfig().useWebvpn) ? VPN_BASE : DIRECT_BASE;
    }
    var url = base + '/member/power';
    if (win.Android && typeof win.Android.openWeb === 'function') {
      var err = String(win.Android.openWeb(url, '官方电费充值') || '');
      if (err) toastMsg('打不开充值页：' + err);
      return;
    }
    toastMsg('请在南师通安卓端中打开官方充值页');
  }

  async function onClearHist() {
    var rk = activeRoomKey();
    if (!rk) return;
    if (typeof win.askConfirm === 'function') {
      var ok = await win.askConfirm('清空该房间记录？', '清空后每日与每月消耗将从明天重新累计。', '清空', true);
      if (!ok) return;
    }
    clearRoomHist(rk);
    renderUI();
    updateBrief();
    toastMsg('已清空该房间电费记录');
  }

  win.__powerWeb = async function (ok, powerInfo) {
    if (!ok) {
      toastMsg('已取消电费登录');
      return;
    }
    var raw = typeof powerInfo === 'string' ? powerInfo.trim() : '';
    var targetEntry = '';
    var targetBase = '';
    if (raw.indexOf('ticket:') === 0) {
      targetEntry = raw.slice(7);
      var idx = targetEntry.toLowerCase().indexOf('/outindex/power');
      if (idx > 0) targetBase = targetEntry.slice(0, idx);
    } else if (raw.indexOf('vpn:') === 0) {
      targetEntry = raw.slice(4);
      var vIdx = targetEntry.toLowerCase().indexOf('/outindex/power');
      if (vIdx > 0) targetBase = targetEntry.slice(0, vIdx);
    } else if (/^https?:\/\//i.test(raw)) {
      targetBase = raw.replace(/\/+$/, '');
      targetEntry = targetBase + '/outIndex/power';
    }

    if (targetBase) {
      S.activeBase = targetBase;
      S.channel = targetBase.indexOf('vpn.nynu.edu.cn') >= 0 ? 'vpn' : 'direct';
    }

    toastMsg('登录成功，正在无头换票读取电费…');
    if (targetEntry) {
      var ex = await powerExchangeNative(targetEntry, targetBase);
      if (ex && ex.ok && ex.base) {
        S.activeBase = ex.base;
        S.channel = ex.base.indexOf('vpn.nynu.edu.cn') >= 0 ? 'vpn' : 'direct';
      } else if (ex && !ex.ok && ex.status >= 400) {
        S.err = '服务端拒绝了电费入口（' + (ex.error || ('HTTP ' + ex.status)) + '）';
        renderUI();
        toastMsg(S.err, 5000);
        return;
      }
      syncCookiesFor(S.activeBase || targetBase);
    }

    S.mode = S.channel || 'auto';
    await refresh(true);
    S.mode = 'auto';
  };

  function bindEvents() {
    if (S.inited) return;
    S.inited = true;
    var b = function (id, ev, fn) { var el = $(id); if (el) el.addEventListener(ev, fn); };
    b('pwBack', 'click', function () { if (typeof win.switchTab === 'function') win.switchTab('campus'); });
    b('pwRefresh', 'click', function () { refresh(false); });
    b('pwBtnRefreshCard', 'click', function () { refresh(false); });
    b('pwLoginVpn', 'click', function () { openLogin('vpn'); });
    b('pwLoginDirect', 'click', function () { openLogin('direct'); });
    b('pwRecharge', 'click', openRechargePage);
    b('pwSaveRoom', 'click', saveCurrentRoom);
    b('pwHistClear', 'click', onClearHist);
    b('pwArea', 'change', function () { onAreaChange(null); });
    b('pwBuild', 'change', function () { onBuildChange(null); });
    b('pwFloor', 'change', function () { onFloorChange(null); });
    b('pwRoom', 'change', onRoomChange);
  }

  function enter() {
    bindEvents();
    S.saved = loadSaved();
    S.curRoomKey = roomKeyOf(S.saved);
    renderUI();
    refresh(true);
  }

  win.Power = {
    enter: enter,
    refresh: refresh,
    autoCheckDaily: autoCheckDaily,
    updateBrief: updateBrief,
    loadSaved: loadSaved,
    recordSnapshot: recordSnapshot,
    computeStats: computeStats,
    getRoomHist: getRoomHist
  };

  function boot() {
    S.saved = loadSaved();
    updateBrief();
    // 延迟 4s 静默尝试当日 1 次记录（不卡冷启动）
    setTimeout(autoCheckDaily, 4000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
