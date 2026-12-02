/* Pruebas de estrés (CampoModel.stress): dominio de los choques y moneda del deslizador; y el rango vertical del Monte Carlo sin dinero.
   Correr: node --test tests/campo/pf-model-estres.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const { cargar } = require('./pf-harness.js');

const cartera = base => cargar({ base, assets: [
  { ticker: 'VOO', ck: 'eq-us', ccy: 'USD', sigma: 0.17, rho: 0, w: 0.4 },
  { ticker: 'WALMEX.MX', ck: 'eq-mx', ccy: 'MXN', sigma: 0.22, rho: 0, w: 0.3 },
  { ticker: 'SAP', ck: 'eq-us', ccy: 'EUR', sigma: 0.2, rho: 0, w: 0.3 }] });
const fila = (r, tk) => r.rows.find(x => x.ticker === tk);

test('deslizador de tipo de cambio en base EUR: mueve lo rotulado (USD/EUR), no lo que está en pesos', () => {
  const { M, inp } = cartera('EUR');
  const r = M.stress(inp, { id: 'custom', name: 'x', sh: { fxBase: 0.2 } });
  assert.ok(Math.abs(fila(r, 'VOO').mxn - 0.2) < 1e-9, 'lo que está en dólares sube 20 %: ' + fila(r, 'VOO').mxn);
  assert.equal(fila(r, 'WALMEX.MX').mxn, 0, 'antes: +20 % también en pesos');
  assert.equal(fila(r, 'SAP').mxn, 0, 'lo que ya está en la base no se mueve');
});

test('deslizador en base USD sigue moviendo el peso, y en base MXN sigue siendo un choque del peso (las demás monedas se mueven como el dólar)', () => {
  const u = cartera('USD'), ru = u.M.stress(u.inp, { id: 'custom', name: 'x', sh: { fxBase: 0.1 } });
  assert.ok(Math.abs(fila(ru, 'WALMEX.MX').mxn - 0.1) < 1e-9, 'peso +10 % frente al dólar');
  assert.equal(fila(ru, 'VOO').mxn, 0); assert.equal(fila(ru, 'SAP').mxn, 0, 'el euro no es la moneda rotulada');
  const m = cartera('MXN'), rm = m.M.stress(m.inp, { id: 'custom', name: 'x', sh: { fxBase: 0.1 } });
  assert.ok(Math.abs(fila(rm, 'VOO').mxn - 0.1) < 1e-9); assert.ok(Math.abs(fila(rm, 'SAP').mxn - 0.1) < 1e-9, 'convención de los escenarios');
  assert.equal(fila(rm, 'WALMEX.MX').mxn, 0);
});

test('S&P −100 %: sin NaN en ninguna fila, ni siquiera en lo que tiene beta 0 (0 × −∞)', () => {
  const { M, inp } = cartera('MXN');
  inp.assets.forEach(a => { a.fb = { SP: a.ticker === 'VOO' ? 1.2 : 0 }; });
  const r = M.stress(inp, { id: 'custom', name: 'x', sh: { spx: -1 } });
  r.rows.forEach(x => { assert.ok(isFinite(x.local) && isFinite(x.mxn) && isFinite(x.impact), x.ticker + ': ' + JSON.stringify(x)); });
  assert.ok(isFinite(r.impact) && isFinite(r.pct));
  assert.ok(fila(r, 'VOO').local < -0.999, 'con beta > 0 pierde todo: ' + fila(r, 'VOO').local);
  assert.equal(fila(r, 'WALMEX.MX').local, 0, 'con beta 0 no pierde nada');
});

test('ninguna posición pierde más de −100 % (bondL = −1.5 dejaba precios negativos)', () => {
  const { M, inp } = cargar({ assets: [{ ticker: 'M10', ck: 'bond', ccy: 'MXN', sigma: 0.08, rho: 0, w: 0.5 }, { ticker: 'AAA', ck: 'eq-us', ccy: 'MXN', sigma: 0.2, rho: 0, w: 0.5 }] });
  inp.assets[0].term = 'long'; inp.assets[1].fb = { SP: 3 };
  const r = M.stress(inp, { id: 'custom', name: 'x', sh: { bondL: -1.5, spx: -0.6, fxBase: -2, ndx: NaN } });
  r.rows.forEach(x => { assert.ok(x.local >= -1 && x.mxn >= -1 && x.impact >= -x.mv - 1e-6 && isFinite(x.impact), x.ticker + ': ' + JSON.stringify(x)); });
  assert.equal(fila(r, 'M10').local, -1);
  assert.ok(r.pct >= -1, 'el portafolio no pierde más que su valor: ' + r.pct);
});

test('los escenarios predefinidos no cambian: el dominio solo recorta lo que ya era imposible', () => {
  const { M, inp } = cartera('MXN');
  M.scenarios.forEach(s => { const r = M.stress(inp, s.id); assert.ok(isFinite(r.impact) && r.rows.every(x => isFinite(x.mxn)), s.id); });
  const covid = M.stress(inp, 'covid'), vooU = fila(covid, 'VOO');
  assert.ok(Math.abs(vooU.mxn - ((1 + vooU.local) * 1.331 - 1)) < 1e-9, 'USD en base MXN: local × (1 + 33.1 %)');
});

/* ---- Monte Carlo sin dinero: V0 = 0 y c = 0 ---- */
function cargarMc() {
  const win = { PORTIFY_DEMO: {} };
  const ctx = vm.createContext({ window: win, console, Math, Float64Array, Float32Array, Array, Object, JSON, Intl, String, Date, Promise, parseFloat, isFinite });
  const file = path.join(__dirname, '../../campo/pf-mc.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win.CampoPfMc.calc;
}
function resCero(M) {
  const z = () => new Float64Array(M + 1), B = 4;
  return { months: M, years: M / 12, pct: { p5: z(), p10: z(), p25: z(), p50: z(), p75: z(), p90: z(), p95: z() }, invested: z(), dens: { bins: B, lo: 0, hi: 1, data: new Float32Array((M + 1) * B) },
    samples: [z(), z()], terminal: new Float64Array(50) };
}

test('Monte Carlo sin capital ni aportaciones: los ejes no se llenan de NaN y lerpInto los interpola', () => {
  const c = cargarMc(), a = c.snap(resCero(12), 0), b = c.snap(resCero(24), 0);
  for (const k of ['ymin', 'ymax', 'Y', 'lo', 'hi', 'goal', 'gA']) assert.ok(isFinite(a[k]), k + ' = ' + a[k]);
  assert.ok(a.ymax > a.ymin && a.yt.length >= 2 && a.yt.every(t => isFinite(t.v)), 'rango y marcas: ' + a.ymin + '…' + a.ymax);
  const out = c.cloneState(a); c.lerpInto(out, a, b, 0.5);
  for (const k of ['Y', 'lo', 'hi', 'ymin', 'ymax', 'goal', 'gA']) assert.ok(isFinite(out[k]), 'lerp ' + k + ' = ' + out[k]);
  for (const n of ['p10', 'p50', 'p90', 'inv', 'hist']) assert.ok(out[n].every(isFinite), n);
});
