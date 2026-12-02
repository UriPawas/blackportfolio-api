/* Backtest fuera de muestra del motor cuantitativo (blueprint §5) — paso 2.
   Corre el MISMO núcleo del navegador (campo/quant-core.js) en cada origen trimestral 2016–2025 con cuatro motores:
     v1     — choques normales con la covarianza del último año en pesos (lo que hacía la app);
     v1-5y  — lo mismo con la covarianza de 5 años: es la línea base justa del motor de regímenes, que usa volatilidad de 5 años
              (comparar regime contra v1 mezclaba "regímenes + GARCH" con "5 años en vez de 1");
     regime — réplica simplificada del motor de regímenes (GJR-GARCH, cópula t, activos nativos + USD/MXN, UIP completa);
     prod   — el motor de PRODUCCIÓN: el pf-model.js real (toRegime/mcBundle) con paridad descubierta amortiguada, reversión a la
              paridad de poder de compra, incertidumbre de la deriva y volatilidades/correlaciones de 5 años de la calibración.
   Todos con la MISMA deriva (prior de largo plazo por clase): se compara el modelo de RIESGO, no una apuesta de rendimiento.
   4 portafolios en pesos; horizontes de 1, 3 y 12 meses. Los 4 portafolios comparten las MISMAS fechas y están muy correlacionados,
   así que NO son 136 observaciones independientes: las pruebas de calibración (PIT, Kupiec, Christoffersen) se hacen por portafolio
   (Bonferroni) y la de cobertura también por conglomerados de origen; las comparaciones de pérdida (CRPS, colas) son Diebold-Mariano
   sobre el diferencial promedio por origen, con varianza HAC (Newey-West; a 12 meses los pronósticos se traslapan). Escribe
   docs/quant-backtest.md.
       uv run python tests/quant_backtest/build.py && node tests/quant_backtest/run.js */
'use strict';
const fs = require('fs'), path = require('path');
const Q = require('../../campo/quant-core.js');
const D = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'));
const PORTS = {
  'MX balanceado': { VOO: 0.40, EWW: 0.20, 'FUNO11.MX': 0.15, CETES: 0.25 },
  'Crecimiento tech': { QQQ: 0.50, VOO: 0.30, TLT: 0.10, GLD: 0.10 },
  'Mixto con cripto': { VOO: 0.55, AGG: 0.20, 'BTC-USD': 0.15, 'ETH-USD': 0.10 },
  'Conservador / retiro': { SHY: 0.30, IEF: 0.30, VOO: 0.25, GLD: 0.15 }
};
const RF_MXN = 0.07, RF_USD = 0.02, CETES = 0.065, N = 2000, HZ = [1, 3, 12], TAUS = [0.05, 0.10, 0.50, 0.90, 0.95];
/* prior por clase, igual que la app: tasa de la moneda base + prima (bonos: prima por plazo); el oro sin prima */
const PREM = { 'eq-us': 0.045, 'eq-mx': 0.05, fibra: 0.04, crypto: 0.06 }, TERM = { TLT: 0.01, IEF: 0.005, AGG: 0.005, SHY: 0 };
function prem(a) { const c = D.classes[a]; if (a === 'CETES') return 0; if (c === 'bond') return TERM[a] || 0; return c ? PREM[c] || 0 : 0; }

/* ---------- precios ---------- */
const P = {}; for (const k in D.prices) { const x = D.prices[k], m = new Map(); x.d.forEach((d, i) => m.set(d, x.v[i])); P[k] = { d: x.d, v: x.v, m }; }
function at(sym, date) { /* último precio ≤ fecha */
  const s = P[sym]; let lo = 0, hi = s.d.length - 1, k = -1; while (lo <= hi) { const md = (lo + hi) >> 1; if (s.d[md] <= date) { k = md; lo = md + 1; } else hi = md - 1; } return k < 0 ? null : s.v[k];
}
function addMonths(d, h) { const t = new Date(d + 'T12:00:00Z'); t.setUTCMonth(t.getUTCMonth() + h); return t.toISOString().slice(0, 10); }
const grid = P['^GSPC'].d;
function dailyBase(sym, end, n) { /* rendimientos log diarios en pesos de los n días hábiles hasta end */
  const i1 = grid.findIndex(d => d > end) - 1, ds = grid.slice(i1 - n, i1 + 1), out = [];
  for (let i = 1; i < ds.length; i++) {
    if (sym === 'CETES') { out.push(Math.log(1 + CETES) / 252); continue; }
    const a = at(sym, ds[i]), b = at(sym, ds[i - 1]); let r = Math.log(a / b);
    if ((D.ccy[sym] || 'USD') === 'USD') r += Math.log(at('MXN=X', ds[i]) / at('MXN=X', ds[i - 1]));
    out.push(r);
  }
  return out;
}
function fxDaily(end, n) { const i1 = grid.findIndex(d => d > end) - 1, ds = grid.slice(i1 - n, i1 + 1), o = []; for (let i = 1; i < ds.length; i++) o.push(Math.log(at('MXN=X', ds[i]) / at('MXN=X', ds[i - 1]))); return o; }
function cov(X) { const k = X.length, T = X[0].length, m = X.map(x => x.reduce((a, b) => a + b) / T), C = new Float64Array(k * k); for (let i = 0; i < k; i++) for (let j = i; j < k; j++) { let s = 0; for (let t = 0; t < T; t++) s += (X[i][t] - m[i]) * (X[j][t] - m[j]); C[i * k + j] = C[j * k + i] = s / (T - 1) * 252; } return C; }
function realized(w, o, h) { /* compra y mantén desde el origen, en pesos */
  const e = addMonths(o, h); let v = 0;
  for (const a in w) {
    if (a === 'CETES') { v += w[a] * Math.pow(1 + CETES, h / 12); continue; }
    let g = at(a, e) / at(a, o); if ((D.ccy[a] || 'USD') === 'USD') g *= at('MXN=X', e) / at('MXN=X', o); v += w[a] * g;
  }
  return v - 1;
}

/* ---------- paquetes del núcleo ---------- */
function baseBundle(tk, w, sig, L, Lpu, mu) {
  const k = tk.length, M = 12, PiFix = new Float64Array(M + 1).fill(1), W = Float64Array.from(w);
  return { mode: 'v1', k, M, Mx: M, nx: 0, n: N, seed: 12345, dist: 'normal', nu1: 5, tCap: 3, mu, sig, L, Lpu, puS: new Float64Array(k), W, V0: 1,
    val0: Float64Array.from(W), bas0: Float64Array.from(W), c: 0, indexed: false, accM: M, wd: 0, gk: false, feeM: 1, reb: 'none', tc: 0, tax: false, tcl: new Int8Array(k),
    rate: [0.1, 0.3], real: false, PiFix, goal: 0, samples: 0, dens: false };
}
function bundles(port, cal, o) {
  const tk = Object.keys(port), w = tk.map(t => port[t]), k = tk.length;
  for (const t of tk) if (t !== 'CETES' && (!P[t] || P[t].d[0] > addMonths(o, -13))) return null; /* sin un año de historia */
  /* v1: covarianza del último año en pesos, deriva = prior */
  const X = tk.map(t => dailyBase(t, o, 252)), C = cov(X), sig = new Float64Array(k), E = tk.map(t => RF_MXN + prem(t));
  for (let i = 0; i < k; i++) sig[i] = Math.sqrt(Math.max(C[i * k + i], 1e-12));
  const R = new Float64Array(k * k); for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) R[i * k + j] = i === j ? 1 : sig[i] > 1e-4 && sig[j] > 1e-4 ? C[i * k + j] / (sig[i] * sig[j]) : 0;
  const mu = Float64Array.from(E.map((e, i) => (Math.log(1 + e) - sig[i] * sig[i] / 2) / 12));
  const v1 = baseBundle(tk, w, sig, Q.chol(C, k), Q.chol(Q.nearCorr(R, k), k), mu);
  /* v1-5y: la misma receta con la covarianza de hasta 5 años (1 260 días; menos si algún activo no tiene tanta historia) */
  const n5 = Math.max(252, Math.min(1260, ...tk.filter(t => t !== 'CETES').map(t => histDays(t, o) - 2)));
  const X5 = tk.map(t => dailyBase(t, o, n5)), C5 = cov(X5), sig5 = new Float64Array(k), R5 = new Float64Array(k * k);
  for (let i = 0; i < k; i++) sig5[i] = Math.sqrt(Math.max(C5[i * k + i], 1e-12));
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) R5[i * k + j] = i === j ? 1 : sig5[i] > 1e-4 && sig5[j] > 1e-4 ? C5[i * k + j] / (sig5[i] * sig5[j]) : 0;
  const v1y5 = baseBundle(tk, w, sig5, Q.chol(C5, k), Q.chol(Q.nearCorr(R5, k), k), Float64Array.from(E.map((e, i) => (Math.log(1 + e) - sig5[i] * sig5[i] / 2) / 12)));
  /* régimen: nativo + USD/MXN (paridad descubierta COMPLETA: misma deriva en pesos que v1) */
  const Rg = cal.regime, A = cal.assets, fxOf = tk.map(t => t !== 'CETES' && (D.ccy[t] || 'USD') === 'USD' ? 0 : -1), nF = fxOf.some(x => x === 0) ? 1 : 0, d = k + nF, SUB = 4;
  const fx = fxDaily(o, 252), Xn = X.map((x, i) => fxOf[i] === 0 ? x.map((r, t) => r - fx[t]) : x), all = nF ? Xn.concat([fx]) : Xn, Cn = cov(all);
  const sd = new Float64Array(d); for (let i = 0; i < d; i++) sd[i] = Math.sqrt(Math.max(Cn[i * d + i], 0));
  for (let i = 0; i < d; i++) { const s = i < k ? A[tk[i]] : A['MXN=X']; if (s && s.sigma && (i >= k || tk[i] !== 'CETES')) sd[i] = s.sigma; }
  let Rn = new Float64Array(d * d); for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) Rn[i * d + j] = i === j ? 1 : sd[i] > 1e-4 && sd[j] > 1e-4 && Cn[i * d + i] > 0 && Cn[j * d + j] > 0 ? Cn[i * d + j] / Math.sqrt(Cn[i * d + i] * Cn[j * d + j]) : 0;
  Rn = Q.nearCorr(Rn, d);
  const cc = Rg.classCorr, nm = cc.names, cls = j => j < k ? (tk[j] === 'CETES' ? null : D.classes[tk[j]]) : 'fx', ci = j => nm.indexOf(cls(j));
  const Lr = [0, 1, 2].map(s => { const Rs = new Float64Array(d * d); for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) { let v = Rn[i * d + j]; const a = ci(i), b = ci(j); if (i !== j && a >= 0 && b >= 0 && a !== b && cc.byRegime[s][a][b] != null && cc.all[a][b] != null) v += cc.byRegime[s][a][b] - cc.all[a][b]; Rs[i * d + j] = i === j ? 1 : Math.max(-0.99, Math.min(0.99, v)); } return Q.chol(Q.nearCorr(Rs, d), d); });
  const mult = new Float64Array(3 * d).fill(1), dmu = new Float64Array(3 * d), vq = new Float64Array(d), msub = new Float64Array(d), ga = new Float64Array(d), gg = new Float64Array(d), gb = new Float64Array(d), h0 = new Float64Array(d);
  const uip = (1 + RF_MXN) / (1 + RF_USD) - 1;
  for (let j = 0; j < d; j++) {
    const c = cls(j), VM = c && Rg.classVolMult[c], DS = c && Rg.classDriftShift[c];
    for (let s = 0; s < 3; s++) { if (VM) mult[s * d + j] = VM[s]; if (DS) dmu[s * d + j] = DS[s] / 12; }
    vq[j] = sd[j] * sd[j] / (12 * SUB);
    const g = (j < k ? A[tk[j]] : A['MXN=X']); const gp = g && g.garch;
    if (gp && sd[j] > 1e-4) { ga[j] = gp.alpha; gg[j] = gp.gamma; gb[j] = gp.beta; h0[j] = Math.max(0.2, Math.min(6, gp.hRatio)) * vq[j]; }
  }
  for (let i = 0; i < k; i++) { let En = E[i]; if (fxOf[i] === 0) En = (1 + E[i]) / (1 + uip) * Math.exp(-Rn[i * d + k] * sd[i] * sd[k]) - 1; msub[i] = Math.log(1 + En) / (12 * SUB); }
  const Pm = Float64Array.from(Rg.transitionMonthly.flat());
  const rg = Object.assign(baseBundle(tk, w, Float64Array.from(sd.subarray(0, k)), v1.L, v1.Lpu, new Float64Array(k)), {
    mode: 'regime', d, dA: d, nF, sub: SUB, nC: d, cls: Int16Array.from({ length: d }, (_, j) => j), mult, dmu, vq, msub, Lr, nu: Rg.nuWeekly.map(x => Math.max(4.5, Math.min(60, x))), tCap: 3,
    garch: true, ga, gg, gb, h0, Pm, xi: Float64Array.from(Rg.probs), fxOf: Int16Array.from(fxOf), fxLam: Float64Array.from(nF ? [Math.log(1 + uip) / 12] : []), kap: new Float64Array(nF), dTheta: new Float64Array(nF), gap0: new Float64Array(nF), hedged: false, hedgeDrift: new Float64Array(nF), ou: null });
  return { v1, 'v1-5y': v1y5, regime: rg, w: port, spec: { tk, w, X, C, sig, R, E } };
}
function histDays(sym, end) { /* días hábiles de historia de un activo hasta end */
  const i1 = grid.findIndex(d => d > end) - 1, i0 = grid.findIndex(d => d >= P[sym].d[0]); return i1 - Math.max(0, i0);
}

/* ---------- motor de producción: el pf-model.js REAL ---------- */
const vm = require('vm');
const PF_SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'campo', 'pf-model.js'), 'utf8');
function weeklyCorr(syms, o) { /* correlación de 5 años semanales, en la moneda de cada activo (lo que entrega /api/quant/portfolio-inputs) */
  const i1 = grid.findIndex(d => d > o) - 1, ds = []; for (let q = 0; q <= 260 && i1 - 5 * q >= 0; q++) ds.unshift(grid[i1 - 5 * q]);
  const R = syms.map(s => { const out = []; for (let t = 1; t < ds.length; t++) { const a = at(s, ds[t - 1]), b = at(s, ds[t]); out.push(a && b ? Math.log(b / a) : NaN); } return out; });
  return syms.map((a, i) => syms.map((b, j) => {
    if (i === j) return 1; let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let t = 0; t < R[i].length; t++) { const x = R[i][t], y = R[j][t]; if (isFinite(x) && isFinite(y)) { n++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; } }
    if (n < 60) return null; const c = sab / n - sa * sb / n / n, va = saa / n - sa * sa / n / n, vb = sbb / n - sb * sb / n / n; return va > 0 && vb > 0 ? c / Math.sqrt(va * vb) : null;
  }));
}
async function prodBundle(B, cal, o) {
  const { tk, w, X, C, sig, E } = B.spec, k = tk.length;
  const i1 = grid.findIndex(d => d > o) - 1, ds = grid.slice(i1 - 251, i1 + 1), fxLvl = ds.map(d => at('MXN=X', d));   /* 252 fechas: t = 0…251 */
  const T = { base: 'MXN', rates: c => c === 'MXN' ? { rf: RF_MXN, infl: 0.04, rfName: '', inflName: '' } : { rf: RF_USD, infl: 0.025 },
    rate: (c, t) => c === 'MXN' ? 1 : fxLvl[t == null ? 251 : Math.min(251, t)] };
  const syms = tk.filter(t => t !== 'CETES').concat(['MXN=X']), corrM = weeklyCorr(syms, o);
  const win = { PORTIFY_DEMO: {}, CampoTracker: T, CampoPfResumen: { calc: {} }, CampoQuant: Q, addEventListener() { },
    CAMPO_REAL: { demo: true, quant: {
      regime: () => Promise.resolve({ ready: true, regime: cal.regime, asOf: o }),
      inputs: () => Promise.resolve({ assets: Object.fromEntries(syms.map(s => [s, cal.assets[s] ? Object.assign({ weeks: 260 }, cal.assets[s]) : null])), names: syms, corr: corrM }) } } };
  const ctx = vm.createContext({ window: win, console, Math, Float64Array, Int16Array, Int8Array, Uint8Array, Float32Array, Object, Array, JSON, Promise, setTimeout, CustomEvent: function () { } });
  vm.runInContext(PF_SRC, ctx, { filename: 'pf-model.js' });
  const M = win.CampoModel, R = []; for (let i = 0; i < k; i++) { R.push([]); for (let j = 0; j < k; j++) R[i].push(B.spec.R[i * k + j]); }
  const ch = Q.chol(C, k), cholRows = []; for (let i = 0; i < k; i++) cholRows.push(Float64Array.from(ch.slice(i * k, i * k + k)));
  const inp = { id: 'bt|' + o + '|' + tk.join(), k, Y: 1, value: 1, X: X.map(x => Float64Array.from(x)), cov: R.map((row, i) => row.map((_, j) => C[i * k + j])), corr: R, chol: cholRows,
    assets: tk.map((t, i) => { const usd = t !== 'CETES' && (D.ccy[t] || 'USD') === 'USD', ccy = usd ? 'USD' : 'MXN';
      return { ticker: t, name: t, ck: t === 'CETES' ? 'debt' : (D.classes[t] || 'gold'), clsName: '', ccy, lc: ccy, mv: w[i], basis: w[i], w: w[i], sigma: sig[i], beta: 1, er: E[i], prior: E[i],
        muS: X[i].reduce((a, b) => a + b, 0) / X[i].length * 252, muP: Math.log(1 + E[i]) - sig[i] * sig[i] / 2 }; }) };
  await M.quantLoad(inp);
  const Pm = M.mcBundle(inp, { dist: 'regime', years: 1, n: N, seed: 12345, real: false, drift: 'prior', paramUnc: true, rebalance: 'none', fee: 0, tradeCost: 0, mode: 'accumulate', monthly: 0, fx: 'unhedged', samples: 0, dens: false });
  if (Pm.mode !== 'regime') throw new Error('prod no entró en modo regime (' + o + '): el backtest estaría midiendo v1');
  return Pm;
}

/* ---------- métricas ---------- */
function crps(sorted, y) { const n = sorted.length; let a = 0, b = 0; for (let i = 0; i < n; i++) { a += Math.abs(sorted[i] - y); b += (2 * (i + 1) - n - 1) * sorted[i]; } return a / n - b / (n * n); }
function pinball(q, y, t) { const e = y - q; return Math.max(t * e, (t - 1) * e); }
function ksP(u) { /* Kolmogorov-Smirnov contra U(0,1) con la distribución asintótica */
  const s = u.slice().sort((a, b) => a - b), n = s.length; let D2 = 0; s.forEach((x, i) => { D2 = Math.max(D2, (i + 1) / n - x, x - i / n); });
  const l = (Math.sqrt(n) + 0.12 + 0.11 / Math.sqrt(n)) * D2; let p = 0; for (let j = 1; j < 100; j++) p += 2 * Math.pow(-1, j - 1) * Math.exp(-2 * j * j * l * l); return { D: D2, p: Math.max(0, Math.min(1, p)) };
}
function chi1P(x) { /* P(χ²₁ > x) = erfc(√(x/2)) */ const z = Math.sqrt(Math.max(0, x) / 2), t = 1 / (1 + 0.5 * z), r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))); return r; }
function lnL(x, T, p) { return (T - x) * Math.log(Math.max(1e-300, 1 - p)) + x * Math.log(Math.max(1e-300, p)); }
function kupiec(viol, p) { const T = viol.length, x = viol.reduce((a, b) => a + b, 0), ph = x / T, lr = -2 * (lnL(x, T, p) - (x === 0 ? T * Math.log(1) : lnL(x, T, ph))); return { rate: ph, lr, p: chi1P(lr) }; }
function christoffersen(seqs) { /* suma de las transiciones de cada portafolio */
  let n00 = 0, n01 = 0, n10 = 0, n11 = 0; seqs.forEach(s => { for (let i = 1; i < s.length; i++) { if (!s[i - 1] && !s[i]) n00++; else if (!s[i - 1]) n01++; else if (!s[i]) n10++; else n11++; } });
  const p01 = n01 / Math.max(1, n00 + n01), p11 = n11 / Math.max(1, n10 + n11), p = (n01 + n11) / Math.max(1, n00 + n01 + n10 + n11);
  const L0 = (n00 + n10) * Math.log(Math.max(1e-300, 1 - p)) + (n01 + n11) * Math.log(Math.max(1e-300, p));
  const L1 = n00 * Math.log(Math.max(1e-300, 1 - p01)) + n01 * Math.log(Math.max(1e-300, p01)) + n10 * Math.log(Math.max(1e-300, 1 - p11)) + n11 * Math.log(Math.max(1e-300, p11));
  const lr = Math.max(0, -2 * (L0 - L1)); return { lr, p: chi1P(lr), n11 };
}

/* ---------- comparaciones: Diebold-Mariano con varianza HAC ---------- */
const mean = a => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
function dm(d, lag) { /* H0: el diferencial promedio es 0; Newey-West (Bartlett) con `lag` rezagos; p de dos colas (normal asintótica) */
  const G = d.length, m = mean(d); let v = 0;
  for (let l = -lag; l <= lag; l++) { let c = 0; for (let t = Math.abs(l); t < G; t++) c += (d[t] - m) * (d[t - Math.abs(l)] - m); v += (1 - Math.abs(l) / (lag + 1)) * c / G; }
  const z = m / Math.sqrt(Math.max(v, 1e-300) / G); return { mean: m, z, p: chi1P(z * z), G };
}

/* ---------- corrida ---------- */
const ENG = ['v1', 'v1-5y', 'regime', 'prod'], NAMES = Object.keys(PORTS), REC = {};   /* REC[motor+h] = [{ oi, name, pit, viol, pin[], crps }], mismo orden en todos los motores */
ENG.forEach(e => HZ.forEach(h => { REC[e + h] = []; }));
const lastDate = grid[grid.length - 1];
const t0 = Date.now(); let nf = 0;

function stats(e, h) {
  const rs = REC[e + h], per = NAMES.map(n => { const a = rs.filter(r => r.name === n); return { n: a.length, ks: ksP(a.map(r => r.pit)), kup: kupiec(a.map(r => r.viol), 0.05), chr: christoffersen([a.map(r => r.viol)]), rate: mean(a.map(r => r.viol)) }; });
  const byO = {}; rs.forEach(r => { (byO[r.oi] = byO[r.oi] || []).push(r.viol); });
  const cl = Object.values(byO).map(mean), G = cl.length, rate = mean(cl), sd = Math.sqrt(cl.reduce((a, x) => a + (x - rate) * (x - rate), 0) / (G - 1)), z = (rate - 0.05) / (sd / Math.sqrt(G));
  return { n: rs.length, per, rate, cl: { G, z, p: chi1P(z * z) }, pin: TAUS.map((_, i) => mean(rs.map(r => r.pin[i]))), crps: mean(rs.map(r => r.crps)),
    minKs: Math.min(...per.map(x => x.ks.p)), minChr: Math.min(...per.map(x => x.chr.p)) };
}
function cmp(e, b, h, f) { /* diferencial por origen (promedio sobre portafolios) de la pérdida de b menos la de e: > 0 = e mejor */
  const m = {}; REC[e + h].forEach((r, i) => { (m[r.oi] = m[r.oi] || []).push(f(REC[b + h][i]) - f(r)); });
  const d = Object.keys(m).sort((x, y) => x - y).map(k => mean(m[k])), lb = mean(REC[b + h].map(f));
  return Object.assign(dm(d, h === 12 ? 3 : 0), { rel: mean(d) / lb });   /* a 12 meses se traslapan 3 orígenes previos */
}

function informe(res) {
  const f = (x, d = 3) => x == null || !isFinite(x) ? '—' : x.toFixed(d), pc = x => (x * 100).toFixed(1) + ' %', MARK = ok => ok ? '✔' : '✘';
  let md = '# Backtest fuera de muestra del motor cuantitativo\n\n';
  md += `Generado por \`tests/quant_backtest/run.js\` el ${new Date().toISOString().slice(0, 10)} con datos de Yahoo al ${lastDate} (calibraciones de \`build.py\` del ${D.built}). ` +
    `${D.calibrations.length} orígenes trimestrales (${D.calibrations[0].origin} a ${D.calibrations[D.calibrations.length - 1].origin}), ${NAMES.length} portafolios en pesos, ${N} trayectorias por pronóstico, ${nf} pares origen-portafolio. ` +
    'Mismo núcleo que el navegador (`campo/quant-core.js`). Todos los motores con la MISMA deriva (prior por clase): se compara el modelo de riesgo. ' +
    'Cada calibración usa solo datos hasta su origen (HMM, multiplicadores, correlaciones por régimen y GJR-GARCH de 5 años).\n\n' +
    '**Motores.** `v1`: choques normales con la covarianza del último año (lo que hacía la app). `v1-5y`: igual, con 5 años de historia — es la línea base del motor de regímenes, que usa volatilidad de 5 años. ' +
    '`regime`: réplica simplificada del motor de regímenes (GJR-GARCH, t, activos nativos + USD/MXN, paridad descubierta completa). ' +
    '`prod`: el `pf-model.js` real (toRegime/mcBundle): paridad descubierta amortiguada, reversión a la paridad de poder de compra, incertidumbre de la deriva y volatilidades/correlaciones de 5 años semanales.\n\n' +
    '**Metodología.** Los 4 portafolios comparten las mismas fechas y están muy correlacionados: no son 136 observaciones independientes. Las pruebas de calibración se hacen **por portafolio** (n ≈ 34; umbral de Bonferroni 0.05/4 = 0.0125); la cobertura del VaR 95 % también por **conglomerados de origen** (la tasa de violación de cada origen es el promedio de sus portafolios; z con la dispersión entre orígenes). ' +
    'Las comparaciones de pérdida (CRPS, pinball de colas) son **Diebold-Mariano** sobre el diferencial promedio por origen, con varianza HAC (Newey-West; a 12 meses se traslapan 3 orígenes previos).\n\n' +
    '**Límites.** Cetes como tasa fija de 6.5 % (sin token de Banxico al construir: no hay historia de tasas ni de inflación); `prod` corre sin inflación de Ornstein-Uhlenbeck (necesita Banxico) y con la covarianza muestral de un año en lugar de la encogida del libro de movimientos; el oro no tiene clase de régimen.\n\n';
  md += '## Pérdidas (promedio de todos los pares; puntos porcentuales, menor es mejor)\n\n| Horizonte | Motor | n | Pinball τ=5 % | τ=10 % | τ=50 % | τ=90 % | τ=95 % | CRPS |\n|---|---|---|---|---|---|---|---|---|\n';
  HZ.forEach(h => ENG.forEach(e => { const r = res[e + h]; md += `| ${h} M | ${e} | ${r.n} | ${r.pin.map(x => f(x * 100, 3)).join(' | ')} | ${f(r.crps * 100, 3)} |\n`; }));
  md += '\n## Calibración por portafolio\n\nCada celda lista los 4 portafolios en este orden: ' + NAMES.join(' · ') + '. Violaciones = tasa de pérdidas peores que el VaR 95 % del motor (meta 5 %). «Conglomerados» = tasa por origen y p (z).\n\n' +
    '| Horizonte | Motor | Violaciones VaR 95 % | Conglomerados (p) | PIT KS p | Kupiec p | Christoffersen p |\n|---|---|---|---|---|---|---|\n';
  HZ.forEach(h => ENG.forEach(e => { const r = res[e + h]; md += `| ${h} M | ${e} | ${r.per.map(x => pc(x.rate)).join(' · ')} | ${pc(r.rate)} (${f(r.cl.p)}) | ${r.per.map(x => f(x.ks.p, 2)).join(' · ')} | ${r.per.map(x => f(x.kup.p, 2)).join(' · ')} | ${h === 12 ? 'n/a (traslape)' : r.per.map(x => f(x.chr.p, 2)).join(' · ')} |\n`; }));
  md += '\n## Comparaciones Diebold-Mariano (mejora relativa de la pérdida; p HAC de dos colas)\n\n| Horizonte | Motor vs línea base | CRPS | p | Colas (pinball τ 5 + 10 %) | p |\n|---|---|---|---|---|---|\n';
  const cmps = {};
  HZ.forEach(h => ['regime', 'prod'].forEach(e => ['v1-5y', 'v1'].forEach(b => {
    const c = cmps[e + b + h] = { crps: cmp(e, b, h, r => r.crps), tail: cmp(e, b, h, r => r.pin[0] + r.pin[1]) };
    md += `| ${h} M | ${e} vs ${b} | ${pc(c.crps.rel)} | ${f(c.crps.p)} | ${pc(c.tail.rel)} | ${f(c.tail.p)} |\n`; })));
  md += '\n## Criterios del blueprint (línea base: `v1-5y`)\n\n| Criterio | Meta | regime | prod |\n|---|---|---|---|\n';
  let pass = 0, tot = 0;
  const row = (name, goal, fn) => { const cells = ['regime', 'prod'].map(e => { const [txt, ok] = fn(e); tot++; if (ok) pass++; return `${txt} ${MARK(ok)}`; }); md += `| ${name} | ${goal} | ${cells.join(' | ')} |\n`; };
  HZ.forEach(h => {
    row(`CRPS ${h} M`, 'mejora > 0 con p < 0.10', e => { const c = cmps[e + 'v1-5y' + h].crps; return [`${pc(c.rel)} (p ${f(c.p, 2)})`, c.rel > 0 && c.p < 0.10]; });
    row(`Pinball en colas ${h} M`, 'reducción ≥ 10 %', e => { const c = cmps[e + 'v1-5y' + h].tail; return [`${pc(c.rel)} (p ${f(c.p, 2)})`, c.rel >= 0.10]; });
    row(`Cobertura VaR 95 % ${h} M`, 'conglomerados p > 0.05 y error < v1-5y', e => { const a = res[e + h], b = res['v1-5y' + h], er = Math.abs(a.rate - 0.05), eb = Math.abs(b.rate - 0.05); return [`p ${f(a.cl.p, 2)}; error ${pc(er)} vs ${pc(eb)}`, a.cl.p > 0.05 && er < eb]; });
    row(`PIT uniforme ${h} M`, 'KS p > 0.0125 en cada portafolio', e => { const a = res[e + h]; return [`mín p ${f(a.minKs, 3)}`, a.minKs > 0.0125]; });
    if (h < 12) row(`Christoffersen ${h} M`, 'p > 0.0125 en cada portafolio', e => { const a = res[e + h]; return [`mín p ${f(a.minChr, 3)}`, a.minChr > 0.0125]; });
  });
  md += `\nCriterios cumplidos: ${pass} de ${tot} (regime y prod cuentan por separado). Con orígenes trimestrales los horizontes de 1 y 3 meses no se traslapan; a 12 meses sí (4 pronósticos comparten cada año): la independencia de las violaciones no se prueba a ese plazo y la varianza de las diferencias de pérdida es HAC. ` +
    'Las pruebas de QLIKE (HAR-RV) y Brier/ECE (probabilidad de caída) están en la respuesta de `/api/quant/vol-forecast` de cada portafolio; HRP walk-forward queda pendiente.\n';
  const out = path.join(__dirname, '..', '..', 'docs', 'quant-backtest.md'); fs.writeFileSync(out, md);
  console.log(md); console.log('segundos', ((Date.now() - t0) / 1000).toFixed(1));
}

(async () => {
  for (let oi = 0; oi < D.calibrations.length; oi++) {
    const cal = D.calibrations[oi], o = cal.origin;
    for (const name of NAMES) {
      const B = bundles(PORTS[name], cal, o); if (!B) continue;
      B.prod = await prodBundle(B, cal, o);
      for (const e of ENG) {
        const R = Q.simulate(B[e]), M1 = 13;
        for (const h of HZ) {
          if (addMonths(o, h) > lastDate) continue;
          const y = realized(B.w, o, h), xs = new Float64Array(R.n); for (let p = 0; p < R.n; p++) xs[p] = R.vals[p * M1 + h] - 1; xs.sort();
          let below = 0; for (let p = 0; p < xs.length; p++) if (xs[p] <= y) below++;
          REC[e + h].push({ oi, name, pit: (below + 0.5) / (xs.length + 1), viol: y < xs[Math.floor(0.05 * (xs.length - 1))] ? 1 : 0,
            pin: TAUS.map(t => pinball(xs[Math.round(t * (xs.length - 1))], y, t)), crps: crps(xs, y) });
        }
      }
      nf++;
    }
  }
  const res = {}; ENG.forEach(e => HZ.forEach(h => { res[e + h] = stats(e, h); }));
  informe(res);
})().catch(e => { console.error(e); process.exit(1); });
