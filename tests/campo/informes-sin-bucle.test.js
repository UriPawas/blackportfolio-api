/* Regresión: abrir Informes congelaba el navegador (dic-2026).
   Causa: cuando la moneda del portafolio difiere de T.base (Demo: consolidado en USD, "principal" en MXN) inBase() llamaba T.setBase(want, true) y,
   al salir, T.setBase(prev, true). setBase SIGUE emitiendo 'change'; pf-resumen.applyDefinition re-emitía otro 'change' (type 'ret') sin `quiet`; el
   tragaerrores de emit se comía el RangeError; e informes.js volvía a llamar renderLanding() dentro de cada uno → bucle O(D²) construyendo informes.
   Aquí se ejercita el código REAL: report-model.js e informes.js completos (con un DOM mínimo) y, extraídos del fuente, T.withBase (tracker.js) y
   applyDefinition (pf-resumen.js). El tracker es un doble que reproduce lo que emite el de producción (setBase asigna y luego emite).
   Correr: node --test tests/campo/informes-sin-bucle.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

const ROOT = path.join(__dirname, '../..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\r\n').join('\n'); /* los fuentes pueden venir con CRLF */

/* ───────── extracción del código real ───────── */
const WITHBASE = (src('campo/tracker.js').match(/  T\.withBase = function[\s\S]*?\n  \};\n/) || [])[0];
function funcionDe(archivo, nombre) { /* texto de `function nombre(...) { ... }` por llaves balanceadas (sin cadenas con llaves en estas funciones) */
  const t = src(archivo), i = t.indexOf('function ' + nombre + '(');
  assert.ok(i >= 0, 'no se encontró ' + nombre + ' en ' + archivo);
  let n = 0, j = t.indexOf('{', i);
  for (; j < t.length; j++) { if (t[j] === '{') n++; else if (t[j] === '}' && --n === 0) break; }
  return t.slice(i, j + 1);
}
const APPLY_DEF = ['retOf', 'same', 'applyDefinition'].map(n => funcionDe('campo/pf-resumen.js', n)).join('\n');
function crearApplyDefinition(ledgers) { return new Function('ledgers', 'var applying = false;\n' + APPLY_DEF + '\nreturn applyDefinition;')(ledgers); }

/* ───────── escenario Demo ───────── */
function elemento() {
  return { hidden: false, dataset: {}, style: { setProperty() { } }, className: '', textContent: '', innerHTML: '', value: '', disabled: false,
    classList: { contains: () => false, add() { }, remove() { }, toggle() { } }, children: [],
    addEventListener() { }, removeEventListener() { }, setAttribute() { }, getAttribute: () => null, hasAttribute: () => false, focus() { }, select() { },
    closest: () => null, querySelector: () => elemento(), querySelectorAll: () => [], getBoundingClientRect: () => ({}) };
}

/* o.conWithBase: instala el T.withBase real del tracker; sin él, inBase cae al par setBase/setBase de siempre */
function escenario(o) {
  o = o || {};
  const dates = Array.from({ length: 252 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const cuenta = { builds: 0, changes: 0 };
  const listeners = { change: [] };
  const fxSeries = new Float64Array(252).fill(1 / 18);
  const D = { base: 'USD' };
  const T = { base: 'USD', dates, fx: { usdmxn: 18, foreign: 'MXN', series: fxSeries }, portfolios: [], total: null, txVersion: 0, limit: { plan: 'Investor' }, readonly: false };
  const BASE = { principal: { id: 'principal' } };
  const REAL = {}, okCcy = c => c === 'MXN' || c === 'USD';
  const build = spec => ({ id: spec.id, name: 'Principal', slot: 1, color: 'var(--pf-1)', currency: 'MXN', value: 1000, base: T.base, ret: { amt: 0, pct: 0 } });
  const recompute = () => { T.total = { base: T.base, ret: { amt: 0, pct: 0 } }; };
  const applyFx = () => { fxSeries.fill(T.base === 'USD' ? 1 / 18 : 18); T.fx.usdmxn = fxSeries[251]; T.fx.foreign = T.base === 'USD' ? 'MXN' : 'USD'; };
  /* como el tracker real: tragaerrores y, aquí, un tope que corta una cascada para que una versión con bucle FALLE en vez de colgar la prueba */
  T.emit = (evt, p) => { if (cuenta.builds > 50) return; if (evt === 'change') cuenta.changes++; (listeners[evt] || []).slice().forEach(fn => { try { fn(p); } catch (e) { } }); };
  T.on = (evt, fn) => { (listeners[evt] = listeners[evt] || []).push(fn); };
  T.get = id => T.portfolios.filter(p => p.id === id)[0] || null;
  T.viewCcy = id => id === 'todos' ? 'USD' : 'MXN';
  T.rate = () => 1; T.rates = () => null;
  T.setBase = (B, quiet) => { if (B === T.base) return false; T.base = B; D.base = B; applyFx(); T.portfolios[0] = build(BASE.principal); T.txVersion++; recompute(); T.emit('change', { type: 'base', base: B, quiet: !!quiet }); return true; };
  T.portfolios.push(build(BASE.principal)); recompute();
  const original = { pf: T.portfolios[0], total: T.total };
  let cache = null;
  if (o.conWithBase) {
    assert.ok(WITHBASE, 'tracker.js debe definir T.withBase');
    cache = new Function('T', 'REAL', 'okCcy', 'D', 'fxSeries', 'applyFx', 'BASE', 'build', 'recompute',
      'var mxnCache = { orig: 1 };\n' + WITHBASE + '\nreturn function () { return mxnCache; };')(T, REAL, okCcy, D, fxSeries, applyFx, BASE, build, recompute);
  }
  /* pf-resumen real: cada reconstrucción deja p.ret distinto de la definición y vuelve a emitir 'change' (type 'ret') */
  const applyDefinition = crearApplyDefinition(() => ({ parts: [{ gain: 5, dep: 100 }], gain: 5, dep: 100 }));
  T.on('change', ev => applyDefinition(T, ev));

  const eventos = {}, root = Object.assign(elemento(), { id: 'secInformes' });
  const win = { PORTIFY_DEMO: { fmt: { sym: () => '$' }, markets: [] }, CampoTracker: T, CampoPfResumen: { calc: {} }, CAMPO_REAL: { demo: true }, CampoPfDesempeno: {},
    CampoModel: { ledger() { cuenta.builds++; throw new Error('ledger de prueba'); }, dividends() { return { projected: [] }; } },
    addEventListener(t, fn) { (eventos[t] = eventos[t] || []).push(fn); } };
  const doc = { getElementById: id => id === 'secInformes' ? root : null, body: { dataset: { view: 'app' } }, readyState: 'complete', addEventListener() { }, createElement: elemento };
  const ctx = vm.createContext({ window: win, document: doc, location: { hash: '#informes' }, localStorage: { getItem: () => null, setItem() { } }, console,
    MutationObserver: class { observe() { } }, performance: { now: () => 0 }, requestAnimationFrame() { return 1; }, cancelAnimationFrame() { }, setTimeout, clearTimeout, CustomEvent: function () { } });
  for (const f of ['campo/report-model.js', 'campo/informes.js']) vm.runInContext(src(f), ctx, { filename: f });
  assert.ok(win.CampoReport && win.CampoInformes, 'report-model.js e informes.js deben cargar con el doble');
  return { T, D, fxSeries, cuenta, original, root, cache, win };
}

/* ───────── pruebas ───────── */
test('con T.withBase: abrir Informes construye UNA vez, no emite ningún change y la app queda como estaba', () => {
  const e = escenario({ conWithBase: true });
  assert.equal(e.cuenta.builds, 1, 'builds = ' + e.cuenta.builds);
  assert.equal(e.cuenta.changes, 0, 'eventos change = ' + e.cuenta.changes);
  assert.equal(e.T.base, 'USD'); assert.equal(e.D.base, 'USD');
  assert.equal(e.T.portfolios[0], e.original.pf, 'el portafolio original vuelve tal cual (misma referencia)');
  assert.equal(e.T.total, e.original.total);
  assert.equal(e.T.fx.foreign, 'MXN'); assert.equal(e.T.fx.usdmxn, 18); assert.equal(e.fxSeries[0], 1 / 18);
  assert.equal(e.cache().orig, 1, 'la caché de MXN vuelve');
});

test('sin T.withBase (cae a setBase/setBase): sigue siendo UNA construcción aunque setBase y applyDefinition emitan', () => {
  const e = escenario({ conWithBase: false });
  assert.equal(e.cuenta.builds, 1, 'builds = ' + e.cuenta.builds);
  assert.equal(e.T.base, 'USD', 'setBase(prev) devuelve la base');
});

test('la portada ignora ret/quiet/hover y mientras pinta; un cambio real la repinta UNA vez', () => {
  for (const conWithBase of [true, false]) {
    const e = escenario({ conWithBase });
    e.root.dataset.mode = 'landing';
    const base = e.cuenta.builds;
    e.T.emit('change', { type: 'ret' }); e.T.emit('change', { type: 'ret', quiet: true }); e.T.emit('change', { type: 'base', quiet: true }); e.T.emit('change', { type: 'hover' });
    assert.equal(e.cuenta.builds, base, 'ret / quiet / hover no repintan (conWithBase=' + conWithBase + ')');
    e.T.emit('change', { type: 'tx', id: 'principal' });
    assert.equal(e.cuenta.builds, base + 1, 'un movimiento real repinta una vez (conWithBase=' + conWithBase + '): ' + e.cuenta.builds);
    e.root.hidden = true; e.T.emit('change', { type: 'tx' });
    assert.equal(e.cuenta.builds, base + 1, 'oculta la sección no repinta');
  }
});

test('withBase restaura TODO aunque fn lance, y dentro de fn la base, los portafolios y el total son los de B', () => {
  const e = escenario({ conWithBase: true });
  let visto = null;
  assert.throws(() => e.T.withBase('MXN', () => { visto = { base: e.T.base, pf: e.T.get('principal').base, total: e.T.total.base, d: e.D.base, fx: e.fxSeries[0], foreign: e.T.fx.foreign }; throw new Error('boom'); }), /boom/);
  assert.deepEqual(visto, { base: 'MXN', pf: 'MXN', total: 'MXN', d: 'MXN', fx: 18, foreign: 'USD' });
  assert.equal(e.T.base, 'USD'); assert.equal(e.T.portfolios[0], e.original.pf); assert.equal(e.T.total, e.original.total); assert.equal(e.fxSeries[0], 1 / 18);
  assert.equal(e.cuenta.changes, 0, 'withBase nunca emite');
  assert.equal(e.T.withBase('USD', () => 'mismo'), 'mismo', 'misma moneda: solo corre fn');
});

test('applyDefinition propaga quiet al re-emitir el cambio de rendimiento', () => {
  const emitidos = [];
  const T = { portfolios: [{ ret: { amt: 0, pct: 0 } }], total: { ret: { amt: 0, pct: 0 } }, emit: (n, p) => emitidos.push(p) };
  const apply = crearApplyDefinition(() => ({ parts: [{ gain: 5, dep: 100 }], gain: 5, dep: 100 }));
  apply(T, { type: 'base', quiet: true });
  assert.deepEqual(emitidos, [{ type: 'ret', quiet: true }]);
  T.portfolios[0].ret = { amt: 0, pct: 0 };
  apply(T);
  assert.deepEqual(emitidos[1], { type: 'ret', quiet: false });
});

test('main.html sube CAMPO_V para que el navegador no sirva los módulos viejos', () => {
  const v = +(/CAMPO_V = '(\d+)'/.exec(src('main.html')) || [])[1];
  assert.ok(v >= 58, 'CAMPO_V = ' + v);
});
