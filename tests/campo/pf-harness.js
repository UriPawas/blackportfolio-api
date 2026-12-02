/* Arnés de pruebas: carga el campo/pf-model.js REAL con un window simulado (sin navegador ni red).
   Portafolio sintético con activos nativos + un tipo de cambio USD/MXN y un régimen de 3 estados fijo. No es una prueba por sí mismo. */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const Q = require('../../campo/quant-core.js');

function rngMk(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function gauss(r) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }

/* o.base: 'MXN' | 'USD'; o.assets: [{ ticker, ck, ccy, sigma (nativa), rho (corr. con el dólar), w }]; o.regime: campos que reemplazan al régimen */
function cargar(o) {
  o = o || {};
  const NR = 251, base = o.base || 'MXN', r = rngMk(42), sdF = 0.12 / Math.sqrt(252);
  const specs = (o.assets || [{ ticker: 'VOO', ck: 'eq-us', ccy: 'USD', sigma: 0.17, rho: o.rho == null ? -0.5 : o.rho, w: 1 }]);
  const k = specs.length, fxPath = [18], fxLog = [], nat = specs.map(() => []);
  for (let t = 1; t <= NR; t++) {
    const z1 = gauss(r), f = sdF * z1; fxLog.push(f); fxPath.push(fxPath[t - 1] * Math.exp(f));
    specs.forEach((s, i) => { const z2 = gauss(r), rho = s.rho == null ? 0 : s.rho; nat[i].push(s.sigma / Math.sqrt(252) * (rho * z1 + Math.sqrt(1 - rho * rho) * z2)); });
  }
  /* rendimiento en la moneda base: nativo + variación de la divisa del activo frente a la base */
  const X = specs.map((s, i) => nat[i].map((n, t) => n + (base === 'MXN' && s.ccy === 'USD' ? fxLog[t] : base === 'USD' && s.ccy === 'MXN' ? -fxLog[t] : 0)));
  const cov = X.map(a => X.map(b => { const ma = a.reduce((x, y) => x + y) / NR, mb = b.reduce((x, y) => x + y) / NR; let s = 0; for (let t = 0; t < NR; t++) s += (a[t] - ma) * (b[t] - mb); return s / (NR - 1) * 252; }));
  const corr = cov.map((row, i) => row.map((v, j) => v / Math.sqrt(cov[i][i] * cov[j][j])));
  const chol = Q.chol(Float64Array.from([].concat(...cov)), k), cholRows = []; for (let i = 0; i < k; i++) cholRows.push(Float64Array.from(chol.slice(i * k, i * k + k)));
  const T = { base, rates: c => c === 'MXN' ? { rf: 0.07, infl: 0.04, rfName: '', inflName: '' } : { rf: 0.04, infl: 0.025 },
    rate: (c, t) => c === base ? 1 : (base === 'MXN' ? fxPath[t == null ? NR : Math.min(NR, t)] : 1 / fxPath[t == null ? NR : Math.min(NR, t)]) };
  const nm = ['eq-us', 'tech', 'eq-mx', 'crypto', 'fx'], eye = n => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j ? 1 : -0.3));
  const Rg = Object.assign({ current: 0, probs: [0.6, 0.3, 0.1], transitionMonthly: [[0.9, 0.08, 0.02], [0.2, 0.7, 0.1], [0.05, 0.25, 0.7]], nuWeekly: [12, 7, 4.5],
    classVolMult: { 'eq-us': [0.8, 1.1, 1.8], 'eq-mx': [0.8, 1.1, 1.8], tech: [0.8, 1.1, 1.8], crypto: [0.8, 1.1, 1.8], fx: [0.8, 1.1, 1.6] },
    classDriftShift: { 'eq-us': [0.03, -0.01, -0.12], 'eq-mx': [0.03, -0.01, -0.12], fx: [0, 0, 0] },
    classVol: { 'eq-us': 0.17, tech: 0.24, 'eq-mx': 0.2, crypto: 0.7, fx: 0.12 },
    classCorr: { names: nm, byRegime: [eye(5), eye(5), eye(5)], all: eye(5) } }, o.regime || {});
  const win = { PORTIFY_DEMO: {}, CampoTracker: T, CampoPfResumen: { calc: {} }, CampoQuant: Q, addEventListener() { },
    CAMPO_REAL: { demo: true, quant: { regime: () => Promise.resolve({ ready: true, regime: Rg, asOf: '2026-12-01' }), inputs: () => Promise.resolve({ assets: {}, names: [], corr: [] }) } } };
  const ctx = vm.createContext({ window: win, console, Math, Float64Array, Int16Array, Int8Array, Uint8Array, Float32Array, Object, Array, JSON, Promise, setTimeout, CustomEvent: function () { } });
  const file = path.join(__dirname, '../../campo/pf-model.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  const assets = specs.map((s, i) => {
    const sigma = Math.sqrt(cov[i][i]), w = s.w == null ? 1 / k : s.w;
    return { ticker: s.ticker, name: s.ticker, ck: s.ck, clsName: s.ck, ccy: s.ccy, lc: s.ccy, mv: 1e6 * w, basis: 1e6 * w, w, sigma, beta: 1, er: 0.11, prior: 0.11, muS: 0.08, muP: Math.log(1.11) - sigma * sigma / 2 };
  });
  const inp = { id: o.id || 'arnes', k, Y: 10, value: 1e6, assets, X: X.map(x => Float64Array.from(x)), cov, corr, chol: cholRows };
  return { M: win.CampoModel, inp };
}
module.exports = { cargar, Q };
