/* Vistas de Black-Litterman, rendimiento esperado mostrado y estrés condicional (campo/pf-model.js, con el arnés compartido).
   Correr: node --test tests/campo/pf-model-vistas.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cargar, Q } = require('./pf-harness.js');

const anual = (P, i, sigma) => Math.exp(P.muShow[i] * 12 + sigma * sigma / 2) - 1;

test('horizonte: la hipótesis solo mueve la deriva los primeros horizon_months y luego vuelve al supuesto', () => {
  const { M, inp } = cargar({ assets: [{ ticker: 'AAA', ck: 'eq-us', ccy: 'MXN', sigma: 0.2, rho: 0, w: 1 }] });
  const vista = [{ target: 'asset:AAA', kind: 'absolute', delta: 0.2, confidence: 0.9 }];
  const o = { dist: 'normal', years: 10, n: 8000, real: false, drift: 'prior', paramUnc: false, rebalance: 'none', fee: 0, tradeCost: 0, mode: 'accumulate', monthly: 0 };
  const run = x => Q.run(M.mcBundle(inp, Object.assign({}, o, x)));
  const base = run({}), perm = run({ views: vista }), tmp = run({ views: vista, viewMonths: 12 });
  const P = M.mcBundle(inp, Object.assign({}, o, { views: vista, viewMonths: 12 }));
  assert.equal(P.viewM, 12); assert.ok(P.dView && P.dView[0] > 0);
  /* mismos números aleatorios: la razón de medias es exacta, e^{meses·dv} */
  const dv = P.dView[0];
  assert.ok(Math.abs(Math.log(tmp.stats.mean / base.stats.mean) - 12 * dv) < 0.01, 'temporal: ' + Math.log(tmp.stats.mean / base.stats.mean) + ' vs ' + 12 * dv);
  assert.ok(Math.abs(Math.log(perm.stats.mean / base.stats.mean) - 120 * dv) < 0.05, 'permanente: ' + Math.log(perm.stats.mean / base.stats.mean) + ' vs ' + 120 * dv);
  assert.ok(tmp.stats.mean < perm.stats.mean * 0.5, 'doce meses de hipótesis no equivalen a diez años');
});

test('vista relativa contra el tipo de cambio en base USD: el benchmark lleva su signo', () => {
  /* base USD: "el dólar sube" le resta a lo que está en pesos (signo −1). "VOO le gana al dólar fuerte por 5 pp" =
     r_VOO − (−r_MXN) = r_VOO + r_MXN = +5 pp: lo que está en pesos NO puede bajar (antes bajaba: restaba en vez de sumar) */
  const { M, inp } = cargar({ base: 'USD', assets: [{ ticker: 'VOO', ck: 'eq-us', ccy: 'USD', sigma: 0.17, rho: 0, w: 0.5 }, { ticker: 'WALMEX.MX', ck: 'eq-mx', ccy: 'MXN', sigma: 0.22, rho: 0, w: 0.5 }] });
  const o = { dist: 'normal', years: 5, n: 2000, drift: 'prior', paramUnc: false, mode: 'accumulate' };
  const antes = M.mcBundle(inp, o), con = M.mcBundle(inp, Object.assign({ views: [{ target: 'asset:VOO', kind: 'relative', benchmark: 'factor:USDMXN', delta: 0.05, confidence: 0.8 }] }, o));
  const s = inp.assets.map(a => a.sigma);
  assert.ok(anual(con, 1, s[1]) > anual(antes, 1, s[1]) + 1e-4, 'lo que está en pesos sube: ' + anual(antes, 1, s[1]) + ' → ' + anual(con, 1, s[1]));
  assert.ok(anual(con, 0, s[0]) > anual(antes, 0, s[0]) + 1e-4);
});

test('el rendimiento esperado del portafolio (assumptions.er) es el de la deriva que se simuló', () => {
  const { M, inp } = cargar({ assets: [{ ticker: 'AAA', ck: 'eq-us', ccy: 'MXN', sigma: 0.2, rho: 0, w: 0.5 }, { ticker: 'BBB', ck: 'eq-mx', ccy: 'MXN', sigma: 0.25, rho: 0, w: 0.5 }] });
  const o = { dist: 'normal', years: 3, n: 2000, real: false, mode: 'accumulate', paramUnc: false };
  const er = x => M.mc(inp, Object.assign({}, o, x)).assumptions.er;
  const prior = er({ drift: 'prior' }), sample = er({ drift: 'sample' }), vista = er({ drift: 'prior', views: [{ target: 'asset:AAA', kind: 'absolute', delta: 0.1, confidence: 0.9 }] });
  assert.ok(Math.abs(prior - 0.11) < 0.002, 'prior ≈ 11 %: ' + prior);     /* antes: siempre el de las entradas base */
  assert.ok(Math.abs(sample - prior) > 0.002, 'muestra ≠ prior: ' + sample + ' vs ' + prior);
  assert.ok(vista > prior + 0.03, 'la vista de +10 pp a la mitad del portafolio sube el esperado: ' + prior + ' → ' + vista);
});

test('estrés condicional con correlaciones por pares que no son PSD: la distancia nunca es negativa ni se descarta el contagio', async () => {
  /* spx–ndx 0.95, ndx–ipc 0.95 pero spx–ipc −0.3: imposible juntas (λmín < 0). Antes xᵀS⁻¹x salía negativa → d = 0, pOut = 1 */
  const m = Array.from({ length: 5 }, (_, i) => Array.from({ length: 5 }, (_, j) => i === j ? 1 : 0));
  const set = (a, b, v) => { m[a][b] = v; m[b][a] = v; };
  set(0, 1, 0.95); set(1, 2, 0.95); set(0, 2, -0.3);
  const { M, inp } = cargar({ regime: { classCorr: { names: ['eq-us', 'tech', 'eq-mx', 'crypto', 'fx'], byRegime: [m, m, m], all: m } } });
  await M.quantLoad(inp);
  /* choque en la dirección del autovector NEGATIVO de la matriz mala (x = D·u): con ella sin reparar, xᵀS⁻¹x < 0 y d se recortaba a 0 */
  const R3 = Float64Array.from([1, 0.95, -0.3, 0.95, 1, 0.95, -0.3, 0.95, 1]), e = Q.eigSym(R3, 3);
  assert.ok(e.val[2] < 0, 'la matriz de prueba no es PSD: λmín = ' + e.val[2]);
  const D = [0.17 * 1.8 * 0.5, 0.24 * 1.8 * 0.5, 0.2 * 1.8 * 0.5], u = [0, 1, 2].map(i => e.vec[i * 3 + 2]), sc = 0.3 / Math.max(...u.map((x, i) => Math.abs(D[i] * x)));
  const pct = i => (Math.exp(D[i] * u[i] * sc) - 1) * 100, vals = { spx: pct(0), ndx: pct(1), ipc: pct(2), btc: 0, fx: 0 }, todo = { spx: true, ndx: true, ipc: true, btc: true, fx: true };
  const c = M.contagion(vals, todo);
  assert.ok(c && c.d > 0 && isFinite(c.d), 'd = ' + (c && c.d));
  assert.ok(c.pOut < 1, 'pOut = ' + c.pOut);
  const parcial = M.contagion(vals, { spx: true }); /* mueves solo el S&P: el resto se propaga por la covarianza */
  assert.ok(parcial && parcial.d > 0, 'con contagio d = ' + (parcial && parcial.d));
  assert.ok(Math.abs(parcial.values.ndx) > 0, 'el contagio no se apagó en silencio: ndx = ' + parcial.values.ndx);
});
