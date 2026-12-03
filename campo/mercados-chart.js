/* CAMPO · Mercados · motor de gráfica en <canvas> propio (window.CampoMktChart). Sin librerías.
   Área/línea/velas, volumen, superposiciones, paneles de osciladores, modo % con comparación, mira, teclado y movimiento.
   Eje X con ventana visible {r, sp} (desplazamiento, zoom, inercia, pellizco), autoescala por lo visible, complemento de dibujo.
   Contrato: docs/rediseno-gbm-2026-11/25-spec-graficas-tecnicas.md §2. Los datos los trae campo/mercados.js. */
(function () {
  'use strict';
  var doc = document, root = doc.documentElement, W = window;
  var PANE_H = 84, AXIS_H = 20, VOL_FRAC = 0.18, RO = 3, SP_MAX = 48, MARK_GAP = 72;
  var PAL = { A: ['#0d9488', '#2dd4bf'], B: ['#b45309', '#fbbf24'], C: ['#db2777', '#f472b6'] }; /* teal, ámbar, rosa: lejos del índigo de la serie principal en ambos temas */
  var STYLE_ID = 'campo-mktchart-css';
  var rmq = W.matchMedia ? W.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  function reduce() { return !!rmq.matches; }
  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function nowMs() { return W.performance && W.performance.now ? W.performance.now() : Date.now(); }

  /* ================= curvas de movimiento (misma bezier que campo-landing.js) ================= */
  function bez(x1, y1, x2, y2) {
    return function (t) {
      if (t <= 0) return 0; if (t >= 1) return 1;
      var lo = 0, hi = 1, u = t;
      for (var i = 0; i < 24; i++) {
        var x = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
        if (Math.abs(x - t) < 1e-4) break;
        if (x < t) lo = u; else hi = u; u = (lo + hi) / 2;
      }
      return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
    };
  }
  var easeSweep = bez(0.16, 1, 0.3, 1), easeMorph = bez(0.22, 1, 0.36, 1);

  /* ================= color: tokens CSS y series A/B/C (nada se cachea entre temas) ================= */
  function isDark() { return root.getAttribute('data-theme') === 'dark'; }
  function cssVar(n) { return String(getComputedStyle(root).getPropertyValue(n) || '').trim(); }
  function color(spec) {
    if (PAL[spec]) return PAL[spec][isDark() ? 1 : 0];
    if (typeof spec === 'string' && spec.indexOf('--') === 0) return cssVar(spec) || '#888888';
    return spec || '#888888';
  }
  function parseColor(s, ctx) {
    s = String(s || '').trim();
    var m, a, p;
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(s))) {
      a = m[1]; if (a.length < 5) a = a.replace(/./g, '$&$&');
      return [parseInt(a.substr(0, 2), 16), parseInt(a.substr(2, 2), 16), parseInt(a.substr(4, 2), 16), a.length === 8 ? parseInt(a.substr(6, 2), 16) / 255 : 1];
    }
    if ((m = /^rgba?\(([^)]+)\)/i.exec(s))) {
      p = m[1].split(/[\s,\/]+/).filter(Boolean).map(function (x) { return x.slice(-1) === '%' ? parseFloat(x) / 100 : parseFloat(x); });
      if (p.length >= 3) return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    }
    if (ctx) { /* el lienzo normaliza cualquier color CSS a #rrggbb o rgba(...) */
      ctx.fillStyle = '#000000'; ctx.fillStyle = s;
      if (ctx.fillStyle !== s && /^(#|rgb)/i.test(String(ctx.fillStyle))) return parseColor(ctx.fillStyle);
    }
    return [136, 136, 136, 1];
  }

  /* ================= puros: ticks, tiempo (pesos, marcas, mapeo), ventana ================= */
  function niceTicks(lo, hi, target) {
    if (!(hi > lo)) return [lo];
    var raw = (hi - lo) / Math.max(1, target), mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), k = [1, 2, 2.5, 5, 10], step = mag, i;
    for (i = 0; i < k.length; i++) { step = k[i] * mag; if (step >= raw) break; }
    var out = [], a = Math.ceil(lo / step - 1e-9), b = Math.floor(hi / step + 1e-9);
    for (var j = a; j <= b; j++) out.push(+(j * step).toFixed(10));
    return out;
  }
  var MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  var DIA = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
  var zfc = {};
  /* [año, mes 1-12, día, hora, minuto] del instante t en la zona tz ('UTC' sin Intl) */
  function zoneParts(t, tz) {
    var d, f, out, parts, k;
    if (!tz || tz === 'UTC') { d = new Date(t); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()]; }
    f = zfc[tz];
    if (f === undefined) {
      try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }); } catch (e) { f = null; }
      zfc[tz] = f;
    }
    if (!f) return zoneParts(t, 'UTC');
    out = [0, 0, 0, 0, 0]; parts = f.formatToParts(new Date(t));
    for (k = 0; k < parts.length; k++) {
      switch (parts[k].type) {
        case 'year': out[0] = +parts[k].value; break;
        case 'month': out[1] = +parts[k].value; break;
        case 'day': out[2] = +parts[k].value; break;
        case 'hour': out[3] = (+parts[k].value) % 24; break;
        case 'minute': out[4] = +parts[k].value; break;
      }
    }
    return out;
  }
  function p2(v) { return v < 10 ? '0' + v : String(v); }
  function weekday(p) { return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
  /* peso de una marca respecto a la vela anterior: año 6 · mes 5 · día 4 · hora 3 · 30 min 2 · 15 min 1.5 · 5 min 1 */
  function weightOf(a, b, intraday) {
    if (a[0] !== b[0]) return 6;
    if (a[1] !== b[1]) return 5;
    if (a[2] !== b[2]) return 4;
    if (!intraday) return 0;
    if (a[3] !== b[3]) return 3;
    var m = a[4];
    return m % 30 === 0 ? 2 : m % 15 === 0 ? 1.5 : m % 5 === 0 ? 1 : 0;
  }
  /* pesos memoizados por índice (se crea uno por setData); intradía en la zona del mercado, diario en UTC */
  function makeWeigher(bars, intraday, tz) {
    var keys = [], ws = [], zone = intraday ? tz : 'UTC';
    function key(i) { var k = keys[i]; if (k === undefined) { k = keys[i] = zoneParts(bars[i].t, zone); } return k; }
    return function (i) {
      var w = ws[i];
      if (w !== undefined) return w;
      w = i <= 0 ? (intraday ? 4 : 6) : weightOf(key(i), key(i - 1), intraday);
      ws[i] = w; return w;
    };
  }
  function timeWeights(bars, intraday, tz) {
    var f = makeWeigher(bars, intraday, tz), out = new Array(bars.length);
    for (var i = 0; i < bars.length; i++) out[i] = f(i);
    return out;
  }
  /* selección greedy: por peso descendente e índice ascendente, se acepta si queda a ≥ gap px de todas las aceptadas.
     ws/xs son arreglos paralelos (los primeros m); devuelve los índices k aceptados, ordenados por x */
  function pickMarks(ws, xs, gap, m) {
    var cnt = m == null ? ws.length : m, levels = [], k, j, l, w, x, ok, out = [];
    for (k = 0; k < cnt; k++) { w = ws[k]; if (w > 0 && levels.indexOf(w) < 0) levels.push(w); }
    levels.sort(function (a, b) { return b - a; });
    for (l = 0; l < levels.length; l++) {
      w = levels[l];
      for (k = 0; k < cnt; k++) {
        if (ws[k] !== w) continue;
        x = xs[k]; ok = true;
        for (j = 0; j < out.length; j++) if (Math.abs(xs[out[j]] - x) < gap) { ok = false; break; }
        if (ok) out.push(k);
      }
    }
    out.sort(function (a, b) { return xs[a] - xs[b]; });
    return out;
  }
  /* texto de la marca: 6 → 2026 · 5 → dic · 4 → 3 (día) · ≤ 3 → 10:30 */
  function tickText(w, t, intraday, tz) {
    var p = zoneParts(t, intraday ? tz : 'UTC');
    return w >= 6 ? String(p[0]) : w >= 5 ? MES[p[1] - 1] : w >= 4 ? String(p[2]) : p2(p[3]) + ':' + p2(p[4]);
  }
  /* etiqueta de la mira: intradía «mié 3 dic 2026 · 10:35», 1D «mié 3 dic 2026», 1W «sem. del 1 dic 2026», 1M «dic 2026» */
  function fullLabel(t, intraday, tz, key) {
    var p = zoneParts(t, intraday ? tz : 'UTC'), day = p[2] + ' ' + MES[p[1] - 1] + ' ' + p[0];
    if (intraday) return DIA[weekday(p)] + ' ' + day + ' · ' + p2(p[3]) + ':' + p2(p[4]);
    if (key === '1W') return 'sem. del ' + day;
    if (key === '1M') return MES[p[1] - 1] + ' ' + p[0];
    return DIA[weekday(p)] + ' ' + day;
  }
  /* tiempo ↔ índice fraccional: binaria + interpolación lineal; fuera de los datos extrapola con ms (duración nominal de una vela) */
  function timeToIndex(bars, ms, t) {
    var n = bars.length; if (!n) return 0;
    if (!(ms > 0)) ms = 864e5;
    var t0 = bars[0].t, tn = bars[n - 1].t;
    if (t <= t0) return (t - t0) / ms;
    if (t >= tn) return n - 1 + (t - tn) / ms;
    var lo = 0, hi = n - 1, mid;
    while (hi - lo > 1) { mid = (lo + hi) >> 1; if (bars[mid].t <= t) lo = mid; else hi = mid; }
    var a = bars[lo].t, b = bars[hi].t;
    return lo + (b > a ? (t - a) / (b - a) : 0);
  }
  function indexToTime(bars, ms, f) {
    var n = bars.length; if (!n) return 0;
    if (!(ms > 0)) ms = 864e5;
    if (f <= 0) return bars[0].t + f * ms;
    if (f >= n - 1) return bars[n - 1].t + (f - (n - 1)) * ms;
    var lo = Math.floor(f), a = bars[lo].t, b = bars[lo + 1].t;
    return a + (f - lo) * (b - a);
  }
  /* límites de la ventana: sp ∈ [spMin, 48]; r ∈ [rMin, rMax] (la primera vela llega como mucho a la mitad; margen derecho ≥ RO) */
  function viewLimits(n, plotW, ro, sp) {
    var spMin = Math.max(0.4, Math.min(4, plotW / Math.max(n, 1))), s = clamp(sp == null ? spMin : sp, spMin, SP_MAX), vis = plotW / s;
    return { spMin: spMin, spMax: SP_MAX, rMin: Math.min(n - 1, vis * 0.5 - 1), rMax: n - 1 + Math.max(ro == null ? RO : ro, vis * 0.5) };
  }
  function clampView(v, n, plotW, ro) {
    var lim = viewLimits(n, plotW, ro, v.sp), sp = clamp(v.sp, lim.spMin, lim.spMax);
    return { r: clamp(v.r, lim.rMin, lim.rMax), sp: sp };
  }
  /* ventana a partir de un ViewSpec {from,to} | {bars:N}: las velas dentro de [from,to] llenan el ancho; si `to` llega a la última vela queda el margen RO */
  function windowFor(spec, bars, ms, plotW, ro) {
    var n = bars.length, w = Math.max(1, plotW), r, sp, rr = ro == null ? RO : ro;
    if (!n) return { r: 0, sp: clamp(6, 0.4, SP_MAX) };
    if (spec && spec.bars != null) {
      var cnt = Math.max(1, Math.min(n, Math.round(spec.bars)));
      r = n - 1 + rr; sp = w / (cnt + rr);
    } else if (spec && spec.from != null && spec.to != null) {
      var a = timeToIndex(bars, ms, spec.from), b = timeToIndex(bars, ms, spec.to);
      var iL = Math.max(0, Math.ceil(a - 1e-9)), iR = Math.min(n - 1, Math.floor(b + 1e-9));
      if (iR < iL) { iL = iR = clamp(Math.round((a + b) / 2), 0, n - 1); }
      if (spec.to >= bars[n - 1].t) { r = n - 1 + rr; sp = w / (r - iL + 1); }
      else { r = iR; sp = w / (iR - iL + 1); }
    } else { r = n - 1 + rr; sp = w / (Math.min(n, 120) + rr); }
    return clampView({ r: r, sp: sp }, n, w, rr);
  }
  /* conserva el TIEMPO del borde derecho y el espaciado al reemplazar los datos (anteponer historia) */
  function keepView(oldBars, oldMs, v, newBars, newMs) {
    return { r: timeToIndex(newBars, newMs, indexToTime(oldBars, oldMs, v.r)), sp: v.sp };
  }
  /* cierre del comparador alineado por fecha calendario a cada vela principal; arrastra el último valor conocido */
  function isoDay(t) { return new Date(t).toISOString().slice(0, 10); }
  function alignCompare(mainKeys, cmpBars) {
    var out = new Array(mainKeys.length), j = 0, last = null, m = cmpBars.length;
    var ck = cmpBars.map(function (b) { return isoDay(b.t); });
    for (var i = 0; i < mainKeys.length; i++) {
      while (j < m && ck[j] <= mainKeys[i]) { if (cmpBars[j].c != null) last = cmpBars[j].c; j++; }
      out[i] = last;
    }
    return out;
  }
  var kcache = {};
  function tzDay(t, tz) {
    var f = kcache[tz];
    if (!f) { try { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) { f = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }); } kcache[tz] = f; }
    return f.format(new Date(t));
  }
  function valAt(a, f) {
    var n1 = a.length - 1; if (n1 < 0) return null;
    f = clamp(f, 0, n1); var k = Math.floor(f), v0 = a[k], v1 = a[Math.min(k + 1, n1)];
    if (v0 == null) return v1; if (v1 == null) return v0;
    return v0 + (v1 - v0) * (f - k);
  }
  /* apila etiquetas a una separación mínima, dentro de [lo, hi]; devuelve las y ajustadas en el mismo orden */
  function stackLabels(ys, gap, lo, hi) {
    var ord = ys.map(function (y, i) { return i; }).sort(function (a, b) { return ys[a] - ys[b]; }), out = ys.slice(), prev = -Infinity, k, i;
    for (k = 0; k < ord.length; k++) { i = ord[k]; out[i] = Math.max(ys[i], prev + gap, lo); prev = out[i]; }
    var next = hi;
    for (k = ord.length - 1; k >= 0; k--) { i = ord[k]; out[i] = Math.min(out[i], next); next = out[i] - gap; }
    return out;
  }
  function rangeOf(arr, lo, hi) { /* extremos de un arreglo con nulos; acumula sobre [lo, hi] */
    for (var i = 0; i < arr.length; i++) { var v = arr[i]; if (v == null) continue; if (v < lo) lo = v; if (v > hi) hi = v; }
    return [lo, hi];
  }

  var nfc = {};
  function nfOf(d) { return nfc[d] || (nfc[d] = new Intl.NumberFormat('es-MX', { minimumFractionDigits: d, maximumFractionDigits: d })); }
  function defPct(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + nfOf(2).format(Math.abs(v)) + ' %'; }
  function paneNum(v) { var a = Math.abs(v); return new Intl.NumberFormat('es-MX', { maximumFractionDigits: a < 1 ? 3 : a < 100 ? 2 : 0 }).format(v).replace('-', '−'); }

  function injectStyle() {
    if (doc.getElementById(STYLE_ID)) return;
    var s = doc.createElement('style'); s.id = STYLE_ID;
    s.textContent = '.mk-canvas:focus{outline:none}.mk-canvas:focus-visible{outline:none;box-shadow:var(--ring);border-radius:8px}' +
      '.mk-golast,.mk-autob{position:absolute;z-index:3;display:flex;align-items:center;justify-content:center;margin:0;padding:0;border:1px solid var(--line-strong);background:var(--s1);color:var(--text-2);box-shadow:var(--sh-1);cursor:pointer;opacity:0;pointer-events:none;transition:opacity .16s ease,color .16s ease}' +
      '.mk-golast.on,.mk-autob.on{opacity:1;pointer-events:auto}' +
      '.mk-golast:hover,.mk-autob:hover{color:var(--accent-ink)}' +
      '.mk-golast:focus-visible,.mk-autob:focus-visible{outline:none;box-shadow:var(--ring)}' +
      '.mk-golast{width:32px;height:32px;border-radius:50%}' +
      '.mk-autob{height:20px;border-radius:6px;font:600 11px/1 var(--font);letter-spacing:.02em}' +
      '@media (pointer:coarse){.mk-golast{width:44px;height:44px}.mk-autob{height:44px;border-radius:10px}}' +
      '@media (prefers-reduced-motion:reduce){.mk-golast,.mk-autob{transition:none}}';
    (doc.head || root).appendChild(s);
  }

  /* ================= motor ================= */
  function create(host, opts) {
    opts = opts || {};
    var dec = 2;
    var fmt = opts.fmt || function (v) { return nfOf(dec).format(v).replace('-', '−'); };
    var fmtPct = opts.fmtPct || defPct;
    injectStyle();
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    var cv = doc.createElement('canvas');
    cv.className = 'mk-canvas'; cv.setAttribute('tabindex', '0'); cv.setAttribute('role', 'img');
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:pan-y;cursor:crosshair;background:transparent;outline:none';
    host.appendChild(cv);
    function mkTag(c) { var el = doc.createElement('span'); el.className = 'tag ' + c; el.setAttribute('aria-hidden', 'true'); host.appendChild(el); return { el: el, on: false, text: null, l: null, t: null, w: 0, minW: null, bg: null }; }
    var tagLast = mkTag('tag-last'), tagY = mkTag('tag-y'), tagX = mkTag('tag-x');
    function mkBtn(cls, aria, html) {
      var b = doc.createElement('button'); b.type = 'button'; b.className = cls; b.setAttribute('aria-label', aria); b.tabIndex = -1; b.setAttribute('aria-hidden', 'true'); b.innerHTML = html;
      host.appendChild(b); return { el: b, on: false };
    }
    var goBtn = mkBtn('mk-golast', 'Ir a la última vela', '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l6 6-6 6"/><path d="M13 6l6 6-6 6"/></svg>');
    var autoBtn = mkBtn('mk-autob', 'Ajustar la escala de precio automáticamente', 'Auto');
    var ctx = cv.getContext('2d');

    var bars = [], n = 0, intraday = false, prevC = null, prevFrom = null, tz = 'America/New_York', tf = { key: '1D', ms: 864e5 }, ver = 0, wfn = null;
    var gext = { minL: 0, maxH: 1, minC: 0, maxC: 1 };
    var type = 'area', vol = true, ovIn = [], paneIn = [], cmpS = [];
    var pct = false, np = 0, eff = 'area';
    var L = { ok: false, w: 0, h: 0, dpr: 1, x0: 6, x1: 0, y0: 8, y1: 0, mainB: 0, timeY: 0, axisW: 48 };
    var vw = { r: 0, sp: 6 }, auto = true, man = { min: 0, max: 1 }, viewSpec = null, pendView = null;
    var fr = { i0: 0, i1: -1, dmin: 0, dmax: 1, bi: 0, mb: 0, vmax: 0 }, dirty = true;
    var baseH = 0, cc = {}, anim = false, raf = 0, hideT = 0, destroyed = false, lastY = null;
    var sw = null, ls = null, sonar = null, fd = null, fdc = null, va = null, ine = null;
    var cross = { on: false, i: 0, y: null, kb: false };
    var plug = null, ptrs = {}, nptr = 0, g = null, lpT = 0, lastPtr = null, lastTouchT = 0, curCur = 'crosshair';
    var vTimer = 0, vLast = 0, vUser = false;
    var scW = [], scX = [];

    /* ---------- color por instancia ---------- */
    function rgba(spec, a) {
      var c = cc[spec] || (cc[spec] = parseColor(color(spec), ctx));
      return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + (a * c[3]).toFixed(3) + ')';
    }
    function fam() { return cc.__fam || (cc.__fam = cssVar('--font') || 'system-ui, sans-serif'); }
    function fontStr() { return '11px ' + fam(); }
    function fontW(px, weight) { return (weight || 400) + ' ' + px + 'px ' + fam(); }
    function signTok() { var c = n ? bars[n - 1].c : 0; return prevC ? (c > prevC ? '--gain' : c < prevC ? '--loss' : '--accent-ink') : '--accent-ink'; }
    function label(v) { return pct ? fmtPct(v) : fmt(v); }

    /* ---------- geometría: la ventana {r, sp} manda ---------- */
    function X(i) { return L.x1 - (vw.r - i + 0.5) * vw.sp; }
    function idx(x) { return vw.r + 0.5 - (L.x1 - x) / vw.sp; }
    function idxAt(x) { return clamp(Math.round(idx(x)), 0, Math.max(n - 1, 0)); }
    function plotW() { return Math.max(1, L.x1 - L.x0); }
    function clampVw() { var c = clampView(vw, n, plotW(), RO); vw.r = c.r; vw.sp = c.sp; }
    function mkY(a, b) { var h = L.y1 - L.y0, d = (b - a) || 1; return function (v) { return L.y1 - (v - a) / d * h; }; }
    function npNow() { return cmpS.length ? 0 : paneIn.length; }
    function measureBase() {
      if (baseH) return;
      var h = host.clientHeight;
      if (!h) { var c = parseFloat(getComputedStyle(host).height); h = c > 0 ? c : 0; }
      baseH = h;
    }
    function applyHeight() { measureBase(); if (baseH) host.style.height = (baseH + PANE_H * npNow()) + 'px'; }
    function invalidate() { dirty = true; schedule(); }

    /* ---------- datos derivados ---------- */
    function calcExt() {
      var minL = Infinity, maxH = -Infinity, minC = Infinity, maxC = -Infinity;
      for (var i = 0; i < n; i++) {
        var b = bars[i];
        if (b.l < minL) minL = b.l; if (b.h > maxH) maxH = b.h;
        if (b.c < minC) minC = b.c; if (b.c > maxC) maxC = b.c;
      }
      gext = { minL: minL, maxH: maxH, minC: minC, maxC: maxC };
    }
    function calcCmp() { /* cierre del comparador alineado por fecha a cada vela principal (una vez por cambio) */
      if (!n || !cmpS.length) return;
      var keys = new Array(n);
      for (var i = 0; i < n; i++) keys[i] = intraday ? tzDay(bars[i].t, tz) : isoDay(bars[i].t);
      cmpS.forEach(function (s) { s.vals = alignCompare(keys, s.src); });
    }
    /* % sobre la primera vela VISIBLE; cada comparación se rebasa a su primer valor no nulo desde ahí */
    function pctBase() {
      fr.bi = n ? clamp(Math.ceil(idx(L.x0)), 0, n - 1) : 0;
      fr.mb = n ? bars[fr.bi].c : 0;
      cmpS.forEach(function (s) { s.base = null; for (var k = fr.bi; k < n; k++) if (s.vals[k] != null) { s.base = s.vals[k]; break; } });
    }
    function mainPctAt(i) { return fr.mb ? (bars[i].c / fr.mb - 1) * 100 : null; }
    function cmpPctAt(s, i) { var v = s.vals[i]; return v == null || !s.base ? null : (v / s.base - 1) * 100; }
    function curAt(i) { return pct ? mainPctAt(i) : bars[i].c; }
    function paneDomain(p) { /* dominio del panel con lo visible (salvo min/max fijos) */
      var lo = Infinity, hi = -Infinity, a = Math.max(0, fr.i0), b = Math.min(n - 1, fr.i1);
      (p.series || []).forEach(function (s) {
        var v = s.values || [];
        for (var i = a; i <= b; i++) { var x = v[i]; if (x == null) continue; if (x < lo) lo = x; if (x > hi) hi = x; }
        if (s.kind === 'hist') { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
      });
      if (lo > hi) { lo = 0; hi = 1; }
      var pad = (hi - lo) * 0.08 || 1;
      p.lo = typeof p.min === 'number' ? p.min : lo - pad; p.hi = typeof p.max === 'number' ? p.max : hi + pad;
      if (!(p.hi > p.lo)) p.hi = p.lo + 1;
    }
    function indAt(i) {
      var o = {};
      if (pct) return o;
      ovIn.forEach(function (ov) { o[ov.key] = num(ov.values && ov.values[i]); });
      paneIn.forEach(function (p) {
        var s = p.series || [], gv = function (k) { return num(s[k] && s[k].values && s[k].values[i]); };
        o[p.key] = p.key === 'macd' ? { macd: gv(1), signal: gv(2), hist: gv(0) } : p.key === 'stoch' ? { k: gv(0), d: gv(1) } : gv(0);
      });
      return o;
    }
    function emit(i) {
      if (!opts.onCross) return;
      if (i == null) { opts.onCross(null); return; }
      prep();
      var b = bars[i], pc = i > 0 ? bars[i - 1].c : (prevC || b.o);
      opts.onCross({
        i: i, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, chg: pc ? (b.c / pc - 1) * 100 : null,
        cmp: pct ? cmpS.map(function (s) { return { label: s.label, color: color(s.color), pct: cmpPctAt(s, i) }; }) : [],
        ind: indAt(i)
      });
    }

    /* ---------- preparación del cuadro: tramo visible, dominio de precio, dominios de paneles ---------- */
    function visDomain() {
      var i0 = fr.i0, i1 = fr.i1, lo = Infinity, hi = -Infinity, i, v, b, k;
      if (i0 > i1) return null;
      if (pct) {
        lo = 0; hi = 0;
        for (i = i0; i <= i1; i++) {
          v = mainPctAt(i); if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; }
          for (k = 0; k < cmpS.length; k++) { v = cmpPctAt(cmpS[k], i); if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; } }
        }
      } else {
        for (i = i0; i <= i1; i++) {
          b = bars[i];
          if (eff === 'candles') { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; } else { if (b.c < lo) lo = b.c; if (b.c > hi) hi = b.c; }
        }
        ovIn.forEach(function (o) {
          var vals = o.values, up = o.band && o.band.upper, lw = o.band && o.band.lower, q, x;
          for (q = i0; q <= i1; q++) {
            if (vals) { x = vals[q]; if (x != null) { if (x < lo) lo = x; if (x > hi) hi = x; } }
            if (up) { x = up[q]; if (x != null) { if (x < lo) lo = x; if (x > hi) hi = x; } }
            if (lw) { x = lw[q]; if (x != null) { if (x < lo) lo = x; if (x > hi) hi = x; } }
          }
        });
        if (prevC && prevFrom != null && i1 >= prevFrom) { lo = Math.min(lo, prevC); hi = Math.max(hi, prevC); }
      }
      if (!(lo <= hi)) return null;
      var span = hi - lo, pad = span > 0 ? span * 0.06 : (Math.abs(hi) * 0.02 || 1);
      return { min: lo - pad, max: hi + pad };
    }
    function prep() {
      if (!dirty || !L.ok) return;
      dirty = false;
      eff = pct ? 'line' : type;
      fr.i0 = n ? Math.max(0, Math.floor(idx(L.x0))) : 0;
      fr.i1 = n ? Math.min(n - 1, Math.ceil(idx(L.x1))) : -1;
      if (pct && n) pctBase();
      if (auto) { var d = visDomain(); if (d) { fr.dmin = d.min; fr.dmax = d.max; } }
      else { fr.dmin = man.min; fr.dmax = man.max; }
      var vm = 0;
      if (vol && !pct) for (var i = fr.i0; i <= fr.i1; i++) if (bars[i].v > vm) vm = bars[i].v;
      fr.vmax = vm;
      if (np) paneIn.forEach(paneDomain);
    }

    function calcAxisW() { /* ancho del eje con los extremos de TODA la historia: no baila al desplazar */
      var mw = 0, texts = [], lo, hi, i;
      if (n) {
        if (pct) {
          var b0 = bars[0].c, pl = 0, ph = 0, v;
          for (i = 0; i < n; i++) { v = (bars[i].c / b0 - 1) * 100; if (v < pl) pl = v; if (v > ph) ph = v; }
          cmpS.forEach(function (s) { var base = null, k; for (k = 0; k < n; k++) if (s.vals[k] != null) { base = s.vals[k]; break; } if (!base) return; for (k = 0; k < n; k++) if (s.vals[k] != null) { v = (s.vals[k] / base - 1) * 100; if (v < pl) pl = v; if (v > ph) ph = v; } });
          lo = pl; hi = ph; texts.push(fmtPct(pl), fmtPct(ph));
        } else { lo = type === 'candles' ? gext.minL : gext.minC; hi = type === 'candles' ? gext.maxH : gext.maxC; texts.push(fmt(bars[n - 1].c), fmt(lo), fmt(hi)); }
        niceTicks(lo, hi, 5).forEach(function (t) { texts.push(label(t)); });
      }
      paneIn.forEach(function (p) { (p.guides || []).forEach(function (gd) { texts.push(paneNum(gd)); }); texts.push('−1.234'); });
      texts.forEach(function (t) { mw = Math.max(mw, ctx.measureText(t).width); });
      return Math.max(44, Math.ceil(mw) + 16);
    }
    function applySpec(spec, animate) {
      if (!n || !L.ok) { pendView = spec; return; }
      var t = windowFor(spec, bars, tf.ms, plotW(), RO);
      if (animate && !reduce()) animTo(t.r, t.sp, 420);
      else { va = null; vw.r = t.r; vw.sp = t.sp; }
    }
    function relayout() {
      applyHeight();
      var w = host.clientWidth, h = host.clientHeight, dpr = Math.min(W.devicePixelRatio || 1, 2);
      if (!w || !h) { L.ok = false; return; }
      var oldW = L.ok ? L.w : 0, oldPW = L.ok ? L.x1 - L.x0 : 0;
      pct = cmpS.length > 0; np = npNow(); eff = pct ? 'line' : type;
      var cw = Math.round(w * dpr), ch = Math.round(h * dpr);
      if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
      L.w = w; L.h = h; L.dpr = dpr; L.x0 = 6; L.y0 = 8; L.mainB = h - AXIS_H - np * PANE_H; L.y1 = L.mainB - 4; L.timeY = h - AXIS_H;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.font = fontStr();
      L.axisW = calcAxisW(); L.x1 = w - L.axisW; L.ok = true;
      var pw = L.x1 - L.x0;
      if (pendView && n) { var sp = pendView; pendView = null; applySpec(sp, false); }
      else if (oldW && oldW !== w && oldPW > 0 && pw > 0) vw.sp *= pw / oldPW; /* mantiene cuántas velas se ven al cambiar el ancho */
      clampVw(); dirty = true;
      cv.setAttribute('aria-label', (opts.label || 'Gráfica') + (n ? ' · último precio ' + fmt(bars[n - 1].c) : ''));
      placeBtns();
    }
    function placeBtns() {
      var bot = (AXIS_H + np * PANE_H + 8) + 'px';
      goBtn.el.style.right = (L.axisW + 8) + 'px'; goBtn.el.style.bottom = bot;
      autoBtn.el.style.right = '4px'; autoBtn.el.style.bottom = (AXIS_H + np * PANE_H + 6) + 'px'; autoBtn.el.style.width = Math.max(32, L.axisW - 8) + 'px';
    }
    function showBtn(b, on) {
      if (b.on === on) return;
      b.on = on; b.el.classList.toggle('on', on); b.el.tabIndex = on ? 0 : -1;
      if (on) b.el.removeAttribute('aria-hidden'); else b.el.setAttribute('aria-hidden', 'true');
    }

    /* ---------- bucle: un solo rAF que se detiene cuando no hay nada animándose ---------- */
    function schedule() { if (!raf && !destroyed) raf = W.requestAnimationFrame(frame); }
    function frame(now) { raf = 0; if (destroyed) return; anim = false; step(now); draw(now); if (anim) schedule(); }
    function setTag(t, on, text, left, top, minW, bg) {
      var el = t.el;
      if (!on) { if (t.on) { el.classList.remove('on'); t.on = false; } return; }
      if (t.text !== text) { el.textContent = text; t.text = text; t.w = 0; }
      if (minW != null && t.minW !== minW) { el.style.minWidth = minW + 'px'; t.minW = minW; }
      if (bg && t.bg !== bg) { el.style.background = bg; t.bg = bg; }
      if (typeof left === 'function') { if (!t.w) t.w = el.offsetWidth || text.length * 7 + 14; left = left(t.w); }
      var l = left.toFixed(1) + 'px', tp = top.toFixed(1) + 'px';
      if (t.l !== l) { el.style.left = l; t.l = l; }
      if (t.t !== tp) { el.style.top = tp; t.t = tp; }
      if (!t.on) { el.classList.add('on'); t.on = true; }
    }

    /* ---------- animaciones de la ventana: setView animado, "Ir a la última", inercia táctil ---------- */
    function animTo(r1, sp1, dur) {
      ine = null;
      va = { t0: nowMs(), dur: dur, r0: vw.r, r1: r1, l0: Math.log(vw.sp), l1: Math.log(sp1) };
      schedule();
    }
    function step(now) {
      var q, e, dt, sp0;
      if (va) {
        q = clamp((now - va.t0) / va.dur, 0, 1); e = easeMorph(q);
        vw.r = lerp(va.r0, va.r1, e); vw.sp = Math.exp(lerp(va.l0, va.l1, e)); dirty = true;
        if (q >= 1) { va = null; markView(false, true); } else anim = true;
      }
      if (ine) {
        dt = Math.min(50, Math.max(0, now - ine.last)); ine.last = now; sp0 = vw.r;
        vw.r -= ine.vx * dt / vw.sp; clampVw(); dirty = true;
        ine.vx *= Math.pow(0.92, dt / 16.667);
        if (Math.abs(ine.vx) < 0.03 || vw.r === sp0) { ine = null; markView(true, true); } else { anim = true; markView(true, false); }
      }
    }
    function cancelAnims() { va = null; ine = null; }
    function goLast() { animTo(n - 1 + RO, vw.sp, 360); if (reduce()) { cancelAnims(); vw.r = n - 1 + RO; clampVw(); invalidate(); markView(true, true); } }

    /* ---------- notificaciones de ventana: máx. una cada 100 ms durante gestos, una al terminar ---------- */
    function visInfo(user) {
      prep();
      var ia = idx(L.x0);
      return { fromT: n ? indexToTime(bars, tf.ms, Math.max(0, ia)) : 0, toT: n ? indexToTime(bars, tf.ms, vw.r) : 0, i0: fr.i0, i1: fr.i1, user: !!user, nearStart: ia < 30, atEnd: n ? X(n - 1) <= L.x1 : true };
    }
    function fireView() {
      clearTimeout(vTimer); vTimer = 0; vLast = nowMs();
      var u = vUser; vUser = false;
      if (!opts.onView || !L.ok || destroyed) return;
      try { opts.onView(visInfo(u)); } catch (x) { /* el controlador no debe romper el motor */ }
    }
    function markView(user, force) {
      if (user) vUser = true;
      if (force) { fireView(); return; }
      var t = nowMs();
      if (!vTimer) { if (t - vLast >= 100) fireView(); else vTimer = setTimeout(fireView, Math.max(0, 100 - (t - vLast))); }
    }
    function markViewAsync() { if (!vTimer) vTimer = setTimeout(fireView, 0); }

    /* ---------- trazado ---------- */
    function pathFn(get, a, b, Yf) {
      var pen = false;
      for (var i = a; i <= b; i++) {
        var v = get(i); if (v == null) { pen = false; continue; }
        var x = X(i), y = Yf(v);
        if (pen) ctx.lineTo(x, y); else { ctx.moveTo(x, y); pen = true; }
      }
    }
    function strokeFn(get, a, b, Yf, col, lw, al) {
      if (a === b && get(a) != null) { ctx.fillStyle = rgba(col, al); ctx.beginPath(); ctx.arc(X(a), Yf(get(a)), 3, 0, 6.2832); ctx.fill(); return; }
      ctx.beginPath(); pathFn(get, a, b, Yf);
      ctx.lineWidth = lw; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.strokeStyle = rgba(col, al); ctx.stroke();
    }
    function closeAt(i) { return bars[i].c; }
    function paintArea(a, b, Yf, al) {
      if (b > a) {
        var gr = ctx.createLinearGradient(0, L.y0, 0, L.y1); gr.addColorStop(0, rgba('--accent', 0.22 * al)); gr.addColorStop(1, rgba('--accent', 0));
        ctx.beginPath(); pathFn(closeAt, a, b, Yf);
        ctx.lineTo(X(b), L.y1); ctx.lineTo(X(a), L.y1); ctx.closePath(); ctx.fillStyle = gr; ctx.fill();
      }
      strokeFn(closeAt, a, b, Yf, '--accent-ink', 1.75, al);
    }
    function paintCandles(a, b, Yf, al) {
      var sp = vw.sp, bw = clamp(Math.round(sp * 0.7), 1, 40), thin = sp < 3, pass, i, bb, cx, yh, yl, yo, yc, top;
      for (pass = 0; pass < 2; pass++) {
        ctx.beginPath();
        for (i = a; i <= b; i++) {
          bb = bars[i]; if ((bb.c >= bb.o) !== (pass === 0)) continue;
          cx = X(i); yh = Math.round(Yf(bb.h)); yl = Math.round(Yf(bb.l));
          ctx.rect(Math.floor(cx), yh, 1, Math.max(1, yl - yh));
          if (!thin) { yo = Yf(bb.o); yc = Yf(bb.c); top = Math.round(Math.min(yo, yc)); ctx.rect(Math.round(cx - bw / 2), top, bw, Math.max(1, Math.round(Math.max(yo, yc)) - top)); }
        }
        ctx.fillStyle = rgba(pass === 0 ? '--gain' : '--loss', al); ctx.fill();
      }
    }
    function paintOverlay(ov, a, b, Yf) {
      var i, k, start = -1, u = ov.band && ov.band.upper, lw = ov.band && ov.band.lower;
      if (u && lw) {
        ctx.fillStyle = rgba(ov.color, 0.1);
        for (i = a; i <= b + 1; i++) {
          var ok = i <= b && u[i] != null && lw[i] != null;
          if (ok && start < 0) start = i;
          if (!ok && start >= 0) {
            ctx.beginPath();
            for (k = start; k < i; k++) ctx.lineTo(X(k), Yf(u[k]));
            for (k = i - 1; k >= start; k--) ctx.lineTo(X(k), Yf(lw[k]));
            ctx.closePath(); ctx.fill(); start = -1;
          }
        }
        ctx.lineWidth = 1; ctx.strokeStyle = rgba(ov.color, 0.55);
        ctx.beginPath(); pathFn(function (q) { return u[q]; }, a, b, Yf); ctx.stroke();
        ctx.beginPath(); pathFn(function (q) { return lw[q]; }, a, b, Yf); ctx.stroke();
      }
      if (ov.values) {
        var vals = ov.values;
        ctx.beginPath(); pathFn(function (q) { return vals[q]; }, a, b, Yf);
        ctx.lineWidth = 1.25; ctx.lineJoin = 'round'; ctx.strokeStyle = rgba(ov.color, 0.9); ctx.stroke();
      }
    }
    function paneGeom(p, j) { var top = L.mainB + j * PANE_H, y0 = top + 18, y1 = top + PANE_H - 6, lo = p.lo, hi = p.hi; return { top: top, y0: y0, y1: y1, Y: function (v) { return y1 - (v - lo) / (hi - lo) * (y1 - y0); } }; }
    function paneChrome(p, j) {
      var gm = paneGeom(p, j), i;
      ctx.lineWidth = 1; ctx.strokeStyle = rgba('--line', 1); ctx.beginPath(); ctx.moveTo(0, Math.round(gm.top) + 0.5); ctx.lineTo(L.w, Math.round(gm.top) + 0.5); ctx.stroke();
      ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = rgba('--text-3', 1); ctx.fillText(p.label || '', L.x0 + 4, gm.top + 10);
      var vals = p.guides && p.guides.length ? p.guides : [p.lo, p.hi];
      ctx.setLineDash([3, 4]); ctx.strokeStyle = rgba('--line-strong', 1); ctx.beginPath();
      if (p.guides) for (i = 0; i < vals.length; i++) { var y = Math.round(gm.Y(vals[i])) + 0.5; ctx.moveTo(L.x0, y); ctx.lineTo(L.x1, y); }
      ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = rgba('--text-3', 1);
      for (i = 0; i < vals.length; i++) ctx.fillText(paneNum(vals[i]), L.x1 + 8, clamp(gm.Y(vals[i]), gm.y0 + 4, gm.y1 - 4));
    }
    function paneSeries(p, j, a, b) {
      var gm = paneGeom(p, j), Yp = gm.Y;
      ctx.save(); ctx.beginPath(); ctx.rect(L.x0, gm.top + 1, L.x1 - L.x0, PANE_H - 1); ctx.clip();
      if (p.lo < 0 && p.hi > 0) { var zy = Math.round(Yp(0)) + 0.5; ctx.lineWidth = 1; ctx.strokeStyle = rgba('--line-strong', 1); ctx.beginPath(); ctx.moveTo(L.x0, zy); ctx.lineTo(L.x1, zy); ctx.stroke(); }
      (p.series || []).forEach(function (s) {
        var v = s.values || [], i;
        if (s.kind === 'hist') {
          var bw = clamp(Math.round(vw.sp * 0.6), 1, 30), z = Yp(clamp(0, p.lo, p.hi));
          for (var pass = 0; pass < 2; pass++) {
            ctx.beginPath();
            for (i = a; i <= b; i++) {
              if (v[i] == null) continue;
              if (s.color === '±' ? (v[i] >= 0) !== (pass === 0) : pass === 1) continue;
              var y = Yp(v[i]); ctx.rect(Math.round(X(i) - bw / 2), Math.min(y, z), bw, Math.max(1, Math.abs(y - z)));
            }
            ctx.fillStyle = rgba(s.color === '±' ? (pass === 0 ? '--gain' : '--loss') : s.color, 0.75); ctx.fill();
          }
        } else {
          ctx.beginPath(); pathFn(function (q) { return v[q]; }, a, b, Yp);
          ctx.lineWidth = 1.25; ctx.lineJoin = 'round'; ctx.strokeStyle = rgba(s.color, 1); ctx.stroke();
        }
      });
      ctx.restore();
    }
    function rrect(x, y, w, h, r) {
      ctx.beginPath(); ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r); ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
      ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r); ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
    }

    /* ---------- cuadro ---------- */
    function draw(now) {
      if (!L.ok) return;
      ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0); ctx.clearRect(0, 0, L.w, L.h);
      if (!n) { setTag(tagLast, false); setTag(tagY, false); setTag(tagX, false); showBtn(goBtn, false); showBtn(autoBtn, false); return; }
      ctx.font = fontStr();
      prep();
      var i, k, i0 = fr.i0, i1 = fr.i1, dmin = fr.dmin, dmax = fr.dmax, sp = vw.sp;
      var ticks = niceTicks(dmin, dmax, clamp(Math.round((L.y1 - L.y0) / 52), 4, 6)), mw = 0;
      for (i = 0; i < ticks.length; i++) mw = Math.max(mw, ctx.measureText(label(ticks[i])).width);
      if (mw + 16 > L.axisW) { L.axisW = Math.ceil(mw) + 16; L.x1 = L.w - L.axisW; placeBtns(); dirty = true; anim = true; }
      var swMs = 1e9, se = 1;
      if (sw) { swMs = now - sw.t0; if (swMs >= 750) sw = null; else { se = easeSweep(swMs / 750); anim = true; } }
      var off = 0;
      if (ls) { var lq = (now - ls.t0) / 300; if (lq >= 1) ls = null; else { off = ls.off * (1 - easeMorph(lq)); anim = true; } }
      var Yf = mkY(dmin, dmax), plotB = L.timeY, a = Math.max(0, i0 - 1), b = Math.min(n - 1, i1 + 1);
      if (!pct) lastY = Yf(bars[n - 1].c) + off;
      var lastIn = !pct && lastY != null && lastY >= L.y0 && lastY <= L.y1;

      /* rejilla horizontal y eje de precio */
      ctx.lineWidth = 1; ctx.strokeStyle = rgba('--grid', 1); ctx.beginPath();
      ticks.forEach(function (v) { var y = Math.round(Yf(v)) + 0.5; if (y >= L.y0 - 1 && y <= L.y1 + 1) { ctx.moveTo(L.x0, y); ctx.lineTo(L.x1, y); } });
      ctx.stroke();
      ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillStyle = rgba('--text-3', 1);
      ticks.forEach(function (v) { var ty = Yf(v); if (ty < L.y0 - 4 || ty > L.y1 + 4) return; if (lastIn && Math.abs(ty - lastY) < 14) return; ctx.fillText(label(v), L.x1 + 8, ty); });

      /* cierre anterior: de la primera vela de la sesión al borde derecho */
      if (!pct && prevC && prevFrom != null) {
        var py = Yf(prevC), px = Math.max(L.x0, X(prevFrom) - sp / 2);
        if (py >= L.y0 && py <= L.y1 && px < L.x1) {
          ctx.setLineDash([2, 3]); ctx.lineWidth = 1; ctx.strokeStyle = rgba('--text-3', 0.5); ctx.beginPath(); ctx.moveTo(px, Math.round(py) + 0.5); ctx.lineTo(L.x1, Math.round(py) + 0.5); ctx.stroke(); ctx.setLineDash([]);
          ctx.fillStyle = rgba('--text-3', 0.85); ctx.fillText('Cierre ant.', px + 4, py - 8);
        }
      }
      if (pct) { var zy = Math.round(Yf(0)) + 0.5; ctx.setLineDash([3, 4]); ctx.lineWidth = 1; ctx.strokeStyle = rgba('--line-strong', 1); ctx.beginPath(); ctx.moveTo(L.x0, zy); ctx.lineTo(L.x1, zy); ctx.stroke(); ctx.setLineDash([]); }
      np && paneIn.forEach(paneChrome);

      /* contenido: recorte al área de trazo y al barrido */
      var clipX = L.x0 + (L.x1 - L.x0) * se;
      ctx.save(); ctx.beginPath(); ctx.rect(L.x0, 0, clipX - L.x0, L.mainB); ctx.clip();
      /* volumen: antes que el precio, crece con retraso escalonado en el barrido */
      if (vol && !pct && fr.vmax > 0) {
        var vh = (L.y1 - L.y0) * VOL_FRAC, bwv = sp < 3 ? 1 : clamp(Math.round(sp * 0.7), 1, 40), cntv = Math.max(1, i1 - i0 + 1);
        for (var pass = 0; pass < 2; pass++) {
          ctx.beginPath();
          for (i = i0; i <= i1; i++) {
            var vb = bars[i]; if ((vb.c >= vb.o) !== (pass === 0) || !vb.v) continue;
            var gg = swMs < 1e8 ? easeSweep(clamp((swMs - (i - i0 + 0.5) / cntv * 300) / 450, 0, 1)) : 1, hh = Math.max(1, vb.v / fr.vmax * vh * gg);
            ctx.rect(Math.round(X(i) - bwv / 2), L.y1 - hh, bwv, hh);
          }
          ctx.fillStyle = rgba('--text-3', pass === 0 ? 0.22 : 0.14); ctx.fill();
        }
      }
      var lc = bars[n - 1].c, sk = signTok(), lw1 = 1.75;
      if (pct) {
        strokeFn(mainPctAt, a, b, Yf, '--accent-ink', 2, 1);
        cmpS.forEach(function (s) {
          var cp = 1;
          if (s.born != null) { var q = (now - s.born) / 600; if (q >= 1) s.born = null; else { cp = easeSweep(q); anim = true; } }
          ctx.save();
          if (cp < 1) { ctx.beginPath(); ctx.rect(L.x0, 0, (L.x1 - L.x0) * cp, L.h); ctx.clip(); }
          strokeFn(function (q) { return cmpPctAt(s, q); }, a, b, Yf, s.color, 1.5, 1);
          ctx.restore();
        });
      } else {
        ovIn.forEach(function (ov) { paintOverlay(ov, a, b, Yf); });
        if (eff === 'candles') paintCandles(i0, i1, Yf, 1);
        else if (eff === 'area') paintArea(a, b, Yf, 1);
        else strokeFn(closeAt, a, b, Yf, '--accent-ink', lw1, 1);
        np && paneIn.forEach(function (p, j) { paneSeries(p, j, a, b); });
        /* último precio: línea punteada y pulso sonar */
        if (lastIn) { ctx.setLineDash([3, 3]); ctx.lineWidth = 1; ctx.strokeStyle = rgba(sk, 0.8); ctx.beginPath(); ctx.moveTo(L.x0, Math.round(lastY) + 0.5); ctx.lineTo(L.x1, Math.round(lastY) + 0.5); ctx.stroke(); ctx.setLineDash([]); }
        var sx = X(n - 1);
        if (sonar && sx >= L.x0 && sx <= L.x1) {
          var sq = (now - sonar.t0) / 900;
          if (sq >= 1) sonar = null;
          else {
            anim = true; var sy = Yf(lc);
            ctx.fillStyle = rgba(sk, 1); ctx.beginPath(); ctx.arc(sx, sy, 3, 0, 6.2832); ctx.fill();
            ctx.lineWidth = 1.5; ctx.strokeStyle = rgba(sk, 0.45 * (1 - sq)); ctx.beginPath(); ctx.arc(sx, sy, 4 + 18 * easeMorph(sq), 0, 6.2832); ctx.stroke();
          }
        } else if (sonar && sx > L.x1 + 40) sonar = null;
      }
      ctx.restore();

      /* resplandor y punto del borde que avanza */
      if (se < 1) {
        var fi = idx(clipX), ev = curAt(clamp(Math.round(fi), 0, n - 1));
        if (ev != null) {
          var ey = Yf(ev), gl = ctx.createLinearGradient(clipX - 24, 0, clipX, 0);
          gl.addColorStop(0, rgba('--accent', 0)); gl.addColorStop(1, rgba('--accent', 0.22));
          ctx.fillStyle = gl; ctx.fillRect(clipX - 24, L.y0, 24, L.y1 - L.y0);
          var rg = ctx.createRadialGradient(clipX, ey, 0, clipX, ey, 24); rg.addColorStop(0, rgba('--accent', 0.5)); rg.addColorStop(1, rgba('--accent', 0));
          ctx.fillStyle = rg; ctx.fillRect(clipX - 24, ey - 24, 48, 48);
          ctx.fillStyle = rgba('--accent-ink', 1); ctx.beginPath(); ctx.arc(clipX, ey, 3.5, 0, 6.2832); ctx.fill();
        }
      }

      /* eje de tiempo: marcas por peso, a ≥ 72 px entre sí */
      var xmin = L.x0 + 18, xmax = L.x1 - 18, m = 0, mi = [];
      for (i = i0; i <= i1; i++) {
        var xx = X(i); if (xx < xmin || xx > xmax) continue;
        var wt = wfn(i); if (wt > 0) { scW[m] = wt; scX[m] = xx; mi[m] = i; m++; }
      }
      var picks = pickMarks(scW, scX, MARK_GAP, m);
      ctx.textAlign = 'center'; ctx.fillStyle = rgba('--text-3', 1);
      for (k = 0; k < picks.length; k++) {
        var pw = scW[picks[k]];
        ctx.font = pw >= 6 ? fontW(11, 600) : fontStr();
        ctx.fillText(tickText(pw, bars[mi[picks[k]]].t, intraday, tz), scX[picks[k]], L.h - AXIS_H / 2);
      }
      ctx.font = fontStr(); ctx.textAlign = 'left';

      /* etiquetas de % al borde derecho, apiladas (última vela visible) */
      if (pct && se >= 1) {
        var iv = Math.min(n - 1, Math.floor(vw.r + 0.5)), items = [], mv = mainPctAt(iv);
        if (mv != null) items.push({ lab: fmtPct(mv), col: '--accent-ink', y: Yf(mv) });
        cmpS.forEach(function (s) { for (var q = iv; q >= fr.bi; q--) { var pv = cmpPctAt(s, q); if (pv != null) { items.push({ lab: fmtPct(pv), col: s.color, y: Yf(pv) }); break; } } });
        var sy2 = stackLabels(items.map(function (it) { return it.y; }), 18, L.y0 + 8, L.y1 - 8);
        ctx.textAlign = 'center';
        items.forEach(function (it, q) {
          var bx = L.x1 + 4, bwid = L.axisW - 8, by = sy2[q] - 8;
          ctx.fillStyle = rgba('--s1', 0.95); ctx.fillRect(bx, by, bwid, 16);
          ctx.lineWidth = 1; ctx.strokeStyle = rgba(it.col, 1); ctx.strokeRect(bx + 0.5, by + 0.5, bwid - 1, 15);
          ctx.fillStyle = rgba(it.col, 1); ctx.fillText(it.lab, bx + bwid / 2, sy2[q] + 0.5);
        });
        ctx.textAlign = 'left';
      }

      /* complemento de dibujo: tras series, paneles y rótulos; antes de la mira */
      if (plug && !pct && plug.draw) { try { plug.draw(ctx, plugApi); } catch (x) { /* un complemento roto no tumba la gráfica */ } ctx.setLineDash([]); ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = fontStr(); }

      /* mira */
      var cy = null, cx = 0, ci = 0, crossOn = false;
      if (cross.on) {
        ci = clamp(cross.i, 0, n - 1); cx = X(ci);
        if (cx >= L.x0 - 1 && cx <= L.x1 + 1) {
          crossOn = true;
          var cv0 = curAt(ci);
          cy = cross.y != null ? cross.y : (cross.kb && cv0 != null ? Yf(cv0) : null);
          ctx.setLineDash([3, 3]); ctx.lineWidth = 1; ctx.strokeStyle = rgba('--text-3', 0.45); ctx.beginPath();
          var vx = Math.round(cx) + 0.5; ctx.moveTo(vx, L.y0); ctx.lineTo(vx, plotB);
          if (cy != null) { var hy = Math.round(cy) + 0.5; ctx.moveTo(L.x0, hy); ctx.lineTo(L.x1, hy); }
          ctx.stroke(); ctx.setLineDash([]);
          if (pct) cmpS.forEach(function (s) { var pv = cmpPctAt(s, ci); if (pv != null) { ctx.fillStyle = rgba('--s1', 1); ctx.beginPath(); ctx.arc(cx, Yf(pv), 5, 0, 6.2832); ctx.fill(); ctx.fillStyle = rgba(s.color, 1); ctx.beginPath(); ctx.arc(cx, Yf(pv), 3, 0, 6.2832); ctx.fill(); } });
          if (cv0 != null) {
            var dy = Yf(cv0);
            ctx.fillStyle = rgba('--s1', 1); ctx.beginPath(); ctx.arc(cx, dy, 6, 0, 6.2832); ctx.fill();
            ctx.fillStyle = rgba('--accent-ink', 1); ctx.beginPath(); ctx.arc(cx, dy, 4, 0, 6.2832); ctx.fill();
          }
        }
      }

      /* fundido cruzado con el lienzo anterior (cambio de datos o de tipo) */
      if (fd) {
        var fq = (now - fd.t0) / 220;
        if (fq >= 1 || fd.c.width !== cv.width || fd.c.height !== cv.height) fd = null;
        else { ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1 - easeMorph(fq); ctx.drawImage(fd.c, 0, 0); ctx.restore(); anim = true; }
      }

      /* etiquetas DOM (.tag): último precio, precio y fecha de la mira */
      var minW = L.axisW - 8, lx = L.x1 + 4;
      setTag(tagLast, lastIn && se >= 1, fmt(lc), lx, clamp(lastY == null ? 0 : lastY, L.y0, L.y1), minW, rgba(sk, 1));
      if (crossOn && cy != null && cy >= L.y0 && cy <= L.y1) setTag(tagY, true, label(dmin + (L.y1 - cy) / (L.y1 - L.y0) * (dmax - dmin)), lx, cy, minW);
      else setTag(tagY, false);
      if (crossOn) setTag(tagX, true, fmtTime(bars[ci].t), function (w) { return clamp(cx, w / 2 + 2, L.w - w / 2 - 2); }, L.timeY + 1);
      else setTag(tagX, false);

      /* botones "Ir a la última vela" y "Auto" */
      var vis = plotW() / sp;
      showBtn(goBtn, X(n - 1) > L.x1 || vw.r < n - 1 - vis * 0.25);
      showBtn(autoBtn, !auto && !pct);
    }
    function fmtTime(t) { return fullLabel(t, intraday, tz, tf.key); }

    /* ---------- complemento: coordenadas ---------- */
    function prepNow() { if (dirty) prep(); }
    var plugApi = {
      rect: function () { return { x0: L.x0, x1: L.x1, y0: L.y0, y1: L.y1, w: L.x1 - L.x0, h: L.y1 - L.y0, axisW: L.axisW, timeY: L.timeY }; },
      n: function () { return n; },
      bars: function () { return bars; },
      tf: function () { return tf; },
      timeToIndex: function (t) { return timeToIndex(bars, tf.ms, t); },
      indexToTime: function (f) { return indexToTime(bars, tf.ms, f); },
      timeToX: function (t) { return X(timeToIndex(bars, tf.ms, t)); },
      xToTime: function (x) { return indexToTime(bars, tf.ms, idx(x)); },
      indexToX: function (f) { return X(f); },
      xToIndex: function (x) { return idx(x); },
      priceToY: function (p) { prepNow(); return mkY(fr.dmin, fr.dmax)(p); },
      yToPrice: function (y) { prepNow(); return fr.dmin + (L.y1 - y) / ((L.y1 - L.y0) || 1) * (fr.dmax - fr.dmin); },
      barAtX: function (x) { if (!n) return null; var i = idxAt(x); return { i: i, bar: bars[i] }; },
      isPct: function () { return pct; },
      rgba: rgba,
      font: fontW,
      fmtPrice: function (v) { return fmt(v); },
      fmtPct: function (v) { return fmtPct(v); },
      fmtTime: fmtTime,
      axisPill: function (axis, value, spec) {
        var text, w, x, y, h = 18;
        prepNow(); ctx.save(); ctx.font = fontW(11, 600); ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
        if (axis === 'y') {
          text = fmt(value); w = Math.max(L.axisW - 8, ctx.measureText(text).width + 12); x = L.x1 + 4; y = mkY(fr.dmin, fr.dmax)(value) - h / 2;
          if (y < L.y0 - h || y > L.y1) { ctx.restore(); return; }
        } else {
          text = fmtTime(value); w = ctx.measureText(text).width + 14; x = clamp(X(timeToIndex(bars, tf.ms, value)) - w / 2, 2, L.w - w - 2); y = L.timeY + 1;
        }
        rrect(x, y, w, h, 4); ctx.fillStyle = rgba(spec || '--accent-ink', 1); ctx.fill();
        ctx.fillStyle = rgba('--on-accent', 1); ctx.fillText(text, x + w / 2, y + h / 2 + 0.5);
        ctx.restore();
      },
      lockTouch: function (on) { cv.style.touchAction = on ? 'none' : 'pan-y'; },
      redraw: function () { schedule(); }
    };

    /* ---------- API ---------- */
    function startFade() {
      if (reduce() || !n || !L.ok) return;
      var c = fdc || (fdc = doc.createElement('canvas')), x;
      c.width = cv.width; c.height = cv.height; x = c.getContext('2d');
      if (!x) return;
      x.setTransform(1, 0, 0, 1, 0, 0); x.drawImage(cv, 0, 0);
      fd = { t0: nowMs(), c: c };
    }
    function setData(d, o) {
      d = d || {}; o = o || {};
      var had = n > 0, an = o.animate === undefined ? (had ? 'fade' : 'sweep') : o.animate;
      var keep = !!(o.view && o.view.keep && had), keepV = null;
      if (an === 'fade' && had) startFade();
      if (keep) keepV = { r: vw.r, sp: vw.sp, bars: bars, ms: tf.ms };
      bars = (d.bars || []).map(function (b) { var c = b.c; return { t: b.t, o: b.o == null ? c : b.o, h: b.h == null ? c : b.h, l: b.l == null ? c : b.l, c: c, v: b.v || 0 }; });
      n = bars.length; intraday = !!d.intraday; prevC = d.prev > 0 ? d.prev : null; prevFrom = prevC && d.prevFrom != null ? d.prevFrom : null;
      tz = d.tz || 'America/New_York'; dec = d.dec != null ? d.dec : 2;
      tf = d.tf && d.tf.ms > 0 ? { key: d.tf.key || (intraday ? '5m' : '1D'), ms: d.tf.ms } : { key: intraday ? '5m' : '1D', ms: intraday ? 3e5 : 864e5 };
      ver++; sw = ls = sonar = null; lastY = null; ine = null; va = null; wfn = makeWeigher(bars, intraday, tz);
      if (an !== 'fade') fd = null;
      calcExt(); calcCmp();
      if (cross.on) { cross.on = false; emit(null); }
      if (!keep) { auto = true; pendView = null; viewSpec = o.view && !o.view.keep ? o.view : { bars: Math.min(n, 120) }; pendView = viewSpec; }
      relayout();
      if (keep && n) { var kv = keepView(keepV.bars, keepV.ms, keepV, bars, tf.ms); vw.r = kv.r; vw.sp = kv.sp; clampVw(); dirty = true; }
      if (an === 'sweep' && n && !reduce()) sw = { t0: nowMs() };
      schedule(); markViewAsync();
    }
    function setView(spec, o) {
      o = o || {};
      if (spec === 'reset') spec = viewSpec || { bars: Math.min(n, 120) };
      else if (spec && !spec.keep) viewSpec = spec;
      if (!spec || spec.keep) return;
      cancelAnims(); applySpec(spec, !!o.animate); invalidate(); markViewAsync();
    }
    function getView() {
      var v = visInfo(false); v.sp = vw.sp; v.r = vw.r; v.auto = auto; delete v.user; delete v.nearStart; delete v.atEnd;
      return v;
    }
    function setType(t) {
      if (t === type) return;
      startFade(); type = t; relayout(); schedule();
    }
    function setCompare(list) {
      var old = {}, nw = nowMs(), was = pct;
      cmpS.forEach(function (s) { old[s.label + '|' + s.color] = s; });
      cmpS = (list || []).map(function (c) {
        var o = old[c.label + '|' + c.color];
        return { label: c.label, color: c.color, src: c.bars || [], vals: [], base: null, born: o ? o.born : (n && !reduce() ? nw : null) };
      });
      calcCmp(); relayout();
      if (was !== pct) auto = true; /* el dominio manual está en otras unidades */
      invalidate();
      if (cross.on) emit(clamp(cross.i, 0, n - 1));
    }
    function setOverlays(list) { ovIn = list || []; relayout(); schedule(); if (cross.on) emit(clamp(cross.i, 0, n - 1)); }
    function setPanes(list) { paneIn = list || []; relayout(); schedule(); if (cross.on) emit(clamp(cross.i, 0, n - 1)); }
    function setVolume(v) { vol = !!v; invalidate(); }
    function live(price) {
      if (!n || !(price > 0)) return;
      var b = bars[n - 1], oldY = lastY, newY;
      b.c = price; if (price > b.h) b.h = price; if (price < b.l) b.l = price;
      if (b.l < gext.minL) gext.minL = b.l; if (b.h > gext.maxH) gext.maxH = b.h; if (price < gext.minC) gext.minC = price; if (price > gext.maxC) gext.maxC = price;
      dirty = true;
      if (!reduce() && L.ok) {
        prep(); newY = mkY(fr.dmin, fr.dmax)(price);
        if (oldY != null) ls = { t0: nowMs(), off: oldY - newY };
        sonar = { t0: nowMs() };
      }
      if (cross.on && cross.i === n - 1) emit(cross.i);
      schedule();
    }
    function replay() { if (n && !reduce()) { sw = { t0: nowMs() }; fd = null; schedule(); } }
    function resize() { relayout(); schedule(); }
    function repaint() { cc = {}; relayout(); schedule(); }
    function attach(p) { plug = p || null; schedule(); return function detach() { if (plug === p) { plug = null; schedule(); } }; }

    /* ---------- mira ---------- */
    function setCross(i, y, kb) {
      var ch = !cross.on || cross.i !== i;
      cross.on = true; cross.i = i; cross.y = y; cross.kb = !!kb;
      if (ch) emit(i);
      schedule();
    }
    function hideCross() { clearTimeout(hideT); if (cross.on) { cross.on = false; emit(null); schedule(); } }
    function aimXY(x, y) {
      if (!n || !L.ok) return;
      clearTimeout(hideT); prep();
      setCross(idxAt(x), y >= L.y0 && y <= L.y1 ? y : null, false);
    }

    /* ---------- gestos: puntero, rueda, táctil, teclado ---------- */
    function evPt(e) { var r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    function zoneAt(x, y) { if (y >= L.timeY) return 'time'; if (x >= L.x1) return 'price'; if (y >= L.mainB) return 'pane'; return 'plot'; }
    function mkP(e, pt) { return { x: pt.x, y: pt.y, zone: zoneAt(pt.x, pt.y), touch: e.pointerType === 'touch', button: e.button || 0, shift: !!e.shiftKey, ctrl: !!(e.ctrlKey || e.metaKey), alt: !!e.altKey }; }
    function setCursor(c) { if (c !== curCur) { curCur = c; cv.style.cursor = c; } }
    function zoomAt(f, x) {
      var lim = viewLimits(n, plotW(), RO), sp1 = clamp(vw.sp * f, lim.spMin, lim.spMax);
      if (sp1 === vw.sp) return;
      if (vw.r < n - 1) { var a = idx(x); vw.r = a - 0.5 + (L.x1 - x) / sp1; } /* en tiempo real se ancla el borde derecho: la última vela no se mueve */
      vw.sp = sp1; clampVw(); invalidate();
    }
    function ensureVisible(i) {
      var x = X(i), mg = Math.max(vw.sp, 12);
      if (x < L.x0 + mg) vw.r = i + (L.x1 - (L.x0 + mg)) / vw.sp - 0.5;
      else if (x > L.x1 - mg) vw.r = i + mg / vw.sp - 0.5;
      else return;
      clampVw(); invalidate(); markView(true, false);
    }
    function pinchStep() {
      var ids = g.ids, a = ptrs[ids[0]], b = ptrs[ids[1]];
      if (!a || !b) return;
      var d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mx = (a.x + b.x) / 2, lim = viewLimits(n, plotW(), RO);
      var sp1 = clamp(g.sp0 * d / g.d0, lim.spMin, lim.spMax);
      vw.sp = sp1; vw.r = g.a0 - 0.5 + (L.x1 - mx) / sp1; clampVw(); invalidate(); markView(true, false);
    }
    function onDown(e) {
      if (!n || !L.ok || destroyed) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      var pt = evPt(e), p;
      prep(); cancelAnims();
      ptrs[e.pointerId] = { x: pt.x, y: pt.y }; nptr = Object.keys(ptrs).length;
      if (e.pointerType === 'touch') lastTouchT = nowMs();
      try { if (cv.setPointerCapture) cv.setPointerCapture(e.pointerId); } catch (x) { /* sin captura */ }
      if (g && g.kind === 'plugin') return;
      if (nptr === 2 && g && (g.kind === 'pan' || g.kind === 'cross') && e.pointerType === 'touch') { /* segundo dedo: pellizco */
        clearTimeout(lpT); clearTimeout(hideT); if (cross.on) hideCross();
        var ids = Object.keys(ptrs), a = ptrs[ids[0]], b = ptrs[ids[1]], mx = (a.x + b.x) / 2;
        g = { kind: 'pinch', ids: ids, d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), sp0: vw.sp, a0: idx(mx) };
        return;
      }
      if (nptr > 1) return;
      p = mkP(e, pt); lastPtr = pt;
      if (p.zone === 'price') { g = { kind: 'pscale', id: e.pointerId, y0: pt.y, mn: fr.dmin, mx: fr.dmax, moved: false }; hideCross(); return; }
      if (p.zone === 'time') { g = { kind: 'tscale', id: e.pointerId, x0: pt.x, sp0: vw.sp }; hideCross(); return; }
      if (plug && !pct && p.zone === 'plot' && plug.pointerDown) {
        var took = false;
        try { took = !!plug.pointerDown(p, e); } catch (x2) { took = false; }
        if (took) { g = { kind: 'plugin', id: e.pointerId }; aimXY(pt.x, pt.y); return; }
      }
      var touch = e.pointerType === 'touch';
      g = { kind: 'pan', id: e.pointerId, x0: pt.x, y0: pt.y, r0: vw.r, mn: fr.dmin, mx: fr.dmax, moved: false, touch: touch, hist: [{ t: nowMs(), x: pt.x }] };
      clearTimeout(hideT);
      if (touch) lpT = setTimeout(function () { if (g && g.kind === 'pan' && !g.moved) { g.kind = 'cross'; var q = ptrs[g.id] || pt; aimXY(q.x, q.y); } }, 400);
    }
    function onMove(e) {
      if (!n || !L.ok) return;
      var pt = evPt(e), pp = ptrs[e.pointerId], p;
      lastPtr = pt;
      if (pp) { pp.x = pt.x; pp.y = pt.y; }
      if (g) {
        var k = g.kind;
        if (k === 'plugin') { if (g.id === e.pointerId) { p = mkP(e, pt); aimXY(pt.x, pt.y); try { plug && plug.pointerMove && plug.pointerMove(p, e); } catch (x) { /* ignorado */ } schedule(); } return; }
        if (k === 'pinch') { pinchStep(); return; }
        if (g.id !== e.pointerId) return;
        if (k === 'cross') { aimXY(pt.x, pt.y); return; }
        if (k === 'pan') {
          var dx = pt.x - g.x0, dy = pt.y - g.y0;
          if (!g.moved) {
            var th = g.touch ? 8 : 3;
            if (Math.abs(dx) < th && Math.abs(dy) < th) return;
            g.moved = true; clearTimeout(lpT); hideCross(); setCursor('grabbing'); /* el dx se mide desde el punto de presión: la gráfica queda pegada al cursor */
          }
          vw.r = g.r0 - dx / vw.sp; clampVw();
          if (!auto) { var unit = (g.mx - g.mn) / ((L.y1 - L.y0) || 1); man = { min: g.mn + dy * unit, max: g.mx + dy * unit }; }
          var t = nowMs(); g.hist.push({ t: t, x: pt.x }); while (g.hist.length > 2 && t - g.hist[0].t > 120) g.hist.shift();
          invalidate(); markView(true, false); return;
        }
        if (k === 'pscale') {
          var ddy = pt.y - g.y0;
          if (!g.moved) { if (Math.abs(ddy) < 2) return; g.moved = true; auto = false; }
          var c0 = (g.mn + g.mx) / 2, half = (g.mx - g.mn) / 2 * Math.exp(ddy * 0.005);
          man = { min: c0 - half, max: c0 + half }; invalidate(); return;
        }
        if (k === 'tscale') {
          var lim = viewLimits(n, plotW(), RO);
          vw.sp = clamp(g.sp0 * Math.exp((pt.x - g.x0) * 0.006), lim.spMin, lim.spMax); clampVw(); invalidate(); markView(true, false); return;
        }
        return;
      }
      if (e.pointerType !== 'mouse') return;
      prep(); p = mkP(e, pt);
      if (p.zone === 'price' || p.zone === 'time') { setCursor(p.zone === 'price' ? 'ns-resize' : 'ew-resize'); hideCross(); return; }
      var cur = null;
      if (plug && !pct && p.zone === 'plot' && plug.hover) { try { cur = plug.hover(p); } catch (x3) { cur = null; } }
      setCursor(typeof cur === 'string' && cur ? cur : 'crosshair');
      aimXY(pt.x, pt.y);
    }
    function onUp(e, cancel) {
      if (!ptrs[e.pointerId]) return;
      var pt = evPt(e), gg = g;
      delete ptrs[e.pointerId]; nptr = Object.keys(ptrs).length;
      try { if (cv.releasePointerCapture) cv.releasePointerCapture(e.pointerId); } catch (x) { /* ya liberado */ }
      if (!gg) return;
      if (gg.kind === 'pinch') { if (nptr === 0) g = null; else g = { kind: 'dead' }; markView(true, true); return; }
      if (gg.kind === 'dead') { if (nptr === 0) g = null; return; }
      if (gg.kind === 'plugin') {
        if (gg.id !== e.pointerId) return;
        g = null;
        try { plug && plug.pointerUp && plug.pointerUp(mkP(e, pt), e); } catch (x4) { /* ignorado */ }
        if (e.pointerType !== 'mouse') hideT = setTimeout(hideCross, 1200);
        schedule(); return;
      }
      if (gg.id !== e.pointerId) return;
      clearTimeout(lpT); g = null;
      if (gg.kind === 'pan') {
        setCursor('crosshair');
        if (!gg.moved) { if (gg.touch && !cancel) { aimXY(pt.x, pt.y); hideT = setTimeout(hideCross, 1600); } }
        else {
          var h = gg.hist, f = h[0], l = h[h.length - 1], dtm = l.t - f.t;
          if (gg.touch && !cancel && !reduce() && dtm > 8 && nowMs() - l.t < 80) {
            var vx = (l.x - f.x) / dtm;
            if (Math.abs(vx) > 0.1) { ine = { vx: Math.max(-4, Math.min(4, vx)), last: nowMs() }; schedule(); }
          }
          markView(true, !ine);
          if (e.pointerType === 'mouse' && !cancel && pt.x < L.x1 && pt.y < L.timeY) aimXY(pt.x, pt.y);
        }
      } else if (gg.kind === 'cross') { hideT = setTimeout(hideCross, 1200); }
      else if (gg.kind === 'tscale' || gg.kind === 'pscale') { setCursor('crosshair'); markView(true, true); }
    }
    function onLeave(e) { if (e.pointerType === 'mouse' && !g) { hideCross(); setCursor('crosshair'); } }
    function onWheel(e) {
      if (!n || !L.ok) return;
      e.preventDefault(); prep(); cancelAnims();
      var pt = evPt(e), mul = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? L.h : 1, dx = e.deltaX * mul, dy = e.deltaY * mul;
      if (e.shiftKey || Math.abs(dx) > Math.abs(dy)) { vw.r += (Math.abs(dx) > Math.abs(dy) ? dx : dy) / vw.sp; clampVw(); invalidate(); }
      else zoomAt(Math.exp(-dy * 0.0015), Math.min(pt.x, L.x1));
      markView(true, false);
      if (cross.on && lastPtr && !g) { lastPtr = pt; if (pt.x < L.x1 && pt.y < L.timeY) aimXY(pt.x, pt.y); }
    }
    function onDbl(e) {
      if (!n || !L.ok) return;
      var p = mkP(e, evPt(e));
      if (p.zone === 'price') { auto = true; invalidate(); return; }
      if (p.zone === 'time') { setView('reset', { animate: true }); return; }
      if (plug && !pct && p.zone === 'plot' && plug.dblclick) { try { if (plug.dblclick(p)) e.preventDefault(); } catch (x) { /* ignorado */ } }
    }
    function onKey(e) {
      if (!n) return;
      if (plug && !pct && plug.key) { var took = false; try { took = !!plug.key(e); } catch (x) { took = false; } if (took) { e.preventDefault(); return; } }
      if (e.key === 'Escape') { hideCross(); return; }
      if (e.altKey && (e.key === 'r' || e.key === 'R')) { e.preventDefault(); auto = true; setView('reset', { animate: true }); invalidate(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      prep();
      var ax = cross.on ? X(cross.i) : (L.x0 + L.x1) / 2;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); cancelAnims(); zoomAt(1.25, ax); markView(true, false); return; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); cancelAnims(); zoomAt(0.8, ax); markView(true, false); return; }
      var i = cross.on ? cross.i : Math.min(n - 1, Math.floor(vw.r + 0.5)), step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowRight') i += step; else if (e.key === 'ArrowLeft') i -= step;
      else if (e.key === 'Home') i = 0; else if (e.key === 'End') i = n - 1; else return;
      e.preventDefault(); clearTimeout(hideT); cancelAnims();
      i = clamp(i, 0, n - 1);
      setCross(i, null, true);
      if (e.key === 'End') goLast(); else ensureVisible(i);
    }
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointerleave', onLeave);
    cv.addEventListener('pointerup', function (e) { onUp(e, false); });
    cv.addEventListener('pointercancel', function (e) { onUp(e, true); });
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('dblclick', onDbl);
    cv.addEventListener('keydown', onKey);
    cv.addEventListener('blur', hideCross);
    cv.addEventListener('touchmove', function (e) { if (g && (g.kind === 'cross' || g.kind === 'plugin' || g.kind === 'pinch') && e.cancelable) e.preventDefault(); }, { passive: false });
    cv.addEventListener('contextmenu', function (e) { if (nowMs() - lastTouchT < 1500) e.preventDefault(); });
    goBtn.el.addEventListener('click', function () { if (n) goLast(); });
    autoBtn.el.addEventListener('click', function () { auto = true; invalidate(); });

    /* ---------- observadores: tamaño, tema, movimiento reducido ---------- */
    var ro = null, mob = null;
    if (W.ResizeObserver) { ro = new W.ResizeObserver(function () { if (host.clientWidth === L.w && host.clientHeight === L.h && L.ok) return; relayout(); schedule(); }); ro.observe(host); }
    function onWin() { host.style.height = ''; baseH = 0; relayout(); schedule(); } /* el alto base puede cambiar por media query */
    W.addEventListener('resize', onWin);
    if (W.MutationObserver) { mob = new W.MutationObserver(repaint); mob.observe(root, { attributes: true, attributeFilter: ['data-theme'] }); }
    if (W.__campo && W.__campo.repaints) W.__campo.repaints.push(repaint);
    function onRm() { if (reduce()) { sw = ls = sonar = fd = null; ine = null; cmpS.forEach(function (s) { s.born = null; }); if (va) { vw.r = va.r1; vw.sp = Math.exp(va.l1); va = null; dirty = true; } } schedule(); }
    if (rmq.addEventListener) rmq.addEventListener('change', onRm); else if (rmq.addListener) rmq.addListener(onRm);

    function destroy() {
      destroyed = true; clearTimeout(hideT); clearTimeout(lpT); clearTimeout(vTimer);
      if (raf && W.cancelAnimationFrame) W.cancelAnimationFrame(raf); raf = 0;
      if (ro) ro.disconnect(); if (mob) mob.disconnect();
      W.removeEventListener('resize', onWin);
      if (rmq.removeEventListener) rmq.removeEventListener('change', onRm); else if (rmq.removeListener) rmq.removeListener(onRm);
      var rp = W.__campo && W.__campo.repaints, ix = rp ? rp.indexOf(repaint) : -1; if (ix >= 0) rp.splice(ix, 1);
      plug = null;
      [cv, tagLast.el, tagY.el, tagX.el, goBtn.el, autoBtn.el].forEach(function (el) { if (el.parentNode) el.parentNode.removeChild(el); });
    }

    applyHeight(); relayout();
    return {
      setData: setData, setView: setView, getView: getView, setType: setType, setCompare: setCompare, setOverlays: setOverlays, setPanes: setPanes, setVolume: setVolume,
      live: live, replay: replay, resize: resize, repaint: repaint, destroy: destroy, attach: attach, coords: function () { return plugApi; }
    };
  }

  W.CampoMktChart = {
    create: create,
    color: color,
    _t: {
      niceTicks: niceTicks, zoneParts: zoneParts, weightOf: weightOf, makeWeigher: makeWeigher, timeWeights: timeWeights, pickMarks: pickMarks, tickText: tickText, fullLabel: fullLabel,
      timeToIndex: timeToIndex, indexToTime: indexToTime, viewLimits: viewLimits, clampView: clampView, windowFor: windowFor, keepView: keepView,
      alignCompare: alignCompare, stackLabels: stackLabels, parseColor: parseColor, isoDay: isoDay
    }
  };
})();
