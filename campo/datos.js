/* Portify · app Campo · adaptador de DATOS REALES (solo lectura).
   1) Espera la sesión de Firebase y aplica el mismo control de 2FA que main.js (y el del backend, que es el que manda).
   2) Lee los portafolios con GET /api/account/bootstrap. Este archivo NO escribe nada: ni PUT, ni localStorage de portafolios.
   3) Precios de hoy (/api/prices) e historia diaria de un año (/api/chart) de cada emisora y de los mercados del Inicio.
   4) Rejilla común de 252 sesiones (las del S&P 500); cada serie se alinea a ella arrastrando el último cierre conocido.
   5) Arma el LIBRO de movimientos de cada portafolio con SUS transacciones reales, con la misma forma que el prototipo
      (eventos, lotes, V/F/Dc/Wc/cashAt): CampoTracker y CampoPfResumen lo consumen tal cual.
   6) Publica window.PORTIFY_DEMO (la forma que esperan los módulos) y window.CAMPO_REAL, y carga los módulos en orden.
   Reglas de main.js que se respetan: moneda por sufijo del ticker primero; costo = precio × cantidad + comisión + IVA;
   el efectivo es el de cashBalance; un portafolio cerrado vive solo en sus transacciones.
   Diferencias a propósito, todas documentadas en docs/rediseno-gbm-2026-11/22-plan-migracion-app.md:
   cada flujo se convierte a pesos con el tipo de cambio de SU fecha (main.js usa el de hoy para todo), y las compras
   que el efectivo no alcanzaba a pagar cuentan como aportación de ese día (así el TWR y la ganancia no se inventan). */
(function () {
  'use strict';
  var W = window, doc = document;
  var TOT = 252, LAST = TOT - 1, EPS = 1e-9;
  var IS_LOCAL = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  var API = (IS_LOCAL ? 'http://127.0.0.1:8000' : 'https://blackportfolio-api-production.up.railway.app') + '/api';
  var MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

  /* los 7 mercados que leen el Inicio, el modelo de factores y el Monte Carlo (mismos nombres que el prototipo) */
  var MKT = [
    { sym: 'S&P/BMV IPC', y: '^MXX' }, { sym: 'S&P 500', y: '^GSPC' }, { sym: 'Nasdaq 100', y: '^NDX' },
    { sym: 'USD/MXN', y: 'MXN=X' }, { sym: 'Bitcoin', y: 'BTC-USD' }, { sym: 'Oro', y: 'GC=F' },
    { sym: 'Bono 10a EE. UU.', y: '^TNX', unit: '%' }
  ];
  var EXTRA = [{ sym: 'VIX', y: '^VIX' }, { sym: 'Índice dólar (DXY)', y: 'DX-Y.NYB' }, { sym: 'Petróleo WTI', y: 'CL=F' }];
  var BENCH = { '^GSPC': 'S&P 500', '^IXIC': 'NASDAQ 100', '^NDX': 'NASDAQ 100', '^MXX': 'S&P/BMV IPC', 'BTC-USD': 'Bitcoin',
    '^DJI': 'Dow Jones', 'URTH': 'MSCI World', 'EEM': 'MSCI Emerging Markets', '^FTSE': 'FTSE 100', '^N225': 'Nikkei 225', 'none': 'Sin referencia' }; /* las últimas son las del editor de portafolio (mismas que la app anterior) */
  var SUF = [['.MX', 'MXN'], ['.SA', 'BRL'], ['.L', 'GBP'], ['.IL', 'GBP'], ['.PA', 'EUR'], ['.DE', 'EUR'], ['.MC', 'EUR'], ['.MI', 'EUR'], ['.AS', 'EUR'],
    ['.BR', 'EUR'], ['.LS', 'EUR'], ['.VI', 'EUR'], ['.TO', 'CAD'], ['.V', 'CAD'], ['.AX', 'AUD'], ['.NZ', 'NZD'], ['.HK', 'HKD'], ['.T', 'JPY'], ['.SS', 'CNY'], ['.SZ', 'CNY']];
  var CRYPTO = /^(BTC|ETH|SOL|XRP|ADA|DOGE|DOT|AVAX|MATIC|POL|LINK|LTC|BCH|XLM|ATOM|UNI|TRX|SHIB|NEAR|APT|ARB|OP|SUI|TON|BNB|USDT|USDC|PEPE|FIL|ICP|ETC|HBAR|ALGO|AAVE|MKR|INJ|RNDR|RENDER|SEI|TIA|WIF|BONK)(-[A-Z]{3,4})?$/;
  var FIBRA = /^(FIBRA|FUNO|FMTY|DANHOS|FINN|TERRA|FSHOP|FIHO|FNOVA|FPLUS|EDUCA|FCFE|FVIA|STORAGE|NEXT|FMX|FINAMEX)/;
  var DEBT = /CETES|BONDDIA|UDIBONO|BONO|DEUDA|GBMF|GOBIERN/;
  var PLAN_MAX = { 'Explorer': 1, 'Investor': 3, 'Advisor Pro': 99, 'Wealth Desk': 99 };
  var READONLY = 'Por ahora esta versión solo lee tus datos. Para registrar o editar, usa la versión anterior de la app.';
  var DEMO_RO = 'Modo demo · solo lectura. Crea tu cuenta para registrar movimientos y editar portafolios.';
  /* aviso fijo arriba del contenido: la cuenta demo no guarda cambios */
  function demoBar() {
    var host = doc.querySelector('.app-main'); if (!host || doc.getElementById('demoBar')) return;
    var b = doc.createElement('p'); b.id = 'demoBar'; b.className = 'demo-bar'; b.setAttribute('role', 'status');
    b.innerHTML = '<b>Modo demo · solo lectura</b><span>Los portafolios son de ejemplo y no se guardan cambios.</span><a class="lnk" href="registro.html">Crea tu cuenta</a>';
    host.insertBefore(b, host.firstChild);
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function up(s) { return String(s == null ? '' : s).trim().toUpperCase(); }
  function num(v) { var n = +v; return isFinite(n) ? n : NaN; }
  function fin(v) { return typeof v === 'number' && isFinite(v); }
  function r2(v) { return Math.round(v * 100) / 100; }
  function todayLocal() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function localDate(s) {
    if (!s) return null; s = String(s);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    var d = new Date(s); if (isNaN(d)) return null;
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function isoMs(s) { return Date.parse(s + 'T00:00:00Z'); }
  function isoAdd(s, d) { return new Date(isoMs(s) + d * 864e5).toISOString().slice(0, 10); }
  function prevWeekday(s) { var d = isoAdd(s, -1), w = new Date(isoMs(d)).getUTCDay(); return w === 0 ? isoAdd(d, -2) : w === 6 ? isoAdd(d, -1) : d; }
  function sanitize(s, n) { return String(s == null ? '' : s).replace(/[<>]/g, '').slice(0, n); } /* las mismas reglas de main.js / persistence.py */

  /* ============================== interfaz de arranque ============================== */
  var boot = doc.getElementById('campoBoot');
  function status(msg, kind) {
    if (!boot) return;
    boot.dataset.state = kind || 'load';
    var m = boot.querySelector('[data-boot-msg]'); if (m) m.textContent = msg;
  }
  function fail(msg) {
    status(msg, 'error');
    try { if (W.CampoGate && W.CampoGate.reveal) W.CampoGate.reveal(); } catch (e) { } /* que el tablero no tape el aviso */
    var b = boot && boot.querySelector('[data-boot-retry]'); if (b) b.onclick = function () { location.reload(); };
  }

  /* ============================== sesión y API ============================== */
  function A() { return W.BlackPortfolioAuth; }
  function waitUser() {
    return new Promise(function (res) { var off = A().firebaseAuth.onAuthStateChanged(function (u) { if (off) off(); res(u); }); });
  }
  /* cuenta demo: por correo (auth.js), por el dato local o por lo que diga el servidor en el bootstrap (user.isDemo) */
  function isDemoUser(user, boot) {
    if (boot && boot.user && boot.user.isDemo === true) return true;
    try { if (A().isDemoEmail && A().isDemoEmail(user && user.email)) return true; } catch (e) { }
    try { return JSON.parse(localStorage.getItem('bp-extra-' + user.uid) || '{}').isDemo === true; } catch (e) { return false; }
  }
  /* el mismo control que main.js: si el usuario tiene 2FA y no lo verificó en esta sesión (ni es dispositivo de confianza), al login */
  async function gate2fa(user) {
    if (sessionStorage.getItem('totp_verified') === user.uid) return true;
    var isDemo = isDemoUser(user), trusted = false;
    try {
      var ts = parseInt(localStorage.getItem('totp_trusted_' + user.uid) || '', 10);
      trusted = isFinite(ts) && (Date.now() - ts) <= 7 * 24 * 60 * 60 * 1000 && !!localStorage.getItem('bp-2fa-token') && localStorage.getItem('bp-2fa-owner') === user.uid; /* el token es de ESTA cuenta; 7 días, como login.js y el token del servidor: con 3.5 rebotaba al código entre el día 4 y el 7 */
    } catch (e) { }
    if (!isDemo && !trusted && await A().isTwoFactorEnabled(user.uid)) return false;
    sessionStorage.setItem('totp_verified', user.uid);
    return true;
  }
  async function authGet(path) {
    var u = A().firebaseAuth.currentUser, tok = await u.getIdToken();
    var h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, t2 = null;
    try { t2 = localStorage.getItem('bp-2fa-token'); } catch (e) { }
    if (t2) h['X-2FA-Token'] = t2;
    var r = await fetch(API + path, { headers: h, cache: 'no-store' });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) { var e = new Error(j && j.detail || ('HTTP ' + r.status)); e.status = r.status; e.detail = j && j.detail; throw e; }
    return j;
  }
  /* Telemetría de producto (la lee el panel de administración). Solo viaja el NOMBRE del evento y propiedades chicas (tipo, conteo,
     sección): nunca montos, emisoras, nombres de portafolio ni datos personales. El servidor pone uid y plan, descarta la cuenta demo
     y las cuentas sin correo verificado. Falla en silencio: jamás bloquea ni retrasa nada. */
  var TRACKED = /^(app_open|route_view|portfolio_created|tx_added|csv_imported|report_generated|mc_run|market_chart_view|plan_upgrade_clicked|feedback_sent)$/;
  var trackSeen = {};
  W.bpTrack = function (name, props) {
    try {
      if (!TRACKED.test(name)) return;
      var clean = {}; Object.keys(props || {}).slice(0, 6).forEach(function (k) {
        var v = props[k]; if (typeof v === 'number' && isFinite(v)) clean[k] = v; else if (typeof v === 'boolean') clean[k] = v; else if (typeof v === 'string') clean[k] = v.slice(0, 40);
      });
      var key = name + '|' + JSON.stringify(clean), now = Date.now();
      if (trackSeen[key] && now - trackSeen[key] < 2000) return; trackSeen[key] = now;   /* rebotes del mismo gesto */
      var u = A().firebaseAuth.currentUser; if (!u || isDemoUser(u)) return;   /* la demo no ensucia el embudo (ni gasta la petición) */
      u.getIdToken().then(function (tok) {
        var path = (location.hash || '').replace(/^#/, '').split(/[/?]/)[0].slice(0, 30);   /* solo la sección: nunca la emisora de #mercados/AAPL */
        return fetch(API + '/analytics/event', { method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
          body: JSON.stringify({ event: name, props: clean, path: path ? '#' + path : null }) });
      }).catch(function () { });
    } catch (e) { }
  };
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  /* El API exige sesión en todo menos esto (lo usan la landing y p.html, que no tienen). Lo que no esté en la lista va
     CON token: ante la duda, protegido. El token solo viaja a nuestro propio API, nunca a un tercero. */
  var PUBLIC_API = /^\/(chart|prices|logo|health|public)(\/|\?|$)/;
  async function bearer(url) {
    if (url.indexOf(API + '/') !== 0 || PUBLIC_API.test(url.slice(API.length))) return null;
    try { var u = A().firebaseAuth.currentUser; return u ? 'Bearer ' + await u.getIdToken() : null; } catch (e) { return null; }
  }
  var UNVERIFIED = false;
  async function getJSON(url, tries) {
    tries = tries || 2;
    for (var k = 0; k < tries; k++) {
      try {
        var tok = await bearer(url), init = {};
        var ctl = W.AbortController ? new AbortController() : null, to = ctl ? setTimeout(function () { ctl.abort(); }, 15000) : 0;
        if (ctl) init.signal = ctl.signal;
        if (tok) init.headers = { Authorization: tok };
        var r = await fetch(url, init); clearTimeout(to);
        if (r.status === 404) return null;
        if (r.ok) return await r.json();
        if (r.status === 403) { /* correo sin verificar o beta cerrada: no se reintenta, y se avisa en vez de pasar por "sin resultados" */
          var jb = await r.json().catch(function () { return {}; });
          if (jb && jb.detail === 'email_verification_required') { UNVERIFIED = true; try { doc.dispatchEvent(new CustomEvent('campo:email-unverified')); } catch (e) { } }
          return null;
        }
        if (r.status === 429) await sleep(3000 * (k + 1));
      } catch (e) { /* red: reintenta */ }
      if (k < tries - 1) await sleep(900 * (k + 1));
    }
    return null;
  }
  async function pool(items, n, fn) {
    var i = 0, out = new Array(items.length);
    async function worker() { while (i < items.length) { var k = i++; out[k] = await fn(items[k], k); } }
    var ws = []; for (var w = 0; w < Math.min(n, items.length); w++) ws.push(worker());
    await Promise.all(ws); return out;
  }

  /* ============================== precios e historia ============================== */
  var HK = 'campo.hist.v1:';
  function hcGet(sym) { try { return JSON.parse(localStorage.getItem(HK + sym) || 'null'); } catch (e) { return null; } }
  function hcSet(sym, o) {
    try { localStorage.setItem(HK + sym, JSON.stringify(o)); }
    catch (e) { try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf(HK) === 0) localStorage.removeItem(k); }); localStorage.setItem(HK + sym, JSON.stringify(o)); } catch (e2) { } }
  }
  function parseChart(j) {
    var r = j && j.chart && j.chart.result && j.chart.result[0]; if (!r) return null;
    var ts = r.timestamp || [], q = (r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [], d = [], c = [];
    for (var i = 0; i < ts.length; i++) {
      var v = q[i]; if (!(v > 0)) continue;
      var iso = new Date(ts[i] * 1000).toISOString().slice(0, 10);
      if (d.length && d[d.length - 1] === iso) c[c.length - 1] = v; else if (!d.length || iso > d[d.length - 1]) { d.push(iso); c.push(v); }
    }
    var m = r.meta || {};
    return { d: d, c: c, m: { cur: m.currency || null, type: m.instrumentType || null, name: m.longName || m.shortName || null } };
  }
  /* la historia de días pasados no cambia: sirve la copia local si ya cubre la sesión de AYER de la rejilla */
  async function history(sym, range, interval, needFrom) {
    var key = sym + '|' + range + '|' + interval, hc = hcGet(key);
    if (hc && hc.d && hc.d.length && Date.now() - hc.ts < 20 * 3600e3 && (!needFrom || hc.d[hc.d.length - 1] >= needFrom)) return hc;
    var j = await getJSON(API + '/chart/' + encodeURIComponent(sym) + '?range=' + range + '&interval=' + interval, 3);
    var h = j ? parseChart(j) : null;
    if (h && h.d.length) { h.ts = Date.now(); hcSet(key, h); return h; }
    return hc && hc.d ? hc : null; /* sin red: la copia vieja es mejor que nada */
  }
  /* crisis reales para las pruebas de estrés: lo que hizo cada emisora en 2008, Covid y 2022 (o null si no cotizaba).
     Una petición para todas y caché de 24 h en este navegador: solo se pide al abrir la prueba de estrés. */
  var RK = 'campo.replay.v2'; /* v2: con la ventana 2015–16 */
  async function replay(syms) {
    var cache = {}; try { cache = JSON.parse(localStorage.getItem(RK) || '{}') || {}; } catch (e) { }
    var now = Date.now(), need = syms.filter(function (s) { var c = cache[s]; return !c || !(now - c.ts < 864e5); });
    for (var i = 0; i < need.length; i += 40) {
      var j = await getJSON(API + '/stress-replay?symbols=' + need.slice(i, i + 40).map(encodeURIComponent).join(','), 2);
      if (!j || !j.symbols) continue;
      if (j.windows) cache.__w = j.windows;
      Object.keys(j.symbols).forEach(function (s) { var x = j.symbols[s] || {}; cache[s] = { ts: now, first: x.first || null, r: x.r || {} }; });
    }
    try { localStorage.setItem(RK, JSON.stringify(cache)); } catch (e) { }
    var out = {}; syms.forEach(function (s) { if (cache[s]) out[s] = cache[s]; });
    return { windows: cache.__w || null, symbols: out };
  }
  /* historia MENSUAL de hasta 10 años (cierres ajustados; CETES28 = tasa de Cetes 28 de cada mes): una petición, caché de 24 h.
     Solo se pide cuando Desempeño muestra la historia multianual. */
  var MK_ = 'campo.monthly.v2'; /* v2: meses bien fechados */
  async function historyMonthly(syms) {
    var cache = {}; try { cache = JSON.parse(localStorage.getItem(MK_) || '{}') || {}; } catch (e) { }
    var now = Date.now(), need = syms.filter(function (s) { var c = cache[s]; return !c || !(now - c.ts < 864e5); });
    for (var i = 0; i < need.length; i += 45) {
      var j = await getJSON(API + '/history-monthly?symbols=' + need.slice(i, i + 45).map(encodeURIComponent).join(','), 2);
      if (!j || !j.symbols) continue;
      Object.keys(j.symbols).forEach(function (s) { var x = j.symbols[s] || {}; cache[s] = { ts: now, ccy: x.ccy || null, rate: !!x.rate, points: Array.isArray(x.points) ? x.points : [] }; });
    }
    try { localStorage.setItem(MK_, JSON.stringify(cache)); } catch (e) { try { localStorage.removeItem(MK_); } catch (x) { } }
    var out = {}; syms.forEach(function (s) { if (cache[s]) out[s] = cache[s]; }); return out;
  }
  async function livePrices(syms) {
    var out = {}, chunks = [];
    for (var i = 0; i < syms.length; i += 50) chunks.push(syms.slice(i, i + 50));
    await pool(chunks, 2, async function (ch) {
      var j = await getJSON(API + '/prices?symbols=' + ch.map(encodeURIComponent).join(','), 2);
      if (j) Object.keys(j).forEach(function (k) { var q = j[k]; if (q && q.price > 0) out[up(k)] = { price: +q.price, prev: q.prev > 0 ? +q.prev : null }; });
    });
    return out;
  }

  /* ============================== rejilla y alineación ============================== */
  var grid = null;
  function makeGrid(sp, mx) {
    var d = sp && sp.d.length ? sp.d.slice() : [];
    /* hoy hubo sesión en la BMV pero no en Nueva York (festivo de EE. UU.): la rejilla incluye hoy */
    if (d.length && mx && mx.d.length) { var lm = mx.d[mx.d.length - 1]; if (lm > d[d.length - 1] && lm <= todayLocal()) d.push(lm); }
    if (!d.length) { var t = todayLocal(), w = new Date(isoMs(t)).getUTCDay(); d = [w === 0 || w === 6 ? prevWeekday(t) : t]; }
    d = d.slice(-TOT); while (d.length < TOT) d.unshift(prevWeekday(d[0]));
    return d;
  }
  function idxOn(iso) {
    if (!iso || iso < grid[0]) return -1; if (iso >= grid[LAST]) return LAST;
    var lo = 0, hi = LAST; while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (grid[mid] <= iso) lo = mid; else hi = mid - 1; } return lo;
  }
  function align(h) {
    var out = new Float64Array(TOT), j = 0, last = NaN, n = h ? h.d.length : 0, i;
    for (i = 0; i < TOT; i++) { while (j < n && h.d[j] <= grid[i]) { last = h.c[j]; j++; } out[i] = last; }
    var first = NaN; for (i = 0; i < TOT; i++) if (out[i] > 0) { first = out[i]; break; }
    for (i = 0; i < TOT && !(out[i] > 0); i++) out[i] = first;
    return out;
  }
  function seriesFor(h, live, fallback) {
    var a = align(h), ok = a[LAST] > 0, px = live && live.price > 0 ? live.price : null;
    if (!ok) { var v = px || fallback || 1; for (var i = 0; i < TOT; i++) a[i] = v; }
    if (px) a[LAST] = px;
    return { a: a, stale: !ok };
  }
  function lookupW(wk, iso) { /* serie semanal larga (fechas previas a la rejilla) */
    if (!wk || !wk.d.length) return NaN; var k = -1; for (var i = 0; i < wk.d.length; i++) { if (wk.d[i] <= iso) k = i; else break; }
    return wk.c[k < 0 ? 0 : k];
  }

  /* ============================== clasificación ============================== */
  function ccyOf(tk, cur, pfCcy) {
    var u = up(tk); for (var i = 0; i < SUF.length; i++) if (u.length > SUF[i][0].length && u.slice(-SUF[i][0].length) === SUF[i][0]) return SUF[i][1];
    return up(cur) || up(pfCcy) || 'USD';
  }
  function isCrypto(tk, meta) { return (meta && meta.type === 'CRYPTOCURRENCY') || CRYPTO.test(up(tk)); }
  function clsOf(tk, meta, ccy) {
    var u = up(tk), base = u.replace(/\.MX$/, '');
    if (isCrypto(u, meta)) return 'Cripto';
    if (DEBT.test(base)) return 'Deuda';
    if (/\.MX$/.test(u) && FIBRA.test(base)) return 'FIBRA';
    if (meta && meta.type === 'ETF') return 'ETF';
    if (/\.MX$/.test(u) || ccy === 'MXN') return 'Acción MX';
    return 'Acción EE. UU.';
  }

  /* ============================== libro de un portafolio ============================== */
  /* Cada transacción en SU fecha y con SU tipo de cambio. El efectivo vive en la moneda del portafolio (cashBalance);
     cada evento guarda e.mxn (para mostrar y para los flujos) y e.cpf (efecto en el efectivo, moneda del portafolio). */
  function buildLedger(P, ctx) {
    var pfCcy = up(P.currency) || 'USD', ev = [], seq = 0, held = {}, order = [], warn = [];
    var posBy = {}; (P.positions || []).forEach(function (x) { if (x && x.ticker && num(x.quantity) > 0) { var k = up(x.ticker); (posBy[k] = posBy[k] || []).push(x); } });
    function toMXN(ccy, idx, iso) {
      ccy = up(ccy) || 'MXN'; if (ccy === 'MXN') return 1;
      if (ccy === 'USD') { if (idx >= 0) return ctx.fx[idx]; var w = lookupW(ctx.fxW, iso); return w > 0 ? w : ctx.fx[0]; }
      var cr = ctx.cross[ccy]; if (!cr) { cr = fxFallback(ccy, warn); if (cr) ctx.cross[ccy] = cr; } /* nunca el TC del dólar para otra divisa */
      return cr ? (idx >= 0 ? cr[idx] : cr[0]) : NaN;
    }
    function dispCcy(c) { return c === 'USD' || c === 'MXN' ? c : 'MXN'; } /* otras monedas se muestran ya convertidas a pesos */
    function hp(tk, name, ccy) {
      var h = held[tk]; if (h) return h;
      /* lc: la moneda REAL del activo. Las que no son USD ni MXN (EUR, GBP…) se muestran ya en pesos (ccy 'MXN'), pero la
         atribución necesita su moneda para separar lo que se movió el EUR de lo que se movió el activo */
      var e = ctx.paths[tk]; h = held[tk] = { ticker: tk, name: (e && e.name) || name || tk, ccy: e ? e.ccy : dispCcy(ccy), lc: up((e && e.origCcy) || ccy) || null, path: e ? e.path : null, lots: [], price: null, d1: 0, q: 0, avgQ: 0, avgC: 0, avgL: 0 };
      order.push(tk); return h;
    }
    var curUid = null; /* id de la transacción que se está repitiendo: la pestaña Transacciones lo usa para editarla o borrarla */
    /* cls: la clase del activo al momento de armar el libro; lc: su moneda REAL. T.catalog solo conoce lo que se tuvo en el último año, y lo vendido
       antes perdía su clasificación (cripto y FIBRAs contadas como bolsa) y la moneda de sus dividendos (SAP en EUR caía como «México»). */
    function add(e) { if (e.tk && e.cls == null) { var pth = ctx.paths && ctx.paths[e.tk]; e.cls = pth && pth.cls ? pth.cls : clsOf(e.tk, null, e.lc || e.ccy); } e.seq = seq++; e.pf = P.id; e.real = true; if (curUid && !e.auto) e.uid = curUid; ev.push(e); return e; }

    /* 1) transacciones válidas, en orden de fecha (las guardadas van de la más nueva a la más vieja) */
    var TY = { COMPRA: 'buy', VENTA: 'sell', DIVIDENDO: 'div', DEPOSITO: 'dep', RETIRO: 'wd' };
    var list = [];
    (P.transactions || []).forEach(function (t, i) {
      if (!t || !TY[t.type]) return; var d = localDate(t.date); if (!d) return;
      list.push({ t: t, d: d, ms: Date.parse(t.date) || isoMs(d), i: i });
    });
    /* 2) posiciones que las transacciones no explican (capturadas antes del registro de movimientos): un lote de apertura
          con su precio promedio, en su fecha de compra; sin dinero en caja, cuenta como aportación de ese día */
    var netQ = {}, firstMs = {};
    list.forEach(function (o) { var k = up(o.t.ticker); if (o.t.type === 'COMPRA') netQ[k] = (netQ[k] || 0) + (num(o.t.quantity) || 0); else if (o.t.type === 'VENTA') netQ[k] = (netQ[k] || 0) - (num(o.t.quantity) || 0); if (firstMs[k] == null || o.ms < firstMs[k]) firstMs[k] = o.ms; });
    Object.keys(posBy).forEach(function (k) {
      var q = 0, cost = 0, x0 = posBy[k][0], pd = null;
      posBy[k].forEach(function (x) { q += num(x.quantity) || 0; cost += (num(x.avgPrice) || 0) * (num(x.quantity) || 0); var dd = localDate(x.purchaseDate); if (dd && (!pd || dd < pd)) pd = dd; });
      var miss = q - (netQ[k] || 0); if (miss <= 1e-7) return;
      var d = pd || localDate(P.createdAt) || grid[0], ms = isoMs(d) + 12 * 3600e3;
      if (firstMs[k] != null && ms > firstMs[k]) { ms = firstMs[k] - 1; d = localDate(new Date(ms).toISOString()); }
      list.push({ t: { type: 'COMPRA', ticker: k, quantity: miss, price: q ? cost / q : 0, commissionPercent: num(x0.commissionPercent) || 0, applyIva: !!x0.applyIva, ivaRate: num(x0.ivaRate) || 0, currency: x0.currency, cashApplied: 0 }, d: d, ms: ms, i: -1, synth: true });
    });
    /* revaluación del efectivo al cambiar la moneda del portafolio (WRITE.updatePortfolio): no es aportación ni retiro, es
       ganancia o pérdida cambiaria del efectivo que se tenía en la moneda vieja */
    (P.cashReval || []).forEach(function (r, i) { var d = localDate(r && r.date); if (d && fin(r.amt) && r.amt !== 0) list.push({ t: { type: 'REVAL' }, reval: r.amt, d: d, ms: Date.parse(r.date) || isoMs(d), i: -2 - i }); });
    list.sort(function (a, b) { return a.ms - b.ms || b.i - a.i; });

    /* 3) repetición: efectivo en la moneda del portafolio; costo promedio en pesos por emisora */
    var cash = 0;
    list.forEach(function (o) {
      var t = o.t, typ = TY[t.type], idx = idxOn(o.d), fxP = toMXN(pfCcy, idx, o.d), tk = up(t.ticker), q = num(t.quantity) || 0, px = num(t.price) || 0;
      if (o.reval != null) { curUid = null; cash += o.reval; add({ t: 'fxc', idx: idx, date: o.d, mxn: r2(o.reval * fxP), cpf: o.reval, note: 'Conversión del efectivo a ' + pfCcy + ' (tipo de cambio)', auto: true }); return; }
      curUid = o.synth || t.id == null ? null : String(t.id);
      if (typ === 'dep' || typ === 'wd') {
        var amt = Math.abs(fin(t.net) ? t.net : px * (q || 1)); if (!(amt > 0)) return;
        var amtPf = amt * toMXN(t.currency || pfCcy, idx, o.d) / fxP, cp = typ === 'dep' ? amtPf : -amtPf;
        cash += cp; add({ t: typ, idx: idx, date: o.d, mxn: r2(amtPf * fxP), cpf: cp, note: typ === 'dep' ? 'Aportación' : 'Retiro' });
        return;
      }
      if (!tk || !(q > 0)) return;
      var lc = (ctx.paths[tk] && ctx.paths[tk].origCcy) || ccyOf(tk, t.currency, pfCcy), fxL = toMXN(lc, idx, o.d), h = hp(tk, null, lc), ex = h.ccy === 'MXN' && lc !== 'MXN';
      if (fin(t.fxRate) && t.fxRate > 0) fxL = t.fxRate * fxP; /* el tipo de cambio que cobró el bróker (unidades del portafolio por unidad del activo) */
      var gross = q * px, comm = fin(t.commCost) ? t.commCost : gross * (num(t.commissionPercent) || 0) / 100;
      var iva = fin(t.ivaCost) ? t.ivaCost : (t.applyIva ? comm * (num(t.ivaRate) || 0) / 100 : 0);
      var pxD = ex ? px * fxL : px, fxD = ex ? 1 : fxL;
      if (typ === 'buy') {
        var netL = fin(t.net) && t.net > 0 ? t.net : gross + comm + iva, costPf = netL * fxL / fxP;
        var used = Math.min(fin(t.cashApplied) ? Math.max(0, -t.cashApplied) : costPf, Math.max(cash, 0), costPf), dep = costPf - used;
        if (dep > 0.005) { cash += dep; add({ t: 'dep', idx: idx, date: o.d, mxn: r2(dep * fxP), cpf: dep, note: o.synth ? 'Aportación (posición capturada sin movimiento)' : 'Aportación para la compra de ' + tk, auto: true }); }
        cash -= costPf;
        add({ t: 'buy', idx: idx, date: o.d, mxn: r2(costPf * fxP), cpf: -costPf, tk: tk, name: h.name, qty: q, px: pxD, ccy: h.ccy, fx: fxD, lc: lc, lfx: fxL, fee: r2((comm + iva) * fxL), note: (o.synth ? 'Posición inicial ' : 'Compra ') + tk, synth: !!o.synth });
        h.lots.push({ idx: idx, q: q }); h.q += q; h.avgQ += q; h.avgC += costPf * fxP; h.avgL += ex ? netL * fxL : netL; /* avgL: costo en la moneda del activo, con comisión e IVA */
      } else if (typ === 'sell') {
        if (h.q <= EPS) { warn.push('Venta de ' + tk + ' del ' + o.d + ' sin posición previa: no se tomó en cuenta.'); return; }
        var qs = Math.min(q, h.q), f = qs / q;
        var procL = (fin(t.net) && t.net > 0 ? t.net : gross - comm - iva) * f, procPf = fin(t.cashApplied) && t.cashApplied > 0 ? t.cashApplied * f : procL * fxL / fxP;
        cash += procPf;
        add({ t: 'sell', idx: idx, date: o.d, mxn: r2(procPf * fxP), cpf: procPf, tk: tk, name: h.name, qty: qs, px: pxD, ccy: h.ccy, fx: fxD, lc: lc, lfx: fxL, fee: r2((comm + iva) * f * fxL), note: 'Venta ' + tk });
        h.lots.push({ idx: idx, q: -qs }); var fr = h.avgQ > 0 ? Math.min(1, qs / h.avgQ) : 0; h.avgC -= h.avgC * fr; h.avgL -= h.avgL * fr; h.avgQ -= qs; h.q -= qs;
      } else if (typ === 'div') {
        var amtL = fin(t.net) && t.net > 0 ? t.net : gross, dPf = fin(t.cashApplied) && t.cashApplied > 0 ? t.cashApplied : amtL * fxL / fxP;
        if (!(dPf > 0)) return; cash += dPf;
        /* lpx: dividendo por acción en la moneda REAL de la emisora (lc). px/pxD puede venir ya convertido (ex) y la proyección lo reconvertía */
        add({ t: 'div', idx: idx, date: o.d, mxn: r2(dPf * fxP), cpf: dPf, tk: tk, name: h.name, qty: q, px: pxD, lpx: px, ccy: h.ccy, fx: fxD, lc: lc, note: 'Dividendo ' + tk, roc: isRoc(P, tk) });
      }
    });

    curUid = null;
    /* Los ajustes van en la fecha del ÚLTIMO movimiento (de la emisora, o del portafolio): el efectivo y las cantidades solo
       cambian con movimientos, así que desde ahí ya valen lo registrado. Ponerlos "hoy" dibujaría una caída o un salto falso hoy. */
    var lastAt = { idx: -1, d: localDate(P.createdAt) || isoAdd(grid[0], -1) }, lastTk = {};
    list.forEach(function (o) { var ix = idxOn(o.d); if (ix >= lastAt.idx) lastAt = { idx: ix, d: o.d }; var k = up(o.t.ticker); if (k) lastTk[k] = { idx: ix, d: o.d }; });

    /* 4) cantidades que las transacciones dan de más (posición editada a mano): salen a su costo, como retiro en especie */
    order.forEach(function (tk) {
      var h = held[tk], want = 0; (posBy[tk] || []).forEach(function (x) { want += num(x.quantity) || 0; });
      var extra = h.q - want; if (extra <= 1e-7) return;
      var at = lastTk[tk] || lastAt, fxA = toMXN(pfCcy, at.idx, at.d), fxU = h.ccy === 'USD' ? toMXN('USD', at.idx, at.d) : 1;
      var c = h.avgQ > 0 ? h.avgC * Math.min(1, extra / h.avgQ) : 0, cp = c / fxA;
      add({ t: 'sell', idx: at.idx, date: at.d, mxn: r2(c), cpf: cp, tk: tk, name: h.name, qty: extra, px: h.avgQ > 0 ? (h.avgC / h.avgQ) / fxU : 0, ccy: h.ccy, fx: fxU, fee: 0, note: 'Ajuste: cantidad registrada en la posición', auto: true, adj: true });
      add({ t: 'wd', idx: at.idx, date: at.d, mxn: r2(c), cpf: -cp, note: 'Ajuste: cantidad registrada en la posición', auto: true, adj: true });
      h.lots.push({ idx: at.idx, q: -extra }); h.avgC -= c; h.avgL -= h.avgQ > 0 ? h.avgL * Math.min(1, extra / h.avgQ) : 0; h.avgQ -= extra; h.q -= extra;
    });

    /* 5) el efectivo es el registrado (cashBalance); si la repetición no cuadra, la diferencia entra como ajuste */
    var real = num(P.cashBalance); if (!isFinite(real)) real = 0;
    var diff = real - cash;
    if (Math.abs(diff) >= 0.01) {
      var fxC = toMXN(pfCcy, lastAt.idx, lastAt.d);
      add({ t: diff > 0 ? 'dep' : 'wd', idx: lastAt.idx, date: lastAt.d, mxn: r2(Math.abs(diff) * fxC), cpf: diff, note: 'Ajuste para cuadrar con el efectivo registrado', auto: true, adj: true });
      cash = real;
    }
    ev.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq; });

    /* 6) series diarias: patrimonio V (con efectivo), flujos externos F, aportado y retirado acumulados, efectivo en pesos */
    var V = new Float64Array(TOT), F = new Float64Array(TOT), Dc = new Float64Array(TOT), Wc = new Float64Array(TOT), cashAt = new Float64Array(TOT), usd = new Float64Array(TOT);
    var addC = new Float64Array(TOT), dA = new Float64Array(TOT), wA = new Float64Array(TOT), c0 = 0, d0 = 0, w0 = 0, i, t2;
    ev.forEach(function (e) {
      if (e.idx < 0) { c0 += e.cpf; if (e.t === 'dep') d0 += e.mxn; else if (e.t === 'wd') w0 += e.mxn; }
      else { addC[e.idx] += e.cpf; if (e.t === 'dep') { F[e.idx] += e.mxn; dA[e.idx] += e.mxn; } else if (e.t === 'wd') { F[e.idx] -= e.mxn; wA[e.idx] += e.mxn; } }
    });
    var fxPf = new Float64Array(TOT); for (i = 0; i < TOT; i++) fxPf[i] = toMXN(pfCcy, i, grid[i]);
    var hs = order.map(function (tk) { return held[tk]; });
    hs.forEach(function (h) {
      if (!h.path) { var lastPx = 0; ev.forEach(function (e) { if (e.tk === h.ticker && e.px > 0) lastPx = e.px; }); h.path = new Float64Array(TOT).fill(lastPx || 1); h.stale = true; }
      h.price = h.path[LAST]; h.d1 = h.path[LAST - 1] > 0 ? (h.path[LAST] / h.path[LAST - 1] - 1) * 100 : 0;
    });
    var c = c0;
    for (t2 = 0, i = 0; t2 < TOT; t2++) {
      c += addC[t2]; cashAt[t2] = c * fxPf[t2]; var v = cashAt[t2], uL = pfCcy === 'USD' ? c : 0;
      for (var k = 0; k < hs.length; k++) {
        var h = hs[k], q = 0; for (var l = 0; l < h.lots.length; l++) if (h.lots[l].idx <= t2) q += h.lots[l].q;
        if (q > 1e-12) { v += q * h.path[t2] * (h.ccy === 'USD' ? ctx.fx[t2] : 1); if (h.ccy === 'USD') uL += q * h.path[t2]; }
      }
      V[t2] = v; usd[t2] = uL;
    }
    for (t2 = 0; t2 < TOT; t2++) { d0 += dA[t2]; w0 += wA[t2]; Dc[t2] = d0; Wc[t2] = w0; }
    F.dep = dA; /* aportaciones del día: entran al abrir; los retiros salen al cerrar (CampoPfResumen.calc.dayR) */

    /* 7) renglones de hoy (cantidad final de los lotes, costo promedio en pesos) */
    var rows = [];
    hs.forEach(function (h) {
      var q = 0; h.lots.forEach(function (l) { q += l.q; }); q = +q.toFixed(8); if (q <= 1e-9) return;
      var isU = h.ccy === 'USD', pos = (posBy[h.ticker] || [])[0], meta = ctx.paths[h.ticker], exo = h.lc && h.lc !== h.ccy;
      /* costo promedio en la moneda en que se MUESTRA el renglón (la de price): en EUR, GBP… el precio ya va en pesos y
         pos.avgPrice sigue en la moneda del activo, así que la ficha decía "Costo 180.00 MXN" junto a "Precio 4,510.00 MXN".
         Para ellas: costo en pesos al TC de cada compra (con comisión) ÷ títulos. */
      var avgShown = exo ? (h.avgQ > 0 ? h.avgL / h.avgQ : 0) : pos ? num(pos.avgPrice) || 0 : (h.avgQ > 0 ? h.avgC / h.avgQ : 0);
      rows.push({ ticker: h.ticker, name: h.name, cls: meta ? meta.cls : clsOf(h.ticker, null, h.ccy), qty: q, price: h.price, prev: h.path[LAST - 1], d1: h.d1, ccy: h.ccy, lc: h.lc, isU: isU,
        cost: r2(h.avgC), lcost: h.avgL, mv: q * h.price * (isU ? ctx.fx[LAST] : 1), local: q * h.price, avg: avgShown, stale: !!h.stale,
        fx1: isU ? ctx.fx[LAST] : 1, fx0: isU ? ctx.fx[LAST - 1] : 1 }); /* fx1/fx0: unidades de la base por unidad de su moneda, hoy y ayer */
    });
    return { id: P.id, name: sanitize(P.name, 120) || 'Portafolio', events: ev, rows: rows, V: V, F: F, Dc: Dc, Wc: Wc, cashAt: cashAt, usdLocal: usd, dates: grid,
      fxLast: ctx.fx[LAST], fxPrev: ctx.fx[LAST - 1], benchmark: BENCH[P.benchmark] || 'S&P 500', held: hs.map(function (h) { return { ticker: h.ticker, name: h.name, ccy: h.ccy, lc: h.lc, path: h.path, lots: h.lots, price: h.price, d1: h.d1 }; }),
      cashPf: cash, pfCcy: pfCcy, warnings: warn, base: 'MXN' };
  }

  /* ============================== moneda base ==============================
     El libro se arma en pesos (moneda canónica). rebase(L, B) lo pasa a la moneda B con el tipo de cambio de CADA fecha:
     cada flujo a su TC, el patrimonio de cada día a su TC, el costo promedio a la suma de compras convertidas en su fecha.
     Así un portafolio en dólares rinde en dólares (no son los pesos divididos entre el TC de hoy). */
  var MX = null; /* { fx, fxW, cross } se fija en load() */
  /* Divisa cruzada (EUR, GBP, JPY…) que no se pudo traer: NUNCA el TC del dólar. Antes se usaba el USD/MXN (≈ 20), que para el yen
     (≈ 0.12 pesos) multiplicaba el valor ~166 veces, sin aviso. Ahora: el último TC que se trajo en este navegador o, si no hay,
     una referencia aproximada; serie plana (sin historia), marcada .missing y con aviso ("sin tipo de cambio" en la lista). */
  var FX_REF = { EUR: 21.5, GBP: 25, CHF: 23, CAD: 13.5, AUD: 12.5, NZD: 11.5, JPY: 0.125, CNY: 2.65, HKD: 2.45, TWD: 0.6, KRW: 0.014, INR: 0.22, SGD: 14.3,
    BRL: 3.4, CLP: 0.02, COP: 0.0047, PEN: 5.3, ARS: 0.02, SEK: 1.85, NOK: 1.8, DKK: 2.9, PLN: 5, ZAR: 1.05, ILS: 5.3, TRY: 0.55 };
  var FX_CK = 'portify-fx-cross';
  function fxCacheRead() { try { return JSON.parse(W.localStorage.getItem(FX_CK)) || {}; } catch (e) { return {}; } }
  function fxCacheSave(cross) {
    try { var o = fxCacheRead(); Object.keys(cross).forEach(function (c) { var a = cross[c]; if (a && !a.missing && a[LAST] > 0) o[c] = { v: a[LAST], at: grid[LAST] }; }); W.localStorage.setItem(FX_CK, JSON.stringify(o)); } catch (e) { }
  }
  function fxFallback(c, warnings) {
    var k = fxCacheRead()[c], v = k && k.v > 0 ? k.v : FX_REF[c]; if (!(v > 0)) return null;
    var a = new Float64Array(TOT); a.fill(v); a.missing = true;
    if (warnings) warnings.push('Sin tipo de cambio de ' + c + ': se usó ' + (k && k.v > 0 ? 'el último que se trajo (' + k.at + ')' : 'una referencia aproximada') + ', sin historia.');
    return a;
  }
  function crossOf(c) { var cr = MX.cross[c]; if (!cr) { cr = fxFallback(c, null); if (cr) MX.cross[c] = cr; } return cr; }
  function mxnPer(c, i) { c = up(c) || 'MXN'; if (c === 'MXN') return 1; if (c === 'USD') return MX.fx[i]; var cr = crossOf(c); return cr ? cr[i] : NaN; }
  function mxnAt(c, idx, iso) {
    if (idx >= 0) return mxnPer(c, idx); c = up(c) || 'MXN'; if (c === 'MXN') return 1;
    if (c === 'USD') { var w = lookupW(MX.fxW, iso); return w > 0 ? w : MX.fx[0]; }
    var cr = crossOf(c); return cr ? cr[0] : NaN;
  }
  function fxMissing(c) { c = up(c); if (!c || c === 'MXN' || c === 'USD') return false; var a = MX.cross[c]; return !a || !!a.missing; }
  function foreignOf(B) { return B === 'USD' ? 'MXN' : 'USD'; }
  function rebase(L, B) { return withAttr(rebase0(L, B)); }
  function rebase0(L, B) {
    B = up(B) || 'MXN'; if (B === 'MXN' || !L) return L;
    var Rb = new Float64Array(TOT), i, FOR = foreignOf(B); for (i = 0; i < TOT; i++) Rb[i] = mxnPer(B, i);
    function k(e) { return e.idx >= 0 ? Rb[e.idx] : mxnAt(B, -1, e.date); }
    var ev = L.events.map(function (e) { var o = {}, q, r = k(e); for (q in e) o[q] = e[q]; o.mxn = r2(e.mxn / r); if (e.fee != null) o.fee = r2(e.fee / r); if (e.fx != null) o.fx = e.fx / r; return o; });
    var V = new Float64Array(TOT), F = new Float64Array(TOT), cashAt = new Float64Array(TOT), Dc = new Float64Array(TOT), Wc = new Float64Array(TOT), usd = new Float64Array(TOT);
    var dA = new Float64Array(TOT), wA = new Float64Array(TOT), d0 = 0, w0 = 0, acc = {};
    for (i = 0; i < TOT; i++) { V[i] = L.V[i] / Rb[i]; F[i] = L.F[i] / Rb[i]; cashAt[i] = L.cashAt[i] / Rb[i]; }
    if (L.F.dep) { F.dep = new Float64Array(TOT); for (i = 0; i < TOT; i++) F.dep[i] = L.F.dep[i] / Rb[i]; }
    ev.forEach(function (e) {
      if (e.t === 'dep') { if (e.idx < 0) d0 += e.mxn; else dA[e.idx] += e.mxn; }
      else if (e.t === 'wd') { if (e.idx < 0) w0 += e.mxn; else wA[e.idx] += e.mxn; }
      else if (e.tk && (e.t === 'buy' || e.t === 'sell')) {
        var o = acc[e.tk] || (acc[e.tk] = { q: 0, c: 0 });
        if (e.t === 'buy') { o.q += e.qty; o.c += e.mxn; } else { var f = o.q > 0 ? Math.min(1, e.qty / o.q) : 0; o.c -= o.c * f; o.q -= e.qty; }
      }
    });
    for (i = 0; i < TOT; i++) { d0 += dA[i]; w0 += wA[i]; Dc[i] = d0; Wc[i] = w0; }
    var rows = L.rows.map(function (r) {
      var o = {}, q; for (q in r) o[q] = r[q];
      o.fx1 = mxnPer(r.ccy, LAST) / Rb[LAST]; o.fx0 = mxnPer(r.ccy, LAST - 1) / Rb[LAST - 1]; o.isU = r.ccy !== B;
      o.mv = r.local * o.fx1; o.cost = r2((acc[r.ticker] || { c: 0 }).c); return o;
    });
    /* exposición a la moneda "de fuera" (en sus unidades): posiciones en esa moneda + efectivo si el portafolio está en ella */
    (L.held || []).forEach(function (h) {
      if (h.ccy !== FOR) return;
      for (var t = 0; t < TOT; t++) { var q = 0; for (var l = 0; l < h.lots.length; l++) if (h.lots[l].idx <= t) q += h.lots[l].q; if (q > 1e-12) usd[t] += q * h.path[t]; }
    });
    if (L.pfCcy === FOR) for (i = 0; i < TOT; i++) usd[i] += L.cashAt[i] / mxnPer(FOR, i);
    return { id: L.id, name: L.name, events: ev, rows: rows, V: V, F: F, Dc: Dc, Wc: Wc, cashAt: cashAt, usdLocal: usd, dates: L.dates,
      fxLast: mxnPer(FOR, LAST) / Rb[LAST], fxPrev: mxnPer(FOR, LAST - 1) / Rb[LAST - 1], benchmark: L.benchmark, held: L.held,
      cashPf: L.cashPf, pfCcy: L.pfCcy, warnings: L.warnings, base: B };
  }

  /* ============================== de dónde viene la ganancia: precio · tipo de cambio · dividendos ==============================
     Una ganancia en pesos de una acción en dólares mezcla dos cosas: lo que subió la acción y lo que se movió el dólar. Por emisora se
     repiten las transacciones con costo promedio en DOS monedas (la del activo y la base de la vista): de lo que sigue abierto queda su
     costo local (cl) y su costo en la base (cb), y de ahí el tipo de cambio promedio de compra f̄ = cb ÷ cl.
       precio     = (ganancia en la moneda del activo) × f̄     lo que ves en tu bróker, llevado a la base al TC al que compraste
       cambio     = (ganancia total en la base) − precio        en lo abierto, cantidad × precio × (TC de hoy − f̄); en lo vendido, igual con el TC de la venta
       dividendos = lo cobrado, que ya entra a la caja en la moneda del portafolio
     El efectivo en una moneda distinta de la base (portafolio en USD visto en pesos) también se revalúa: va a "cambio".
     s = −1: desde que se compró, al costo; s ≥ 0: lo que se tenía el día s vale lo que valía ese día (como si se comprara entonces).
     Suma: precio + cambio + dividendos = (V − aportado + retirado) al final − lo mismo al inicio. Los centavos de redondeo de los
     movimientos (mxn va redondeado a 2 decimales) quedan en `resid` y se suman a "precio" para que la barra cierre exacto. */
  function attribute(L, s, e) {
    if (!L || !L.events || !L.held || !L.V) return null;
    s = s == null ? -1 : s; e = e == null ? LAST : e;
    var B = L.base || 'MXN', st = {}, heldBy = {}, cashFx = 0, fees = 0;
    function rt(c, i, iso) { return mxnAt(c, i, iso) / mxnAt(B, i, iso); } /* unidades de la base por unidad de c; x ÷ x es exactamente 1 */
    function mk(tk, c) { return st[tk] || (st[tk] = { tk: tk, ccy: c, q: 0, cl: 0, cb: 0, rp: 0, rf: 0, dv: 0, up: 0, uf: 0, mv: 0, open: false }); }
    /* moneda de la atribución: la real del activo. EUR, GBP, CAD, BRL… viven en pesos en el libro (su trayectoria = precio local ×
       tipo de cambio cruzado); aquí se vuelven a su moneda para que su efecto cambiario no quede escondido dentro de "precio" */
    function xo(h) { return h.lc && h.lc !== h.ccy && h.lc !== 'MXN' && h.ccy === 'MXN' ? h.lc : null; }
    function curH(h) { return xo(h) || h.ccy; }
    function pxL(h, t) { var x = xo(h); return x ? h.path[t] / mxnPer(x, t) : h.path[t]; } /* precio en la moneda del activo */
    L.held.forEach(function (h) { heldBy[h.ticker] = h; });
    if (s >= 0) L.held.forEach(function (h) {
      var q = 0; for (var l = 0; l < h.lots.length; l++) if (h.lots[l].idx <= s) q += h.lots[l].q;
      if (q > 1e-12) { var c = curH(h), o = mk(h.ticker, c); o.q = q; o.cl = q * pxL(h, s); o.cb = o.cl * rt(c, s); }
    });
    var fxc = 0;
    if (e > s) L.events.forEach(function (ev) {
      if (!(ev.idx <= e && (s < 0 || ev.idx > s))) return;
      /* conversión del efectivo al cambiar la moneda del portafolio: es "cambio". Con la caja en otra moneda ya queda dentro de
         cashFx (no se descuenta como flujo); con la caja en la base se suma aparte */
      if (ev.t === 'fxc') { if (!(L.pfCcy && L.pfCcy !== B)) fxc += ev.mxn; return; }
      if (L.pfCcy && L.pfCcy !== B && ev.cpf) cashFx -= ev.cpf * rt(L.pfCcy, ev.idx, ev.date); /* caja: lo que entró o salió al TC del día */
      if (!ev.tk) return;
      var hx = heldBy[ev.tk], ex = hx ? xo(hx) : null, loc;
      /* importe en la moneda del activo. ev.fx (base por unidad local, ya rebasado) es exactamente 1 si no hay tipo de cambio propio;
         con el del bróker (fxRate) trae su diferencia contra el de mercado, que así va a "cambio" y no se cuela en "precio".
         Moneda exótica: ev.lfx = pesos por unidad local en esa fecha (incluye el tipo de cambio propio, si hubo) */
      if (ex && ev.lfx > 0) loc = ev.mxn * mxnAt(B, ev.idx, ev.date) / ev.lfx;
      else loc = ev.fx > 0 ? ev.mxn / ev.fx : ev.mxn;
      var o = mk(ev.tk, ex || ev.ccy);
      if (ev.t === 'buy') { o.q += ev.qty; o.cl += loc; o.cb += ev.mxn; fees += ev.fee || 0; }
      else if (ev.t === 'sell') {
        var qs = Math.min(ev.qty, o.q), f = o.q > 0 ? qs / o.q : 0, cl = o.cl * f, cb = o.cb * f;
        if (!ev.adj) { /* un ajuste (cantidad registrada a mano) sale a su costo: no es ganancia ni pérdida */
          var tot = ev.mxn - cb, pg = cl > 0 ? (loc - cl) * (cb / cl) : tot; o.rp += pg; o.rf += tot - pg; fees += ev.fee || 0;
        }
        o.q -= qs; o.cl -= cl; o.cb -= cb;
      } else if (ev.t === 'div') o.dv += ev.mxn;
    });
    var price = 0, fx = 0, div = 0, byTk = {};
    Object.keys(st).forEach(function (tk) {
      var o = st[tk], h = heldBy[tk];
      if (o.q > 1e-9 && h) {
        var lp = pxL(h, e), mv = o.q * lp * rt(o.ccy, e), tot = mv - o.cb, pg = o.cl > 0 ? (o.q * lp - o.cl) * (o.cb / o.cl) : tot;
        o.mv = mv; o.up = pg; o.uf = tot - pg; o.open = true;
      }
      o.price = o.rp + o.up; o.fx = o.rf + o.uf; o.total = o.price + o.fx + o.dv; o.cost = o.cb;
      price += o.price; fx += o.fx; div += o.dv; byTk[tk] = o;
    });
    if (L.pfCcy && L.pfCcy !== B) cashFx += (L.cashAt[e] - (s >= 0 ? L.cashAt[s] : 0)); else cashFx = fxc;
    fx += cashFx;
    function G(t) { return L.V[t] - (L.Dc[t] - L.Wc[t]); } /* ganancia acumulada al día t */
    var total = e > s ? G(e) - (s >= 0 ? G(s) : 0) : 0, resid = total - (price + fx + div);
    return { s: s, e: e, base: B, price: price + resid, fx: fx, div: div, total: total, resid: resid, cashFx: cashFx, fees: fees, byTk: byTk };
  }
  /* cada libro en una base lleva su atribución desde el inicio y, en cada renglón abierto, la parte de precio (up) y de cambio (uf) */
  function withAttr(L) {
    if (!L || L.attr || !L.events) return L;
    try {
      var a = attribute(L, -1, LAST); if (!a) return L; L.attr = a;
      L.rows.forEach(function (r) { var o = a.byTk[r.ticker]; r.up = o ? o.up : 0; r.uf = o ? o.uf : 0; r.rp = o ? o.rp : 0; r.rf = o ? o.rf : 0; r.dv = o ? o.dv : 0; });
    } catch (x) { if (W.console) console.error(x); }
    return L;
  }

  /* ============================== piezas compartidas por la carga y la escritura ============================== */
  var CTX = null, RAW = null, VER = 0, ME = { plan: 'Explorer', admin: false, demo: false };
  var ALIAS = { 'Free': 'Explorer', 'Institutional Desk': 'Wealth Desk' }, POS_MAX = { 'Explorer': 10, 'Investor': 50 };
  function normPlan(p) { p = String(p || '').trim(); p = ALIAS[p] || p; return PLAN_MAX[p] != null ? p : 'Explorer'; }
  function limits() { var p = normPlan(ME.plan); return { plan: p, max: ME.admin ? 99 : PLAN_MAX[p], maxPos: ME.admin ? Infinity : (POS_MAX[p] || Infinity), admin: ME.admin }; }
  /* trayectoria de una emisora en su moneda (o en pesos si es otra moneda); misma regla de moneda que getPosCurrency */
  function makePath(tk, h, lq, curHint, pfCur, fallback, warnings) {
    var cc = ccyOf(tk, curHint || (h && h.m && h.m.cur), pfCur), fxS = CTX.fx;
    var s = seriesFor(h, lq, fallback), a = s.a, disp = cc === 'USD' || cc === 'MXN' ? cc : 'MXN';
    if (disp !== cc) { var cr = CTX.cross[cc] || (CTX.cross[cc] = fxFallback(cc, warnings)); for (var i = 0; i < TOT; i++) a[i] *= cr ? cr[i] : NaN; } /* sin TC del dólar como respaldo */
    if (s.stale && warnings) warnings.push(tk + ': sin precio de mercado; se muestra a su costo.');
    var meta = h && h.m;
    return { path: a, ccy: disp, origCcy: cc, name: sanitize((meta && meta.name) || tk, 80), cls: clsOf(tk, meta, cc), price: a[LAST], d1: a[LAST - 1] > 0 ? (a[LAST] / a[LAST - 1] - 1) * 100 : 0, stale: s.stale };
  }
  function specOf(P, k, warnings) {
    var L = buildLedger(P, CTX); if (warnings) L.warnings.forEach(function (w) { warnings.push(L.name + ': ' + w); });
    return { id: String(P.id), name: L.name, desc: sanitize(P.description, 500), color: (k % 6) + 1, currency: L.pfCcy, created: localDate(P.createdAt) || grid[0], benchmark: L.benchmark, ledger0: L };
  }

  /* ============================== armado ============================== */
  async function load() {
    status('Verificando tu sesión…');
    var user = await waitUser();
    if (!user) { location.href = 'login.html'; return; }
    if (!(await gate2fa(user))) { location.href = 'login.html'; return; }
    /* datos locales de la cuenta anterior (informes, metas, watchlist, dibujos, widgets) fuera ANTES de que los módulos lean sus claves */
    try { if (A().isolateLocalData) A().isolateLocalData(user.uid); } catch (e) { }
    try { A().startSessionTimeout(); } catch (e) { }

    status('Leyendo tus portafolios…');
    var boot0;
    try { boot0 = await authGet('/account/bootstrap'); }
    catch (e) {
      if (e.status === 403 && /2fa/.test(e.detail || '')) {
        try { sessionStorage.removeItem('totp_verified'); localStorage.removeItem('bp-2fa-token'); localStorage.removeItem('bp-2fa-owner'); sessionStorage.removeItem('bp-2fa-token'); } catch (x) { }
        location.href = 'login.html'; return;
      }
      if (e.status === 403 && e.detail === 'beta_closed') { try { await A().firebaseAuth.signOut(); sessionStorage.clear(); } catch (x) { } location.href = 'login.html?beta=closed'; return; }
      if (e.status === 401) { location.href = 'login.html'; return; }
      fail('No pudimos leer tus portafolios. Tus datos están a salvo; revisa tu conexión e inténtalo de nuevo.'); throw e;
    }
    var pfs = (Array.isArray(boot0.portfolios) ? boot0.portfolios : []).filter(function (p) { return p && p.id && p.id !== '__ALL__'; });
    /* los avisos por correo se leen del servidor (Ajustes los pinta desde esta caché local) */
    try {
      if (boot0.user && typeof boot0.user.commsOptIn === 'boolean') {
        var ekx = 'bp-extra-' + user.uid, ox = JSON.parse(localStorage.getItem(ekx) || '{}');
        if (ox.commsOptIn !== boot0.user.commsOptIn) { ox.commsOptIn = boot0.user.commsOptIn; localStorage.setItem(ekx, JSON.stringify(ox)); }
      }
    } catch (e) { }

    /* emisoras con exposición en el último año: las de hoy y las que se movieron en la ventana */
    var since = isoAdd(todayLocal(), -380), tks = {}, ccys = {};
    pfs.forEach(function (P) {
      (P.positions || []).forEach(function (x) { if (x && x.ticker && num(x.quantity) > 0) tks[up(x.ticker)] = 1; });
      (P.transactions || []).forEach(function (t) { if (t && t.ticker && /^(COMPRA|VENTA|DIVIDENDO)$/.test(t.type) && (localDate(t.date) || '') >= since) tks[up(t.ticker)] = 1; });
      var pc = up(P.currency) || 'USD'; if (pc !== 'USD' && pc !== 'MXN') ccys[pc] = 1;
    });
    delete tks.CASH; delete tks[''];
    var tickers = Object.keys(tks);
    tickers.forEach(function (tk) { var c = ccyOf(tk, null, null); if (c !== 'USD' && c !== 'MXN') ccys[c] = 1; });
    /* tasa libre de riesgo (con su historia del año) e inflación de cada moneda, en paralelo con los precios; si tardan o fallan,
       CampoTracker.rates usa una referencia rotulada como tal */
    var rates = {};
    function putRate(c, o) { var r = rates[c] = rates[c] || { ccy: c }; Object.keys(o).forEach(function (k) { r[k] = o[k]; }); try { W.dispatchEvent(new CustomEvent('campo:rates', { detail: { ccy: c } })); } catch (e) { } }
    /* cada dato se guarda al llegar (FRED puede tardar 10 s o más): lo que llegue después del arranque se usa en cuanto llega */
    var ratesP = Promise.all(['MXN', 'USD'].concat(Object.keys(ccys)).reduce(function (acc, c) {
      acc.push(getJSON(API + '/risk-free-rate?currency=' + c + '&history=1', 1).then(function (r) {
        if (r && fin(r.rate)) putRate(c, { rf: r.rate / 100, rfName: r.label, rfSrc: r.source, rfDate: r.date, hist: Array.isArray(r.history) ? r.history.filter(function (p) { return p && fin(p[1]); }) : null });
      }));
      acc.push(getJSON(API + '/inflation?currency=' + c, 1).then(function (f) {
        if (f && fin(f.rate)) putRate(c, { infl: f.rate / 100, inflName: f.label, inflSrc: f.source });
      }));
      /* índice de precios (UDIS o IPC de EE. UU.) para ver las cifras en poder adquisitivo real */
      if (c === 'MXN' || c === 'USD') acc.push(getJSON(API + '/price-index?currency=' + c, 1).then(function (p) {
        if (p && Array.isArray(p.points) && p.points.length > 12) putRate(c, { pi: { label: p.label, freq: p.freq, source: p.source, points: p.points.filter(function (x) { return x && fin(x[1]) && x[1] > 0; }) } });
      }));
      return acc;
    }, []));

    status('Trayendo precios de hoy…');
    var mk = MKT.concat(EXTRA), crossSyms = Object.keys(ccys).map(function (c) { return c + 'MXN=X'; });
    var live = await livePrices(tickers.concat(mk.map(function (m) { return m.y; }), crossSyms));

    status('Trayendo la historia de un año…');
    var sp = await history('^GSPC', '1y', '1d'), mx = await history('^MXX', '1y', '1d');
    grid = makeGrid(sp, mx);
    var need = grid[LAST - 1], done = 0, total = mk.length + tickers.length + crossSyms.length + 1;
    function tick() { done++; status('Trayendo la historia de un año… ' + Math.min(99, Math.round(done / total * 100)) + ' %'); }
    var H = {}; H['^GSPC'] = sp; H['^MXX'] = mx;
    var jobs = mk.map(function (m) { return m.y; }).filter(function (y) { return !H[y]; }).concat(crossSyms, tickers);
    await pool(jobs, 4, async function (sym) { H[sym] = await history(sym, '1y', '1d', need); tick(); });
    var fxW = await history('MXN=X', '10y', '1wk'); tick();

    /* tipo de cambio de cada sesión; hoy, el de ahora */
    var fxS = seriesFor(H['MXN=X'], live['MXN=X'], 18).a, ctx = { fx: fxS, fxW: fxW, cross: {}, paths: {} };
    var warnings = [];
    Object.keys(ccys).forEach(function (c) { var s = c + 'MXN=X'; if (H[s] || live[s]) ctx.cross[c] = seriesFor(H[s], live[s], null).a; else { var fb = fxFallback(c, warnings); if (fb) ctx.cross[c] = fb; } });
    MX = { fx: fxS, fxW: fxW, cross: ctx.cross }; CTX = ctx; fxCacheSave(ctx.cross);

    /* trayectoria de cada emisora en su moneda (o en pesos si es otra moneda) */
    tickers.forEach(function (tk) {
      var fallback = null, posCur = null, txCur = null, pfCur = null;
      pfs.forEach(function (P) {
        (P.positions || []).forEach(function (x) { if (up(x.ticker) === tk) { if (num(x.avgPrice) > 0) fallback = num(x.avgPrice); posCur = posCur || x.currency; pfCur = pfCur || P.currency; } });
        (P.transactions || []).forEach(function (t) { if (t && up(t.ticker) === tk) { txCur = txCur || t.currency; pfCur = pfCur || P.currency; } });
      });
      ctx.paths[tk] = makePath(tk, H[tk], live[tk], posCur || txCur, pfCur, fallback, warnings);
    });

    /* libros reales */
    var plan = (boot0.user && boot0.user.plan) || 'Explorer';
    ME = { plan: plan, admin: String((boot0.user && boot0.user.role) || '').toLowerCase() === 'admin', demo: isDemoUser(user, boot0) };
    verifyBanner(user);
    RAW = JSON.parse(JSON.stringify(pfs)); VER = boot0.portfolioVersion || 0;
    var specs = pfs.map(function (P, k) { return specOf(P, k, warnings); });
    /* moneda del consolidado (Inicio, lista y "Todos"): la del portafolio que más pesa; el usuario puede cambiarla */
    var byCcy = {}; specs.forEach(function (s) { byCcy[s.currency] = (byCcy[s.currency] || 0) + Math.max(0, s.ledger0.V[LAST]); });
    var defaultCcy = Object.keys(byCcy).sort(function (a, b) { return byCcy[b] - byCcy[a]; })[0] || 'MXN';
    var currencies = ['MXN', 'USD']; Object.keys(byCcy).forEach(function (c) { if (currencies.indexOf(c) < 0 && (c === 'MXN' || c === 'USD' || ctx.cross[c])) currencies.push(c); });

    /* Inicio: todos los portafolios juntos */
    var agg = { V: new Float64Array(TOT), F: new Float64Array(TOT), dep: new Float64Array(TOT) }, byTk = {}, rows = [];
    specs.forEach(function (s) {
      for (var i = 0; i < TOT; i++) { agg.V[i] += s.ledger0.V[i]; agg.F[i] += s.ledger0.F[i]; agg.dep[i] += s.ledger0.F.dep[i]; }
      s.ledger0.rows.forEach(function (r) {
        var m = byTk[r.ticker]; if (!m) { m = byTk[r.ticker] = { ticker: r.ticker, name: r.name, cls: r.cls, ccy: r.ccy, qty: 0, avg: r.avg, price: r.price, d1: r.d1, value: 0, cost: 0 }; rows.push(m); }
        m.qty += r.qty; m.value += r.mv; m.cost += r.cost;
      });
    });
    var totV = agg.V[LAST];
    rows.forEach(function (m) { m.pnl = m.value - m.cost; m.pnlPct = m.cost ? (m.value / m.cost - 1) * 100 : 0; m.weight = totV ? m.value / totV * 100 : 0; });
    rows.sort(function (a, b) { return b.value - a.value; });
    var port = new Array(TOT), g = 100; port[0] = 100;
    /* aportaciones al abrir el día, retiros al cerrarlo (misma regla que CampoPfResumen.calc.dayR) */
    for (var t = 1; t < TOT; t++) { var den = agg.V[t - 1] + agg.dep[t]; if (den > 0) g *= 1 + (agg.V[t] - agg.V[t - 1] - agg.F[t]) / den; port[t] = g; }
    var kk = totV / port[LAST] || 0; for (t = 0; t < TOT; t++) port[t] *= kk;

    var markets = mk.map(function (m) {
      var s = seriesFor(H[m.y], live[m.y], null), h = Array.prototype.slice.call(s.a);
      var last = h[LAST], prev = h[LAST - 1], o = { sym: m.sym, y: m.y, last: last, chg: m.unit === '%' ? last - prev : (prev ? (last / prev - 1) * 100 : 0), hist: h, stale: s.stale };
      if (m.unit) o.unit = m.unit; o.spark = h.slice(-40).map(function (v) { return v / h[TOT - 40] * 100; });
      return o;
    });
    var spx = markets.filter(function (m) { return m.sym === 'S&P 500'; })[0].hist, k0 = spx[0] * fxS[0];
    var bench = spx.map(function (v, i) { return (port[0] || 100) * v * fxS[i] / k0; });

    var now = new Date(), asOf = pad(now.getDate()) + '-' + MES[now.getMonth()] + '-' + now.getFullYear() + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    var u = boot0.user || {}, fu = A().firebaseAuth.currentUser || {};
    var fs = (fu.uid && A().buildSession && A().buildSession(fu)) || {}; /* nombre guardado al registrarse y, con Google, la foto de perfil */
    W.PORTIFY_DEMO = {
      brand: 'Portify', real: true, asOf: asOf, base: 'MXN', usdmxn: fxS[LAST],
      total: totV, cost: 0, invested: 0, pnl: 0, pnlPct: 0, dayChange: 0, dayChangePct: 0,
      positions: rows,
      series: { dates: grid.slice(), portfolio: port, benchmark: bench, benchmarkName: 'S&P 500 (en MXN)' },
      markets: markets, news: [], insight: { label: '', headline: '', body: '' }, events: { earnings: [], econ: [] },
      montecarlo: null,
      plans: [
        { name: 'Explorer', usd: 0, usdYear: 0, mxn: 'No pide tarjeta', portfolios: '1', positions: '10', ai: 5, cta: 'Empezar gratis' },
        { name: 'Investor', usd: 19, usdYear: 15, mxn: '≈ $349 MXN', portfolios: '3', positions: '50', ai: 25, cta: 'Elegir Investor' },
        { name: 'Advisor Pro', usd: 59, usdYear: 47, mxn: '≈ $1,090 MXN', portfolios: 'Ilimitados', positions: 'Ilimitadas', ai: 60, cta: 'Elegir Advisor Pro' },
        { name: 'Wealth Desk', usd: 129, usdYear: 103, mxn: '≈ $2,390 MXN', portfolios: 'Ilimitados', positions: 'Ilimitadas', ai: 120, cta: 'Elegir Wealth Desk' }
      ],
      user: { email: u.email || fu.email || '', name: u.displayName || fu.displayName || (fs.fullName && fs.fullName !== 'Usuario' ? fs.fullName : ''), photo: fs.photoURL || '', plan: plan, role: u.role || '', billing: u.billing || {} },
      fmt: {
        /* símbolo de la moneda en la que ves las cifras (la base de la vista: CampoTracker.base); "mxn" se queda por compatibilidad */
        sym: function (c) { c = c || (W.CampoTracker && W.CampoTracker.base) || 'MXN'; return { MXN: '$', USD: 'US$', EUR: '€', GBP: '£', CAD: 'C$', BRL: 'R$' }[c] || (c + ' '); },
        ccy: function () { return (W.CampoTracker && W.CampoTracker.base) || 'MXN'; },
        mxn: function (v, dec) { var d = dec == null ? 0 : dec; return (v < 0 ? '-' : '') + W.PORTIFY_DEMO.fmt.sym() + new Intl.NumberFormat('es-MX', { minimumFractionDigits: d, maximumFractionDigits: d }).format(Math.abs(v)); },
        num: function (v, dec) { return new Intl.NumberFormat('es-MX', { maximumFractionDigits: dec == null ? 2 : dec, minimumFractionDigits: dec == null ? 2 : dec }).format(v); },
        pct: function (v, dec) { var s = v > 0 ? '+' : v < 0 ? '−' : ''; return s + new Intl.NumberFormat('es-MX', { maximumFractionDigits: dec == null ? 2 : dec, minimumFractionDigits: dec == null ? 2 : dec }).format(Math.abs(v)) + ' %'; }
      }
    };
    var catalog = tickers.map(function (tk) { var e = ctx.paths[tk]; return { ticker: tk, name: e.name, cls: e.cls, currency: e.ccy, price: e.price, d1: e.d1 }; });
    await Promise.race([ratesP, sleep(1500)]); /* casi siempre ya llegaron; si no, no se detiene el arranque */
    /* la cuenta demo es de solo lectura en el servidor: la app lo sabe de antemano (sin ofrecer altas que acaban en 403) y lo dice */
    W.CAMPO_REAL = {
      readonly: ME.demo, readonlyMsg: ME.demo ? DEMO_RO : READONLY, demo: ME.demo, plan: normPlan(plan), limit: limits(), write: WRITE,
      /* petición autenticada al API con el segundo factor (la usa Ajustes → Plan y facturación para Checkout y el portal de Stripe) */
      send: authSend,
      portfolios: specs, paths: ctx.paths, catalog: catalog, grid: grid, fx: fxS, warnings: warnings, version: boot0.portfolioVersion || 0,
      mxnPer: mxnPer, mxnAt: mxnAt, fxMissing: fxMissing, rebase: rebase, attribute: attribute, foreignOf: foreignOf, defaultCcy: defaultCcy, currencies: currencies, rates: rates,
      replay: replay, historyMonthly: historyMonthly, api: function (path) { return getJSON(API + path, 2); }, emailBlocked: function () { return UNVERIFIED; },
      /* motor cuantitativo (Capa 2): régimen global y GARCH/volatilidades de 5 años por emisora; null si falla */
      quant: { regime: function () { return authGet('/quant/regime').catch(function () { return null; }); },
        inputs: function (tickers) { return authSend('/quant/portfolio-inputs', 'POST', { tickers: tickers }).then(function (r) { return r.status === 200 ? r.json : null; }); },
        volForecast: function (b) { return authSend('/quant/vol-forecast', 'POST', b).then(function (r) { return r.status === 200 ? r.json : null; }); },
        blViews: function (b) { return authSend('/quant/bl-views', 'POST', b); } },
      extraMarkets: EXTRA.map(function (m) { var s = seriesFor(H[m.y], live[m.y], null), h = Array.prototype.slice.call(s.a); return { sym: m.sym, last: h[LAST], hist: s.stale ? null : h, chg: h[LAST - 1] ? (h[LAST] / h[LAST - 1] - 1) * 100 : 0, spark: h.slice(-40).map(function (v) { return v / h[TOT - 40] * 100; }), stale: s.stale }; })
    };
    if (warnings.length && W.console) console.info('[Portify] avisos del adaptador:', warnings);
    doc.documentElement.classList.add('campo-real');
    if (ME.demo) demoBar();
    return true;
  }

  /* ============================== escritura ==============================
     Cada cambio: copia de los portafolios tal como están en el servidor (RAW) → la intención del usuario se aplica a la
     copia con el MISMO formato que main.js (posiciones, transacciones, cashBalance, cashApplied) → PUT con baseVersion.
     Si otra pestaña guardó antes (409), se vuelve a leer y la MISMA intención se aplica sobre lo fresco una sola vez;
     nunca se sobreescribe a ciegas. Al guardar, los libros y todas las vistas se rearman sin recargar la página. */
  var SAVING = false;
  var BENCH_OUT = { 'S&P 500': '^GSPC', 'NASDAQ 100': '^IXIC', 'Nasdaq 100': '^IXIC', 'S&P/BMV IPC': '^MXX', 'MSCI World': 'URTH' };
  function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function money(v, c) { try { return new Intl.NumberFormat('es-MX', { style: 'currency', currency: c || 'MXN', maximumFractionDigits: 2 }).format(v); } catch (e) { return (c || '') + ' ' + v.toFixed(2); } }
  function clean(arr) { /* mismas reglas que sanitizePortfoliosInPlace (main.js) y sanitize_portfolios (persistence.py) */
    function c(s, n) { return typeof s === 'string' ? s.replace(/[<>]/g, '').slice(0, n) : s; }
    arr.forEach(function (P) {
      if (!P || typeof P !== 'object') return;
      if (P.name != null) P.name = c(P.name, 120); if (P.description != null) P.description = c(P.description, 500); if (P.household != null) P.household = c(P.household, 80);
      (P.positions || []).forEach(function (x) { if (x.ticker != null) x.ticker = c(x.ticker, 40); if (x.note != null) x.note = c(x.note, 2000); });
      (P.transactions || []).forEach(function (t) { if (t.ticker != null) t.ticker = c(t.ticker, 40); if (t.type != null) t.type = c(t.type, 20); });
    });
    return arr;
  }
  async function authSend(path, method, body) {
    var u = A().firebaseAuth.currentUser; if (!u) return { status: 401, json: {} };
    var tok = await u.getIdToken(), h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, t2 = null;
    try { t2 = localStorage.getItem('bp-2fa-token'); } catch (e) { } if (t2) h['X-2FA-Token'] = t2;
    try {
      var r = await fetch(API + path, { method: method, headers: h, body: JSON.stringify(body), cache: 'no-store' });
      var j = await r.json().catch(function () { return {}; }); return { status: r.status, json: j || {} };
    } catch (e) { return { status: 0, json: { detail: 'network' } }; }
  }
  /* correo sin verificar (alta con correo y contraseña): el servidor responde 403 email_verification_required en búsqueda, fundamentales y
     escrituras. Antes se veía como "No encontramos «AAPL»" o "No tienes permiso"; ahora hay un aviso fijo con reenvío y comprobación. */
  function verifyBanner(user) {
    try {
      if (!user || user.emailVerified || ME.demo || doc.getElementById('campoVerify')) return;
      if ((user.providerData || []).some(function (p) { return p.providerId === 'google.com'; })) return;
      var host = doc.querySelector('.app-main'); if (!host) return;
      var b = doc.createElement('div'); b.id = 'campoVerify'; b.className = 'campo-verify'; b.setAttribute('role', 'status');
      b.innerHTML = '<span class="cv-t">Falta verificar tu correo <b></b>. Hasta entonces no podrás buscar en Mercados ni guardar cambios.</span><span class="cv-a"><button type="button" class="btn btn-secondary btn-sm" data-vr="resend">Reenviar enlace</button><button type="button" class="btn btn-ghost btn-sm" data-vr="done">Ya lo verifiqué</button></span><span class="cv-m" aria-live="polite"></span>';
      b.querySelector('b').textContent = user.email || '';
      host.insertBefore(b, host.firstChild);
      var msg = b.querySelector('.cv-m');
      b.addEventListener('click', async function (e) {
        var t = e.target.closest('[data-vr]'); if (!t) return; t.disabled = true;
        try {
          if (t.dataset.vr === 'resend') { var r = await A().resendEmailVerification(); msg.textContent = r.ok ? 'Enlace enviado. Si no llega en cinco minutos, revisa el correo no deseado.' : (r.error || 'No se pudo reenviar.'); }
          else { await user.reload(); if (user.emailVerified) { await user.getIdToken(true); b.remove(); location.reload(); return; } msg.textContent = 'Todavía no vemos la confirmación. Abre el enlace del correo y vuelve a intentar.'; }
        } catch (er) { msg.textContent = 'No se pudo comprobar. Inténtalo de nuevo.'; }
        t.disabled = false;
      });
    } catch (e) { }
  }
  function errMsg(r) {
    var d = r.json && r.json.detail;
    if (r.status === 0) return 'Sin conexión: no se guardó nada. Inténtalo de nuevo.';
    if (r.status === 403 && d === 'email_verification_required') return 'Verifica tu correo para poder guardar cambios.';
    if (r.status === 403 && /plan/i.test(String(d))) return String(d);
    if (r.status === 403) return ME.demo ? 'La cuenta demo es de solo lectura.' : 'No tienes permiso para guardar este cambio.';
    if (r.status === 413) return 'Tus datos superan el tamaño permitido.';
    if (r.status === 429) return 'Demasiados cambios seguidos. Espera unos segundos e inténtalo de nuevo.';
    return 'No se pudo guardar (' + r.status + '). Tus datos no cambiaron.';
  }
  async function commit(intent) {
    if (SAVING) return { error: 'Espera: se está guardando el cambio anterior.' };
    SAVING = true;
    try {
      for (var attempt = 0; attempt < 2; attempt++) {
        var next = JSON.parse(JSON.stringify(RAW)), res = intent(next) || {};
        if (res.error) return res;
        clean(next);
        var r = await authSend('/account/portfolios', 'PUT', { portfolios: next, source: 'campo', baseVersion: VER });
        if (r.status === 200 && r.json.ok) {
          RAW = next; if (r.json.version != null) VER = r.json.version;
          await rebuild(); return res;
        }
        var d = String(r.json.detail || '');
        if (r.status === 403 && /2fa/.test(d)) { location.href = 'login.html'; return { error: 'Tu verificación en dos pasos expiró.' }; }
        if (r.status === 401) { location.href = 'login.html'; return { error: 'Tu sesión expiró.' }; }
        if (r.status === 409 && attempt === 0) { /* otra pestaña ganó: lo fresco del servidor y la misma intención, una vez */
          var b = await authGet('/account/bootstrap');
          RAW = (Array.isArray(b.portfolios) ? b.portfolios : []).filter(function (p) { return p && p.id && p.id !== '__ALL__'; });
          VER = b.portfolioVersion || 0; continue;
        }
        if (r.status === 409) return { error: 'Tus portafolios cambiaron en otra pestaña. Recarga la página para ver lo último.' };
        return { error: errMsg(r) };
      }
      return { error: 'No se pudo guardar.' };
    } catch (e) { return { error: 'No se pudo guardar: ' + (e && e.message || e) }; }
    finally { SAVING = false; }
  }
  async function ensure(ks, hint) { /* emisoras nuevas: historia de un año + precio de ahora */
    ks = ks.filter(function (k) { return k && !CTX.paths[k]; }); if (!ks.length) return;
    var live = await livePrices(ks), H = {};
    await pool(ks, 3, async function (s) { H[s] = await history(s, '1y', '1d', grid[LAST - 1]); });
    ks.forEach(function (k) { var h = (hint && hint[k]) || {}; CTX.paths[k] = makePath(k, H[k], live[k], h.cur, h.pf, h.avg, null); });
  }
  async function rebuild() {
    var need = {};
    RAW.forEach(function (P) {
      (P.positions || []).forEach(function (x) { var k = up(x.ticker); if (k && !CTX.paths[k]) need[k] = { cur: x.currency, pf: P.currency, avg: num(x.avgPrice) }; });
      (P.transactions || []).forEach(function (t) { var k = up(t.ticker); if (k && k !== 'CASH' && /^(COMPRA|VENTA|DIVIDENDO)$/.test(t.type) && !CTX.paths[k]) need[k] = need[k] || { cur: t.currency, pf: P.currency, avg: num(t.price) }; });
    });
    await ensure(Object.keys(need), need);
    var cc = []; RAW.forEach(function (P) { cc.push(up(P.currency)); (P.positions || []).forEach(function (x) { if (x && x.ticker) cc.push(ccyOf(up(x.ticker), x.currency, null)); }); });
    await loadCross(cc);
    var specs = RAW.map(function (P, k) { return specOf(P, k, null); }), R = W.CAMPO_REAL;
    R.portfolios = specs; R.version = VER;
    R.catalog.length = 0; Object.keys(CTX.paths).forEach(function (tk) { var e = CTX.paths[tk]; R.catalog.push({ ticker: tk, name: e.name, cls: e.cls, currency: e.ccy, price: e.price, d1: e.d1 }); });
    if (W.CampoTracker && W.CampoTracker.resetData) W.CampoTracker.resetData(specs);
  }
  function pfById(arr, id) { for (var i = 0; i < arr.length; i++) if (String(arr[i].id) === String(id)) return arr[i]; return null; }
  /* reembolso de capital: la FIBRA lo reparte sin retención de ISR (no es resultado fiscal). Se marca por emisora y vale en todos
     los portafolios: P.capitalReturn es una lista de tickers que el servidor guarda tal cual (no hace falta migrar la base) */
  function isRoc(P, tk) {
    function has(x) { return !!x && Array.isArray(x.capitalReturn) && x.capitalReturn.indexOf(tk) >= 0; }
    return has(P) || (RAW || []).some(has);
  }
  /* títulos que tenías en una fecha: la parte de la posición que ninguna transacción explica (capturada a mano, si ya la tenías
     ese día) + compras − ventas hasta esa fecha. Antes, con una sola transacción se ignoraba esa parte: 100 capturados + 10
     comprados cobraban dividendo sobre 10. */
  function qtyHeldOn(P, tk, d) {
    var b = baselineOf(P, tk), q = (!b.date || b.date <= d) ? b.q : 0;
    (P.transactions || []).forEach(function (t) { if (!t || up(t.ticker) !== tk || !txKind(t)) return; if ((localDate(t.date) || '') <= d) q += (t.type === 'COMPRA' ? 1 : -1) * (num(t.quantity) || 0); });
    return Math.max(0, q);
  }
  /* intención de un movimiento (mismo formato que main.js); devuelve { error } o { ok, ... } y muta la copia */
  function txIntent(id, u) {
    return function (arr) {
      var P = pfById(arr, id); if (!P) return { error: 'No encontramos ese portafolio.' };
      var pfCcy = up(P.currency) || 'USD', today = todayLocal(), d = u.date || today;
      if (d > today) return { error: 'La fecha no puede ser futura.' };
      var iso = d === today ? new Date().toISOString() : new Date(d + 'T12:00:00').toISOString();
      P.transactions = P.transactions || []; P.positions = P.positions || [];
      var cash = num(P.cashBalance) || 0;
      if (u.t === 'dep' || u.t === 'wd') {
        var amt = num(u.amount); if (!(amt > 0)) return { error: 'Escribe un monto mayor a cero.' };
        var availW = cashAvailAt(P, cash, iso, null);
        if (u.t === 'wd' && amt > availW + 1e-9) return { error: 'No puedes retirar más del efectivo ' + (availW < cash - 0.005 ? 'que había en esa fecha' : 'disponible') + ' (' + money(availW, pfCcy) + ').' };
        P.cashBalance = u.t === 'dep' ? cash + amt : cash - amt;
        var txc = { id: genId(), date: iso, type: u.t === 'dep' ? 'DEPOSITO' : 'RETIRO', ticker: 'CASH', quantity: 1, price: amt, commissionPercent: 0, commCost: 0, net: amt, currency: pfCcy };
        P.transactions.unshift(txc);
        return { ok: true, id: txc.id, t: u.t, amount: amt, ccy: pfCcy, cashBefore: cash, cashAfter: P.cashBalance };
      }
      var tk = up(u.tk); if (!tk) return { error: 'Elige un activo.' };
      var pos = null; P.positions.forEach(function (x) { if (up(x.ticker) === tk) pos = x; });
      var path = CTX.paths[tk], posCur = pos ? ccyOf(tk, pos.currency, pfCcy) : ccyOf(tk, (path && path.origCcy) || u.ccy, pfCcy);
      /* tipo de cambio: el de mercado de ese día o, si el usuario lo escribió (el real que cobró su bróker), ese */
      var ix = idxOn(d), cfx = customFx(u, posCur, pfCcy, d); if (cfx.error) return cfx;
      var conv = cfx.v || mxnAt(posCur, ix, d) / mxnAt(pfCcy, ix, d);
      if (u.t === 'div') {
        if (!pos) return { error: 'El dividendo debe ser de una posición que tienes.' };
        var per = num(u.px); if (!(per > 0)) return { error: 'Escribe el dividendo por acción.' };
        var qd = qtyHeldOn(P, tk, d); if (!(qd > 0)) return { error: 'El ' + d + ' no tenías ' + tk + ' según tus movimientos.' };
        var gross = per * qd, gPf = gross * conv; P.cashBalance = cash + gPf;
        var txd = { id: genId(), date: iso, type: 'DIVIDENDO', ticker: tk, quantity: qd, price: per, commissionPercent: 0, commCost: 0, net: gross, currency: posCur, cashApplied: gPf };
        if (cfx.v) txd.fxRate = cfx.v;
        P.transactions.unshift(txd);
        return { ok: true, id: txd.id, t: 'div', tk: tk, qty: qd, amount: gPf, ccy: pfCcy, posCcy: posCur, cashBefore: cash, cashAfter: P.cashBalance };
      }
      var qty = num(u.qty), px = num(u.px), comm = Math.max(0, num(u.comm) || 0), applyIva = !!u.iva && comm > 0, ivaRate = applyIva ? ivaRateOf(u) : 0;
      if (!(qty > 0)) return { error: 'Escribe una cantidad mayor a cero.' };
      if (!(px > 0)) return { error: 'Escribe un precio mayor a cero.' };
      var g2 = qty * px, commCost = g2 * comm / 100, ivaCost = commCost * ivaRate / 100, qBefore = pos ? num(pos.quantity) : 0, avgBefore = pos ? num(pos.avgPrice) : null;
      if (u.t === 'buy') {
        if (pos) { /* mismo promedio ponderado que main.js: precio, comisión e IVA por importe; la fecha de compra es la más antigua */
          var oldInv = num(pos.avgPrice) * num(pos.quantity), totQ = num(pos.quantity) + qty, oldComm = oldInv * (num(pos.commissionPercent) || 0) / 100;
          var oldIva = oldComm * (pos.applyIva ? (num(pos.ivaRate) || 0) : 0) / 100, tc = oldComm + commCost, ti = oldIva + ivaCost;
          pos.avgPrice = (oldInv + g2) / totQ; pos.quantity = totQ;
          pos.commissionPercent = (oldInv + g2) > 0 ? tc / (oldInv + g2) * 100 : comm;
          pos.applyIva = ti > 0; pos.ivaRate = tc > 0 ? ti / tc * 100 : 0;
          if (!pos.purchaseDate || d < pos.purchaseDate) pos.purchaseDate = d;
        } else {
          var lim = limits(); if (P.positions.length >= lim.maxPos) return { error: 'Tu plan ' + lim.plan + ' permite hasta ' + lim.maxPos + ' posiciones por portafolio.' };
          pos = { id: genId(), ticker: tk, avgPrice: px, quantity: qty, commissionPercent: comm, applyIva: applyIva, ivaRate: ivaRate, purchaseDate: d, currency: posCur };
          P.positions.push(pos);
        }
        var costPf = (g2 + commCost + ivaCost) * conv, used = Math.min(cashAvailAt(P, cash, iso, null), costPf); /* con fecha vieja: el efectivo que había entonces */
        P.cashBalance = cash - used;
        var tx = { id: genId(), date: iso, type: 'COMPRA', ticker: tk, quantity: qty, price: px, commissionPercent: comm, commCost: commCost, net: g2 + commCost + ivaCost, currency: posCur };
        if (ivaCost > 0) { tx.applyIva = true; tx.ivaRate = ivaRate; tx.ivaCost = ivaCost; }
        if (cfx.v) tx.fxRate = cfx.v;
        tx.cashApplied = -used; P.transactions.unshift(tx);
        return { ok: true, id: tx.id, t: 'buy', tk: tk, qty: qty, amount: costPf, ccy: pfCcy, posCcy: posCur, used: used, external: costPf - used, cashBefore: cash, cashAfter: P.cashBalance,
          qtyBefore: qBefore, qtyAfter: num(pos.quantity), avgBefore: avgBefore, avgAfter: num(pos.avgPrice) };
      }
      if (u.t === 'sell') {
        if (!pos) return { error: 'No tienes ' + tk + ' en este portafolio.' };
        if (qty > num(pos.quantity) + 1e-9) return { error: 'Solo tienes ' + num(pos.quantity) + ' de ' + tk + '.' };
        /* con fecha vieja: lo que tenías ESE día, y que ninguna venta posterior quede vendiendo de más (antes solo se veía la
           cantidad de hoy y el libro inventaba ajustes para cuadrar) */
        var heldD = qtyHeldOn(P, tk, d), base0 = baselineOf(P, tk);
        if (qty > heldD + 1e-9) return { error: 'El ' + d.split('-').reverse().join('/') + ' tenías ' + (+heldD.toFixed(8)) + ' de ' + tk + ': no puedes vender ' + qty + '.' };
        var net = g2 - commCost - ivaCost, netPf = net * conv;
        var eff = num(pos.avgPrice) * (1 + (num(pos.commissionPercent) || 0) / 100 * (1 + (pos.applyIva ? (num(pos.ivaRate) || 0) : 0) / 100)); /* costo por título con comisión e IVA */
        /* ganancia contra el costo HISTÓRICO en la moneda del portafolio (cada compra a su TC): repetir el libro hasta antes de esta
           venta. Antes se usaba el costo en la moneda del activo × el TC de HOY: comprar AAPL con el dólar a 19.50 y vender a 20.20
           mostraba pérdida de −$58 e ISR 0 cuando en pesos se ganaron $643 */
        var realized = (net - qty * eff) * conv;
        try {
          var Lh = buildLedger(JSON.parse(JSON.stringify(P)), CTX), ac = { q: 0, c: 0 };
          Lh.events.forEach(function (e) {
            if (e.tk !== tk || e.date > d) return;
            if (e.t === 'buy') { ac.q += e.qty; ac.c -= e.cpf; } else if (e.t === 'sell') { var fs = ac.q > 0 ? Math.min(1, e.qty / ac.q) : 0; ac.c -= ac.c * fs; ac.q -= e.qty; }
          });
          if (ac.q > 1e-9) realized = netPf - qty * (ac.c / ac.q);
        } catch (x) { }
        if (qty >= num(pos.quantity) - 1e-9) P.positions = P.positions.filter(function (x) { return x !== pos; });
        else pos.quantity = parseFloat((num(pos.quantity) - qty).toFixed(10));
        P.cashBalance = cash + netPf;
        var tx2 = { id: genId(), date: iso, type: 'VENTA', ticker: tk, quantity: qty, price: px, commissionPercent: comm, commCost: commCost, net: net, currency: posCur };
        if (ivaCost > 0) { tx2.applyIva = true; tx2.ivaRate = ivaRate; tx2.ivaCost = ivaCost; }
        if (cfx.v) tx2.fxRate = cfx.v;
        tx2.cashApplied = netPf; P.transactions.unshift(tx2);
        var badS = histError(P, tk, base0); if (badS) return { error: badS };
        var cls = path ? path.cls : '', taxRate = /Cripto/.test(cls) ? 0.30 : /Deuda|FIBRA/i.test(cls) ? 0 : 0.10;
        return { ok: true, id: tx2.id, t: 'sell', tk: tk, qty: qty, amount: netPf, ccy: pfCcy, posCcy: posCur, cashBefore: cash, cashAfter: P.cashBalance,
          qtyBefore: qBefore, qtyAfter: Math.max(0, qBefore - qty), realized: realized, taxRate: taxRate, tax: Math.max(0, realized) * taxRate };
      }
      return { error: 'Tipo de movimiento desconocido.' };
    };
  }
  /* ====== tipo de cambio que escribe el usuario ====== */
  function marketConv(cur, pc, d) { var ix = idxOn(d); return mxnAt(cur, ix, d) / mxnAt(pc, ix, d); }
  /* { v } con el tipo de cambio escrito (unidades del portafolio por unidad del activo), { v: 0 } si no aplica, o { error } si se aleja de lo razonable */
  function customFx(u, cur, pc, d) {
    var v = num(u && u.fx); if (!(v > 0) || cur === pc) return { v: 0 };
    var m = marketConv(cur, pc, d);
    if (m > 0 && Math.abs(v / m - 1) > 0.4) return { error: 'Ese tipo de cambio (' + v + ') se aleja mucho del de mercado (≈ ' + m.toFixed(4) + '). Revísalo.' };
    return { v: v };
  }

  /* ====== editar o eliminar un movimiento ======
     Misma aritmética que applyTxMutation de main.js (la app anterior). El libro es la bitácora y las posiciones se guardan aparte con promedio móvil
     (la venta solo baja la cantidad; el precio y la comisión promedio no cambian). Al tocar una compra o venta se reconstruye la posición de esa emisora
     repitiendo su historial sobre la parte que ninguna transacción explica (posición capturada a mano o importada); el efectivo se corrige revirtiendo el
     efecto EXACTO del movimiento viejo y aplicando el del nuevo. oldT null = alta (deshacer un borrado); newT null = baja. */
  function txKind(t) { return t.type === 'COMPRA' || t.type === 'VENTA'; }
  function txFind(P, id) { var r = null; (P.transactions || []).forEach(function (t, i) { if (t && id != null && String(t.id) === String(id)) r = { t: t, i: i }; }); return r; }
  function commOf(t) { return fin(t.commCost) ? t.commCost : (num(t.price) || 0) * (num(t.quantity) || 0) * (num(t.commissionPercent) || 0) / 100; }
  function ivaOf(t) { return fin(t.ivaCost) ? t.ivaCost : (t.applyIva ? commOf(t) * (num(t.ivaRate) || 0) / 100 : 0); }
  function netOf(t) {
    if (fin(t.net) && t.net > 0) return t.net;
    var g = (num(t.price) || 0) * (num(t.quantity) || 1);
    return t.type === 'COMPRA' ? g + commOf(t) + ivaOf(t) : t.type === 'VENTA' ? g - commOf(t) - ivaOf(t) : g;
  }
  function convFor(P, t, d) { /* unidades de la moneda del portafolio por unidad de la del movimiento */
    /* el TC guardado manda aunque la moneda coincida: al cambiar la moneda del portafolio se reescala fxRate y la del movimiento puede quedar igual */
    if (fin(t.fxRate) && t.fxRate > 0) return t.fxRate;
    var pc = up(P.currency) || 'USD', c = up(t.currency) || pc; if (c === pc) return 1;
    return marketConv(c, pc, d);
  }
  function idealCash(P, t) { var d = localDate(t.date) || todayLocal(); return ((t.type === 'COMPRA' || t.type === 'RETIRO') ? -1 : 1) * netOf(t) * convFor(P, t, d); }
  function cashEffect(P, t) { return fin(t.cashApplied) ? t.cashApplied : idealCash(P, t); } /* el registrado al crearlo; si es anterior a eso, el teórico */
  /* Efectivo del que podía disponer un movimiento fechado en iso. Gastar en esa fecha baja TODOS los saldos posteriores, así que lo
     disponible es el mínimo del saldo desde esa fecha hasta hoy, reconstruido hacia atrás desde el saldo actual (cash, ya sin el
     movimiento que se edita: skip) con el efecto registrado de cada movimiento posterior. Antes se usaba el efectivo de HOY: editar o
     registrar con fecha vieja una compra que se pagó con aportación externa vaciaba el efectivo actual. */
  function cashAvailAt(P, cash, iso, skip) {
    var ms = Date.parse(iso) || 0, later = [];
    (P.transactions || []).forEach(function (t) { if (!t || t === skip) return; var m = Date.parse(t.date) || 0; if (m > ms) later.push({ m: m, e: cashEffect(P, t) }); });
    revalOf(P).forEach(function (x) { if (x.m > ms) later.push(x); });
    later.sort(function (a, b) { return b.m - a.m; });
    var bal = cash, lo = cash;
    later.forEach(function (x) { bal -= x.e; if (bal < lo) lo = bal; });
    return Math.max(0, lo);
  }
  /* revaluaciones del efectivo por cambio de moneda: efecto en caja (moneda del portafolio) en su fecha */
  function revalOf(P) { return (P.cashReval || []).filter(function (r) { return r && fin(r.amt); }).map(function (r) { return { m: Date.parse(r.date) || 0, e: r.amt }; }); }
  /* saldo más bajo que tuvo el efectivo en toda la historia y el movimiento tras el que se tocó: se reconstruye el saldo inicial
     desde el de hoy y se recorre en orden de fecha */
  function cashLow(P, cash) {
    var l = revalOf(P); (P.transactions || []).forEach(function (t) { if (t) l.push({ m: Date.parse(t.date) || 0, e: cashEffect(P, t) }); });
    l.sort(function (a, b) { return a.m - b.m; });
    var bal = cash; l.forEach(function (x) { bal -= x.e; });
    var lo = { v: bal, m: null }; l.forEach(function (x) { bal += x.e; if (bal < lo.v) lo = { v: bal, m: x.m }; });
    return lo;
  }
  /* tasa de IVA del formulario: respeta 0 u otra tasa escrita (frontera 8 %, EE. UU. 0 %); 16 solo si no viene ninguna */
  function ivaRateOf(u) { var v = u && u.ivaRate != null && u.ivaRate !== '' ? num(u.ivaRate) : NaN; return fin(v) && v >= 0 ? v : 16; }
  function posOf(P, tk) { var r = null; (P.positions || []).forEach(function (x) { if (up(x.ticker) === tk) r = x; }); return r; }
  function txOrder(P, tk) { /* compras y ventas de la emisora en orden cronológico (las guardadas van de la más nueva a la más vieja) */
    var l = []; (P.transactions || []).forEach(function (t, i) { if (t && txKind(t) && up(t.ticker) === tk) l.push({ t: t, ms: Date.parse(t.date) || 0, i: i }); });
    l.sort(function (a, b) { return a.ms - b.ms || b.i - a.i; }); return l.map(function (x) { return x.t; });
  }
  /* repite compras y ventas desde s = { q, inv, comm, iva } (lo invertido, la comisión y el IVA de esas q unidades); A = cuánto de s sobrevive a las ventas */
  function runPos(txs, s) {
    var q = s.q, inv = s.inv, comm = s.comm, iva = s.iva, first = s.date || null, A = 1, cur = null, bad = null;
    txs.forEach(function (t) {
      var n = num(t.quantity) || 0, d = localDate(t.date), c = up(t.currency); if (c) cur = c;
      if (t.type === 'COMPRA') {
        if (d && (q <= 1e-9 || !first || d < first)) first = d;
        q += n; inv += (num(t.price) || 0) * n; comm += commOf(t); iva += ivaOf(t);
      } else {
        if (n > q + 1e-9 && !bad) bad = { d: d };
        var f = q > 1e-12 ? Math.max(0, (q - n) / q) : 0; q = Math.max(0, q - n); inv *= f; comm *= f; iva *= f; A *= f;
      }
    });
    return { q: q, inv: inv, comm: comm, iva: iva, date: first, A: A, cur: cur, bad: bad };
  }
  /* la parte de la posición que ninguna transacción explica, resuelta hacia atrás sobre el estado de ANTES de mutar */
  function baselineOf(P, tk) {
    var pos = posOf(P, tk), txs = txOrder(P, tk), z = { q: 0, inv: 0, comm: 0, iva: 0, date: pos ? pos.purchaseDate || null : null };
    if (!pos) return z;
    var net = 0; txs.forEach(function (t) { net += (t.type === 'COMPRA' ? 1 : -1) * (num(t.quantity) || 0); });
    var Q = num(pos.quantity) || 0, q0 = Q - net; if (q0 <= 1e-9) return z;
    var B = runPos(txs, { q: q0, inv: 0, comm: 0, iva: 0 }); if (!(B.A > 1e-9)) return z;
    var I = (num(pos.avgPrice) || 0) * Q, C = I * (num(pos.commissionPercent) || 0) / 100, V = C * (pos.applyIva ? (num(pos.ivaRate) || 0) : 0) / 100;
    return { q: q0, inv: Math.max(0, (I - B.inv) / B.A), comm: Math.max(0, (C - B.comm) / B.A), iva: Math.max(0, (V - B.iva) / B.A), date: z.date };
  }
  function rebuildPos(P, tk, base) {
    var r = runPos(txOrder(P, tk), base), q = +r.q.toFixed(10), pos = posOf(P, tk); P.positions = P.positions || [];
    if (q <= 1e-9) { if (pos) P.positions = P.positions.filter(function (x) { return x !== pos; }); return; } /* posición cerrada */
    var avg = r.inv / q, cp = r.inv > 0 ? r.comm / r.inv * 100 : 0, on = r.iva > 1e-12, rate = on && r.comm > 1e-12 ? r.iva / r.comm * 100 : 0;
    if (pos) { pos.quantity = q; pos.avgPrice = avg; pos.commissionPercent = cp; pos.applyIva = on; pos.ivaRate = rate; if (r.date) pos.purchaseDate = r.date; if (r.cur) pos.currency = r.cur; }
    else P.positions.push({ id: genId(), ticker: tk, avgPrice: avg, quantity: q, commissionPercent: cp, applyIva: on, ivaRate: rate, purchaseDate: r.date, currency: r.cur || up(P.currency) || 'USD' });
  }
  function histError(P, tk, base) {
    var r = runPos(txOrder(P, tk), base); if (!r.bad) return null;
    return 'Con ese cambio, la venta de ' + tk + (r.bad.d ? ' del ' + r.bad.d.split('-').reverse().join('/') : '') + ' vendería más de lo que tenías. Ajusta o elimina primero esa venta.';
  }
  /* keep: deshacer (restoreTx). El movimiento vuelve con el efectivo que REALMENTE usó (su cashApplied), no recalculado contra el
     efectivo de hoy: borrar y deshacer una compra vieja pagada con aportación externa (cashApplied 0) ya no vacía el efectivo actual.
     Si desde entonces ese efectivo se gastó, la compra usa a lo más lo disponible en su fecha y el resto cuenta como aportación. */
  function applyMutation(P, oldT, newT, keep) {
    var pc = up(P.currency) || 'USD', aff = {}, base = {}, tks, i;
    [oldT, newT].forEach(function (t) { if (t && txKind(t)) aff[up(t.ticker)] = 1; });
    tks = Object.keys(aff); tks.forEach(function (k) { base[k] = baselineOf(P, k); });
    var cash = num(P.cashBalance) || 0, low0 = cashLow(P, cash);
    if (oldT) cash -= cashEffect(P, oldT);
    if (newT) {
      var ideal = idealCash(P, newT), avail = cashAvailAt(P, cash, newT.date, oldT), kept = keep && fin(newT.cashApplied) ? newT.cashApplied : null;
      if (newT.type === 'RETIRO' && kept == null && -ideal > avail + 1e-9) return { error: 'No puedes retirar más del efectivo que había en esa fecha (' + money(avail, pc) + ').' };
      var applied;
      if (newT.type === 'RETIRO' || !(ideal < 0)) applied = kept != null ? kept : ideal;
      else applied = -Math.min(kept != null ? -kept : -ideal, avail); /* una compra solo gasta el efectivo que había en su fecha; el resto es aportación externa */
      newT.cashApplied = applied; cash += applied;
    }
    if (cash < -0.005) return { error: (newT ? 'Con ese movimiento' : 'Sin ese movimiento') + ' tu efectivo quedaría en ' + money(cash, pc) + '. Cambia o elimina primero lo que gastó ese dinero.' };
    P.transactions = P.transactions || [];
    if (oldT) { var f = txFind(P, oldT.id); if (!f) return { error: 'No encontramos ese movimiento.' }; if (newT) P.transactions[f.i] = newT; else P.transactions.splice(f.i, 1); }
    else if (newT) P.transactions.unshift(newT);
    for (i = 0; i < tks.length; i++) { var bad = histError(P, tks[i], base[tks[i]]); if (bad) return { error: bad }; }
    /* el efectivo en CADA fecha, no solo el de hoy: borrar una aportación intermedia dejaba en negativo las compras que pagó y el
       libro inventaba ajustes. Solo se rechaza si el cambio empeora el saldo más bajo (datos viejos ya descuadrados no bloquean). */
    var low1 = cashLow(P, cash);
    if (low1.v < -0.005 && low1.v < low0.v - 0.005) return { error: (newT ? 'Con ese movimiento' : 'Sin ese movimiento') + ' tu efectivo quedaría en ' + money(low1.v, pc) + (low1.m ? ' el ' + new Date(low1.m).toISOString().slice(0, 10).split('-').reverse().join('/') : '') + '. Cambia o elimina primero lo que gastó ese dinero.' };
    tks.forEach(function (k) { rebuildPos(P, k, base[k]); });
    P.cashBalance = Math.abs(cash) < 1e-9 ? 0 : cash;
    return { ok: true };
  }
  /* un movimiento nuevo a partir de la intención del formulario (mismos campos que txIntent), conservando el id y la hora si no cambió el día */
  function buildTx(P, u, oldT) {
    var pc = up(P.currency) || 'USD', today = todayLocal(), oldD = oldT ? localDate(oldT.date) : null, d = u.date || oldD || today;
    if (d > today) return { error: 'La fecha no puede ser futura.' };
    var iso = oldD === d ? oldT.date : (d === today ? new Date().toISOString() : new Date(d + 'T12:00:00').toISOString()), id = oldT ? oldT.id : genId();
    if (u.t === 'dep' || u.t === 'wd') {
      var amt = num(u.amount); if (!(amt > 0)) return { error: 'Escribe un monto mayor a cero.' };
      var dw = { id: id, date: iso, type: u.t === 'dep' ? 'DEPOSITO' : 'RETIRO', ticker: 'CASH', quantity: 1, price: amt, commissionPercent: 0, commCost: 0, net: amt, currency: pc };
      /* aportación o retiro anterior a un cambio de moneda del portafolio: conserva su moneda y el tipo de cambio con el que se
         convirtió el efectivo (txsheet lo muestra en esa moneda). Antes se reescribía con la moneda nueva y el monto viejo. */
      var ocw = oldT && up(oldT.currency);
      if (ocw && ocw !== pc) { dw.currency = ocw; if (fin(oldT.fxRate) && oldT.fxRate > 0) dw.fxRate = oldT.fxRate; }
      return { tx: dw };
    }
    var tk = up(u.tk); if (!tk) return { error: 'Elige un activo.' };
    var pos = posOf(P, tk), path = CTX.paths[tk];
    var cur = (oldT && up(oldT.ticker) === tk && up(oldT.currency)) || (pos ? ccyOf(tk, pos.currency, pc) : ccyOf(tk, (path && path.origCcy) || u.ccy, pc));
    var cfx = customFx(u, cur, pc, d); if (cfx.error) return cfx;
    if (u.t === 'div') {
      var per = num(u.px); if (!(per > 0)) return { error: 'Escribe el dividendo por acción.' };
      var qd = qtyHeldOn(P, tk, d); if (!(qd > 0)) return { error: 'El ' + d + ' no tenías ' + tk + ' según tus movimientos.' };
      var dv = { id: id, date: iso, type: 'DIVIDENDO', ticker: tk, quantity: qd, price: per, commissionPercent: 0, commCost: 0, net: per * qd, currency: cur };
      if (cfx.v) dv.fxRate = cfx.v; return { tx: dv };
    }
    var qty = num(u.qty), px = num(u.px), comm = Math.max(0, num(u.comm) || 0), applyIva = !!u.iva && comm > 0, ivaRate = applyIva ? ivaRateOf(u) : 0;
    if (!(qty > 0)) return { error: 'Escribe una cantidad mayor a cero.' };
    if (!(px > 0)) return { error: 'Escribe un precio mayor a cero.' };
    var g = qty * px, commCost = g * comm / 100, ivaCost = commCost * ivaRate / 100, buy = u.t === 'buy';
    var tx = { id: id, date: iso, type: buy ? 'COMPRA' : 'VENTA', ticker: tk, quantity: qty, price: px, commissionPercent: comm, commCost: commCost, net: buy ? g + commCost + ivaCost : g - commCost - ivaCost, currency: cur };
    if (ivaCost > 0) { tx.applyIva = true; tx.ivaRate = ivaRate; tx.ivaCost = ivaCost; }
    if (cfx.v) tx.fxRate = cfx.v;
    return { tx: tx };
  }
  /* divisas cruzadas (EUR, GBP…) que solo se cargaban al arrancar: un portafolio nuevo o con la moneda cambiada las necesita ya */
  async function loadCross(cs) {
    cs = cs.filter(function (c, i) { return c && c !== 'USD' && c !== 'MXN' && (!CTX.cross[c] || CTX.cross[c].missing) && cs.indexOf(c) === i; }); if (!cs.length) return; /* un respaldo aproximado se vuelve a intentar */
    var syms = cs.map(function (c) { return c + 'MXN=X'; }), live = await livePrices(syms), H = {};
    await pool(syms, 3, async function (s) { H[s] = await history(s, '1y', '1d', grid[LAST - 1]); });
    cs.forEach(function (c) { var s = c + 'MXN=X'; if (H[s] || live[s]) CTX.cross[c] = seriesFor(H[s], live[s], null).a; });
    fxCacheSave(CTX.cross);
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  var WRITE = {
    busy: function () { return SAVING; },
    limits: limits,
    createPortfolio: function (o) {
      return commit(function (arr) {
        var L = limits(); if (arr.length >= L.max) return { error: 'Tu plan ' + L.plan + ' permite hasta ' + L.max + ' portafolio' + (L.max === 1 ? '' : 's') + '.' };
        var name = String(o.name || '').trim(); if (!name) return { error: 'Escribe un nombre.' };
        var P = { id: genId(), name: name.slice(0, 120), description: String(o.desc || '').trim().slice(0, 500), benchmark: BENCH_OUT[o.benchmark] || '^GSPC',
          currency: up(o.currency) || 'MXN', createdAt: new Date().toISOString(), positions: [] };
        arr.push(P); return { ok: true, id: P.id };
      });
    },
    renamePortfolio: function (id, name) {
      return commit(function (arr) { var P = pfById(arr, id), n = String(name || '').trim(); if (!P) return { error: 'No encontramos ese portafolio.' }; if (!n) return { error: 'Escribe un nombre.' }; P.name = n.slice(0, 120); return { ok: true }; });
    },
    deletePortfolio: function (id) {
      return commit(function (arr) { var i = -1; arr.forEach(function (P, k) { if (String(P.id) === String(id)) i = k; }); if (i < 0) return { error: 'No encontramos ese portafolio.' }; arr.splice(i, 1); return { ok: true }; });
    },
    portfolioMeta: function (id) { var P = pfById(RAW, id); return P ? { name: P.name || '', desc: P.description || '', currency: up(P.currency) || 'USD', benchmark: P.benchmark || '^GSPC', cash: num(P.cashBalance) || 0, household: typeof P.household === 'string' ? P.household : '' } : null; },
    /* pesos objetivo persistentes (Rebalanceo) y agrupación por cliente u hogar: claves nuevas del portafolio, que el servidor guarda
       tal cual dentro de PortfolioSnapshot.data (no hace falta migrar la base de datos) */
    portfolioExtra: function (id) { var P = pfById(RAW, id); return P ? { targets: P.targets && typeof P.targets === 'object' ? JSON.parse(JSON.stringify(P.targets)) : null, targetsAt: P.targetsAt || null, household: typeof P.household === 'string' ? P.household : '' } : null; },
    households: function () { var o = {}; RAW.forEach(function (P) { if (P && typeof P.household === 'string' && P.household.trim()) o[P.household.trim()] = 1; }); return Object.keys(o).sort(); },
    setTargets: function (id, targets) {
      return commit(function (arr) {
        var P = pfById(arr, id); if (!P) return { error: 'No encontramos ese portafolio.' };
        if (!targets) { delete P.targets; delete P.targetsAt; return { ok: true }; }
        var o = {}, s = 0; Object.keys(targets).forEach(function (k) { var v = +targets[k]; if (isFinite(v) && v > 0 && k) { o[sanitize(up(k), 40)] = Math.round(v * 1e6) / 1e6; s += v; } });
        if (!(s > 0)) return { error: 'Los objetivos tienen que sumar más de 0 %.' };
        Object.keys(o).forEach(function (k) { o[k] = Math.round(o[k] / s * 1e6) / 1e6; });
        P.targets = o; P.targetsAt = new Date().toISOString(); return { ok: true };
      });
    },
    setHousehold: function (id, name) {
      return commit(function (arr) { var P = pfById(arr, id); if (!P) return { error: 'No encontramos ese portafolio.' }; var n = sanitize(name, 80).trim(); if (n) P.household = n; else delete P.household; return { ok: true }; });
    },
    updatePortfolio: async function (id, o) {
      var want = up(o.currency); if (want) await loadCross([want]);
      return commit(function (arr) {
        var P = pfById(arr, id); if (!P) return { error: 'No encontramos ese portafolio.' };
        var n = String(o.name == null ? P.name : o.name).trim(); if (!n) return { error: 'Escribe un nombre.' };
        P.name = n.slice(0, 120); P.description = String(o.desc == null ? (P.description || '') : o.desc).trim().slice(0, 500);
        if (o.benchmark) P.benchmark = BENCH_OUT[o.benchmark] || o.benchmark;
        if (o.household != null) { var hh = sanitize(o.household, 80).trim(); if (hh) P.household = hh; else delete P.household; } /* cliente u hogar: agrupa la lista */
        var oc = up(P.currency) || 'USD', nc = want || oc, res = { ok: true };
        if (nc !== oc) {
          /* el efectivo se CONVIERTE, no se redenomina (10 000 USD no pasan a 10 000 MXN); y con él los importes que cada movimiento guardó para poder revertirse */
          if (fxMissing(nc) || fxMissing(oc)) return { error: 'No pudimos obtener el tipo de cambio de ' + (fxMissing(nc) ? nc : oc) + '. La moneda no se cambió, para no redenominar tu efectivo.' };
          var rate = mxnPer(oc, LAST) / mxnPer(nc, LAST), cash = num(P.cashBalance) || 0;
          /* Cada movimiento se pasa a la moneda nueva con el tipo de cambio de SU fecha (el libro lo valúa así). Antes todo se
             multiplicaba por el de hoy: con el dólar de 20.50 a 18.00, las compras parecían haber gastado menos efectivo del que
             salió, el libro inventaba aportaciones para cuadrar y la ganancia cambiaba sin que nada pasara.
             Las aportaciones y retiros conservan su moneda (el libro las lee al TC de su fecha) y guardan ese TC. */
          var today = todayLocal(), effOld = 0, effNew = 0;
          function kOn(t) { var d = localDate(t.date) || today, ix = idxOn(d); return mxnAt(oc, ix, d) / mxnAt(nc, ix, d); }
          (P.transactions || []).forEach(function (t) {
            if (!t) return; var k = kOn(t), e0 = cashEffect(P, t); effOld += e0; effNew += e0 * k;
            if (fin(t.cashApplied)) t.cashApplied *= k;
            if (fin(t.fxRate)) t.fxRate *= k;
            else if ((t.type === 'DEPOSITO' || t.type === 'RETIRO') && (up(t.currency) || oc) === oc) { t.currency = oc; t.fxRate = k; }
          });
          /* revaluaciones de cambios anteriores: también al TC de su fecha */
          (P.cashReval || []).forEach(function (r) { if (!r || !fin(r.amt)) return; var k = kOn(r); effOld += r.amt; r.amt *= k; effNew += r.amt; });
          /* El efectivo se CONVIERTE hoy, al TC de hoy (10 000 USD no pasan a 10 000 MXN). Lo que separa ese efectivo de la suma de
             los movimientos convertidos en su fecha es lo que ganó o perdió por tipo de cambio mientras estuvo en la moneda vieja:
             se registra como revaluación (no como aportación ni retiro, que alterarían la ganancia). */
          P.cashBalance = cash * rate;
          /* repetido en la moneda nueva = (cash − effOld)·rate + effNew  →  revaluación = cash·rate − eso = effOld·rate − effNew */
          var reval = effOld * rate - effNew;
          if (Math.abs(reval) >= 0.005) { P.cashReval = (P.cashReval || []).concat([{ date: new Date(today + 'T12:00:00').toISOString(), amt: reval, from: oc, to: nc }]); }
          P.currency = nc; res.converted = { from: oc, to: nc, cash: cash, cashAfter: P.cashBalance };
        }
        return res;
      });
    },
    addTx: function (id, u) { return commit(txIntent(id, u)); },
    /* importación de un CSV de bróker: TODAS las filas en orden cronológico dentro de UN guardado. Cada fila pasa por las mismas
       validaciones que un movimiento capturado a mano (títulos que tenías ese día, efectivo, límites del plan); si una falla, no se
       guarda nada y se dice cuál. Las filas idénticas a un movimiento que ya existe (misma fecha, tipo, emisora, cantidad y precio)
       se saltan, para que importar dos veces el mismo archivo no duplique. rows: [{ t, date, tk, qty, px, fee, amount, ccy, fx }] */
    importTx: async function (id, rows) {
      var tks = {}; (rows || []).forEach(function (r) { if (r.tk) tks[up(r.tk)] = 1; });
      try { await ensure(Object.keys(tks)); } catch (e) { }
      return commit(function (arr) {
        var P = pfById(arr, id); if (!P) return { error: 'No encontramos ese portafolio.' };
        var TT = { COMPRA: 'buy', VENTA: 'sell', DIVIDENDO: 'div', DEPOSITO: 'dep', RETIRO: 'wd' }, key = function (t, d, tk, q, px) { return [t, d, up(tk || 'CASH'), (+q || 0).toFixed(6), (+px || 0).toFixed(6)].join('|'); };
        /* un dividendo se reconoce por su IMPORTE TOTAL (el archivo trae el monto; el movimiento guardado, dividendo por acción × títulos): antes se saltaba
           la revisión y reimportar el mismo archivo lo duplicaba todo e inflaba el efectivo */
        /* multiconjunto: cada movimiento existente "absorbe" UNA fila igual del archivo. Dos ejecuciones parciales idénticas el mismo día
           son dos filas legítimas; con un simple «visto» la segunda se descartaba. Las filas recién importadas no entran aquí. */
        var have = {}; (P.transactions || []).forEach(function (t) { if (!t || !TT[t.type]) return; var hk = t.type === 'DIVIDENDO' ? key('div', localDate(t.date), t.ticker, 0, r2(t.net != null ? num(t.net) : num(t.price) * num(t.quantity))) : key(TT[t.type], localDate(t.date), t.ticker, t.type === 'DEPOSITO' || t.type === 'RETIRO' ? 1 : t.quantity, t.price); have[hk] = (have[hk] || 0) + 1; });
        /* mismo día: orden causal (aportación → dividendo → compra → venta → retiro); un CSV de lo más nuevo a lo más viejo ponía la venta antes que su compra */
        var PRIO = { dep: 0, div: 1, buy: 2, sell: 3, wd: 4 };
        var list = (rows || []).slice().sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : ((PRIO[a.t] != null ? PRIO[a.t] : 9) - (PRIO[b.t] != null ? PRIO[b.t] : 9)) || (a.i || 0) - (b.i || 0); }), done = 0, skipped = 0;
        for (var k = 0; k < list.length; k++) {
          var r = list[k], u = { t: r.t, date: r.date, tk: r.tk, ccy: r.ccy };
          if (r.t === 'dep' || r.t === 'wd') u.amount = r.amount;
          else if (r.t === 'div') { var qd = qtyHeldOn(P, up(r.tk), r.date); u.px = qd > 0 ? r.amount / qd : 0; }
          else { u.qty = r.qty; u.px = r.px; u.comm = r.qty > 0 && r.px > 0 && r.fee > 0 ? r.fee / (r.qty * r.px) * 100 : 0; if (r.fx > 0) u.fx = r.fx; }
          var kk = key(r.t, r.date, r.tk, r.t === 'dep' || r.t === 'wd' ? 1 : (r.t === 'div' ? 0 : r.qty), r.t === 'div' ? r2(num(r.amount)) : r.t === 'dep' || r.t === 'wd' ? r.amount : r.px);
          if (have[kk] > 0) { have[kk]--; skipped++; continue; }
          var res = txIntent(id, u)(arr);
          if (res && res.error) return { error: 'Fila ' + (r.line || k + 1) + ' (' + r.date + (r.tk ? ' · ' + r.tk : '') + '): ' + res.error, row: r.line || k + 1 };
          done++;
        }
        if (!done) return { error: skipped ? 'Todos los movimientos de este archivo ya estaban en el portafolio.' : 'No hay movimientos para importar.' };
        return { ok: true, imported: done, skipped: skipped };
      });
    },
    getTx: function (pfId, txId) { var P = pfById(RAW, pfId), f = P && txFind(P, txId); return f ? clone(f.t) : null; },
    editTx: function (pfId, txId, u) {
      return commit(function (arr) {
        var P = pfById(arr, pfId); if (!P) return { error: 'No encontramos ese portafolio.' };
        var f = txFind(P, txId); if (!f) return { error: 'No encontramos ese movimiento.' };
        var old = clone(f.t), b = buildTx(P, u, old); if (b.error) return b;
        var r = applyMutation(P, f.t, b.tx); if (r.error) return r;
        return { ok: true, id: txId, before: old };
      });
    },
    deleteTx: function (pfId, txId) {
      return commit(function (arr) {
        var P = pfById(arr, pfId); if (!P) return { error: 'No encontramos ese portafolio.' };
        var f = txFind(P, txId); if (!f) return { error: 'No encontramos ese movimiento.' };
        var old = clone(f.t), r = applyMutation(P, f.t, null); if (r.error) return r;
        return { ok: true, id: txId, removed: old };
      });
    },
    /* vista previa de una edición: la misma intención sobre una copia, sin guardar */
    previewEdit: function (pfId, txId, u) {
      var arr = clone(RAW), P = pfById(arr, pfId); if (!P) return { error: 'No encontramos ese portafolio.' };
      var f = txFind(P, txId); if (!f) return { error: 'No encontramos ese movimiento.' };
      var b = buildTx(P, u, clone(f.t)); if (b.error) return b;
      var cashB = num(P.cashBalance) || 0, r = applyMutation(P, f.t, b.tx); if (r.error) return r;
      var tk = up(b.tx.ticker), pos = tk && tk !== 'CASH' ? posOf(P, tk) : null;
      return { ok: true, t: u.t, tk: tk === 'CASH' ? undefined : tk, qty: num(b.tx.quantity), amount: Math.abs(idealCash(P, b.tx)), ccy: up(P.currency) || 'USD', posCcy: up(b.tx.currency),
        cashBefore: cashB, cashAfter: P.cashBalance, qtyAfter: pos ? num(pos.quantity) : 0, avgAfter: pos ? num(pos.avgPrice) : null };
    },
    /* deshacer un borrado (vuelve a meter el movimiento) o una edición (lo deja como estaba): el movimiento tal como estaba */
    restoreTx: function (pfId, tx) {
      return commit(function (arr) {
        var P = pfById(arr, pfId); if (!P || !tx) return { error: 'No encontramos ese portafolio.' };
        var f = txFind(P, tx.id), r = applyMutation(P, f ? f.t : null, clone(tx), true); if (r.error) return r;
        return { ok: true, id: tx.id };
      });
    },
    /* vista previa: la misma intención sobre una copia, sin guardar */
    preview: function (id, u) { var arr = JSON.parse(JSON.stringify(RAW)); return txIntent(id, u)(arr); },
    cash: function (id) { var P = pfById(RAW, id); return P ? { cash: num(P.cashBalance) || 0, ccy: up(P.currency) || 'USD' } : null; },
    search: async function (q) {
      q = String(q || '').trim(); if (!q) return [];
      var j = await getJSON(API + '/search?q=' + encodeURIComponent(q), 1), out = [];
      ((j && j.quotes) || []).forEach(function (x) {
        var t = String(x.quoteType || ''); if (!x.symbol || !/^(EQUITY|ETF|CRYPTOCURRENCY|MUTUALFUND)$/.test(t)) return;
        var tk = up(x.symbol); out.push({ ticker: tk, name: sanitize(x.longname || x.shortname || tk, 80), cls: t === 'CRYPTOCURRENCY' ? 'Cripto' : t === 'ETF' ? 'ETF' : clsOf(tk, null, ccyOf(tk, null, null)), currency: ccyOf(tk, t === 'CRYPTOCURRENCY' ? 'USD' : null, null), remote: true, exch: x.exchDisp || x.exchange || '' });
      });
      return out;
    },
    ensureTicker: async function (tk, hint) { tk = up(tk); var h = {}; h[tk] = hint || {}; await ensure([tk], h); return CTX.paths[tk] || null; },
    isCapitalReturn: function (tk) { return isRoc(null, up(tk)); },
    /* marca (o desmarca) una emisora como reembolso de capital en cada portafolio que la tiene o la tuvo */
    setCapitalReturn: function (tk, on) {
      tk = up(tk);
      return commit(function (arr) {
        var n = 0;
        arr.forEach(function (P) {
          var l = Array.isArray(P.capitalReturn) ? P.capitalReturn.filter(function (x) { return x !== tk; }) : [];
          var has = (P.positions || []).some(function (x) { return x && up(x.ticker) === tk; }) || (P.transactions || []).some(function (t) { return t && up(t.ticker) === tk; });
          if (on && has) { l.push(tk); n++; }
          if (l.length) P.capitalReturn = l; else delete P.capitalReturn;
        });
        if (on && !n) return { error: 'No tienes ' + tk + ' en ningún portafolio.' };
        return { ok: true };
      });
    }
  };

  /* ============================== dividendos automáticos ==============================
     La app anterior (syncDividends en main.js) abonaba sola cada dividendo que Yahoo reporta; Campo no lo hacía, así que un pago
     nuevo no aparecía hasta abrir la versión anterior o capturarlo a mano. Mismas reglas: la fecha es la ex-dividendo (la que da
     Yahoo), los títulos son los que tenías al cierre del día anterior (quien compra el mismo día ex ya no cobra), se respeta
     autoSyncDividends === false y sin tipo de cambio no se abona nada. Un dividendo ya registrado de esa emisora con la misma
     fecha, o capturado a mano entre 5 días antes y 25 después (la fecha de PAGO), cuenta como el mismo pago y no se duplica. */
  function divSyncIntent(H) {
    return function (arr) {
      var added = [];
      arr.forEach(function (P) {
        if (!P || P.autoSyncDividends === false) return;
        var pc = up(P.currency) || 'USD';
        (P.positions || []).forEach(function (pos) {
          var tk = up(pos && pos.ticker); if (!H[tk] || !(num(pos.quantity) > 0)) return;
          var cur = ccyOf(tk, pos.currency, pc), used = {};
          var have = (P.transactions || []).filter(function (t) { return t && t.type === 'DIVIDENDO' && up(t.ticker) === tk; }).map(function (t) { return localDate(t.date); });
          /* primero las fechas exactas (así un pago capturado a mano no le roba su registro a otro que coincide al día) */
          var exact = H[tk].map(function (dv) { var i = have.indexOf(dv.date); if (i >= 0 && !used[i]) { used[i] = 1; return true; } return false; });
          H[tk].forEach(function (dv, k) {
            if (exact[k]) return;
            var d = dv.date, hit = -1, best = 1e9;
            have.forEach(function (h, i) { if (!h || used[i]) return; var g = (isoMs(h) - isoMs(d)) / 864e5; if (g >= -5 && g <= 25 && Math.abs(g) < best) { best = Math.abs(g); hit = i; } });
            if (hit >= 0) { used[hit] = 1; return; }
            var qd = qtyHeldOn(P, tk, isoAdd(d, -1)); if (!(qd > 0)) return;
            var ix = idxOn(d), conv = mxnAt(cur, ix, d) / mxnAt(pc, ix, d); if (!(conv > 0) || !isFinite(conv)) return;
            var per = num(dv.amount), gross = per * qd, gPf = gross * conv;
            P.transactions = P.transactions || [];
            P.transactions.unshift({ id: 'div_' + tk + '_' + d, date: new Date(d + 'T12:00:00').toISOString(), type: 'DIVIDENDO', ticker: tk, quantity: qd, price: per, commissionPercent: 0, commCost: 0, net: gross, currency: cur, cashApplied: gPf });
            P.cashBalance = (num(P.cashBalance) || 0) + gPf;
            have.push(d); added.push({ tk: tk, d: d }); /* sin marcar como usado: Yahoo a veces repite un pago a 2 días y así no se abona dos veces */
          });
        });
      });
      return { ok: true, added: added };
    };
  }
  async function syncDividends() {
    if (ME.demo || !RAW) return;
    var today = todayLocal(), tks = {};
    RAW.forEach(function (P) {
      if (!P || P.autoSyncDividends === false) return;
      (P.positions || []).forEach(function (x) { var k = up(x && x.ticker); if (k && k !== 'CASH' && num(x.quantity) > 0 && !isCrypto(k)) tks[k] = 1; });
    });
    var H = {};
    await pool(Object.keys(tks), 3, async function (tk) {
      var j = await getJSON(API + '/dividends/' + encodeURIComponent(tk), 1);
      var h = ((j && j.history) || []).filter(function (x) { return x && /^\d{4}-\d{2}-\d{2}$/.test(x.date) && x.date <= today && num(x.amount) > 0; });
      if (h.length) H[tk] = h.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    });
    if (!Object.keys(H).length || !divSyncIntent(H)(clone(RAW)).added.length) return; /* nada nuevo: no se guarda */
    var res = await commit(divSyncIntent(H));
    if (!res || res.error || !res.added.length) return;
    var by = {}; res.added.forEach(function (a) { by[a.tk] = 1; });
    var t = doc.getElementById('toast'); if (!t) return;
    t.textContent = (res.added.length === 1 ? 'Se registró 1 dividendo' : 'Se registraron ' + res.added.length + ' dividendos') + ' de ' + Object.keys(by).join(', ') + ' (fecha ex-dividendo, según Yahoo).';
    t.classList.add('on'); setTimeout(function () { t.classList.remove('on'); }, 5000);
  }

  /* ============================== carga de los módulos ============================== */
  function loadScripts(list) {
    return new Promise(function (res, rej) {
      var n = 0; if (!list.length) return res();
      list.forEach(function (src) {
        var s = doc.createElement('script'); s.src = src; s.async = false;
        s.onload = function () { if (++n === list.length) res(); };
        s.onerror = function () { rej(new Error('No cargó ' + src)); };
        doc.body.appendChild(s);
      });
    });
  }
  /* Telemetría de las escrituras: solo el hecho de que ocurrieron (y el tipo de movimiento o cuántas filas), jamás los valores. */
  [['createPortfolio', 'portfolio_created', function () { return {}; }],
   ['addTx', 'tx_added', function (a) { var t = (a[1] || {}).t; return { type: /^(buy|sell|div|dep|wd)$/.test(t) ? t : 'other' }; }],
   ['importTx', 'csv_imported', function (a, res) { return { rows: Math.min(5000, res.imported | 0) }; }]].forEach(function (m) {
    var f = WRITE[m[0]]; if (typeof f !== 'function') return;
    WRITE[m[0]] = function () {
      var a = arguments, r = f.apply(this, a);
      Promise.resolve(r).then(function (res) { if (res && !res.error) W.bpTrack(m[1], m[2](a, res)); }).catch(function () { });
      return r;
    };
  });

  W.CampoDatos = {
    ready: load().then(function (ok) {
      if (!ok) return new Promise(function () { }); /* redirigiendo al login: no cargues nada */
      status('Dibujando…');
      return loadScripts((W.CAMPO_MODULES || []).slice());
    }).then(function () {
      if (boot) boot.dataset.state = 'done'; doc.dispatchEvent(new CustomEvent('campo:ready'));
      syncDividends().catch(function (e) { if (W.console) console.warn('[Portify] dividendos automáticos:', e); });
    })
      .catch(function (e) { if (W.console) console.error(e); if (!boot || boot.dataset.state !== 'error') fail('Algo falló al preparar la app. Tus datos están a salvo.'); })
  };
})();
