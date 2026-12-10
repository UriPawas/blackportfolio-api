/* Portify · Centro de Control & CRM · núcleo del panel de administración.
   Sin estilos ni manejadores en línea (CSP estricta de /admin): todo el DOM se construye con h() y textContent, así que ningún
   dato del servidor se interpreta como HTML. Falla CERRADO: el panel no se muestra hasta que /api/admin/me Y /overview respondan. */
(function () {
  'use strict';
  var W = window, D = document, IS_LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  var API = (IS_LOCAL ? 'http://127.0.0.1:8000' : 'https://blackportfolio-api-production.up.railway.app') + '/api/admin';
  var Auth = function () { return W.BlackPortfolioAuth; };
  var Admin = W.Admin = { mods: {}, me: null, step: null, first: null };

  /* ───────────── DOM ───────────── */
  var $ = Admin.$ = function (s, r) { return (r || D).querySelector(s); };
  Admin.$$ = function (s, r) { return Array.prototype.slice.call((r || D).querySelectorAll(s)); };
  /* h('div', { class:'x', text:'…', data:{a:1}, on:{click:fn}, css:{'--w':40}, aria:{label:'…'} }, hijos…) */
  var h = Admin.h = function (tag, props) {
    var el = D.createElement(tag); props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k]; if (v == null || v === false) return;
      if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v;
      else if (k === 'data') Object.keys(v).forEach(function (d) { if (v[d] != null) el.dataset[d] = v[d]; });
      else if (k === 'on') Object.keys(v).forEach(function (e) { el.addEventListener(e, v[e]); });
      else if (k === 'css') Object.keys(v).forEach(function (c) { el.style.setProperty(c, v[c]); });   /* CSSOM: la CSP lo permite; el atributo style no */
      else if (k === 'aria') Object.keys(v).forEach(function (a) { el.setAttribute('aria-' + a, v[a]); });
      else if (v === true) el.setAttribute(k, ''); else el.setAttribute(k, v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  };
  function add(el, c) { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(function (x) { add(el, x); }); else el.appendChild(c.nodeType ? c : D.createTextNode(String(c))); }
  Admin.clear = function (el) { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  Admin.mount = function (el) { Admin.clear(el); for (var i = 1; i < arguments.length; i++) add(el, arguments[i]); return el; };

  var ICONS = {
    home: 'M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10', users: 'M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM22 21v-2a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8',
    card: 'M2 7a2 2 0 012-2h16a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2zM2 10h20', chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
    spark: 'M12 3l2.1 5.9L20 11l-5.9 2.1L12 19l-2.1-5.9L4 11l5.9-2.1z', chat: 'M21 12a8 8 0 01-11.6 7.1L3 21l1.9-6.4A8 8 0 1121 12z',
    shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', search: 'M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.3-4.3',
    sun: 'M12 17a5 5 0 100-10 5 5 0 000 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
    moon: 'M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z', out: 'M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9', x: 'M18 6L6 18M6 6l12 12',
    refresh: 'M21 12a9 9 0 01-15.4 6.4L3 16M3 12a9 9 0 0115.4-6.4L21 8M21 3v5h-5M3 21v-5h5', plus: 'M12 5v14M5 12h14', down: 'M12 3v12m0 0l-4-4m4 4l4-4M4 21h16'
  };
  var icon = Admin.icon = function (n) {
    var NS = 'http://www.w3.org/2000/svg', s = D.createElementNS(NS, 'svg'), p = D.createElementNS(NS, 'path');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'ic'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.8'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
    p.setAttribute('d', ICONS[n] || ICONS.spark); s.appendChild(p); return s;
  };

  /* ───────────── formato ───────────── */
  var NF = new Intl.NumberFormat('es-MX'), USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  var fmt = Admin.fmt = {
    n: function (v) { return v == null ? '—' : NF.format(v); },
    usd: function (cents) { return cents == null ? '—' : USD.format(cents / 100); },
    usdv: function (v, d) { return v == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: d == null ? 2 : d }).format(v); },
    pct: function (v) { return v == null ? '—' : (Math.round(v * 10) / 10).toLocaleString('es-MX') + ' %'; },
    date: function (iso) { if (!iso) return '—'; var d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' }); },
    dt: function (iso) { if (!iso) return '—'; var d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); },
    ago: function (iso) {
      if (!iso) return '—'; var s = (Date.now() - new Date(iso).getTime()) / 1000; if (isNaN(s)) return '—';
      if (s < 90) return 'ahora'; if (s < 3600) return Math.round(s / 60) + ' min'; if (s < 86400) return Math.round(s / 3600) + ' h';
      if (s < 86400 * 45) return Math.round(s / 86400) + ' d'; return Math.round(s / 86400 / 30) + ' m';
    }
  };
  Admin.chip = function (text, kind) { return h('span', { class: 'chip' + (kind ? ' ' + kind : ''), text: text }); };
  Admin.stageChip = function (st) {
    var M = { lead: ['Lead', ''], onboarding: ['Onboarding', 'info'], active_free: ['Activo gratis', 'ok'], trial_beta: ['Beta', 'accent'], paying: ['De pago', 'ok'], at_risk: ['En riesgo', 'warn'], churned: ['Perdido', 'bad'], vip: ['VIP', 'accent'] };
    var m = M[st] || [st || '—', '']; return Admin.chip(m[0], m[1]);
  };
  Admin.bar = function (pct, kind) { return h('div', { class: 'bar' + (kind ? ' ' + kind : ''), css: { '--w': Math.max(0, Math.min(100, pct || 0)) } }, h('i')); };
  Admin.empty = function (title, sub) { return h('div', { class: 'empty' }, h('b', { text: title }), sub ? h('span', { text: sub }) : null); };
  Admin.skeleton = function (n) { var w = h('div', { class: 'grid', aria: { busy: 'true' } }); for (var i = 0; i < (n || 3); i++) w.appendChild(h('div', { class: 'skel', css: { height: '84px' } })); return w; };
  Admin.errBox = function (e, retry) {
    return h('div', { class: 'err-box', role: 'alert' }, h('span', { text: Admin.errText(e) }), retry ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Reintentar', on: { click: retry } }) : null);
  };
  Admin.errText = function (e) {
    var d = e && e.detail, M = { step_up_required: 'Confirma con tu código 2FA para continuar.', admin_forbidden: 'Tu rol no tiene permiso para esta acción.', stripe_subscription_active: 'Este cliente tiene una suscripción de Stripe activa.' };
    return M[d] || (typeof d === 'string' && d) || (e && e.status === 0 ? 'Sin conexión con el servidor.' : 'Algo falló. Inténtalo de nuevo.');
  };

  /* ───────────── avisos ───────────── */
  W.showToast = function (msg, type, ms) {
    var box = $('#toast-container'); if (!box) return null;
    var t = h('div', { class: 'toast' + (type === 'err' || type === 'error' ? ' err' : ''), role: 'status', text: msg, on: { click: function () { t.remove(); } } });
    box.appendChild(t); setTimeout(function () { t.remove(); }, ms || 3800); return t;
  };
  var toast = Admin.toast = function (m, kind) { W.showToast(m, kind); };

  /* ───────────── API ───────────── */
  /* el token 2FA solo vale para la cuenta que lo obtuvo: con otra sesión en el mismo navegador no se manda el ajeno */
  function tok2fa() {
    try {
      var u = Auth().firebaseAuth.currentUser, owner = localStorage.getItem('bp-2fa-owner');
      if (!u || (owner && owner !== u.uid)) return null;
      return localStorage.getItem('bp-2fa-token') || sessionStorage.getItem('bp-2fa-token');
    } catch (e) { return null; }
  }
  function ApiError(status, detail) { var e = new Error(detail || ('HTTP ' + status)); e.status = status; e.detail = detail; return e; }
  var stepValid = Admin.stepValid = function () { return !!(Admin.step && Admin.step.exp * 1000 - Date.now() > 15000); };

  Admin.api = async function (path, o) {
    o = o || {};
    var u = Auth().firebaseAuth.currentUser; if (!u) throw ApiError(401, 'sin_sesion');
    if (o.stepUp && !stepValid()) await Admin.stepUp();
    var hd = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await u.getIdToken(), 'X-Request-Id': rid() }, t2 = tok2fa();
    if (t2) hd['X-2FA-Token'] = t2; if (o.stepUp && Admin.step) hd['X-Admin-StepUp'] = Admin.step.token;
    var r;
    try { r = await fetch(API + path, { method: o.method || 'GET', headers: hd, cache: 'no-store', body: o.body != null ? JSON.stringify(o.body) : undefined }); }
    catch (e) { throw ApiError(0, 'network'); }
    if (o.raw && r.ok) return r;
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) {
      var d = typeof j.detail === 'string' ? j.detail : (Array.isArray(j.detail) ? 'Datos no válidos.' : '');
      if (r.status === 403 && d === 'step_up_required' && !o._retried) { Admin.step = null; return Admin.api(path, Object.assign({}, o, { stepUp: true, _retried: true })); }
      throw ApiError(r.status, d);
    }
    return j;
  };
  function rid() { var a = new Uint8Array(8); (W.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.random() * 256; }); return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('') + Date.now().toString(16); }
  Admin.can = function (p) { return !!(Admin.me && Admin.me.permissions.indexOf(p) >= 0); };

  Admin.download = async function (path, filename) {
    try {
      var r = await Admin.api(path, { raw: true, stepUp: true }), b = await r.blob(), a = h('a', { href: URL.createObjectURL(b), download: filename });
      D.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000); toast('Exporte descargado (quedó en la bitácora).');
    } catch (e) { if (e.message !== 'cancelled') toast(Admin.errText(e), 'err'); }
  };

  /* ───────────── diálogos ───────────── */
  var openDlg = null;
  Admin.dialog = function (build) {
    return new Promise(function (resolve) {
      var dlg = h('dialog', { class: 'dlg-host' }), box = h('div', { class: 'dlg' });
      dlg.appendChild(box); D.body.appendChild(dlg);
      var done = function (v) { if (dlg.open) dlg.close(); dlg.remove(); openDlg = null; resolve(v); };
      build(box, done); dlg.addEventListener('cancel', function (e) { e.preventDefault(); done(null); });
      dlg.addEventListener('click', function (e) { if (e.target === dlg) done(null); });
      openDlg = dlg; dlg.showModal(); var f = $('input,textarea,select', box); if (f) f.focus();
    });
  };
  /* Confirmación: { title, body, label, danger, confirmText (debe teclearse), field:{label, type, min} } → null | { value } */
  Admin.confirm = function (o) {
    return Admin.dialog(function (box, done) {
      var inp = null, ack = null, fld = o.field, err = h('p', { class: 'loss xs', role: 'alert' });
      var go = h('button', { class: 'btn ' + (o.danger ? 'danger' : 'btn-primary'), type: 'submit', text: o.label || 'Confirmar' });
      var form = h('form', { class: 'form', novalidate: true, on: { submit: function (e) {
        e.preventDefault(); var v = inp ? inp.value.trim() : '';
        if (fld && fld.min && v.length < fld.min) { err.textContent = 'Escribe al menos ' + fld.min + ' caracteres.'; return; }
        if (o.confirmText && v.toLowerCase() !== o.confirmText.toLowerCase()) { err.textContent = 'No coincide.'; return; }
        done({ value: v, ack: ack ? ack.checked : false });
      } } });
      box.appendChild(h('h2', { text: o.title }));
      if (o.body) box.appendChild(h('p', { text: o.body }));
      if (fld) { inp = fld.area ? h('textarea', { class: 'txt', maxlength: 200, 'aria-label': fld.label }) : h('input', { class: 'inp', type: fld.type || 'text', 'aria-label': fld.label, autocomplete: 'off' }); form.appendChild(h('label', { class: 'field' }, h('span', { text: fld.label }), inp)); }
      if (o.ack) { ack = h('input', { type: 'checkbox' }); form.appendChild(h('label', { class: 'check' }, ack, h('span', { text: o.ack }))); }
      form.appendChild(err);
      form.appendChild(h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancelar', on: { click: function () { done(null); } } }), go));
      box.appendChild(form);
    });
  };
  /* Step-Up: pide un TOTP FRESCO y guarda el token de 10 min en memoria (nunca en disco). */
  var stepP = null;
  Admin.stepUp = function () {
    if (stepValid()) return Promise.resolve();
    if (stepP) return stepP;
    stepP = Admin.dialog(function (box, done) {
      var code = h('input', { class: 'inp mono', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '000000', 'aria-label': 'Código de 6 dígitos' }), err = h('p', { class: 'loss xs', role: 'alert' });
      var go = h('button', { class: 'btn btn-primary', type: 'submit', text: 'Confirmar' });
      var form = h('form', { class: 'form', on: { submit: async function (e) {
        e.preventDefault(); if (!/^\d{6}$/.test(code.value)) { err.textContent = 'Son 6 dígitos.'; return; }
        go.disabled = true; err.textContent = '';
        try { var r = await Admin.api('/step-up', { method: 'POST', body: { code: code.value } }); Admin.step = { token: r.stepUp, exp: r.expiresAt }; done(true); }
        catch (x) { go.disabled = false; code.value = ''; err.textContent = x.status === 429 ? 'Demasiados intentos; espera unos minutos.' : Admin.errText(x); code.focus(); }
      } } });
      box.appendChild(h('h2', { text: 'Confirma con tu autenticador' }));
      box.appendChild(h('p', { text: 'Esta acción es sensible. Escribe el código de 6 dígitos de tu app (uno nuevo, no el del inicio de sesión). Valdrá por 10 minutos.' }));
      form.appendChild(h('label', { class: 'field' }, h('span', { text: 'Código 2FA' }), code)); form.appendChild(err);
      form.appendChild(h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancelar', on: { click: function () { done(null); } } }), go));
      box.appendChild(form);
    }).then(function (ok) { stepP = null; if (!ok) throw new Error('cancelled'); });
    return stepP;
  };

  /* ───────────── tema y gráficas ───────────── */
  var theme = function () { return D.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; };
  Admin.setTheme = function (t) { D.documentElement.setAttribute('data-theme', t); try { localStorage.setItem('bp-theme', t); } catch (e) { } D.dispatchEvent(new CustomEvent('admin:theme')); };
  Admin.colors = function () {
    var s = getComputedStyle(D.documentElement), g = function (v) { return s.getPropertyValue(v).trim(); };
    return { text: g('--text-2'), grid: g('--grid'), accent: g('--accent'), gain: g('--gain'), loss: g('--loss'), neu: g('--c-new'), exp: g('--c-exp'), rea: g('--c-react'), con: g('--c-con'), chu: g('--c-churn'), s3: g('--s3') };
  };
  var charts = [];
  /* Admin.chart(canvas, (colors) => config): se vuelve a pintar al cambiar el tema. */
  Admin.chart = function (canvas, make) {
    if (!W.Chart) { canvas.replaceWith(Admin.empty('Gráfica no disponible', 'No se pudo cargar Chart.js.')); return null; }
    var rec = { canvas: canvas, make: make, c: null };
    rec.draw = function () { if (rec.c) rec.c.destroy(); var cl = Admin.colors(), cfg = make(cl); Chart.defaults.font.family = getComputedStyle(D.body).fontFamily; Chart.defaults.color = cl.text; rec.c = new Chart(canvas, cfg); };
    rec.draw(); charts.push(rec); return rec;
  };
  function pruneCharts() { charts = charts.filter(function (r) { if (r.canvas.isConnected) return true; if (r.c) r.c.destroy(); return false; }); }
  D.addEventListener('admin:theme', function () { pruneCharts(); charts.forEach(function (r) { r.draw(); }); });

  /* ───────────── módulos, navegación y carga perezosa ───────────── */
  var NAV = [
    { id: 'overview', label: 'Resumen', icon: 'home', perm: 'overview.read' }, { id: 'clients', label: 'Clientes & CRM', icon: 'users', perm: 'clients.read' },
    { id: 'billing', label: 'Facturación', icon: 'card', perm: 'billing.read' }, { id: 'product', label: 'Producto & IA', icon: 'chart', perm: 'product.read' },
    { id: 'growth', label: 'Crecimiento', icon: 'spark', perm: 'growth.read' }, { id: 'support', label: 'Soporte', icon: 'chat', perm: 'support.read' },
    { id: 'system', label: 'Sistema', icon: 'shield', perm: 'system.read' }
  ];
  var FILE = { overview: 'overview', clients: 'clients', billing: 'billing', product: 'product', growth: 'growth', support: 'ops', system: 'ops' };
  var VER = '1';
  Admin.register = function (id, mod) { Admin.mods[id] = mod; };
  var loading = {};
  function loadModule(id) {
    if (Admin.mods[id]) return Promise.resolve(Admin.mods[id]);
    var f = FILE[id];
    if (!loading[f]) loading[f] = new Promise(function (res, rej) {
      var s = h('script', { src: 'admin/admin-' + f + '.js?v=' + VER }); s.onload = res; s.onerror = function () { delete loading[f]; rej(new Error('No se pudo cargar el módulo.')); }; D.head.appendChild(s);
    });
    return loading[f].then(function () { if (!Admin.mods[id]) throw new Error('Módulo vacío.'); return Admin.mods[id]; });
  }
  var cur = null, seq = 0;
  Admin.route = function () { var p = (location.hash || '').replace(/^#\/?/, '').split('/'); return { id: p[0], arg: p.slice(1).join('/') }; };
  Admin.go = function (hash) { if (location.hash === hash) show(); else location.hash = hash; };
  async function show(force) {
    var r = Admin.route(), id = NAV.some(function (n) { return n.id === r.id && Admin.can(n.perm); }) ? r.id : (NAV.find(function (n) { return Admin.can(n.perm); }) || NAV[0]).id;
    var view = $('#view'), top = $('#topControls');
    /* misma sección y solo cambió el argumento (abrir un cliente): no se repinta la lista de abajo. «Actualizar» y reload() fuerzan el repintado */
    if (force !== true && id === cur && view.dataset.ready === id && Admin.mods[id] && Admin.mods[id].onArg) { Admin.mods[id].onArg(r.arg); return; }
    var my = ++seq; cur = id; delete view.dataset.ready;
    Admin.$$('.side-nav button').forEach(function (b) { b.classList.toggle('on', b.dataset.id === id); b.toggleAttribute('aria-current', b.dataset.id === id); });
    Admin.drawer.close(true); Admin.mount(view, Admin.skeleton(4)); Admin.clear(top); pruneCharts(); /* las gráficas de la pestaña anterior ya no están en el DOM: se destruyen */
    try {
      var mod = await loadModule(id); if (my !== seq) return;
      $('#pageTitle').textContent = mod.title; D.title = mod.title + ' · Admin Portify';
      var node = h('div', { class: 'grid' }); Admin.mount(view, node);
      var ctx = { view: node, controls: top, arg: r.arg, first: id === 'overview' ? Admin.first : null, reload: function () { return show(true); } };
      Admin.first = null; await mod.render(ctx); if (my === seq) view.dataset.ready = id;
    } catch (e) { if (my !== seq) return; Admin.mount(view, Admin.errBox(e, function () { show(true); })); }
    if (my === seq) { view.focus({ preventScroll: true }); }
  }
  Admin.reload = function () { return show(true); };
  Admin.badges = function (m) {
    Admin.$$('.side-nav .badge').forEach(function (b) { b.remove(); });
    Object.keys(m).forEach(function (id) { var b = $('.side-nav button[data-id="' + id + '"]'); if (b && m[id] > 0) b.appendChild(h('span', { class: 'badge', text: m[id] > 99 ? '99+' : String(m[id]), aria: { label: m[id] + ' pendientes' } })); });
  };

  /* ───────────── cajón 360° ───────────── */
  var lastFocus = null, drawerSeq = 0;
  Admin.drawer = {
    open: function (title, sub) {
      lastFocus = D.activeElement; var dr = $('#drawer'), back = $('#drawerBack'); ++drawerSeq;
      $('#drawerTitle').textContent = title || ''; Admin.clear($('#drawerHead')); if (sub) $('#drawerHead').appendChild(sub);
      Admin.mount($('#drawerBody'), Admin.skeleton(3)); Admin.clear($('#drawerTabs'));
      dr.classList.add('on'); back.classList.add('on'); D.documentElement.style.setProperty('overflow', 'hidden');
      dr.setAttribute('aria-hidden', 'false'); dr.removeAttribute('inert'); setTimeout(function () { $('#drawerClose').focus(); }, 30);
      return { body: $('#drawerBody'), tabs: $('#drawerTabs'), head: $('#drawerHead'), id: drawerSeq };
    },
    close: function (silent) {
      var dr = $('#drawer'); if (!dr || !dr.classList.contains('on')) return; ++drawerSeq;
      dr.classList.remove('on'); $('#drawerBack').classList.remove('on'); D.documentElement.style.removeProperty('overflow');
      dr.setAttribute('aria-hidden', 'true'); dr.setAttribute('inert', '');
      if (!silent && /^#\/?clients\//.test(location.hash)) history.replaceState(null, '', '#/clients');
      if (lastFocus && lastFocus.isConnected && !silent) { try { lastFocus.focus({ preventScroll: true }); } catch (e) { } }
    },
    alive: function (h0) { return h0.id === drawerSeq; }
  };

  /* ───────────── paleta Ctrl+K ───────────── */
  var pk = { items: [], sel: 0, t: 0, q: 0 };
  function pkItems(q) {
    var out = [{ hd: 'Ir a' }];
    NAV.filter(function (n) { return Admin.can(n.perm) && (!q || n.label.toLowerCase().indexOf(q.toLowerCase()) >= 0); }).forEach(function (n) { out.push({ label: n.label, icon: n.icon, run: function () { Admin.go('#/' + n.id); } }); });
    var acts = [{ label: 'Cambiar tema (claro / oscuro)', icon: theme() === 'dark' ? 'sun' : 'moon', run: function () { Admin.setTheme(theme() === 'dark' ? 'light' : 'dark'); } },
      { label: 'Cerrar sesión', icon: 'out', run: signOut }].filter(function (a) { return !q || a.label.toLowerCase().indexOf(q.toLowerCase()) >= 0; });
    if (acts.length) { out.push({ hd: 'Acciones' }); out = out.concat(acts); }
    return out;
  }
  function pkRender(list, clients) {
    var box = $('#pkList'); Admin.clear(box); pk.items = [];
    list.concat(clients && clients.length ? [{ hd: 'Clientes' }].concat(clients) : []).forEach(function (it) {
      if (it.hd) { box.appendChild(h('div', { class: 'hd', text: it.hd })); return; }
      var i = pk.items.length; pk.items.push(it);
      box.appendChild(h('button', { type: 'button', role: 'option', aria: { selected: String(i === pk.sel) }, data: { i: i }, on: { click: function () { pkRun(i); } } }, it.icon ? Admin.icon(it.icon) : null, h('span', { text: it.label }), it.sub ? h('span', { class: 'muted', text: it.sub }) : null));
    });
    if (!pk.items.length) box.appendChild(Admin.empty('Sin resultados'));
  }
  function pkRun(i) { var it = pk.items[i]; if (!it) return; $('#pk').close(); it.run(); }
  function pkOpen() {
    var d = $('#pk'); if (d.open) return; pk.sel = 0; $('#pkIn').value = ''; pkRender(pkItems(''), null); d.showModal(); $('#pkIn').focus();
  }
  async function pkSearch(q) {
    var my = ++pk.q; if (q.length < 2 || !Admin.can('clients.read')) { pkRender(pkItems(q), null); return; }
    try {
      var r = await Admin.api('/clients/query', { method: 'POST', body: { q: q, pageSize: 6 } }); if (my !== pk.q) return;
      pkRender(pkItems(q), r.clients.map(function (c) { return { label: c.email || c.uid, sub: c.plan, icon: 'users', run: function () { Admin.go('#/clients/' + c.uid); } }; }));
    } catch (e) { pkRender(pkItems(q), null); }
  }
  function pkWire() {
    $('#pkIn').addEventListener('input', function (e) { pk.sel = 0; clearTimeout(pk.t); var q = e.target.value.trim(); pkRender(pkItems(q), null); pk.t = setTimeout(function () { pkSearch(q); }, 220); });
    $('#pkIn').addEventListener('keydown', function (e) {
      var n = pk.items.length; if (!n) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pk.sel = (pk.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; Admin.$$('#pkList button').forEach(function (b, i) { b.setAttribute('aria-selected', String(i === pk.sel)); if (i === pk.sel) b.scrollIntoView({ block: 'nearest' }); }); }
      else if (e.key === 'Enter') { e.preventDefault(); pkRun(pk.sel); }
    });
    $('#pk').addEventListener('click', function (e) { if (e.target === $('#pk')) $('#pk').close(); });
  }

  /* ───────────── sesión y arranque (falla cerrado) ───────────── */
  /* clearSession borra el token 2FA y su dueño y guarda aparte los datos locales; signOut a secas dejaba el token vivo en el navegador */
  function signOut() {
    try { Auth().stopSessionTimeout(); } catch (e) { }
    /* el panel de administración no deja confianza 2FA en el navegador: se borra aquí a mano, no solo lo que borre clearSession */
    try {
      var cu = Auth().firebaseAuth && Auth().firebaseAuth.currentUser;
      localStorage.removeItem('bp-2fa-token'); localStorage.removeItem('bp-2fa-owner'); sessionStorage.removeItem('bp-2fa-token');
      if (cu && cu.uid) localStorage.removeItem('totp_trusted_' + cu.uid);
    } catch (e) { }
    var go = function () { location.href = 'login.html'; };
    Promise.resolve(Auth().clearSession ? Auth().clearSession() : Auth().firebaseAuth.signOut()).then(go, go);
  }
  function guard(title, msg, actions) {
    $('#app').hidden = true; var g = $('#guard'); g.hidden = false;
    Admin.mount(g, h('div', { class: 'guard-card', role: 'alert' }, h('h1', { text: title }), h('p', { text: msg }), h('div', { class: 'row' }, actions || [])));
  }
  var btn = function (t, f, primary) { return h('button', { class: 'btn ' + (primary ? 'btn-primary' : 'btn-secondary'), type: 'button', text: t, on: { click: f } }); };

  async function boot(user) {
    Admin.mount($('#guard'), h('div', { class: 'guard-card' }, h('div', { class: 'spin', aria: { label: 'Verificando acceso' } }), h('p', { text: 'Verificando tu acceso…' })));
    var me, ov;
    try {
      me = await Admin.api('/me');
      ov = await Admin.api('/overview?range=30d');          /* NO se muestra el panel si cualquiera de las dos falla */
    } catch (e) {
      var d = e.detail || '';
      if (e.status === 401) { location.href = 'login.html'; return; }
      if (e.status === 403 && d === 'admin_2fa_setup_required') return guard('Activa el 2FA para administrar', 'El panel exige verificación en dos pasos en tu cuenta de administrador. Actívala en Ajustes y vuelve a entrar.', [btn('Ir a Ajustes', function () { location.href = 'main.html#ajustes'; }, true), btn('Cerrar sesión', signOut)]);
      if (e.status === 403 && d === '2fa_required') {
        var tried = sessionStorage.getItem('adm-2fa-bounce'); sessionStorage.setItem('adm-2fa-bounce', '1');   /* una sola vuelta: sin bucles */
        if (!tried) { location.href = 'login.html'; return; }
        return guard('Falta tu verificación 2FA', 'Inicia sesión de nuevo y escribe el código de tu autenticador.', [btn('Ir al inicio de sesión', function () { sessionStorage.removeItem('adm-2fa-bounce'); location.href = 'login.html'; }, true)]);
      }
      if (e.status === 403) return guard('Acceso denegado', 'Esta cuenta no tiene permisos de administrador.', [btn('Volver a la app', function () { location.href = 'main.html'; }, true), btn('Cerrar sesión', signOut)]);
      return guard('No pudimos verificar tu acceso', e.status === 0 ? 'Sin conexión con el servidor. Revisa tu red.' : 'El servidor respondió con un error. Por seguridad, el panel no se abre.', [btn('Reintentar', function () { boot(user); }, true)]);
    }
    sessionStorage.removeItem('adm-2fa-bounce');
    Admin.me = me; Admin.first = ov;
    try { Auth().startSessionTimeout(); } catch (e) { }
    $('#guard').hidden = true; $('#app').hidden = false;
    $('#whoRole').textContent = { superadmin: 'Superadmin', finance: 'Finanzas', support: 'Soporte', analyst: 'Analista' }[me.role] || me.role;
    $('#whoMail').textContent = user.email || '';
    var nav = $('#nav'); Admin.clear(nav);
    NAV.filter(function (n) { return Admin.can(n.perm); }).forEach(function (n) { nav.appendChild(h('button', { type: 'button', data: { id: n.id }, aria: { label: n.label }, on: { click: function () { Admin.go('#/' + n.id); } } }, Admin.icon(n.icon), h('span', { class: 'lb', text: n.label }))); });
    if (!me.piiVisible) $('#piiNote').hidden = false;
    show();
  }

  function init() {
    pkWire();
    $('#pkOpen').addEventListener('click', pkOpen);
    $('#themeBtn').addEventListener('click', function () { Admin.setTheme(theme() === 'dark' ? 'light' : 'dark'); });
    $('#outBtn').addEventListener('click', signOut);
    $('#reloadBtn').addEventListener('click', function () { show(true); }); /* sin esto el clic llegaba como `force` = evento y, antes, el atajo de onArg lo dejaba sin efecto */
    $('#drawerClose').addEventListener('click', function () { Admin.drawer.close(); });
    $('#drawerBack').addEventListener('click', function () { Admin.drawer.close(); });
    D.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (Admin.me) pkOpen(); }
      else if (e.key === 'Escape' && $('#drawer').classList.contains('on') && !D.querySelector('dialog[open]')) Admin.drawer.close();
    });
    W.addEventListener('hashchange', function () { if (Admin.me) show(); });
    var done = false, off = Auth().firebaseAuth.onAuthStateChanged(function (u) {
      if (done) return; done = true; if (off) off();
      if (!u) { guard('Acceso denegado', 'Inicia sesión para continuar.', [btn('Ir al inicio de sesión', function () { location.href = 'login.html'; }, true)]); setTimeout(function () { location.href = 'login.html'; }, 1500); return; }
      boot(u);
    });
  }
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', init); else init();
  Admin.currentModule = function () { return cur; };
})();
