/* Backtest fuera de muestra del motor cuantitativo (blueprint §5) — paso 2.
   Corre el MISMO núcleo del navegador (campo/quant-core.js) en cada origen trimestral 2016–2025 con dos motores:
     v1     — choques normales con la covarianza del último año en pesos (lo que hacía la app);
     regime — régimen de 3 estados + GJR-GARCH + cópula t + activos nativos y USD/MXN como factor, calibrado SOLO con el pasado.
   Ambos con la MISMA deriva (prior de largo plazo por clase): se compara el modelo de RIESGO, no una apuesta de rendimiento.
   4 portafolios en pesos; horizontes de 1, 3 y 12 meses; métricas: PIT (Kolmogorov-Smirnov), Kupiec (VaR 95 %),
   Christoffersen (independencia de las violaciones), pérdida pinball por cuantil y CRPS. Escribe docs/quant-backtest.md.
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
  return { v1, regime: rg, w: port };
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

/* ---------- corrida ---------- */
const ENG = ['v1', 'regime'], acc = {};
ENG.forEach(e => HZ.forEach(h => { acc[e + h] = { pit: [], viol: {}, pin: TAUS.map(() => 0), crps: 0, n: 0 }; }));
const lastDate = grid[grid.length - 1];
let t0 = Date.now(), nf = 0;
for (const cal of D.calibrations) {
  const o = cal.origin;
  for (const name in PORTS) {
    const B = bundles(PORTS[name], cal, o); if (!B) continue;
    for (const e of ENG) {
      const R = Q.simulate(B[e]), M1 = 13;
      for (const h of HZ) {
        if (addMonths(o, h) > lastDate) continue;
        const y = realized(B.w, o, h), xs = new Float64Array(R.n); for (let p = 0; p < R.n; p++) xs[p] = R.vals[p * M1 + h] - 1; xs.sort();
        const a = acc[e + h]; let below = 0; for (let p = 0; p < xs.length; p++) if (xs[p] <= y) below++; a.pit.push((below + 0.5) / (xs.length + 1));
        const q05 = xs[Math.floor(0.05 * (xs.length - 1))]; (a.viol[name] = a.viol[name] || []).push(y < q05 ? 1 : 0);
        TAUS.forEach((t, i) => { a.pin[i] += pinball(xs[Math.round(t * (xs.length - 1))], y, t); });
        a.crps += crps(xs, y); a.n++;
      }
    }
    nf++;
  }
}
const res = {}; ENG.forEach(e => HZ.forEach(h => { const a = acc[e + h], v = [].concat(...Object.values(a.viol)); res[e + h] = { n: a.n, ks: ksP(a.pit), kup: kupiec(v, 0.05), chr: christoffersen(Object.values(a.viol)), pin: a.pin.map(x => x / a.n), crps: a.crps / a.n }; }));

/* ---------- informe ---------- */
const f = (x, d = 3) => x == null || !isFinite(x) ? '—' : x.toFixed(d), pc = x => (x * 100).toFixed(1) + ' %';
let md = '# Backtest fuera de muestra del motor cuantitativo\n\n';
md += `Generado por \`tests/quant_backtest/run.js\` el ${new Date().toISOString().slice(0, 10)} con datos de Yahoo al ${lastDate} (calibraciones de \`build.py\` del ${D.built}). ` +
  `${D.calibrations.length} orígenes trimestrales (${D.calibrations[0].origin} a ${D.calibrations[D.calibrations.length - 1].origin}), 4 portafolios en pesos, ${N} trayectorias por pronóstico, ${nf} pares origen-portafolio. ` +
  'Mismo núcleo que el navegador (`campo/quant-core.js`). Ambos motores con la MISMA deriva (prior por clase, paridad descubierta completa): se compara el modelo de riesgo. ' +
  'Cada calibración usa solo datos hasta su origen (HMM, multiplicadores, correlaciones por régimen y GJR-GARCH de 5 años). Cetes como tasa fija de 6.5 % (sin token de Banxico al construir).\n\n';
md += '| Horizonte | Motor | n | PIT KS (p) | Violaciones VaR 95 % | Kupiec p | Christoffersen p | Pinball τ=5 % | τ=10 % | τ=50 % | τ=90 % | τ=95 % | CRPS |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
HZ.forEach(h => ENG.forEach(e => { const r = res[e + h]; md += `| ${h} M | ${e} | ${r.n} | ${f(r.ks.D)} (${f(r.ks.p)}) | ${pc(r.kup.rate)} | ${f(r.kup.p)} | ${f(r.chr.p)} | ${r.pin.map(x => f(x * 100, 3)).join(' | ')} | ${f(r.crps * 100, 3)} |\n`; }));
md += '\nPinball y CRPS en puntos porcentuales de rendimiento (menor es mejor).\n\n## Criterios del blueprint\n\n| Criterio | Meta | Resultado |\n|---|---|---|\n';
HZ.forEach(h => {
  const a = res['v1' + h], b = res['regime' + h], css = 1 - b.crps / a.crps, tail = 1 - (b.pin[0] + b.pin[1]) / (a.pin[0] + a.pin[1]);
  md += `| CRPSS ${h} M | > 0 | ${f(css)} ${css > 0 ? '✔' : '✘'} |\n`;
  md += `| Pinball en colas (τ 5 y 10 %) ${h} M | reducción ≥ 10 % | ${pc(tail)} ${tail >= 0.10 ? '✔' : '✘'} |\n`;
  md += `| Kupiec ${h} M (régimen) | p > 0.05 y error de cobertura < v1 | p ${f(b.kup.p)}; error ${pc(Math.abs(b.kup.rate - 0.05))} vs ${pc(Math.abs(a.kup.rate - 0.05))} ${b.kup.p > 0.05 && Math.abs(b.kup.rate - 0.05) < Math.abs(a.kup.rate - 0.05) ? '✔' : '✘'} |\n`;
  md += `| PIT uniforme ${h} M (régimen) | KS p > 0.05 | ${f(b.ks.p)} ${b.ks.p > 0.05 ? '✔' : '✘'} |\n`;
  if (h < 12) md += `| Christoffersen ${h} M (régimen) | p > 0.05 | ${f(b.chr.p)} ${b.chr.p > 0.05 ? '✔' : '✘'} |\n`;
});
md += '\nCon orígenes trimestrales, los horizontes de 1 y 3 meses no se traslapan; a 12 meses sí (4 pronósticos comparten cada año), así que sus pruebas de independencia y de cobertura no son válidas como tales y no se reportan como criterio. Las pruebas de QLIKE (HAR-RV) y Brier/ECE (probabilidad de caída) están en la respuesta de `/api/quant/vol-forecast` de cada portafolio; HRP walk-forward queda pendiente.\n';
const out = path.join(__dirname, '..', '..', 'docs', 'quant-backtest.md'); fs.writeFileSync(out, md);
console.log(md); console.log('segundos', ((Date.now() - t0) / 1000).toFixed(1));
