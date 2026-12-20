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
   - 充值操作仅跳转官方网页，不在本地构造支付参数。
   ------------------------------------------------------------------ */
(function (win) {
  'use strict';

  var STORE_KEY = 'nst.power.v1';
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
    areas: [],
    buildings: [],
    floors: [],
    rooms: [],
    saved: null,       // { areaId, areaName, buildId, compCode, buildName, floorId, floorName, roomId, roomName, lastRem, lastAt, channel, base }
    curRoomRem: '',
    inited: false,
    err: ''
  };

  function $(id) { return document.getElementById(id); }

  function toastMsg(msg, ms) {
    if (typeof win.toast === 'function') win.toast(msg, ms);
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

  async function tryProbeChannel(cand) {
    syncCookiesFor(cand.base);
    var apiUrl = cand.base + '/member/power/selectArea';
    var ref = cand.base + '/member/power';
    var r = parseJsonRes(await httpReq('GET', apiUrl, '', ref));
    if (r.ok) return { ok: true, cand: cand, areas: r.data };
    if (r.kind === 'auth') {
      // 复用已有 CASTGC / WebVPN 会话静默换票一次
      await httpReq('GET', cand.entry, '', cand.base + '/');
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

  function updateBrief() {
    var el = $('nstPowerBrief');
    if (!el) return;
    if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      el.textContent = (S.saved.roomName ? S.saved.roomName + ' · ' : '') + '剩余 ' + S.saved.lastRem + ' 度';
    } else {
      el.textContent = '查剩余电量 · 直连 / WebVPN';
    }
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

    if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      if (balVal) balVal.textContent = S.saved.lastRem;
      if (balRoom) balRoom.textContent = [S.saved.areaName, S.saved.buildName, S.saved.roomName].filter(Boolean).join(' · ') || '已保存宿舍';
      if (balTime) balTime.textContent = S.saved.lastAt ? ('更新于 ' + formatTime(S.saved.lastAt)) : '';
    } else if (S.curRoomRem) {
      if (balVal) balVal.textContent = S.curRoomRem;
      if (balRoom) balRoom.textContent = '当前选中房间（未保存默认）';
      if (balTime) balTime.textContent = '';
    } else {
      if (balVal) balVal.textContent = '--';
      if (balRoom) balRoom.textContent = '请选择并保存宿舍';
      if (balTime) balTime.textContent = '';
    }

    if (msgEl) msgEl.textContent = S.err || '';
    if (loginBox) loginBox.hidden = S.loggedIn;
    if (mainBox) mainBox.hidden = !S.loggedIn;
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
        var next = Object.assign({}, preset, {
          lastRem: rem,
          lastAt: Date.now(),
          channel: S.channel,
          base: S.activeBase
        });
        saveState(next);
      }
      renderUI();
    }
  }

  function onRoomChange() {
    var rv = ($('pwRoom') && $('pwRoom').value) || '';
    if (!rv) { S.curRoomRem = ''; renderUI(); return; }
    S.curRoomRem = String(rv).split(',')[1] || '';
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
      lastAt: Date.now(),
      channel: S.channel,
      base: S.activeBase
    };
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

  win.__powerWeb = async function (ok, powerBase) {
    if (!ok) {
      toastMsg('已取消电费登录');
      return;
    }
    if (powerBase && typeof powerBase === 'string') {
      var clean = powerBase.trim().replace(/\/+$/, '');
      if (/^https?:\/\//i.test(clean)) {
        S.activeBase = clean;
        S.channel = clean.indexOf('vpn.nynu.edu.cn') >= 0 ? 'vpn' : 'direct';
        syncCookiesFor(clean);
      }
    }
    S.mode = S.channel || 'auto';
    toastMsg('登录成功，正在读取电费…');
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
    b('pwArea', 'change', function () { onAreaChange(null); });
    b('pwBuild', 'change', function () { onBuildChange(null); });
    b('pwFloor', 'change', function () { onFloorChange(null); });
    b('pwRoom', 'change', onRoomChange);
  }

  function enter() {
    bindEvents();
    S.saved = loadSaved();
    renderUI();
    refresh(true);
  }

  win.Power = {
    enter: enter,
    refresh: refresh,
    updateBrief: updateBrief,
    loadSaved: loadSaved
  };

  // 启动后轻量刷新功能页摘要（不发网络请求）
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      S.saved = loadSaved();
      updateBrief();
    });
  } else {
    S.saved = loadSaved();
    updateBrief();
  }
})(window);
