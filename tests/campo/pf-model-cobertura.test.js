/* Cobertura cambiaria del Monte Carlo en modo 'regime' (campo/pf-model.js, toRegime/applyViews). Carga el pf-model.js REAL con un
   window simulado (tests/campo/pf-harness.js): un solo activo en dólares (base MXN) y un régimen sintético.
   Correr: node --test tests/campo/pf-model-cobertura.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cargar, Q } = require('./pf-harness.js');

async function cagr(rho, fx, views) {
  const { M, inp } = cargar({ rho });
  await M.quantLoad(inp);
  const P = M.mcBundle(inp, { dist: 'regime', years: 10, fx, n: 6000, real: false, drift: 'prior', paramUnc: false, rebalance: 'none', fee: 0, tradeCost: 0, views: views || null, mode: 'accumulate', monthly: 0 });
  assert.equal(P.mode, 'regime'); assert.equal(P.hedged, fx === 'hedged');
  return Math.pow(Q.run(P).stats.mean / P.V0, 1 / 10) - 1;
}

test('cobertura: el rendimiento cubierto no depende de la correlación con la divisa (sin sesgo quanto fantasma)', async () => {
  /* con ρ = −0.5 el exp(−cov) inflaba lo cubierto ~1 pp/año; con ρ = +0.5 lo recortaba ~1 pp/año */
  const neg = await cagr(-0.5, 'hedged'), pos = await cagr(0.5, 'hedged');
  assert.ok(Math.abs(neg - pos) < 0.004, 'cubierto: ρ=−0.5 → ' + (neg * 100).toFixed(2) + ' %, ρ=+0.5 → ' + (pos * 100).toFixed(2) + ' %');
});

test('cobertura: una vista de tipo de cambio mueve lo que no está cubierto y deja quieto lo cubierto', async () => {
  const vista = [{ target: 'factor:USDMXN', kind: 'absolute', delta: 0.25, confidence: 0.9 }];
  const sinV = await cagr(-0.5, 'unhedged'), conV = await cagr(-0.5, 'unhedged', vista);
  assert.ok(conV - sinV > 0.15, 'sin cobertura: ' + (sinV * 100).toFixed(2) + ' % → ' + (conV * 100).toFixed(2) + ' %');
  const cSin = await cagr(-0.5, 'hedged'), cCon = await cagr(-0.5, 'hedged', vista);
  assert.ok(Math.abs(cCon - cSin) < 0.0005, 'cubierto: ' + (cSin * 100).toFixed(2) + ' % → ' + (cCon * 100).toFixed(2) + ' % (antes subía a ~34 %)');
});
