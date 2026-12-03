/* Capa de dibujo de Mercados (campo/mercados-draw.js). Carga el archivo REAL con un window/localStorage simulados.
   Correr: node --test tests/campo/mercados-draw.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

function cargar(ls) {
  const win = { localStorage: ls };
  const ctx = vm.createContext({ window: win, console, Math, Array, Object, JSON, Intl, String, Number, Date, isFinite, parseFloat, setTimeout, clearTimeout });
  const file = path.join(__dirname, '../../campo/mercados-draw.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win.CampoMktDraw;
}
function lsMk(init) {
  const m = {}; if (init) Object.keys(init).forEach(k => { m[k] = init[k]; });
  return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: k => { delete m[k]; }, _m: m };
}
const J = o => JSON.parse(JSON.stringify(o));
const esperar = ms => new Promise(r => setTimeout(r, ms));
const cerca = (a, b, e) => assert.ok(Math.abs(a - b) <= (e || 1e-9), a + ' ≈ ' + b);

/* ---------- puras ---------- */
test('retroceso: de mínimo a máximo, 0 queda en el máximo y 1 en el mínimo', () => {
  const D = cargar(lsMk()), T = D._t;
  const lv = T.fibLevels({ t: 1, p: 100 }, { t: 2, p: 200 });   // P1 = mínimo, P2 = máximo
  assert.deepEqual(J(lv.map(e => e.l)), [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]);
  const por = {}; lv.forEach(e => { por[e.l] = e.p; });
  cerca(por[0], 200); cerca(por[1], 100); cerca(por[0.5], 150); cerca(por[0.618], 200 + (100 - 200) * 0.618); cerca(por[0.618], 138.2);
  cerca(por[2.618], 200 - 100 * 2.618);
  // de máximo a mínimo es el espejo: 0 en el mínimo
  const lv2 = T.fibLevels(200, 100); cerca(lv2[0].p, 100); cerca(lv2[6].p, 200);
});
test('extensión: precio(l) = pC + (pB − pA)·l', () => {
  const T = cargar(lsMk())._t;
  const lv = T.extLevels({ p: 100 }, { p: 150 }, { p: 125 });
  assert.deepEqual(J(lv.map(e => e.l)), [0, 0.382, 0.5, 0.618, 1, 1.272, 1.618, 2, 2.618]);
  const por = {}; lv.forEach(e => { por[e.l] = e.p; });
  cerca(por[0], 125); cerca(por[1], 175); cerca(por[0.618], 125 + 50 * 0.618); cerca(por[1.618], 205.9); cerca(por[2.618], 125 + 50 * 2.618);
  const baja = T.extLevels(150, 100, 125);   // movimiento a la baja → objetivos hacia abajo
  cerca(baja[4].p, 75);
});
test('fmtSpan en español', () => {
  const f = cargar(lsMk())._t.fmtSpan, M = 60000, H = 3600000, D = 86400000;
  assert.equal(f(45 * M), '45 min');
  assert.equal(f(6 * H + 30 * M), '6 h 30 min');
  assert.equal(f(2 * H), '2 h');
  assert.equal(f(12 * D), '12 días');
  assert.equal(f(1 * D), '1 día');
  assert.equal(f(90 * D), '3 meses');
  assert.equal(f(32 * D), '1 mes 2 días');
  assert.equal(f(425 * D), '1 año 2 meses');
  assert.equal(f(365 * D), '1 año');
  assert.equal(f(-45 * M), '45 min');
});
test('distancia punto-segmento', () => {
  const T = cargar(lsMk())._t;
  cerca(T.distToSegment(5, 5, 0, 0, 10, 0), 5);        // proyección dentro
  cerca(T.distToSegment(-3, 4, 0, 0, 10, 0), 5);       // más allá del extremo → distancia al extremo
  cerca(T.distToSegment(13, 4, 0, 0, 10, 0), 5);
  cerca(T.distToSegment(1, 1, 2, 2, 2, 2), Math.SQRT2); // segmento degenerado
  cerca(T.distToSegment(0, 0, -5, -5, 5, 5), 0);
  assert.equal(T.hitSegment(5, 5.5, 0, 0, 10, 0, 6), true);
  assert.equal(T.hitSegment(5, 7, 0, 0, 10, 0, 6), false);
});

/* ---------- escena simulada: escala lineal ---------- */
function mundo(D, opts) {
  opts = opts || {};
  const bars = []; for (let i = 0; i < 200; i++) bars.push({ t: i * 60000, o: 50 + i * 0.1, h: 55 + i * 0.1, l: 45 + i * 0.1, c: 52 + i * 0.1 });
  const X = t => 20 + (t / 60000) * 8, T = x => ((x - 20) / 8) * 60000;
  const Y = p => 300 - 2 * p, P = y => (300 - y) / 2;
  const R = { x0: 0, x1: 800, y0: 0, y1: 300, w: 800, h: 300, axisW: 60, timeY: 320 };
  const calls = { lock: [], redraw: 0, pills: [] };
  const api = {
    rect: () => R, n: () => bars.length, bars: () => bars, tf: () => ({ key: '1m', ms: 60000 }),
    timeToIndex: t => t / 60000, indexToTime: f => f * 60000, timeToX: X, xToTime: T, indexToX: f => 20 + f * 8, xToIndex: x => (x - 20) / 8,
    priceToY: Y, yToPrice: P,
    barAtX: x => { const i = Math.max(0, Math.min(bars.length - 1, Math.round((x - 20) / 8))); return { i, bar: bars[i] }; },
    isPct: () => !!opts.pct, rgba: (s, a) => 'rgba(0,0,0,' + a + ')', font: (px, w) => (w || 400) + ' ' + px + 'px sans-serif',
    fmtPrice: v => v.toFixed(2), fmtPct: v => v.toFixed(2) + '%', fmtTime: t => String(t),
    axisPill: (ax, v, s) => { calls.pills.push([ax, v]); },
    lockTouch: on => { calls.lock.push(on); }, redraw: () => { calls.redraw++; }
  };
  const chart = { plugin: null, coords: () => api, attach(pl) { chart.plugin = pl; return () => { chart.plugin = null; }; } };
  const estados = [];
  const ls = opts.ls || lsMk();
  const D2 = cargar(ls);
  const inst = D2.create(chart, { onState: s => estados.push(s) });
  return { D: D2, inst, chart, api, calls, estados, ls, X, T, Y, P, pl: () => chart.plugin };
}
const ev = (x, y, o) => Object.assign({ x, y, zone: 'plot', touch: false, button: 0, shift: false, ctrl: false, alt: false }, o || {});
const tecla = (key, o) => Object.assign({ key, preventDefault() { this._pd = true; } }, o || {});

test('imán: ajusta al O/H/L/C más cercano en px si está a ≤ 40 px', () => {
  const W = mundo(), T = W.D._t, b = W.api.bars()[10];   // vela 10 en x = 100
  const x = 100, yH = W.Y(b.h);
  const s = T.snap(W.api, x + 2, yH - 3, 40);
  assert.equal(s.t, b.t); cerca(s.p, b.h);
  const s2 = T.snap(W.api, x, W.Y(b.l) - 3, 40); cerca(s2.p, b.l);
  assert.equal(T.snap(W.api, x, W.Y(b.h) - 100, 40), null, 'muy lejos del extremo');
  const s3 = T.snap(W.api, x, W.Y(b.c) + 1, 40); cerca(s3.p, b.c);
});

test('parseStore tolera basura y poda dibujos inválidos', () => {
  const T = cargar(lsMk())._t, vacio = '{"v":1,"magnet":false,"hidden":false,"sym":{}}';
  ['', 'no es json', 'null', '[]', '5', '"x"', '{"v":2,"sym":{"A":{"at":1,"d":[]}}}', '{"sym":5}', undefined, null, 7].forEach(x => {
    assert.equal(JSON.stringify(T.parseStore(x)), vacio, String(x));
  });
  const raw = { v: 1, magnet: true, hidden: 'sí', sym: {
    AAPL: { at: 5, d: [
      { id: 'a', k: 'fib', p: [{ t: 1, p: 2 }, { t: 3, p: 4 }] },
      { id: 'b', k: 'fib', p: [{ t: 1, p: 2 }] },                  // pocos puntos
      { id: 'c', k: 'zzz', p: [{ t: 1, p: 2 }] },                  // herramienta desconocida
      { id: 'd', k: 'measure', p: [{ t: 1, p: 2 }, { t: 3, p: 4 }] }, // no se guarda
      { id: 'e', k: 'hline', p: [{ t: 'x', p: 2 }] },              // no numérico
      { id: 'f', k: 'hline', p: [{ t: 1, p: NaN }] },
      null, 5, 'x',
      { id: 'a', k: 'hline', p: [{ t: 9, p: 9 }] }                  // id repetido → se renombra
    ] },
    MAL: 7, VACIO: { at: 3, d: [] }, OTRO: { at: 'x', d: 'no' }
  } };
  const s = T.parseStore(JSON.stringify(raw));
  assert.equal(s.magnet, true); assert.equal(s.hidden, false);
  assert.deepEqual(J(Object.keys(s.sym)), ['AAPL']);
  assert.equal(s.sym.AAPL.d.length, 2);
  assert.equal(s.sym.AAPL.d[0].k, 'fib'); assert.equal(s.sym.AAPL.d[1].k, 'hline');
  assert.notEqual(s.sym.AAPL.d[1].id, s.sym.AAPL.d[0].id);
});

test('poda LRU: 30 símbolos y 60 dibujos por símbolo', () => {
  const T = cargar(lsMk())._t, sym = {};
  for (let i = 0; i < 35; i++) sym['S' + i] = { at: 1000 + i, d: [{ id: 'x' + i, k: 'hline', p: [{ t: 1, p: i + 1 }] }] };
  const muchos = []; for (let i = 0; i < 80; i++) muchos.push({ id: 'm' + i, k: 'hline', p: [{ t: i, p: 1 }] });
  sym.S34.d = muchos;
  const s = T.parseStore({ v: 1, sym });
  const ks = Object.keys(s.sym);
  assert.equal(ks.length, 30);
  assert.ok(!ks.includes('S0') && !ks.includes('S4') && ks.includes('S5') && ks.includes('S34'), 'se descartan los de at más viejo');
  assert.equal(s.sym.S34.d.length, 60);
  assert.equal(s.sym.S34.d[59].id, 'm79', 'conserva los más recientes');
  const p = T.pruneStore({ sym: { A: { at: 1, d: [] }, B: { at: 2, d: [{ id: 'q', k: 'hline', p: [{ t: 1, p: 1 }] }] } } });
  assert.deepEqual(J(Object.keys(p.sym)), ['B'], 'los símbolos sin dibujos se omiten');
});

/* ---------- integración ---------- */
test('Fibonacci: dos pointerDown/pointerUp → guardado con {t,p} correctos, seleccionado, Supr y deshacer', async () => {
  const W = mundo(), { inst, pl, estados } = W;
  inst.setSymbol('AAPL');
  inst.setTool('fib');
  assert.equal(inst.state().tool, 'fib');
  assert.equal(W.calls.lock[W.calls.lock.length - 1], true, 'lockTouch con herramienta activa');

  // clic-clic: P1 en (100,200) y P2 en (300,100)
  assert.equal(pl().pointerDown(ev(100, 200)), true);
  pl().pointerUp(ev(100, 200));
  assert.equal(inst.state().count, 0, 'aún se está trazando');
  pl().hover(ev(200, 150));
  assert.equal(pl().pointerDown(ev(300, 100)), true);
  pl().pointerUp(ev(300, 100));

  let s = inst.state();
  assert.equal(s.count, 1); assert.equal(s.selected, true); assert.equal(s.tool, 'cursor');
  assert.ok(estados.length >= 1 && estados[estados.length - 1].selected === true);

  await esperar(320);
  const guardado = JSON.parse(W.ls.getItem('campo.mkt.draw.v1'));
  assert.equal(guardado.v, 1);
  const d = guardado.sym.AAPL.d;
  assert.equal(d.length, 1); assert.equal(d[0].k, 'fib');
  assert.equal(d[0].p.length, 2);
  cerca(d[0].p[0].t, W.T(100), 1); cerca(d[0].p[0].p, 50);
  cerca(d[0].p[1].t, W.T(300), 1); cerca(d[0].p[1].p, 100);

  // dibuja sin lanzar y pinta niveles
  const ops = []; const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => { ops.push(k); }), set: (t, k, v) => { t[k] = v; return true; } });
  ctx.measureText = () => ({ width: 40 });
  pl().draw(ctx, W.api);
  assert.ok(ops.includes('clip') && ops.includes('fillText'));
  assert.ok(W.calls.pills.some(c => c[0] === 'y'), 'píldoras de precio de las anclas');

  // Supr borra
  const k = tecla('Delete');
  assert.equal(pl().key(k), true);
  assert.equal(inst.state().count, 0); assert.equal(inst.state().selected, false);
  // Ctrl+Z lo regresa
  assert.equal(pl().key(tecla('z', { ctrlKey: true })), true);
  assert.equal(inst.state().count, 1);
  // undo() de la API: borra y regresa el estado anterior (sin dibujo)
  assert.equal(inst.undo(), true);
  assert.equal(inst.state().count, 0);
  assert.equal(inst.undo(), false);
  inst.destroy();
  assert.equal(JSON.parse(W.ls.getItem('campo.mkt.draw.v1')).sym.AAPL, undefined, 'sin dibujos el símbolo se quita');
});

test('arrastrar-soltar para 2 puntos, mover el cuerpo, editar un ancla, imán y coordenadas {t,p}', () => {
  const W = mundo(), { inst, pl } = W;
  inst.setSymbol('MSFT'); inst.setTool('trend');
  assert.equal(pl().pointerDown(ev(100, 200)), true);
  pl().pointerMove(ev(200, 150)); pl().pointerMove(ev(300, 100));
  pl().pointerUp(ev(300, 100));
  assert.equal(inst.state().count, 1, 'arrastrar-soltar fija P2');
  assert.equal(inst.state().tool, 'cursor');
  // hover sobre el cuerpo seleccionado y sobre un ancla
  assert.equal(pl().hover(ev(200, 150)), 'move');
  assert.equal(pl().hover(ev(100, 200)), 'grab');
  assert.equal(pl().hover(ev(200, 260)), null);
  // clic en vacío: quita selección y deja pasar el gesto (false)
  assert.equal(pl().pointerDown(ev(200, 260)), false);
  assert.equal(inst.state().selected, false);
  assert.equal(pl().hover(ev(200, 150)), 'pointer');
  // seleccionar y mover el cuerpo 40 px a la derecha y 20 px abajo
  assert.equal(pl().pointerDown(ev(200, 150)), true);
  pl().pointerMove(ev(240, 170)); pl().pointerUp(ev(240, 170));
  assert.equal(inst.state().selected, true);
  assert.equal(pl().hover(ev(240, 170)), 'move');
  // la línea ahora pasa por (240,170); en (200,150) ya no hay nada (y se quita la selección)
  assert.equal(pl().hover(ev(200, 150)), null);
  assert.equal(pl().pointerDown(ev(200, 150)), false);
  // deshacer regresa al trazo original
  inst.undo();
  assert.equal(pl().hover(ev(200, 150)), 'pointer');
  // tolerancia táctil mayor: a 12 px de la línea no se toca con ratón pero sí con dedo
  assert.equal(pl().hover(ev(200, 150 + 12)), null);
  assert.equal(pl().pointerDown(ev(200, 150 + 12, { touch: true })), true);
  pl().pointerUp(ev(200, 162, { touch: true }));
  assert.equal(inst.state().selected, true);
  // imán: Ctrl lo invierte
  inst.setMagnet(true); inst.setTool('hline');
  pl().pointerDown(ev(100, W.Y(55) - 4)); pl().pointerUp(ev(100, W.Y(55) - 4));
  const sel = inst.state(); assert.equal(sel.count, 2);
  inst.destroy();
});

test('medir: Shift + arrastrar en Cursor; no se guarda y Esc lo quita', async () => {
  const W = mundo(), { inst, pl } = W;
  inst.setSymbol('NVDA');
  assert.equal(pl().pointerDown(ev(100, 200, { shift: true })), true);
  pl().pointerMove(ev(260, 120, { shift: true })); pl().pointerUp(ev(260, 120, { shift: true }));
  assert.equal(inst.state().count, 0, 'medir no cuenta como dibujo');
  const ops = []; const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => { ops.push([k, a[0]]); }), set: (t, k, v) => { t[k] = v; return true; } });
  ctx.measureText = () => ({ width: 80 });
  pl().draw(ctx, W.api);
  const textos = ops.filter(o => o[0] === 'fillText').map(o => o[1]);
  assert.ok(textos.some(t => /^▲ \+40\.00 \(\+80,00 %\)$/.test(t) || /^▲ \+40\.00 \(\+80\.00 %\)$/.test(t)), JSON.stringify(textos));
  assert.ok(textos.some(t => /^20 velas · 20 min$/.test(t)), JSON.stringify(textos));
  assert.equal(pl().key(tecla('Escape')), true);
  const ops2 = []; const ctx2 = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => { ops2.push(k); }), set: (t, k, v) => { t[k] = v; return true; } });
  pl().draw(ctx2, W.api);
  assert.ok(!ops2.includes('fillText'));
  await esperar(300);
  const g0 = W.ls.getItem('campo.mkt.draw.v1'); assert.ok(g0 == null || Object.keys(JSON.parse(g0).sym).length === 0, 'nada que guardar');
});

test('persistencia por símbolo, atajos Alt+T/Alt+F, Esc, modo comparación y datos existentes', async () => {
  const previo = JSON.stringify({ v: 1, magnet: true, hidden: false, sym: { TSLA: { at: 1, d: [{ id: 'z', k: 'hline', p: [{ t: 600000, p: 70 }] }] } } });
  const W = mundo(null, { ls: lsMk({ 'campo.mkt.draw.v1': previo }) });
  const { inst, pl } = W;
  assert.equal(inst.state().magnet, true, 'el imán se restaura');
  inst.setSymbol('TSLA'); assert.equal(inst.state().count, 1);
  inst.setSymbol('AAPL'); assert.equal(inst.state().count, 0);
  assert.equal(pl().key(tecla('t', { altKey: true })), true); assert.equal(inst.state().tool, 'trend');
  assert.equal(pl().key(tecla('f', { altKey: true })), true); assert.equal(inst.state().tool, 'fib');
  assert.equal(pl().key(tecla('h', { altKey: true })), true); assert.equal(inst.state().tool, 'hline');
  // Esc: cancela trazo → vuelve a Cursor
  pl().pointerDown(ev(50, 50)); pl().pointerUp(ev(50, 50));      // hline se fija al soltar
  assert.equal(inst.state().count, 1);
  assert.equal(pl().key(tecla('Escape')), true); assert.equal(inst.state().selected, false);
  assert.equal(pl().key(tecla('Escape')), false, 'ya en Cursor sin nada: no consume');
  // setEnabled(false): no consume nada
  inst.setEnabled(false);
  assert.equal(inst.state().enabled, false);
  assert.equal(pl().pointerDown(ev(50, 50)), false);
  assert.equal(pl().hover(ev(50, 50)), null);
  assert.equal(pl().key(tecla('t', { altKey: true })), false);
  const ops = []; const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => { ops.push(k); }), set: (t, k, v) => { t[k] = v; return true; } });
  pl().draw(ctx, W.api); assert.equal(ops.length, 0, 'no pinta');
  inst.setEnabled(true);
  // clearAll → undo
  assert.equal(inst.clearAll(), 1); assert.equal(inst.state().count, 0);
  assert.equal(inst.undo(), true); assert.equal(inst.state().count, 1);
  // ocultos: no se pintan ni se tocan
  inst.setHidden(true);
  assert.equal(pl().hover(ev(100, W.Y(70))), null);
  inst.destroy();
  const g = JSON.parse(W.ls.getItem('campo.mkt.draw.v1'));
  assert.equal(g.hidden, true); assert.equal(g.magnet, true);
  assert.equal(g.sym.TSLA.d.length, 1); assert.equal(g.sym.AAPL.d.length, 1);
  assert.equal(W.pl(), null, 'destroy desengancha el complemento');
});

test('isPct(): el complemento no pinta ni consume', () => {
  const W = mundo(null, { pct: true });
  W.inst.setSymbol('X'); W.inst.setTool('trend');
  assert.equal(W.pl().pointerDown(ev(10, 10)), false);
  assert.equal(W.pl().hover(ev(10, 10)), null);
});

test('deshacer: máximo 20 instantáneas por símbolo', () => {
  const W = mundo(), { inst, pl } = W;
  inst.setSymbol('U');
  for (let i = 0; i < 25; i++) { inst.setTool('hline'); pl().pointerDown(ev(50, 20 + i * 5)); pl().pointerUp(ev(50, 20 + i * 5)); }
  assert.equal(inst.state().count, 25);
  let n = 0; while (inst.undo()) n++;
  assert.equal(n, 20); assert.equal(inst.state().count, 5);
});

test('TOOLS e ICONS completos', () => {
  const D = cargar(lsMk());
  assert.deepEqual(J(D.TOOLS.map(t => t.key)), ['cursor', 'trend', 'ray', 'hline', 'rect', 'channel', 'fib', 'fibext', 'measure']);
  assert.deepEqual(J(D.TOOLS.map(t => t.pts)), [0, 2, 2, 1, 2, 3, 2, 3, 2]);
  ['cursor', 'trend', 'ray', 'hline', 'rect', 'channel', 'fib', 'fibext', 'measure', 'magnet', 'eye', 'eyeOff', 'trash', 'clear'].forEach(k => {
    assert.ok(/^<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">/.test(D.ICONS[k]), k);
  });
});
