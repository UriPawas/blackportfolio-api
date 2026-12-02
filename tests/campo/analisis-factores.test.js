/* Radiografía de riesgo (campo/analisis.js → riskXray): un factor plano o duplicado no debe borrar los nueve factores.
   Carga el archivo REAL con un window simulado. Correr: node --test tests/campo/analisis-factores.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

const LAST = 300;
function rngMk(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function gauss(r) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
function camino(r, sd, p0) { const a = [p0]; for (let i = 1; i <= LAST; i++) a.push(a[i - 1] * Math.exp(sd * gauss(r))); return a; }

/* o.plano: nombres de mercados con cierre constante; o.copia: [nombre, de] mercado que repite la serie de otro */
function cargar(o) {
  o = o || {};
  const r = rngMk(7), M = {
    'S&P 500': camino(r, 0.010, 4000), 'Nasdaq 100': camino(r, 0.013, 14000), 'S&P/BMV IPC': camino(r, 0.009, 50000), 'USD/MXN': camino(r, 0.005, 18),
    'Bitcoin': camino(r, 0.03, 30000), 'Oro': camino(r, 0.007, 1900), 'Bono 10a EE. UU.': Array.from({ length: LAST + 1 }, () => 3 + 0.5 * gauss(r))
  };
  (o.plano || []).forEach(n => { M[n] = new Array(LAST + 1).fill(M[n][0]); });
  if (o.copia) M[o.copia[0]] = M[o.copia[1]].slice();
  const markets = Object.keys(M).map(sym => ({ sym, hist: M[sym] }));
  const dates = Array.from({ length: LAST + 1 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  /* dos activos: uno sigue al S&P, el otro al IPC; ambos con ruido propio */
  const sp = [], ipc = [];
  for (let i = 1; i <= LAST; i++) { sp.push(Math.log(M['S&P 500'][i] / M['S&P 500'][i - 1])); ipc.push(Math.log(M['S&P/BMV IPC'][i] / M['S&P/BMV IPC'][i - 1])); }
  const X = [sp.map(x => 1.1 * x + 0.004 * gauss(r)), ipc.map(x => 0.9 * x + 0.004 * gauss(r))].map(a => Float64Array.from(a));
  const cov = [[0.04, 0.01], [0.01, 0.05]].map(f => Float64Array.from(f));
  const inp = { k: 2, X, cov, assets: [{ ticker: 'AAA', w: 0.6, ccy: 'EUR', lc: 'EUR' }, { ticker: 'BBB', w: 0.4, ccy: 'EUR', lc: 'EUR' }] };
  const win = { CampoTracker: { dates, base: 'EUR', rates: () => ({}) }, CampoPfResumen: { calc: {} }, PORTIFY_DEMO: { markets }, CampoModel: { inputs: () => inp } };
  const ctx = vm.createContext({ window: win, document: { getElementById: () => null, addEventListener() { }, removeEventListener() { } }, localStorage: { getItem: () => null, setItem() { } },
    setTimeout, console, Math, Float64Array, Array, Object, JSON, Date, Promise });
  const file = path.join(__dirname, '../../campo/analisis.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win.CampoAnalisis;
}

test('control: con los factores sanos la regresión explica la cartera y reporta factores', () => {
  const x = cargar().riskXray({});
  assert.ok(x && x.r2 != null && x.r2 > 0.5, 'R² = ' + (x && x.r2));
  assert.equal(x.factors.length, 7);
});

test('un factor plano (cierre constante) se descarta y los demás siguen: antes XᵀX singular → r2 null y factors []', () => {
  const x = cargar({ plano: ['Oro'] }).riskXray({});
  assert.ok(x.r2 != null && x.r2 > 0.5, 'R² = ' + x.r2);
  assert.equal(x.factors.length, 6);
  assert.ok(!x.factors.some(f => f.name === 'Oro'), 'el factor plano no aparece');
  assert.ok(x.factors.every(f => isFinite(f.beta) && isFinite(f.t) && isFinite(f.share)));
});

test('dos factores idénticos (singular por colinealidad exacta) ya no borran la regresión: el Ridge la mantiene', () => {
  /* 'Bitcoin' repite al S&P: con λ = 0 la matriz es singular; con λ = 1e-6 se invierte y la carga se reparte */
  const x = cargar({ copia: ['Bitcoin', 'S&P 500'] }).riskXray({});
  assert.ok(x.r2 != null && x.r2 > 0.5, 'R² = ' + x.r2);
  assert.equal(x.factors.length, 7);
  const sp = x.factors.find(f => f.name === 'S&P 500'), bt = x.factors.find(f => f.name === 'Bitcoin');
  assert.ok(Math.abs(sp.beta - bt.beta) < 1e-3, 'la carga se reparte por igual: ' + sp.beta + ' vs ' + bt.beta);
  assert.ok(Math.abs(sp.beta + bt.beta - 0.66) < 0.1, 'y suma lo que el S&P cargaba solo (0.6 × 1.1): ' + (sp.beta + bt.beta));
});
