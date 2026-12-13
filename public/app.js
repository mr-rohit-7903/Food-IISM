(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  var MEALS = ['B', 'L', 'D'];
  var MN = { B: 'Breakfast', L: 'Lunch', D: 'Dinner' };

  var st = null, tz = undefined, isAdmin = false, view = 'verify';
  var meal = null, mealPicked = false, busy = false;
  var dDay = '', dMeal = 'A', shown = 30, sureId = null, sureTimer = null;
  var cfgDirty = false, failures = 0;

  // ---------- helpers ----------
  function tm(ms) { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: tz }); }
  function dayLabel(d) { return new Date(d + 'T12:00:00Z').toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }); }
  function setMsg(node, text, kind) { node.textContent = text || ''; node.className = 'msg' + (kind ? ' ' + kind : ''); }

  function api(method, url, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        if (r.status === 401 && url !== '/api/login') { showLogin(); var a = new Error('Please sign in.'); a.status = 401; throw a; }
        if (!r.ok) { var e = new Error((j && j.error) || 'Request failed.'); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  // ---------- feedback ----------
  function beep(ok) {
    try {
      var C = window.AudioContext || window.webkitAudioContext; if (!C) return;
      var c = new C(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = ok ? 880 : 220; o.type = ok ? 'sine' : 'square'; g.gain.value = 0.08;
      o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + (ok ? 0.15 : 0.4));
    } catch (e) { /* audio blocked */ }
  }
  function show(kind, big, sub) {
    var res = $('res');
    res.className = 'result show ' + kind; $('rbig').textContent = big; $('rsub').textContent = sub || '';
    try { if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 60 : [120, 60, 120]); } catch (e) { /* ignore */ }
    beep(kind === 'ok');
  }

  // ---------- login / shell ----------
  function showLogin() {
    $('shell').hidden = true; $('login').hidden = false; st = null; isAdmin = false;
    meal = null; mealPicked = false; sureId = null; clearTimeout(sureTimer); cfgDirty = false;
    $('lp').value = ''; $('tok').value = ''; $('q').value = '';
    $('res').className = 'result'; $('pw').open = false;
    setMsg($('loginMsg'), ''); setMsg($('smsg'), ''); setMsg($('pmsg'), ''); setMsg($('rmsg'), ''); setMsg($('pwmsg'), '');
    setTimeout(function () { $('lu').focus(); }, 50);
  }
  function showShell() {
    $('login').hidden = true; $('shell').hidden = false;
    $('role').textContent = isAdmin ? 'Admin · ' + st.user.username : st.user.username;
    $('role').className = 'badge' + (isAdmin ? ' admin' : '');
    $('tabs').hidden = !isAdmin;
  }

  $('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var b = $('loginBtn'); b.disabled = true; setMsg($('loginMsg'), '');
    api('POST', '/api/login', { username: $('lu').value.trim(), password: $('lp').value })
      .then(function () { return boot(); })
      .catch(function (err) { setMsg($('loginMsg'), err.message, 'bad'); })
      .then(function () { b.disabled = false; });
  });
  $('logout').onclick = function () { api('POST', '/api/logout', {}).catch(function () {}).then(showLogin); };

  // ---------- state ----------
  function loadState() {
    return api('GET', '/api/state').then(function (s) {
      failures = 0; $('offline').className = 'banner';
      var first = !st;
      st = s; tz = s.tz; isAdmin = s.user.role === 'admin';
      if (!mealPicked || !meal) meal = s.suggestedMeal;
      if (first) { dDay = s.today; $('dd').value = dDay; showShell(); }
      renderVerify(); renderSettingsForm();
    }).catch(function (e) {
      if (e.status === 401) return;
      failures++; if (failures >= 2) $('offline').className = 'banner show';
    });
  }

  function syncGo() {
    var closed = st && st.config.open === false;
    $('go').disabled = busy || !st || closed || !$('tok').value.trim();
    $('closed').className = 'banner' + (closed ? ' show' : '');
  }

  function undoBtn(r) {
    var b = el('button', 'undo' + (sureId === r.id ? ' sure' : ''), sureId === r.id ? 'Tap again to undo' : 'Undo');
    b.onclick = function () { undo(r); };
    return b;
  }
  function undo(r) {
    if (sureId !== r.id) {
      sureId = r.id; clearTimeout(sureTimer);
      sureTimer = setTimeout(function () { sureId = null; refresh(); }, 4000);
      renderVerify(); if (view === 'dash') loadDash(); return;
    }
    sureId = null; clearTimeout(sureTimer);
    api('DELETE', '/api/admin/records/' + r.id)
      .then(function () { show('warn', 'Undone', 'Token ' + r.token + ' can have ' + MN[r.meal].toLowerCase() + ' again.'); })
      .catch(function (e) { show('warn', 'Could not undo', e.message); })
      .then(refresh);
  }

  function renderVerify() {
    if (!st) return;
    var nm = st.counts[meal] || 0;
    $('today').textContent = nm; $('total').textContent = st.total;
    $('todayl').textContent = MN[meal].toLowerCase() + ' today';
    $('ctx').textContent = MN[meal] + ' · ' + dayLabel(st.today);
    var bs = $('mseg').querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-m') === meal ? 'on' : '';
    var ul = $('recent'); ul.textContent = '';
    $('empty').hidden = st.recent.length > 0;
    st.recent.forEach(function (r) {
      var li = el('li'), left = el('div');
      left.appendChild(el('div', 'tok', '#' + r.token + ' · ' + MN[r.meal]));
      left.appendChild(el('div', 'time', tm(r.at) + (isAdmin && r.by ? ' · ' + r.by : '')));
      li.appendChild(left);
      if (isAdmin && r.id) li.appendChild(undoBtn(r));
      ul.appendChild(li);
    });
    syncGo();
  }

  // ---------- verify ----------
  function verify() {
    var token = $('tok').value.trim();
    if (!token || busy || !st) return;
    busy = true; syncGo();
    api('POST', '/api/verify', { token: token, meal: meal })
      .then(function (r) {
        if (r.ok) { show('ok', 'Valid — serve ' + MN[r.meal].toLowerCase(), r.message); }
        else if (r.status === 'used') { show('bad', 'Already used', r.message.replace(/ today\.$/, '') + ' today' + (r.at ? ' at ' + tm(r.at) : '') + '.'); }
        else if (r.status === 'invalid') { show('bad', 'Invalid token', r.message); }
        else { show('warn', r.status === 'closed' ? 'Counter paused' : 'Not allowed', r.message); }
        if (r.ok || r.status === 'used' || r.status === 'invalid') $('tok').value = '';
      })
      .catch(function (e) { if (e.status !== 401) show('warn', 'Could not check', 'Network problem. Nothing was marked. Please try again.'); })
      .then(function () { busy = false; syncGo(); $('tok').focus(); return loadState(); });
  }
  $('go').onclick = verify;
  $('tok').addEventListener('input', syncGo);
  $('tok').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); verify(); } });
  $('mseg').addEventListener('click', function (e) {
    var m = e.target.getAttribute && e.target.getAttribute('data-m');
    if (m) { meal = m; mealPicked = true; $('res').className = 'result'; renderVerify(); $('tok').focus(); }
  });

  // ---------- tabs ----------
  function setView(v) {
    view = v;
    ['verify', 'dash', 'settings', 'people'].forEach(function (k) { $('v-' + k).className = 'view' + (k === v ? ' on' : ''); });
    var bs = $('tabs').querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-v') === v ? 'on' : '';
    if (v === 'verify') $('tok').focus();
    if (v === 'settings') { cfgDirty = false; renderSettingsForm(true); }
    refresh();
  }
  $('tabs').addEventListener('click', function (e) { var v = e.target.getAttribute && e.target.getAttribute('data-v'); if (v) setView(v); });

  // ---------- dashboard ----------
  function loadDash() {
    if (!isAdmin) return Promise.resolve();
    var qs = '?date=' + encodeURIComponent(dDay) + (dMeal !== 'A' ? '&meal=' + dMeal : '') + '&q=' + encodeURIComponent($('q').value) + '&limit=' + shown;
    return Promise.all([
      api('GET', '/api/admin/summary?date=' + encodeURIComponent(dDay)),
      api('GET', '/api/admin/records' + qs)
    ]).then(function (res) { renderDash(res[0], res[1]); }).catch(function () {});
  }
  function renderDash(s, rec) {
    MEALS.forEach(function (m) {
      $('d-' + m).textContent = s.counts[m];
      $('d-' + m + 'l').textContent = MN[m] + (s.left ? ' · ' + s.left[m] + ' left' : '');
    });
    $('d-sum').textContent = dayLabel(s.day) + ': ' + s.meals + ' meals served to ' + s.people + ' different people.';
    $('d-dupes').textContent = s.duplicatesBlocked ? s.duplicatesBlocked + ' repeat attempt' + (s.duplicatesBlocked === 1 ? '' : 's') + ' blocked on this day.' : '';
    if (s.rangeSize && dMeal !== 'A') {
      var u = s.usedInRange[dMeal];
      $('d-bar').style.width = Math.min(100, u / s.rangeSize * 100) + '%';
      $('d-rangetxt').textContent = MN[dMeal] + ': ' + u + ' of ' + s.rangeSize + ' tokens used (range ' + s.config.min + '–' + s.config.max + ')';
      $('d-range').hidden = false;
    } else { $('d-range').hidden = true; }

    var hrs = s.hours[dMeal], max = Math.max.apply(null, hrs.concat([1])), ch = $('chart'); ch.textContent = '';
    hrs.forEach(function (h, k) {
      var b = el('div', h ? 'has' : ''); b.style.height = (h ? Math.max(6, h / max * 100) : 2) + '%'; b.title = k + ':00 — ' + h; ch.appendChild(b);
    });
    var dd = $('days'); dd.textContent = '';
    s.days.forEach(function (d, i) {
      var row = el('div', 'dayrow');
      row.appendChild(el('span', '', i === 0 ? 'Today' : dayLabel(d.day)));
      row.appendChild(el('span', '', d.B + ' · ' + d.L + ' · ' + d.D + '  (total ' + (d.B + d.L + d.D) + ')'));
      dd.appendChild(row);
    });

    $('listh').textContent = 'Served tokens · ' + dayLabel(dDay) + (dMeal === 'A' ? '' : ' · ' + MN[dMeal]);
    var ul = $('all'); ul.textContent = '';
    $('all-empty').hidden = rec.rows.length > 0;
    rec.rows.forEach(function (r) {
      var li = el('li'), left = el('div');
      left.appendChild(el('div', 'tok', '#' + r.token + ' · ' + MN[r.meal]));
      left.appendChild(el('div', 'time', tm(r.at) + (r.by ? ' · ' + r.by : '')));
      li.appendChild(left); li.appendChild(undoBtn(r)); ul.appendChild(li);
    });
    $('more').hidden = rec.total <= rec.rows.length;
  }
  $('dd').addEventListener('change', function () { if ($('dd').value) { dDay = $('dd').value; shown = 30; loadDash(); } });
  $('dseg').addEventListener('click', function (e) {
    var m = e.target.getAttribute && e.target.getAttribute('data-m'); if (!m) return;
    dMeal = m; shown = 30;
    var bs = $('dseg').querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-m') === m ? 'on' : '';
    loadDash();
  });
  var qTimer; $('q').addEventListener('input', function () { clearTimeout(qTimer); qTimer = setTimeout(function () { shown = 30; loadDash(); }, 250); });
  $('more').onclick = function () { shown += 30; loadDash(); };

  // ---------- settings ----------
  function renderSettingsForm(force) {
    if (!isAdmin || !st || (cfgDirty && !force)) return;
    var ae = document.activeElement; if (!force && ae && ae.tagName === 'INPUT' && $('v-settings').contains(ae)) return;
    var c = st.config;
    $('cmin').value = c.min === null ? '' : c.min; $('cmax').value = c.max === null ? '' : c.max;
    $('copen').checked = c.open !== false;
    MEALS.forEach(function (m) { $('cm' + m).checked = c.meals[m] !== false; });
    $('cfrom').value = c.from || ''; $('cto').value = c.to || '';
  }
  ['cmin', 'cmax', 'copen', 'cmB', 'cmL', 'cmD', 'cfrom', 'cto'].forEach(function (id) {
    $(id).addEventListener('input', function () { cfgDirty = true; setMsg($('smsg'), ''); });
  });
  $('save').onclick = function () {
    $('save').disabled = true;
    api('PUT', '/api/admin/config', {
      open: $('copen').checked,
      meals: { B: $('cmB').checked, L: $('cmL').checked, D: $('cmD').checked },
      min: $('cmin').value.trim(), max: $('cmax').value.trim(),
      from: $('cfrom').value, to: $('cto').value
    }).then(function () { cfgDirty = false; setMsg($('smsg'), 'Saved. All phones use this now.', 'ok'); return loadState(); })
      .catch(function (e) { setMsg($('smsg'), e.message, 'bad'); })
      .then(function () { $('save').disabled = false; });
  };

  // ---------- people ----------
  function loadPeople() {
    if (!isAdmin) return Promise.resolve();
    return api('GET', '/api/admin/users').then(function (r) {
      var ul = $('users'); ul.textContent = '';
      var sel = $('ru'), keep = sel.value; sel.textContent = '';
      r.users.forEach(function (u) {
        var li = el('li', u.active ? '' : 'off'), left = el('div');
        left.appendChild(el('div', 'tok', u.username));
        left.appendChild(el('div', 'time', u.role + ' · ' + u.served + ' served' + (u.active ? '' : ' · deactivated')));
        li.appendChild(left);
        var b = el('button', 'undo' + (sureId === 'u' + u.id ? ' sure' : ''),
          sureId === 'u' + u.id ? 'Tap again' : (u.active ? 'Deactivate' : 'Activate'));
        b.onclick = function () { toggleUser(u); };
        li.appendChild(b); ul.appendChild(li);
        var o = el('option', '', u.username + ' (' + u.role + ')'); o.value = u.id; sel.appendChild(o);
      });
      if (keep) sel.value = keep;
    }).catch(function () {});
  }
  function toggleUser(u) {
    var key = 'u' + u.id;
    if (sureId !== key) { sureId = key; clearTimeout(sureTimer); sureTimer = setTimeout(function () { sureId = null; loadPeople(); }, 4000); loadPeople(); return; }
    sureId = null; clearTimeout(sureTimer);
    api('PATCH', '/api/admin/users/' + u.id, { active: !u.active })
      .then(function () { setMsg($('pmsg'), ''); })
      .catch(function (e) { setMsg($('pmsg'), e.message, 'bad'); })
      .then(loadPeople);
  }
  $('addUser').onclick = function () {
    api('POST', '/api/admin/users', { username: $('nu').value.trim(), password: $('np').value, role: 'volunteer' })
      .then(function () { setMsg($('pmsg'), 'Added ' + $('nu').value.trim() + '. Share the username and password with them.', 'ok'); $('nu').value = ''; $('np').value = ''; return loadPeople(); })
      .catch(function (e) { setMsg($('pmsg'), e.message, 'bad'); });
  };
  $('resetPw').onclick = function () {
    var id = $('ru').value; if (!id) return;
    api('PATCH', '/api/admin/users/' + id, { password: $('rp').value })
      .then(function () { setMsg($('rmsg'), 'Password changed. They have been signed out everywhere.', 'ok'); $('rp').value = ''; })
      .catch(function (e) { setMsg($('rmsg'), e.message, 'bad'); });
  };

  // ---------- change own password ----------
  $('pwBtn').onclick = function () {
    api('POST', '/api/me/password', { current: $('pc').value, next: $('pn').value })
      .then(function () { setMsg($('pwmsg'), 'Password changed.', 'ok'); $('pc').value = ''; $('pn').value = ''; })
      .catch(function (e) { setMsg($('pwmsg'), e.message, 'bad'); });
  };

  // ---------- polling ----------
  function refresh() {
    if ($('shell').hidden) return;
    loadState();
    if (view === 'dash') loadDash();
    if (view === 'people') loadPeople();
  }
  setInterval(function () { if (!document.hidden) refresh(); }, 4000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });

  function boot() { return loadState().then(function () { if (st) { setView('verify'); } }); }
  boot().then(function () { if (!st) showLogin(); });
})();
