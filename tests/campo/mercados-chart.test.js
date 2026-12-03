/* Motor de gráfica de Mercados (campo/mercados-chart.js): funciones puras de CampoMktChart._t + humo del motor con DOM simulado.
   Carga el archivo REAL con vm. Correr: node --test tests/campo/mercados-chart.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

const DAY = 864e5;
const J = (x) => JSON.parse(JSON.stringify(x)); /* normaliza objetos/arreglos creados dentro del vm */
/* ---------- DOM mínimo ---------- */
function mkCtx() {
  const store = {};
  return new Proxy(store, {
    get(t, p) {
      if (p === 'measureText') return (s) => ({ width: String(s).length * 6 });
      if (p === 'createLinearGradient' || p === 'createRadialGradient') return () => ({ addColorStop() { } });
      if (p in t) return t[p];
      return () => { };
    },
    set(t, p, v) { t[p] = v; return true; }
  });
}
function mkEl(tag) {
  const L = {};
  const el = {
    tag, style: {}, children: [], parentNode: null, offsetWidth: 40, clientWidth: 800, clientHeight: 400, width: 0, height: 0, attrs: {}, listeners: L, classes: new Set(), tabIndex: 0, innerHTML: '', textContent: '',
    classList: { add: (c) => el.classes.add(c), remove: (c) => el.classes.delete(c), toggle: (c, on) => { if (on === undefined ? !el.classes.has(c) : on) el.classes.add(c); else el.classes.delete(c); } },
    setAttribute(k, v) { el.attrs[k] = v; }, removeAttribute(k) { delete el.attrs[k]; }, getAttribute(k) { return el.attrs[k] == null ? null : el.attrs[k]; },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; }, removeChild(c) { el.children = el.children.filter((x) => x !== c); c.parentNode = null; },
    addEventListener(t, f) { (L[t] = L[t] || []).push(f); },
    removeEventListener() { },
    getBoundingClientRect() { return { left: 0, top: 0, width: el.clientWidth, height: el.clientHeight }; },
    getContext() { return el._ctx || (el._ctx = mkCtx()); },
    setPointerCapture() { }, releasePointerCapture() { }, focus() { }
  };
  return el;
}
function cargar() {
  const rafs = [];
  const win = {
    devicePixelRatio: 1, performance, requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame() { },
    addEventListener() { }, removeEventListener() { }
  };
  const documentEl = mkEl('html'); documentEl.attrs['data-theme'] = 'light';
  const document = { documentElement: documentEl, head: mkEl('head'), getElementById: () => null, createElement: (t) => mkEl(t) };
  const gcs = () => ({ position: 'relative', height: '400px', getPropertyValue: (k) => (k === '--font' ? 'Inter, sans-serif' : '#336699') });
  const ctx = vm.createContext({ window: win, document, getComputedStyle: gcs, console, Math, Float64Array, Array, Object, JSON, Intl, String, Date, Promise, isFinite, parseFloat, Number, setTimeout, clearTimeout, Error });
  const file = path.join(__dirname, '../../campo/mercados-chart.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return { win, document, rafs, M: win.CampoMktChart };
}
const ENV = cargar(), M = ENV.M, T = M._t;

const daily = (n, t0) => Array.from({ length: n }, (_, i) => ({ t: (t0 == null ? 0 : t0) + i * DAY }));
const utc = (s) => Date.parse(s);

/* ---------- pesos del eje de tiempo ---------- */
test('pesos diarios en UTC: año 6, mes 5, día 4, primera vela 6', () => {
  const bars = [utc('2025-12-30T00:00:00Z'), utc('2025-12-31T00:00:00Z'), utc('2026-01-02T00:00:00Z'), utc('2026-01-05T00:00:00Z'), utc('2026-02-02T00:00:00Z')].map((t) => ({ t }));
  assert.deepEqual(T.timeWeights(bars, false, 'America/New_York'), [6, 4, 6, 4, 5]);
});
test('un diario se lee en UTC aunque se pase otra zona; el intradía usa la zona del mercado', () => {
  const bars = [{ t: utc('2025-12-31T12:00:00Z') }, { t: utc('2026-01-01T00:00:00Z') }];
  assert.equal(T.timeWeights(bars, false, 'America/New_York')[1], 6); /* UTC: cambió el año */
  const w = T.timeWeights(bars, true, 'America/New_York'); /* NY: 07:00 → 19:00 del 31-dic (misma fecha, otra hora) */
  assert.equal(w[1], 3);
});
test('pesos intradía en America/New_York (invierno y verano) y múltiplos de minuto', () => {
  const m5 = (s) => ({ t: utc(s) });
  const inv = ['2026-03-02T14:25:00Z', '2026-03-02T14:30:00Z', '2026-03-02T14:35:00Z', '2026-03-02T14:45:00Z', '2026-03-02T15:00:00Z', '2026-03-02T15:30:00Z', '2026-03-02T15:31:00Z'].map(m5);
  /* 09:25, 09:30, 09:35, 09:45, 10:00, 10:30, 10:31 (EST) */
  const wi = T.timeWeights(inv, true, 'America/New_York');
  assert.deepEqual(wi.slice(1), [2, 1, 1.5, 3, 2, 0]);
  /* tras el cambio de hora (8-mar-2026): 13:30Z es 09:30 EDT, así que 13:00Z→13:30Z es 09:00→09:30 */
  const ver = ['2026-03-09T13:00:00Z', '2026-03-09T13:30:00Z', '2026-03-09T14:00:00Z'].map(m5);
  assert.deepEqual(T.timeWeights(ver, true, 'America/New_York').slice(1), [2, 3]);
  /* cruce de día: 16:00 NY → 09:30 NY del siguiente */
  const dia = ['2026-03-02T21:00:00Z', '2026-03-03T14:30:00Z'].map(m5);
  assert.equal(T.timeWeights(dia, true, 'America/New_York')[1], 4);
});
test('makeWeigher memoiza y coincide con timeWeights', () => {
  const bars = daily(40, utc('2026-01-01T12:00:00Z')), f = T.makeWeigher(bars, false, 'UTC'), all = T.timeWeights(bars, false, 'UTC');
  for (let i = 39; i >= 0; i--) assert.equal(f(i), all[i]);
  assert.equal(f(31), 5); /* 1-feb */
});

/* ---------- selección greedy de marcas ---------- */
test('pickMarks acepta por peso desc e índice asc, a ≥ gap de todas las aceptadas', () => {
  const ws = [1, 5, 4, 4, 6, 4], xs = [0, 30, 60, 100, 150, 200];
  assert.deepEqual(J(T.pickMarks(ws, xs, 72)), [1, 4]);
  assert.deepEqual(J(T.pickMarks([4, 4, 4, 4, 4], [0, 50, 100, 150, 200], 72)), [0, 2, 4]);
  const r = T.pickMarks(Array(60).fill(4), Array.from({ length: 60 }, (_, i) => i * 10), 72);
  for (let a = 0; a < r.length; a++) for (let b = a + 1; b < r.length; b++) assert.ok(Math.abs(r[a] * 10 - r[b] * 10) >= 72);
  assert.ok(r.every((k, i) => i === 0 || r[i - 1] < k)); /* ordenadas por x */
});
test('pickMarks ignora peso 0 y respeta m', () => {
  assert.deepEqual(J(T.pickMarks([0, 0, 3, 0], [0, 100, 200, 300], 72)), [2]);
  assert.deepEqual(J(T.pickMarks([4, 4, 6], [0, 100, 200], 72, 2)), [0, 1]);
  assert.deepEqual(J(T.pickMarks([], [], 72)), []);
});

/* ---------- textos ---------- */
test('tickText y fullLabel', () => {
  const t = utc('2026-12-03T15:35:00Z');
  assert.equal(T.tickText(6, t, true, 'America/New_York'), '2026');
  assert.equal(T.tickText(5, t, true, 'America/New_York'), 'dic');
  assert.equal(T.tickText(4, t, true, 'America/New_York'), '3');
  assert.equal(T.tickText(3, t, true, 'America/New_York'), '10:35');
  assert.equal(T.tickText(1, utc('2026-12-03T09:05:00Z'), true, 'America/New_York'), '04:05');
  assert.equal(T.fullLabel(t, true, 'America/New_York', '5m'), 'jue 3 dic 2026 · 10:35');
  assert.equal(T.fullLabel(utc('2026-12-03T00:00:00Z'), false, 'America/New_York', '1D'), 'jue 3 dic 2026');
  assert.equal(T.fullLabel(utc('2026-11-30T00:00:00Z'), false, 'UTC', '1W'), 'sem. del 30 nov 2026');
  assert.equal(T.fullLabel(utc('2026-12-01T00:00:00Z'), false, 'UTC', '1M'), 'dic 2026');
});

/* ---------- tiempo ↔ índice ---------- */
const irreg = [0, 1, 2, 5, 6, 9, 10].map((d) => ({ t: 1e12 + d * DAY }));
test('timeToIndex / indexToTime son inversas exactas sobre las velas', () => {
  irreg.forEach((b, i) => { assert.equal(T.timeToIndex(irreg, DAY, b.t), i); assert.equal(T.indexToTime(irreg, DAY, i), b.t); });
});
test('interpolación lineal entre velas (hueco de fin de semana) y ida y vuelta', () => {
  assert.equal(T.timeToIndex(irreg, DAY, 1e12 + 3.5 * DAY), 2.5); /* entre 2 y 5 d: mitad de la vela 2→3 */
  assert.equal(T.indexToTime(irreg, DAY, 2.5), 1e12 + 3.5 * DAY);
  for (let k = 0; k <= 60; k++) { const f = k / 10; assert.ok(Math.abs(T.timeToIndex(irreg, DAY, T.indexToTime(irreg, DAY, f)) - f) < 1e-9, 'f=' + f); }
});
test('extrapolación con tf.ms fuera de los datos', () => {
  const ms = 36e5;
  assert.equal(T.timeToIndex(irreg, ms, irreg[0].t - 3 * ms), -3);
  assert.equal(T.timeToIndex(irreg, ms, irreg[6].t + 2.5 * ms), 8.5);
  assert.equal(T.indexToTime(irreg, ms, -3), irreg[0].t - 3 * ms);
  assert.equal(T.indexToTime(irreg, ms, 6 + 2.5), irreg[6].t + 2.5 * ms);
  assert.equal(T.timeToIndex([{ t: 100 }], 10, 125), 2.5);
  assert.equal(T.timeToIndex([], 10, 125), 0);
});

/* ---------- límites de la vista ---------- */
test('viewLimits: spMin depende del nº de velas, spMax 48, rMin/rMax según lo visible', () => {
  let l = T.viewLimits(100, 800, 3, 10);
  assert.equal(l.spMin, 4); assert.equal(l.spMax, 48);
  assert.equal(T.viewLimits(11600, 800, 3).spMin, 0.4);
  assert.equal(T.viewLimits(3, 800, 3).spMin, 4);
  l = T.viewLimits(1000, 800, 3, 10); /* vis = 80 */
  assert.equal(l.rMin, 39); assert.equal(l.rMax, 999 + 40);
  l = T.viewLimits(20, 800, 3, 10);
  assert.equal(l.rMin, 19); /* min(n-1, ·) */
  l = T.viewLimits(1000, 800, 3, 48); /* vis = 16.7 < 2·RO: manda el margen RO·… */
  assert.ok(Math.abs(l.rMax - (999 + 800 / 48 * 0.5)) < 1e-9);
});
test('clampView acota sp y r', () => {
  let c = T.clampView({ r: 1e9, sp: 1000 }, 500, 800, 3);
  assert.equal(c.sp, 48); assert.ok(Math.abs(c.r - (499 + 800 / 48 * 0.5)) < 1e-9);
  c = T.clampView({ r: -1e9, sp: 0.001 }, 11600, 800, 3);
  assert.equal(c.sp, 0.4); assert.equal(c.r, 800 / 0.4 * 0.5 - 1);
  c = T.clampView({ r: 250, sp: 8 }, 500, 800, 3);
  assert.deepEqual(J(c), { r: 250, sp: 8 });
});

/* ---------- ventana a partir de ViewSpec ---------- */
const B500 = daily(500, 0);
test('windowFor {bars:N}: últimas N velas + margen RO', () => {
  const w = T.windowFor({ bars: 100 }, B500, DAY, 800, 3);
  assert.equal(w.r, 502); assert.ok(Math.abs(w.sp - 800 / 103) < 1e-9);
  const all = T.windowFor({ bars: 99999 }, B500, DAY, 800, 3); /* N > n → todas */
  assert.equal(all.r, 502); assert.equal(all.sp, T.clampView({ r: 502, sp: 800 / 503 }, 500, 800, 3).sp);
  assert.deepEqual(J(T.windowFor({ bars: 7 }, [], DAY, 800, 3)), { r: 0, sp: 6 });
});
test('windowFor {from,to}: las velas del rango llenan el ancho (to antes del final)', () => {
  const w = T.windowFor({ from: 100 * DAY, to: 199 * DAY }, B500, DAY, 800, 3);
  assert.equal(w.r, 199); assert.ok(Math.abs(w.sp - 8) < 1e-9);
  const x1 = 800 + 6, X = (i) => x1 - (w.r - i + 0.5) * w.sp; /* la vela 100 abre en x0 y la 199 cierra en x1 */
  assert.ok(Math.abs(X(100) - w.sp / 2 - (x1 - 800)) < 1e-9); assert.ok(Math.abs(X(199) + w.sp / 2 - x1) < 1e-9);
});
test('windowFor {from,to}: si to llega a la última vela queda el margen RO', () => {
  const w = T.windowFor({ from: 400 * DAY, to: 600 * DAY }, B500, DAY, 800, 3);
  assert.equal(w.r, 502); assert.ok(Math.abs(w.sp - 800 / (502 - 400 + 1)) < 1e-9);
  const pre = T.windowFor({ from: -50 * DAY, to: 499 * DAY }, B500, DAY, 800, 3); /* from antes de los datos: llena con la primera vela */
  assert.equal(pre.r, 502); assert.equal(pre.sp, T.clampView({ r: 502, sp: 800 / 503 }, 500, 800, 3).sp);
});
test('windowFor acota con clampView (zoom máximo y mínimo)', () => {
  const z = T.windowFor({ from: 300 * DAY, to: 301 * DAY }, B500, DAY, 800, 3);
  assert.equal(z.sp, 48); /* 2 velas no llenan 800 px: se acota a 48 px/vela */
  const m = T.windowFor({ bars: 11600 }, daily(11600, 0), DAY, 800, 3);
  assert.equal(m.sp, 0.4);
});
test('keepView conserva el tiempo del borde derecho y el espaciado al anteponer historia', () => {
  const old = daily(100, 50 * DAY), nw = daily(150, 0); /* 50 velas nuevas antes */
  const k = T.keepView(old, DAY, { r: 102, sp: 8 }, nw, DAY);
  assert.equal(k.r, 152); assert.equal(k.sp, 8);
  const k2 = T.keepView(old, DAY, { r: 40.25, sp: 3 }, nw, DAY);
  assert.ok(Math.abs(k2.r - 90.25) < 1e-9);
});

/* ---------- humo del motor completo con DOM simulado ---------- */
function frames(k) { for (let i = 0; i < (k || 3); i++) { const q = ENV.rafs.splice(0); q.forEach((f) => f(performance.now() + i * 20)); } }
function fire(el, type, ev) { (el.listeners[type] || []).forEach((f) => f(Object.assign({ preventDefault() { }, stopPropagation() { }, cancelable: true }, ev))); }
function mkBars(n, t0, ms) {
  let p = 100; const out = [];
  for (let i = 0; i < n; i++) { const o = p, c = p + Math.sin(i / 7) * 2 + (i % 3 - 1) * 0.6; out.push({ t: t0 + i * ms, o, h: Math.max(o, c) + 1, l: Math.min(o, c) - 1, c, v: 1000 + i }); p = c; }
  return out;
}
function mkChart(o) {
  const host = mkEl('div'); host.style.position = 'relative'; const views = [], crosses = [];
  const ch = M.create(host, { onView: (v) => views.push(v), onCross: (c) => crosses.push(c), label: 'Prueba' });
  return { host, ch, views, crosses, cv: host.children[0] };
}
test('humo: setData con 11 600 velas, vista inicial, rueda, arrastre, eje de precio, teclado, plugin y destroy', async () => {
  const { host, ch, views, crosses, cv } = mkChart();
  const bars = mkBars(11600, utc('1980-01-01T00:00:00Z'), DAY);
  ch.setData({ bars, intraday: false, tz: 'America/New_York', dec: 2, tf: { key: '1D', ms: DAY } }, { view: { bars: 120 } });
  frames(3);
  let v = ch.getView();
  assert.ok(v.i1 === 11599 && v.i0 > 11400 && v.i0 < 11499, 'i0=' + v.i0 + ' i1=' + v.i1);
  assert.equal(v.auto, true);
  const c0 = ch.coords(), r = c0.rect();
  assert.ok(r.x1 > r.x0 && r.timeY > r.y1 && r.axisW >= 44 && r.w === r.x1 - r.x0 && r.h === r.y1 - r.y0);
  /* timeToX / xToTime inversas */
  const t = bars[11500].t + 0.3 * DAY; assert.ok(Math.abs(c0.xToTime(c0.timeToX(t)) - t) < 1);
  assert.equal(c0.barAtX(c0.indexToX(11550)).i, 11550);
  assert.ok(c0.yToPrice(c0.priceToY(123.45)) - 123.45 < 1e-9);
  /* rueda: zoom hacia atrás (alejar) mantiene la última vela en tiempo real */
  const sp0 = v.sp;
  fire(cv, 'wheel', { clientX: 300, clientY: 100, deltaX: 0, deltaY: 400, deltaMode: 0, shiftKey: false }); frames(2);
  assert.ok(ch.getView().sp < sp0);
  assert.equal(ch.getView().r, v.r); /* anclado al borde derecho */
  /* desplazamiento con rueda horizontal */
  const r0 = ch.getView().r; fire(cv, 'wheel', { clientX: 300, clientY: 100, deltaX: -240, deltaY: 0, deltaMode: 0 }); frames(2);
  assert.ok(ch.getView().r < r0);
  /* arrastre con ratón */
  const r1 = ch.getView().r;
  fire(cv, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 400, clientY: 120 });
  fire(cv, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 410, clientY: 120 });
  fire(cv, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 500, clientY: 120 });
  fire(cv, 'pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500, clientY: 120 }); frames(2);
  assert.ok(ch.getView().r < r1, 'arrastrar a la derecha retrocede en el tiempo');
  /* botón "Ir a la última vela" visible y funcional */
  const go = host.children.find((c) => c.className === 'mk-golast');
  assert.ok(go && go.classes.has('on'));
  fire(go, 'click', {});
  await new Promise((res) => setTimeout(res, 450)); frames(2);
  assert.ok(Math.abs(ch.getView().r - (11599 + 3)) < 1e-6);
  /* eje de precio: arrastre apaga auto; doble clic lo restaura */
  const ax = r.x1 + 10;
  fire(cv, 'pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: ax, clientY: 100 });
  fire(cv, 'pointermove', { pointerId: 2, pointerType: 'mouse', clientX: ax, clientY: 160 });
  fire(cv, 'pointerup', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: ax, clientY: 160 }); frames(2);
  assert.equal(ch.getView().auto, false);
  const ab = host.children.find((c) => c.className === 'mk-autob'); assert.ok(ab.classes.has('on'));
  fire(cv, 'dblclick', { clientX: ax, clientY: 100 }); frames(2);
  assert.equal(ch.getView().auto, true);
  /* eje de tiempo: arrastre hace zoom; doble clic restaura la vista */
  const spA = ch.getView().sp;
  fire(cv, 'pointerdown', { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 300, clientY: r.timeY + 5 });
  fire(cv, 'pointermove', { pointerId: 3, pointerType: 'mouse', clientX: 360, clientY: r.timeY + 5 });
  fire(cv, 'pointerup', { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 360, clientY: r.timeY + 5 }); frames(2);
  assert.ok(ch.getView().sp > spA);
  ch.setView('reset'); frames(2);
  assert.ok(Math.abs(ch.getView().sp - spA) > 0 && Math.abs(ch.getView().sp - sp0) < 1e-9);
  /* teclado: flecha crea mira y emite onCross */
  fire(cv, 'keydown', { key: 'ArrowLeft', shiftKey: false }); frames(2);
  assert.ok(crosses.length && crosses[crosses.length - 1] && crosses[crosses.length - 1].i === 11598);
  fire(cv, 'keydown', { key: 'Escape' }); frames(1);
  assert.equal(crosses[crosses.length - 1], null);
  /* complemento: draw, pointerDown consumido, tecla consumida */
  const log = []; const plugin = {
    draw(c, api) { log.push('draw'); api.axisPill('y', 100, '--accent-ink'); api.axisPill('x', bars[11590].t, '--accent-ink'); },
    pointerDown(p) { log.push('down:' + p.zone); return true; }, pointerMove() { log.push('move'); }, pointerUp() { log.push('up'); },
    hover() { return 'pointer'; }, key(e) { log.push('key:' + e.key); return e.key === 'q'; }, dblclick() { log.push('dbl'); return true; }
  };
  const detach = ch.attach(plugin); frames(2);
  assert.ok(log.indexOf('draw') >= 0);
  const rr = ch.getView().r;
  fire(cv, 'pointerdown', { pointerId: 4, pointerType: 'mouse', button: 0, clientX: 300, clientY: 100 });
  fire(cv, 'pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 350, clientY: 100 });
  fire(cv, 'pointerup', { pointerId: 4, pointerType: 'mouse', button: 0, clientX: 350, clientY: 100 });
  assert.deepEqual(log.filter((x) => /^(down|move|up)/.test(x)), ['down:plot', 'move', 'up']);
  assert.equal(ch.getView().r, rr, 'el gesto del complemento no desplaza');
  fire(cv, 'keydown', { key: 'q' }); assert.ok(log.indexOf('key:q') >= 0);
  detach(); log.length = 0; frames(2); assert.equal(log.length, 0);
  assert.ok(views.length > 0 && views.every((x) => typeof x.fromT === 'number' && typeof x.nearStart === 'boolean'));
  ch.destroy();
});
test('humo: fundido, tipo velas, comparación %, paneles, live y keep', () => {
  const { host, ch, views } = mkChart();
  const bars = mkBars(400, utc('2025-01-01T00:00:00Z'), DAY), tf = { key: '1D', ms: DAY };
  ch.setData({ bars, intraday: false, tf }, { animate: 'sweep' }); frames(3);
  ch.setType('candles'); frames(3);
  ch.setOverlays([{ key: 'sma', color: 'A', values: bars.map((b) => b.c), band: { upper: bars.map((b) => b.c + 2), lower: bars.map((b) => b.c - 2) } }]); frames(2);
  ch.setPanes([{ key: 'rsi', label: 'RSI', min: 0, max: 100, guides: [30, 70], series: [{ values: bars.map((b, i) => 50 + (i % 20)), color: 'B' }] }]); frames(2);
  ch.setPanes([]);
  ch.setCompare([{ label: 'SPY', color: 'A', bars: mkBars(380, utc('2025-01-10T00:00:00Z'), DAY) }]); frames(3);
  ch.setCompare([]); frames(2);
  ch.live(bars[bars.length - 1].c + 3); frames(3);
  /* anteponer historia con keep: la hora del borde derecho no cambia */
  const before = ch.getView(); ch.setView({ bars: 60 }); frames(2);
  const v1 = ch.getView();
  const more = mkBars(200, utc('2024-01-01T00:00:00Z') - 0, DAY).slice(0, 200).map((b, i) => Object.assign({}, b, { t: bars[0].t - (200 - i) * DAY }));
  ch.setData({ bars: more.concat(bars), intraday: false, tf }, { animate: false, view: { keep: true } }); frames(2);
  const v2 = ch.getView();
  assert.ok(Math.abs(v2.toT - v1.toT) < 1 && Math.abs(v2.sp - v1.sp) < 1e-9, 'keep conserva toT y sp');
  assert.ok(Math.abs(v2.r - (v1.r + 200)) < 1e-9);
  /* from/to ida y vuelta */
  ch.setView({ from: bars[100].t, to: bars[199].t }, { animate: false }); frames(1);
  const v3 = ch.getView(); assert.ok(v3.toT >= bars[199].t - 1 && v3.toT <= bars[199].t + 1);
  assert.ok(before.fromT <= before.toT);
  ch.destroy();
});
test('humo: intradía con prev/prevFrom, tz de Nueva York y etiqueta de la mira', () => {
  const { ch, crosses } = mkChart();
  const bars = mkBars(78, utc('2026-03-02T14:30:00Z'), 3e5), tf = { key: '5m', ms: 3e5 };
  ch.setData({ bars, intraday: true, tz: 'America/New_York', prev: 99, prevFrom: 0, tf }, { view: { bars: 78 } }); frames(3);
  assert.equal(ch.coords().fmtTime(bars[0].t), 'lun 2 mar 2026 · 09:30');
  const v = ch.getView(); assert.ok(v.i0 <= 1 && v.i1 === 77);
  ch.destroy();
});

test('humo táctil: pellizco con dos dedos, toque corto muestra la mira y toque largo la mueve', async () => {
  const { ch, cv, crosses } = mkChart();
  const bars = mkBars(500, utc('2025-01-01T00:00:00Z'), DAY);
  ch.setData({ bars, intraday: false, tf: { key: '1D', ms: DAY } }, { view: { bars: 100 } }); frames(3);
  const sp0 = ch.getView().sp;
  fire(cv, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 300, clientY: 100 });
  fire(cv, 'pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 400, clientY: 100 });
  fire(cv, 'pointermove', { pointerId: 12, pointerType: 'touch', clientX: 500, clientY: 100 }); frames(2);
  assert.ok(ch.getView().sp > sp0, 'abrir los dedos acerca');
  fire(cv, 'pointerup', { pointerId: 12, pointerType: 'touch', clientX: 500, clientY: 100 });
  fire(cv, 'pointerup', { pointerId: 11, pointerType: 'touch', clientX: 300, clientY: 100 });
  /* toque corto */
  fire(cv, 'pointerdown', { pointerId: 13, pointerType: 'touch', clientX: 200, clientY: 100 });
  fire(cv, 'pointerup', { pointerId: 13, pointerType: 'touch', clientX: 200, clientY: 100 }); frames(2);
  assert.ok(crosses.length && crosses[crosses.length - 1]);
  /* toque largo: la mira sigue al dedo sin desplazar la ventana */
  const r0 = ch.getView().r;
  fire(cv, 'pointerdown', { pointerId: 14, pointerType: 'touch', clientX: 250, clientY: 100 });
  await new Promise((res) => setTimeout(res, 450));
  fire(cv, 'pointermove', { pointerId: 14, pointerType: 'touch', clientX: 320, clientY: 100 }); frames(2);
  assert.equal(ch.getView().r, r0);
  fire(cv, 'pointerup', { pointerId: 14, pointerType: 'touch', clientX: 320, clientY: 100 });
  ch.destroy();
});
test('rendimiento: cuadro con 11 600 velas alejadas al máximo (lienzo simulado) < 25 ms de media', () => {
  const { ch, cv } = mkChart();
  ch.setData({ bars: mkBars(11600, utc('1980-01-01T00:00:00Z'), DAY), intraday: false, tf: { key: '1D', ms: DAY } }, { view: { bars: 11600 }, animate: false }); frames(2);
  ch.setType('candles'); frames(2);
  assert.equal(ch.getView().sp, 0.4);
  const t0 = performance.now(); let k = 0;
  for (; k < 60; k++) { fire(cv, 'wheel', { clientX: 300, clientY: 100, deltaX: 40, deltaY: 0, deltaMode: 0 }); frames(1); }
  const ms = (performance.now() - t0) / k;
  assert.ok(ms < 25, 'media ' + ms.toFixed(2) + ' ms');
  ch.destroy();
});
