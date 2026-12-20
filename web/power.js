/* 南师通 · 宿舍电费记录与统计模块
   ------------------------------------------------------------------
   说明：
   - 经实测，纯校园网 Wi-Fi 与手机浏览器访问 https://dk.nynu.edu.cn/outIndex/power
     均返回 HTTP 403 Forbidden（nginx），school WrdVPN（vpn.nynu.edu.cn）亦返回 403，
     说明服务端将该入口限制在官方客户端（今日校园 / 微信）内访问。
   - 本应用不伪造其他客户端身份绕过服务端限制，改为提供：
     1. 一键打开官方「今日校园」/「微信」查询与充值；
     2. 按房间长期本地记录每日剩余电量（最多保留 365 天，每天 1 条）；
     3. 自动计算今日/日均消耗、本月累计与估算用量，并自动剔除充值上涨区间。
   ------------------------------------------------------------------ */
(function (win) {
  'use strict';

  var STORE_KEY = 'nst.power.v1';
  var HIST_KEY = 'nst.power.hist.v1';
  var MAX_DAYS = 365;
  var PKG_CPDAILY = 'com.wisedu.cpdaily';
  var PKG_WECHAT = 'com.tencent.mm';

  var S = {
    saved: null,       // { roomKey, roomName, lastRem, lastAt }
    inited: false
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

  function parseNum(v) {
    var n = parseFloat(String(v == null ? '' : v).replace(/[^\d.\-]/g, ''));
    return (isNaN(n) || n < 0) ? null : n;
  }

  function normRoomKey(name) {
    return String(name || '').trim().replace(/\s+/g, ' ');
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

  function recordSnapshot(roomInfoOrKey, remRaw, ts) {
    var key = typeof roomInfoOrKey === 'string'
      ? normRoomKey(roomInfoOrKey)
      : (roomInfoOrKey && (roomInfoOrKey.roomName || roomInfoOrKey.roomKey ||
          [roomInfoOrKey.areaId, roomInfoOrKey.buildId, roomInfoOrKey.compCode || '',
           roomInfoOrKey.floorId || '', roomInfoOrKey.roomId].join('|')));
    key = normRoomKey(key);
    var val = parseNum(remRaw);
    if (!key || val === null) return false;
    var now = ts || Date.now();
    var dk = todayKey(now);
    var all = loadAllHist();
    var list = Array.isArray(all[key]) ? all[key] : [];
    var rounded = Math.round(val * 100) / 100;
    var found = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].d === dk) {
        list[i].rem = rounded;
        list[i].ts = now;
        found = true;
        break;
      }
    }
    if (!found) list.push({ d: dk, rem: rounded, ts: now });
    list.sort(function (a, b) { return a.d < b.d ? -1 : (a.d > b.d ? 1 : 0); });
    if (list.length > MAX_DAYS) list = list.slice(list.length - MAX_DAYS);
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

  function computeStats(roomKey, nowTs) {
    var list = getRoomHist(roomKey);
    var curMonth = todayKey(nowTs).slice(0, 7);
    var days = list.length;
    var rows = [];
    var monthUsed = 0;
    var monthSpanDays = 0;
    var monthHasRecharge = false;
    var latestDelta = null;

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

    rows.reverse();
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

  function currentRoomKey() {
    if (S.saved && S.saved.roomKey) return S.saved.roomKey;
    if (S.saved && S.saved.roomName) return normRoomKey(S.saved.roomName);
    var all = loadAllHist();
    var keys = Object.keys(all);
    return keys.length ? keys[0] : '';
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
    var rk = currentRoomKey();
    if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      var st = computeStats(rk);
      var extra = '';
      if (st.latestDelta && !st.latestDelta.recharged) {
        extra = ' · ' + (st.latestDelta.span === 1 ? '今日约 ' : '日均约 ') + st.latestDelta.perDay.toFixed(2);
      }
      el.textContent = (S.saved.roomName ? S.saved.roomName + ' · ' : '') + '剩 ' + S.saved.lastRem + ' 度' + extra;
    } else {
      el.textContent = '记录电量 · 日/月消耗统计';
    }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderUI() {
    var rk = currentRoomKey();
    var balVal = $('pwBalVal');
    var balRoom = $('pwBalRoom');
    var balTime = $('pwBalTime');
    var roomInput = $('pwRoomInput');
    var tabsEl = $('pwRoomTabs');

    if (S.saved && S.saved.lastRem !== undefined && S.saved.lastRem !== '') {
      if (balVal) balVal.textContent = Number(S.saved.lastRem).toFixed(2);
      if (balRoom) balRoom.textContent = S.saved.roomName || '我的宿舍';
      if (balTime) balTime.textContent = S.saved.lastAt ? ('记录于 ' + formatTime(S.saved.lastAt)) : '';
    } else {
      if (balVal) balVal.textContent = '--';
      if (balRoom) balRoom.textContent = '查完电量后在下方记一笔';
      if (balTime) balTime.textContent = '';
    }

    if (roomInput && !roomInput.value && S.saved && S.saved.roomName) {
      roomInput.value = S.saved.roomName;
    }

    // 多房间切换标签
    if (tabsEl) {
      var all = loadAllHist();
      var keys = Object.keys(all);
      if (keys.length > 1) {
        tabsEl.hidden = false;
        tabsEl.innerHTML = keys.map(function (k) {
          var cls = 'pw-rtab' + (k === rk ? ' on' : '');
          return '<button type="button" class="' + cls + '" data-rk="' + esc(k) + '">' + esc(k) + '</button>';
        }).join('');
      } else {
        tabsEl.hidden = true;
        tabsEl.innerHTML = '';
      }
    }

    var st = computeStats(rk);
    var dLbl = $('pwStatDayLbl');
    var dVal = $('pwStatDay');
    var mVal = $('pwStatMonth');
    var cVal = $('pwStatCount');
    var mNote = $('pwStatNote');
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
    if (mVal) mVal.textContent = st.monthSpanDays >= 1 ? (st.monthUsed.toFixed(2) + ' 度') : '记录中';
    if (cVal) cVal.textContent = st.days + ' 天';

    if (mNote) {
      var notes = [];
      if (st.days < 2) {
        notes.push('明天再记 1 次即可自动算出每日与每月消耗');
      } else {
        if (st.monthEst !== null) notes.push('按当前日均估算约 ' + st.monthEst + ' 度/月');
        if (st.monthHasRecharge) notes.push('已自动剔除充值上涨区间');
      }
      notes.push('每天保留 1 条最新记录，仅存本机');
      mNote.textContent = notes.join(' · ');
    }

    if (clearBtn) clearBtn.hidden = st.rows.length === 0;
    if (!listEl) return;
    if (!st.rows.length) {
      listEl.innerHTML = '<div class="pw-hist-empty">暂无记录。先点上方打开今日校园或微信查到电量，再在「记一笔电量」保存。</div>';
      return;
    }
    var showRows = st.rows.slice(0, 60);
    listEl.innerHTML = showRows.map(function (r) {
      var deltaHtml = r.kind === 'first'
        ? '<span class="pw-delta pw-delta-muted">首次记录</span>'
        : (r.kind === 'recharge'
            ? '<span class="pw-delta pw-delta-add">+' + r.diff.toFixed(2) + ' 充值</span>'
            : (r.span > 1
                ? '<span class="pw-delta">-' + r.diff.toFixed(2) + '（' + r.span + '天）</span>'
                : '<span class="pw-delta">-' + r.diff.toFixed(2) + ' 度</span>'));
      return '<div class="pw-hist-row">' +
        '<span class="pw-hist-date">' + esc(r.d) + '</span>' +
        '<span class="pw-hist-rem">' + r.rem.toFixed(2) + ' 度</span>' +
        deltaHtml +
      '</div>';
    }).join('');
  }

  function onSaveManual() {
    var rEl = $('pwRoomInput');
    var vEl = $('pwRemInput');
    var roomName = normRoomKey((rEl && rEl.value) || (S.saved && S.saved.roomName) || '我的宿舍');
    var val = parseNum(vEl && vEl.value);
    if (val === null) {
      toastMsg('请输入有效的当前剩余电量（例如 42.5）');
      return;
    }
    var now = Date.now();
    recordSnapshot(roomName, val, now);
    saveState({
      roomKey: roomName,
      roomName: roomName,
      lastRem: Math.round(val * 100) / 100,
      lastAt: now
    });
    if (vEl) vEl.value = '';
    renderUI();
    toastMsg('已记录 ' + roomName + ' 今日剩余 ' + val.toFixed(2) + ' 度');
  }

  function openExternalApp(pkg, label) {
    if (win.Android && typeof win.Android.openApp === 'function') {
      var err = String(win.Android.openApp(pkg) || '');
      if (err) toastMsg('未找到「' + label + '」或打开失败');
      return;
    }
    toastMsg('请在手机上手动打开「' + label + '」');
  }

  async function onClearHist() {
    var rk = currentRoomKey();
    if (!rk) return;
    if (typeof win.askConfirm === 'function') {
      var ok = await win.askConfirm('清空「' + rk + '」记录？', '清空后每日与每月消耗将重新累计。', '清空', true);
      if (!ok) return;
    }
    clearRoomHist(rk);
    if (S.saved && (S.saved.roomKey === rk || S.saved.roomName === rk)) {
      saveState({ roomKey: rk, roomName: rk, lastRem: '', lastAt: 0 });
    }
    renderUI();
    updateBrief();
    toastMsg('已清空记录');
  }

  function bindEvents() {
    if (S.inited) return;
    S.inited = true;
    var b = function (id, ev, fn) { var el = $(id); if (el) el.addEventListener(ev, fn); };
    b('pwBack', 'click', function () { if (typeof win.switchTab === 'function') win.switchTab('campus'); });
    b('pwOpenCpdaily', 'click', function () { openExternalApp(PKG_CPDAILY, '今日校园'); });
    b('pwOpenWechat', 'click', function () { openExternalApp(PKG_WECHAT, '微信'); });
    b('pwRecordBtn', 'click', onSaveManual);
    b('pwHistClear', 'click', onClearHist);
    var tabsEl = $('pwRoomTabs');
    if (tabsEl) {
      tabsEl.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('[data-rk]') : null;
        if (!btn) return;
        var rk = btn.getAttribute('data-rk');
        var list = getRoomHist(rk);
        var last = list.length ? list[list.length - 1] : null;
        saveState({
          roomKey: rk,
          roomName: rk,
          lastRem: last ? last.rem : '',
          lastAt: last ? last.ts : 0
        });
        if ($('pwRoomInput')) $('pwRoomInput').value = rk;
        renderUI();
      });
    }
  }

  function enter() {
    bindEvents();
    S.saved = loadSaved();
    renderUI();
  }

  win.Power = {
    enter: enter,
    autoCheckDaily: function () {},
    updateBrief: updateBrief,
    loadSaved: loadSaved,
    recordSnapshot: recordSnapshot,
    computeStats: computeStats,
    getRoomHist: getRoomHist
  };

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
