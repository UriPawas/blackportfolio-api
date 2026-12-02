/* Invariantes del núcleo cuantitativo (campo/quant-core.js). Correr: node --test tests/campo/ */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../../campo/quant-core.js');

function covFrom(sig, R) { const d = sig.length, C = new Float64Array(d * d); for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) C[i * d + j] = R[i * d + j] * sig[i] * sig[j]; return C; }
function eye(d) { const I = new Float64Array(d * d); for (let i = 0; i < d; i++) I[i * d + i] = 1; return I; }
/* paquete mínimo del modo v1: k activos, pesos, sin costos */
function bundle(o) {
  const k = o.sig.length, R = o.R || eye(k), cov = covFrom(o.sig, R), M = o.M || 120, Mx = o.Mx || M, infl = o.infl || 0;
  const PiFix = new Float64Array(Mx + 1); for (let m = 0; m <= Mx; m++) PiFix[m] = Math.pow(1 + infl, m / 12);
  const W = Float64Array.from(o.W || new Array(k).fill(1 / k)), V0 = o.V0 == null ? 100000 : o.V0;
  const val0 = new Float64Array(k), bas0 = new Float64Array(k); for (let i = 0; i < k; i++) { val0[i] = V0 * W[i]; bas0[i] = V0 * W[i]; }
  const mu = new Float64Array(k); for (let i = 0; i < k; i++) mu[i] = (Math.log(1 + o.E[i]) - o.sig[i] * o.sig[i] / 2) / 12;
  return Object.assign({ mode: 'v1', k, M, Mx, nx: o.nx || 0, n: o.n || 4000, seed: o.seed || 12345, dist: o.dist || 'normal', nu1: 5, tCap: 3,
    mu, sig: Float64Array.from(o.sig), L: Q.chol(cov, k), Lpu: Q.chol(R, k), puS: new Float64Array(k), W, V0, val0, bas0,
    c: o.c || 0, indexed: !!o.indexed, accM: o.accM == null ? M : o.accM, wd: o.wd || 0, gk: !!o.gk, feeM: 1, reb: o.reb || 'annual', tc: o.tc || 0, tax: false,
    tcl: new Int8Array(k), rate: [0.1, 0.3], real: !!o.real, PiFix, goal: o.goal || 0, samples: 18, keepG: !!o.keepG, swrQ: o.swrQ, trackA: !!o.trackA, trackB: !!o.trackB }, o.extra || {});
}

test('zigurat: media 0, varianza 1, curtosis 3 y colas normales', () => {
  const r = new Q.Rng(7); let s = 0, s2 = 0, s4 = 0, t3 = 0; const N = 2e6;
  for (let i = 0; i < N; i++) { const x = r.n(); s += x; s2 += x * x; s4 += x * x * x * x; if (Math.abs(x) > 3) t3++; }
  assert.ok(Math.abs(s / N) < 0.003); assert.ok(Math.abs(s2 / N - 1) < 0.005); assert.ok(Math.abs(s4 / N - 3) < 0.03);
  assert.ok(Math.abs(t3 / N - 0.0026998) < 0.0002, 'P(|Z|>3) ≈ 0.27 %');
});

test('gamma de Marsaglia-Tsang: media y varianza', () => {
  const r = new Q.Rng(3); for (const a of [2.25, 3.5, 6]) { let s = 0, s2 = 0; const N = 4e5; for (let i = 0; i < N; i++) { const x = r.gamma(a); s += x; s2 += x * x; } const m = s / N; assert.ok(Math.abs(m - a) / a < 0.01); assert.ok(Math.abs(s2 / N - m * m - a) / a < 0.03); }
});

test('t truncada: varianza normalizada a 1 y log E[e^{sZ}] exacto contra Monte Carlo', () => {
  const tb = Q.tTable(5, 3), r = new Q.Rng(11), N = 6e5, s = 0.25; let v = 0, e = 0;
  for (let i = 0; i < N; i++) { const W = 2 * r.gamma(2.5), S = Math.min(3, Math.sqrt(3 / W)) * tb.fz, z = S * r.n(); v += z * z; e += Math.exp(s * z); }
  assert.ok(Math.abs(v / N - 1) < 0.01, 'var ' + v / N); assert.ok(Math.abs(Math.log(e / N) - Q.lmgf(tb, s * s)) < 0.002);
  assert.ok(tb.kurt > 3.5, 'colas más gruesas que la normal');
});

test('log-MGF de la t truncada: tabla hasta s² = 4 y cola con la pendiente asintótica, contra la integral exacta', () => {
  /* antes la tabla llegaba a 0.5 y la cola seguía la última pendiente: ν = 4.5, s² = 1.5 → error −1.12; s² = 3 → −6.37 (e^6.4 ≈ 580×) */
  function exacto(nu, cap, s2) {
    const a = nu / 2, lg = Q.lgamma(a), N = 120000, lo = Math.log(1e-6), hi = Math.log(nu * 40 + 400), h = (hi - lo) / N; let m0 = 0, m2 = 0;
    const pw = new Float64Array(N + 1), S2 = new Float64Array(N + 1);
    for (let i = 0; i <= N; i++) { const x = lo + i * h, w = Math.exp(x), f = Math.exp(-a * Math.LN2 - lg + (a - 1) * x - w / 2) * w * h * (i === 0 || i === N ? 0.5 : 1); pw[i] = f; S2[i] = Math.min(cap * cap, (nu - 2) / w); m0 += f; m2 += f * S2[i]; }
    const fz2 = m0 / m2; let e = 0; for (let i = 0; i <= N; i++) e += pw[i] * Math.exp(0.5 * s2 * S2[i] * fz2); return Math.log(e / m0);
  }
  for (const nu of [4.5, 5, 9]) {
    const tb = Q.tTable(nu, 3);
    /* dentro de la tabla (s² ≤ 4, σ de 200 % en un solo paso) el error es < 0.2 %; s² = 6 queda fuera: la recta asintótica aún no
       converge del todo (ν = 9: 0.11 en el log) pero ya no es la subestimación de e^−6 de antes */
    for (const s2 of [0.05, 0.5, 0.9, 1.5, 3, 3.9, 6]) { const ex = exacto(nu, 3, s2), err = Math.abs(Q.lmgf(tb, s2) - ex); assert.ok(err < (s2 > 4 ? 0.15 : 2e-3 * Math.max(1, ex)), 'ν=' + nu + ' s²=' + s2 + ': error ' + err); }
  }
});

test('Black-Litterman: una vista sobre un activo sin varianza se descarta sola y no borra las demás', () => {
  const k = 3, S = Float64Array.from([0.04, 0, 0, 0, 0.09, 0, 0, 0, 0]), Pi = Float64Array.from([0.08, 0.1, 0.05]), tau = 0.03;
  const dos = Q.blWoodbury(Pi, S, Float64Array.from([1, 0, 0, 0, 0, 1]), [0.02, 0.2], [0.6, 0.6], tau, k, 2);   /* la 2.ª es sobre el activo sin varianza */
  const sola = Q.blWoodbury(Pi, S, Float64Array.from([1, 0, 0]), [0.02], [0.6], tau, k, 1);
  assert.ok(Math.abs(sola[0] - Pi[0]) > 1e-4, 'la vista válida sí mueve');
  for (let i = 0; i < k; i++) assert.ok(Math.abs(dos[i] - sola[i]) < 1e-12, 'activo ' + i + ': ' + dos[i] + ' vs ' + sola[i]);
});

test('Cholesky reconstruye y nearCorr devuelve una correlación PSD', () => {
  const R = Float64Array.from([1, 0.9, 0.9, 0.9, 1, -0.9, 0.9, -0.9, 1]); /* no PSD */
  const C = Q.nearCorr(R, 3), e = Q.eigSym(C, 3);
  for (let j = 0; j < 3; j++) { assert.ok(e.val[j] > 0); assert.ok(Math.abs(C[j * 3 + j] - 1) < 1e-12); }
  const L = Q.chol(C, 3); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let s = 0; for (let q = 0; q < 3; q++) s += L[i * 3 + q] * L[j * 3 + q]; assert.ok(Math.abs(s - C[i * 3 + j]) < 1e-9); }
});

test('Marchenko-Pastur: conserva la traza, diagonal 1 y PSD; con N<5 no toca nada', () => {
  const d = 8, T = 60, r = new Q.Rng(5), X = []; for (let i = 0; i < d; i++) X.push(new Float64Array(T));
  for (let t = 0; t < T; t++) { const f = r.n(); for (let i = 0; i < d; i++) X[i][t] = 0.6 * f + r.n(); }
  const C = new Float64Array(d * d); const mean = X.map(x => x.reduce((a, b) => a + b) / T), sd = X.map((x, i) => Math.sqrt(x.reduce((a, b) => a + (b - mean[i]) ** 2, 0) / T));
  for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) { let s = 0; for (let t = 0; t < T; t++) s += (X[i][t] - mean[i]) * (X[j][t] - mean[j]); C[i * d + j] = s / T / sd[i] / sd[j]; }
  const out = Q.rmtClean(C, d, T); let tr = 0; for (let j = 0; j < d; j++) { tr += out.C[j * d + j]; }
  assert.ok(Math.abs(tr - d) < 1e-9); assert.ok(out.nSignal >= 1 && out.nSignal < d); assert.ok(Q.eigSym(out.C, d).val[d - 1] > 0);
  const small = Q.rmtClean(Float64Array.from([1, 0.3, 0.3, 1]), 2, 100); assert.equal(small.C[1], 0.3);
});

/* λmín de una plana d×d tras repararla; y que el Cholesky la tome sin recortar pivotes */
function lmin(C, d) { return Q.eigSym(C, d).val[d - 1]; }
function cholSano(C, d) { const L = Q.chol(C, d); for (let i = 0; i < d; i++) assert.ok(L[i * d + i] > 1e-4 && isFinite(L[i * d + i]), 'pivote ' + i + ' = ' + L[i * d + i]); }

test('rmtClean: una correlación indefinida (λmín ≪ 0) sale PSD con diagonal 1, también por las ramas que antes no tocaban nada', () => {
  /* 6 activos muy correlacionados salvo un par que dice lo contrario: imposible juntas (como pares con fechas escalonadas) */
  const d = 6, R = new Float64Array(d * d).fill(0.9); for (let i = 0; i < d; i++) R[i * d + i] = 1; R[1] = R[d] = -0.9;
  assert.ok(lmin(R, d) < -0.5, 'la entrada no es PSD: λmín = ' + lmin(R, d));
  for (const T of [100, 400]) {
    const out = Q.rmtClean(R, d, T);
    assert.ok(lmin(out.C, d) > 5e-7, 'T = ' + T + ': λmín = ' + lmin(out.C, d));
    for (let i = 0; i < d; i++) assert.ok(Math.abs(out.C[i * d + i] - 1) < 1e-12);
    cholSano(out.C, d);
  }
});

test('rmtClean con T ≤ N (muestral de rango deficiente): PSD con piso 1e-6, no devuelve la matriz tal cual', () => {
  const d = 8, r = new Q.Rng(21);
  for (const T of [4, 7, 8]) {
    const X = []; for (let i = 0; i < d; i++) X.push(Float64Array.from({ length: T }, () => r.n()));
    const mean = X.map(x => x.reduce((a, b) => a + b) / T), sd = X.map((x, i) => Math.sqrt(x.reduce((a, b) => a + (b - mean[i]) ** 2, 0) / T));
    const C = new Float64Array(d * d); for (let i = 0; i < d; i++) for (let j = 0; j < d; j++) { let s = 0; for (let t = 0; t < T; t++) s += (X[i][t] - mean[i]) * (X[j][t] - mean[j]); C[i * d + j] = s / T / sd[i] / sd[j]; }
    assert.ok(lmin(C, d) < 1e-6, 'T = ' + T + ': la muestral tiene rango ≤ T−1, λmín = ' + lmin(C, d));
    const out = Q.rmtClean(C, d, T);
    assert.ok(lmin(out.C, d) > 5e-7, 'T = ' + T + ': λmín = ' + lmin(out.C, d)); cholSano(out.C, d);
  }
});

test('QP: mínima varianza y Máximo Sharpe (Charnes-Cooper) contra búsqueda exhaustiva', () => {
  const sig = [0.18, 0.22, 0.08, 0.60], R = Float64Array.from([1, 0.8, 0.1, 0.4, 0.8, 1, 0.05, 0.45, 0.1, 0.05, 1, 0.0, 0.4, 0.45, 0, 1]), k = 4, cov = covFrom(sig, R), cap = 0.5;
  const e = [0.05, 0.07, 0.01, 0.12];
  function f(w) { let ex = 0, v = 0; for (let i = 0; i < k; i++) { ex += e[i] * w[i]; for (let j = 0; j < k; j++) v += w[i] * cov[i * k + j] * w[j]; } return { s: ex / Math.sqrt(v), v }; }
  let bestS = -1, bestV = 1e9; const st = 0.02;
  for (let a = 0; a <= cap + 1e-9; a += st) for (let b = 0; b <= cap + 1e-9; b += st) for (let c = 0; c <= cap + 1e-9; c += st) { const d = 1 - a - b - c; if (d < -1e-9 || d > cap + 1e-9) continue; const r = f([a, b, c, Math.max(0, d)]); if (r.s > bestS) bestS = r.s; if (r.v < bestV) bestV = r.v; }
  const ws = Q.maxSharpeQP(cov, Float64Array.from(e), k, cap), wv = Q.minVarQP(cov, k, cap);
  assert.ok(Math.abs(ws.reduce((a, b) => a + b) - 1) < 1e-9); assert.ok(Math.max(...ws) <= cap + 1e-6);
  assert.ok(f(ws).s >= bestS - 1e-6, 'Sharpe QP ' + f(ws).s + ' vs rejilla ' + bestS);
  assert.ok(f(wv).v <= bestV + 1e-9, 'varianza QP ' + f(wv).v + ' vs rejilla ' + bestV);
  assert.equal(Q.maxSharpeQP(cov, Float64Array.from([-0.01, -0.02, -0.03, -0.01]), k, cap), null);
});

test('HRP: suma 1, respeta el tope y no premia duplicados (VOO ≈ IVV)', () => {
  const sig = [0.17, 0.17, 0.22, 0.06], R = Float64Array.from([1, 0.999, 0.9, 0.1, 0.999, 1, 0.9, 0.1, 0.9, 0.9, 1, 0.05, 0.1, 0.1, 0.05, 1]), k = 4;
  const w = Q.hrp(covFrom(sig, R), R, k, 0.6);
  assert.ok(Math.abs(w.reduce((a, b) => a + b) - 1) < 1e-12); assert.ok(Math.max(...w) <= 0.6 + 1e-12);
  assert.ok(Math.abs(w[0] - w[1]) < 1e-9, 'gemelos con el mismo peso'); assert.ok(w[3] > w[0] && w[3] > w[2], 'el bono, menos volátil y poco correlacionado, pesa más');
});

test('HRP con un activo de varianza 0 no pierde capital: suma 1 y respeta el tope', () => {
  /* sin piso, cvar([0]) = 0 daba w = [1,0,0,0]; el tope dejaba 0.35 y el resto se perdía (Σw = 0.35) */
  const sig = [0, 0.18, 0.22, 0.50], R = Float64Array.from([1, 0.2, 0.2, 0.2, 0.2, 1, 0.5, 0.3, 0.2, 0.5, 1, 0.3, 0.2, 0.3, 0.3, 1]);
  const w = Q.hrp(covFrom(sig, R), R, 4, 0.35);
  assert.ok(Math.abs(w.reduce((a, b) => a + b) - 1) < 1e-9, 'Σw = ' + w.reduce((a, b) => a + b));
  assert.ok(Math.max(...w) <= 0.35 + 1e-9); assert.ok(w.every(x => x >= 0));
  /* y la rutina del tope sola: si los demás pesan exactamente 0, el excedente se reparte parejo */
  const c = Q.capProportional(Float64Array.from([1, 0, 0, 0]), 0.35);
  assert.ok(Math.abs(c.reduce((a, b) => a + b) - 1) < 1e-9 && Math.max(...c) <= 0.35 + 1e-9, Array.from(c).join());
  const inf = Q.capProportional(Float64Array.from([0.5, 0.5]), 0.3); /* tope inalcanzable (cap·k < 1): no se inventa nada ni se cuelga */
  assert.deepEqual(Array.from(inf), [0.3, 0.3]);
});

test('Monte Carlo v1: E[V_T] = V0·(1+E)^Y (normal, sin costos) y CRN deterministas', () => {
  const P = bundle({ sig: [0.16, 0.25], E: [0.08, 0.10], R: Float64Array.from([1, 0.5, 0.5, 1]), M: 120, n: 20000, reb: 'annual' });
  const a = Q.run(P), b = Q.run(P), Er = 0.5 * 0.08 + 0.5 * 0.10, expect = 100000 * Math.pow(1 + Er, 10);
  assert.ok(Math.abs(a.stats.mean / expect - 1) < 0.015, 'media ' + a.stats.mean + ' vs ' + expect);
  assert.equal(a.stats.median, b.stats.median); assert.deepEqual(Array.from(a.pct.p10), Array.from(b.pct.p10));
});

test('vista previa = subconjunto exacto de la corrida completa (semilla por par)', () => {
  const P = bundle({ sig: [0.2, 0.3], E: [0.07, 0.09], M: 60, n: 2000 });
  const full = Q.simulate(P), pre = Q.simulate(P, 400);
  for (let p = 0; p < 400; p++) assert.equal(pre.vals[p * 61 + 60], full.vals[p * 61 + 60]);
});

test('t de Student y bloques no inventan rendimiento: media aritmética preservada', () => {
  for (const dist of ['t']) {
    const P = bundle({ sig: [0.5], E: [0.10], M: 60, n: 40000, dist, reb: 'none' });
    const r = Q.run(P), expect = 100000 * Math.pow(1.10, 5);
    assert.ok(Math.abs(r.stats.mean / expect - 1) < 0.03, dist + ': ' + r.stats.mean / expect);
  }
});

test('retiro: ruina absorbente, supervivencia monótona y tasa de retiro segura coherente', () => {
  const base = { sig: [0.15], E: [0.06], M: 360, n: 4000, V0: 1e6, accM: 0, reb: 'none', keepG: true, swrQ: [0.9, 0.95] };
  const lo = Q.run(bundle(Object.assign({ wd: 3000 }, base))), hi = Q.run(bundle(Object.assign({ wd: 8000 }, base)));
  assert.ok(lo.stats.pSurv > hi.stats.pSurv); assert.ok(hi.stats.pSurv < 1);
  const sw = lo.swr; assert.ok(sw[0].monthly > sw[1].monthly, 'SWR 90 % > SWR 95 %');
  /* con el retiro de SWR 90 %, la supervivencia del motor completo debe rondar 90 % (sin ISR, la recursión es exacta) */
  const chk = Q.run(bundle(Object.assign({ wd: sw[0].monthly }, base)));
  assert.ok(Math.abs(chk.stats.pSurv - 0.9) < 0.01, 'supervivencia ' + chk.stats.pSurv);
  assert.ok(lo.stats.sorr && lo.stats.sorr.badStart <= lo.stats.sorr.rest, 'un mal arranque no mejora la supervivencia');
});

/* el retiro seguro (libro sombra) debe coincidir con lo que el motor completo da a ese retiro: supervivencia ≈ q */
function swrVsMotor(o) {
  const base = Object.assign({ M: 240, n: 3000, V0: 1e6, accM: 0, keepG: true, swrQ: [0.9] }, o);
  const a = Q.run(bundle(Object.assign({ wd: 3000 }, base)));
  const w = a.swr[0].monthly, b = Q.run(bundle(Object.assign({}, base, { wd: w, keepG: false, swrQ: null })));
  return { w, surv: b.stats.pSurv };
}
const R2 = Float64Array.from([1, 0.3, 0.3, 1]), CRIPTO = { sig: [0.16, 0.7], E: [0.07, 0.25], R: R2 };
test('retiro seguro: neto de comisión e ISR (antes el libro sombra usaba el valor bruto)', () => {
  const r = swrVsMotor(Object.assign({}, CRIPTO, { W: [0.5, 0.5], reb: 'quarterly', tc: 0.01, extra: { tax: true, tcl: Int8Array.from([0, 1]) } }));
  assert.ok(Math.abs(r.surv - 0.9) < 0.015, 'supervivencia al retiro seguro ' + r.surv);
});
test('retiro seguro con "solo con aportes": el libro sombra nunca vendía lo sobreponderado (83.5 % en lugar de 90 %)', () => {
  const r = swrVsMotor(Object.assign({}, CRIPTO, { W: [0.2, 0.8], reb: 'contrib' }));
  assert.ok(Math.abs(r.surv - 0.9) < 0.02, 'supervivencia al retiro seguro ' + r.surv);
});
test('retiro seguro con Guyton-Klinger: el retiro seguro sube con la regla (antes quedaba congelado)', () => {
  const o = Object.assign({}, CRIPTO, { W: [0.6, 0.4], reb: 'annual' }), sin = swrVsMotor(o), con = swrVsMotor(Object.assign({ gk: true }, o));
  assert.ok(con.w > sin.w * 1.3, 'con GK ' + con.w + ' vs sin ' + sin.w);
  assert.ok(Math.abs(con.surv - 0.9) < 0.015, 'supervivencia con GK ' + con.surv);
});
test('retiro seguro con inflación y un retiro de partida que arruina a casi todos: usa el índice de precios de cada mes', () => {
  /* las trayectorias ya arruinadas no guardaban Π (leía 1): con 4 % de inflación el retiro seguro salía 40 % alto y sobrevivía 64 % */
  const r = swrVsMotor(Object.assign({}, CRIPTO, { W: [0.5, 0.5], reb: 'none', infl: 0.04, real: true, wd: 9000 }));
  assert.ok(Math.abs(r.surv - 0.9) < 0.015, 'supervivencia al retiro seguro ' + r.surv);
});

test('Metas: V_T = A + c·B exacto sin costos (linealidad que usa la pestaña)', () => {
  const P0 = bundle({ sig: [0.18, 0.1], E: [0.08, 0.05], M: 120, n: 2000, c: 0, trackA: true, trackB: true });
  const P5 = bundle({ sig: [0.18, 0.1], E: [0.08, 0.05], M: 120, n: 2000, c: 5000 });
  const r0 = Q.run(P0), r5 = Q.simulate(P5);
  for (let p = 0; p < 2000; p += 97) assert.ok(Math.abs(r0.A[p] + 5000 * r0.B[p] - r5.vals[p * 121 + 120]) / r5.vals[p * 121 + 120] < 1e-5);
});

test('métricas de cola: CVaR ≤ p5 y CDaR ≥ caída p90', () => {
  const r = Q.run(bundle({ sig: [0.25], E: [0.08], M: 120, n: 4000 }));
  assert.ok(r.stats.cvar95 <= r.stats.p5 + 1e-6); assert.ok(r.stats.cdar95 >= r.stats.mddP90 - 1e-6);
  assert.ok(r.stats.uwMedian > 0);
});

/* modo 'regime': con régimen estacionario al inicio, Σπ·δ = 0 y Σπ·m² = 1, la media aritmética de largo plazo es la del supuesto
   (GARCH y t incluidos: cada subpaso descuenta su log E[e^ε] exacto) */
function regimeBundle(o) {
  const P = bundle(Object.assign({ n: 20000, reb: 'none' }, o)), k = P.k, d = k, SUB = 4, sig = o.sig;
  const Pm = Float64Array.from([0.9, 0.08, 0.02, 0.2, 0.7, 0.1, 0.05, 0.25, 0.7]);
  /* estacionaria de Pm por potencias */
  let pi = [1 / 3, 1 / 3, 1 / 3]; for (let it = 0; it < 500; it++) pi = [0, 1, 2].map(j => pi.reduce((a, p, i) => a + p * Pm[i * 3 + j], 0));
  const m = [0.7, 1.1, 1.9], m2 = m.reduce((a, x, i) => a + pi[i] * x * x, 0), mult = new Float64Array(3 * d), dmu = new Float64Array(3 * d);
  const dsh = [0.03, -0.01, -0.12], dbar = dsh.reduce((a, x, i) => a + pi[i] * x, 0);
  for (let s = 0; s < 3; s++) for (let j = 0; j < d; j++) { mult[s * d + j] = m[s] / Math.sqrt(m2); dmu[s * d + j] = (dsh[s] - dbar) / 12; }
  const R = o.R || eye(k), L = Q.chol(R, k);
  return Object.assign(P, { mode: 'regime', d, dA: k, nF: 0, sub: SUB, nC: d, cls: Int16Array.from({ length: d }, (_, j) => j), mult, dmu,
    vq: Float64Array.from(sig.map(s => s * s / (12 * SUB))), msub: Float64Array.from(o.E.map(e => Math.log(1 + e) / (12 * SUB))), Lr: [L, L, L], nu: [30, 9, 5], tCap: 3,
    garch: !!o.garch, ga: new Float64Array(d).fill(0.05), gg: new Float64Array(d).fill(0.12), gb: new Float64Array(d).fill(0.8), h0: null,
    Pm, xi: Float64Array.from(pi), fxOf: new Int16Array(k).fill(-1), fxLam: new Float64Array(0), kap: new Float64Array(0), dTheta: new Float64Array(0), gap0: new Float64Array(0), hedged: false, hedgeDrift: new Float64Array(0), ou: null, mu: new Float64Array(k) });
}
test('régimen + GARCH + t: la media de largo plazo es la del supuesto y el estrés ensancha la cola', () => {
  const o = { sig: [0.18, 0.3], E: [0.08, 0.1], R: Float64Array.from([1, 0.5, 0.5, 1]), M: 240, garch: true };
  const r = Q.run(regimeBundle(o)), v = Q.run(bundle(Object.assign({ n: 20000, reb: 'none' }, o)));
  assert.ok(Math.abs(r.stats.mean / v.stats.mean - 1) < 0.04, 'media régimen/v1 ' + r.stats.mean / v.stats.mean);
  assert.ok(r.stats.mddP90 > v.stats.mddP90, 'caídas más profundas con regímenes');
  assert.ok(r.stressShare[120] > 0.05 && r.stressShare[120] < 0.4);
});

test('Black-Litterman (Woodbury): una vista con confianza c mueve Π hacia q en c·Σp(q − pΠ)/(pΣp)', () => {
  const k = 3, S = Float64Array.from([0.04, 0.012, 0.004, 0.012, 0.09, 0.006, 0.004, 0.006, 0.01]), Pi = Float64Array.from([0.08, 0.1, 0.05]);
  const p = Float64Array.from([1, 0, 0]), q = 0.02, c = 0.6, mu = Q.blWoodbury(Pi, S, p, [q], [c], 0.03, k, 1);
  for (let i = 0; i < k; i++) assert.ok(Math.abs(mu[i] - (Pi[i] + c * S[i * k] * (q - Pi[0]) / S[0])) < 1e-12);
});
