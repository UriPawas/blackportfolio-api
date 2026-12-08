/* Campo · Núcleo cuantitativo puro — window.CampoQuant (en el Worker, self.CampoQuant; en Node, module.exports).
   Sin DOM, sin CampoTracker, sin red: recibe números y devuelve números. Lo usan pf-model.js (hilo principal) y
   quant-mc.worker.js (hilo aparte) con EXACTAMENTE el mismo código, así que la simulación síncrona y la del Worker dan
   el mismo resultado bit a bit (prueba: tests/campo/quant-core.test.js).

   Qué hay aquí:
   1) Números aleatorios: mulberry32 por TRAYECTORIA (semilla = f(semilla global, par)), normales por zigurat de Marsaglia y
      Tsang y gammas de Marsaglia y Tsang. Cada par de trayectorias (2q, 2q+1) usa los mismos números con signo opuesto
      (variables antitéticas) y la misma semilla siempre da las mismas trayectorias (números aleatorios comunes): mover un
      deslizador deforma el abanico sin parpadeo, y las primeras N trayectorias de una corrida de 10 000 son idénticas a las de
      una de N (la vista previa rápida es un subconjunto exacto de la corrida completa).
   2) Álgebra: Cholesky, eigen de Jacobi, reparación a correlación PSD, limpieza de Marchenko-Pastur.
   3) Carteras: Paridad Jerárquica de Riesgo (López de Prado, 2016), QP de conjunto activo para mínima varianza y
      Máximo Sharpe exacto por la transformación de Charnes y Cooper.
   4) Motor Monte Carlo mensual con dos modos:
      'v1'     — el de siempre: choques multivariados en la moneda base (normal, t de Student o bloques de 21 días).
      'regime' — cadena de Markov de 3 estados (Calma / Transición / Estrés) calibrada en el servidor, volatilidad
                 GJR-GARCH(1,1) anclada al nivel de cada régimen (4 subpasos por mes), cópula t con grados de libertad por
                 régimen, rendimientos en la moneda NATIVA de cada activo más el tipo de cambio como factor propio (paridad
                 descubierta amortiguada + reversión a la paridad de poder de compra; o con cobertura) e inflación
                 estocástica de Ornstein-Uhlenbeck.
      Ambos con aportes o retiros (fase de retiro con ruina absorbente y regla de Guyton-Klinger opcional), rebalanceo
      (anual, trimestral, bandas, ninguno o "solo con aportes"), comisiones, ISR con pérdidas pendientes y métricas de cola
      (CVaR 95 %, CDaR 95 %, tiempo bajo el agua, riesgo de secuencia y tasa de retiro segura). */
(function (G) {
  'use strict';
  var LN2PI = Math.log(2 * Math.PI);
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  /* ============================== aleatorios ============================== */
  function hashStr(s) { var h = 2166136261; s = String(s); for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  /* semilla de la trayectoria (o del par) q: mezcla de la semilla global con q (finalizador de murmur3) */
  function seedFor(seed, q) {
    var h = (seed ^ Math.imul(q + 1, 0x9E3779B1)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85EBCA6B); h = Math.imul(h ^ (h >>> 13), 0xC2B2AE35); return (h ^ (h >>> 16)) >>> 0;
  }
  /* zigurat de 128 capas (Marsaglia y Tsang, 2000) */
  var KN = new Float64Array(128), WN = new Float64Array(128), FN = new Float64Array(128);
  (function () {
    var dn = 3.442619855899, tn = dn, vn = 9.91256303526217e-3, q = vn / Math.exp(-0.5 * dn * dn), m1 = 2147483648.0;
    KN[0] = Math.floor((dn / q) * m1); KN[1] = 0; WN[0] = q / m1; WN[127] = dn / m1; FN[0] = 1.0; FN[127] = Math.exp(-0.5 * dn * dn);
    for (var i = 126; i >= 1; i--) { dn = Math.sqrt(-2 * Math.log(vn / dn + Math.exp(-0.5 * dn * dn))); KN[i + 1] = Math.floor((dn / tn) * m1); tn = dn; FN[i] = Math.exp(-0.5 * dn * dn); WN[i] = dn / m1; }
  })();
  function Rng(seed) { this.a = seed | 0; }
  Rng.prototype.i32 = function () { var a = this.a = (this.a + 0x6D2B79F5) | 0, t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return t ^ (t >>> 14); };
  Rng.prototype.u = function () { return ((this.i32() >>> 0) + 0.5) / 4294967296; }; /* (0, 1) abierto */
  Rng.prototype.n = function () {
    var hz = this.i32(), iz = hz & 127;
    if (Math.abs(hz) < KN[iz]) return hz * WN[iz];
    var R = 3.442620, x, y;
    for (;;) {
      x = hz * WN[iz];
      if (iz === 0) { do { x = -Math.log(this.u()) * 0.2904764; y = -Math.log(this.u()); } while (y + y < x * x); return hz > 0 ? R + x : -R - x; }
      if (FN[iz] + this.u() * (FN[iz - 1] - FN[iz]) < Math.exp(-0.5 * x * x)) return x;
      hz = this.i32(); iz = hz & 127;
      if (Math.abs(hz) < KN[iz]) return hz * WN[iz];
    }
  };
  /* gamma(a, 1) para a ≥ 1 (Marsaglia y Tsang); χ²_ν = 2·gamma(ν/2) */
  Rng.prototype.gamma = function (a) {
    var d = a - 1 / 3, c = 1 / Math.sqrt(9 * d), x, v, u;
    for (;;) { do { x = this.n(); v = 1 + c * x; } while (v <= 0); v = v * v * v; u = this.u(); if (u < 1 - 0.0331 * x * x * x * x) return d * v; if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v; }
  };

  /* log Γ (Lanczos, g = 7) */
  var LG = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  function lgamma(x) {
    if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
    x -= 1; var a = LG[0], t = x + 7.5; for (var i = 1; i < 9; i++) a += LG[i] / (x + i);
    return 0.5 * LN2PI + (x + 0.5) * Math.log(t) - t + Math.log(a);
  }

  /* t de Student truncada y normalizada: el factor de escala S = mín(tCap, √((ν−2)/W)), W ~ χ²_ν, multiplicado por fz para que
     E[S²] = 1 (la varianza del modelo no cambia). Para un choque ε = s·S·g (g normal independiente) la media exacta es
     E[e^ε] = E_W[e^{s²S²/2}]: se integra una vez por ν y se guarda en una tabla de s², así cada paso descuenta su propia
     corrección (también con la varianza que cambia por GARCH) y el rendimiento aritmético esperado sigue siendo el supuesto. */
  var TT = {};
  /* tabla hasta s² = 4 (σ de 200 % en un solo paso, paso de 0.0156: el error de interpolación es ~1e-5 por paso); más allá la
     curva ya es una recta de pendiente ½·tCap²·fz² (domina la masa en el tope de la escala), no la última pendiente de la tabla:
     antes, tras s² = 0.5 la corrección se quedaba corta (ν = 4.5: −1.12 en s² = 1.5 y −6.37 en s² = 3, e^6.4 ≈ 580× de deriva) */
  var TS2 = 4, TN = 256;
  function tTable(nu, tCap) {
    var key = nu + '|' + tCap; if (TT[key]) return TT[key];
    var a = nu / 2, lc = -a * Math.LN2 - lgamma(a), NQ = 4000, lo = Math.log(1e-4), hi = Math.log(nu * 12 + 200), h = (hi - lo) / NQ, i, j;
    var ws = new Float64Array(NQ + 1), pw = new Float64Array(NQ + 1), S2 = new Float64Array(NQ + 1), m0 = 0, m2 = 0, m4 = 0;
    for (i = 0; i <= NQ; i++) { /* w = e^x, dw = w dx; densidad de χ²_ν */
      var x = lo + i * h, w = Math.exp(x), f = Math.exp(lc + (a - 1) * x - w / 2) * w * h * (i === 0 || i === NQ ? 0.5 : 1);
      ws[i] = w; pw[i] = f; S2[i] = Math.min(tCap * tCap, (nu - 2) / w); m0 += f; m2 += f * S2[i]; m4 += f * S2[i] * S2[i];
    }
    m2 /= m0; m4 /= m0;
    var fz2 = 1 / m2, lm = new Float64Array(TN + 1);
    for (j = 0; j <= TN; j++) { var s2 = TS2 * j / TN, e = 0; for (i = 0; i <= NQ; i++) e += pw[i] * Math.exp(0.5 * s2 * S2[i] * fz2); lm[j] = Math.log(e / m0); }
    return (TT[key] = { nu: nu, tCap: tCap, fz: Math.sqrt(fz2), kurt: 3 * m4 * fz2 * fz2, lm: lm,
      sl: 0.5 * tCap * tCap * fz2 /* pendiente asintótica en s² */, slq: 0.5 * tCap * tCap * fz2 * TS2 / TN /* …por unidad de la rejilla */ });
  }
  /* log E[e^{sZ}] con Z = S·g normalizada: de la tabla (interpolación lineal en s²) */
  function lmgf(tb, s2) {
    if (!tb) return s2 / 2;
    var f = s2 / TS2 * TN, j = Math.floor(f);
    if (j >= TN) return tb.lm[TN] + tb.sl * (s2 - TS2);
    return tb.lm[j] + (tb.lm[j + 1] - tb.lm[j]) * (f - j);
  }

  /* ============================== álgebra ============================== */
  /* Cholesky de una matriz plana d×d (fila mayor); con pivotes ≤ 0 deja 1e-7 (la matriz ya viene reparada a PSD) */
  function chol(A, d) {
    var L = new Float64Array(d * d), i, j, q;
    for (i = 0; i < d; i++) for (j = 0; j <= i; j++) {
      var s = A[i * d + j]; for (q = 0; q < j; q++) s -= L[i * d + q] * L[j * d + q];
      if (i === j) L[i * d + i] = Math.sqrt(Math.max(s, 1e-14)); else L[i * d + j] = s / L[j * d + j];
    }
    return L;
  }
  /* eigen de una simétrica por Jacobi cíclico: { val (desc), vec (columna j = vector j, plano d×d) } */
  function eigSym(A0, d) {
    var A = Float64Array.from(A0), V = new Float64Array(d * d), i, j, p, q, sw;
    for (i = 0; i < d; i++) V[i * d + i] = 1;
    for (sw = 0; sw < 100; sw++) {
      var off = 0; for (p = 0; p < d; p++) for (q = p + 1; q < d; q++) off += A[p * d + q] * A[p * d + q];
      if (off < 1e-22) break;
      for (p = 0; p < d; p++) for (q = p + 1; q < d; q++) {
        var apq = A[p * d + q]; if (Math.abs(apq) < 1e-300) continue;
        var th = (A[q * d + q] - A[p * d + p]) / (2 * apq), t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (i = 0; i < d; i++) { var aip = A[i * d + p], aiq = A[i * d + q]; A[i * d + p] = c * aip - s * aiq; A[i * d + q] = s * aip + c * aiq; }
        for (i = 0; i < d; i++) { var api = A[p * d + i], aqi = A[q * d + i]; A[p * d + i] = c * api - s * aqi; A[q * d + i] = s * api + c * aqi; }
        for (i = 0; i < d; i++) { var vip = V[i * d + p], viq = V[i * d + q]; V[i * d + p] = c * vip - s * viq; V[i * d + q] = s * vip + c * viq; }
      }
    }
    var ord = []; for (i = 0; i < d; i++) ord.push(i); ord.sort(function (a, b) { return A[b * d + b] - A[a * d + a]; });
    var val = new Float64Array(d), vec = new Float64Array(d * d);
    for (j = 0; j < d; j++) { val[j] = A[ord[j] * d + ord[j]]; for (i = 0; i < d; i++) vec[i * d + j] = V[i * d + ord[j]]; }
    return { val: val, vec: vec };
  }
  function recon(vec, val, d) { var C = new Float64Array(d * d), i, j, q; for (i = 0; i < d; i++) for (j = i; j < d; j++) { var s = 0; for (q = 0; q < d; q++) s += vec[i * d + q] * val[q] * vec[j * d + q]; C[i * d + j] = C[j * d + i] = s; } return C; }
  /* correlación PSD más cercana por recorte espectral (eigenvalores ≥ eps) y diagonal devuelta a 1 */
  function nearCorr(R, d, eps) {
    eps = eps || 1e-6; var e = eigSym(R, d), ok = true, j; for (j = 0; j < d; j++) if (e.val[j] < eps) { e.val[j] = eps; ok = false; }
    if (ok) return Float64Array.from(R);
    var C = recon(e.vec, e.val, d), dg = new Float64Array(d); for (j = 0; j < d; j++) dg[j] = Math.sqrt(Math.max(C[j * d + j], 1e-300));
    for (var i = 0; i < d; i++) for (j = 0; j < d; j++) C[i * d + j] = i === j ? 1 : C[i * d + j] / (dg[i] * dg[j]);
    return C;
  }
  /* Marchenko-Pastur (Laloux et al., 1999; López de Prado, 2020): en una correlación muestral de N series con T observaciones,
     los eigenvalores por debajo de λ+ = σ²(1 + √(N/T))² son indistinguibles de ruido. σ² = 1 − λ₁/N (lo que no explica el modo
     de mercado). Los eigenvalores de ruido se reemplazan por su promedio (la traza sigue siendo N) y la diagonal vuelve a 1.
     Con N < 5 no hay espectro que separar y con T ≤ N la muestral tiene rango ≤ T − 1 (sus eigenvalores nulos salen negativos por
     redondeo, o muy negativos si los pares tienen muestras distintas): ahí no se recorta por MP, pero SIEMPRE se repara a PSD con
     piso 1e-6 (nearCorr). Antes esas ramas devolvían C tal cual, y una indefinida (λmín ≈ −0.8) llegaba al Cholesky. */
  var RMT_FLOOR = 1e-6;
  function rmtClean(C, d, T) {
    if (d < 5 || !(T > d)) return { C: nearCorr(C, d, RMT_FLOOR), nSignal: d, lplus: null };
    var e = eigSym(C, d), s2 = clamp(1 - e.val[0] / d, 0.05, 1), lp = s2 * Math.pow(1 + Math.sqrt(d / T), 2), j, nN = 0, sN = 0;
    for (j = 0; j < d; j++) if (e.val[j] <= lp) { nN++; sN += e.val[j]; }
    if (nN < 2) return { C: nearCorr(C, d, RMT_FLOOR), nSignal: d - nN, lplus: lp };
    /* el promedio del ruido puede salir ≤ 0 si la matriz de entrada era indefinida: piso en todos los eigenvalores */
    var val = Float64Array.from(e.val); for (j = 0; j < d; j++) val[j] = Math.max(e.val[j] <= lp ? sN / nN : e.val[j], RMT_FLOOR);
    var R = recon(e.vec, val, d), dg = new Float64Array(d); for (j = 0; j < d; j++) dg[j] = Math.sqrt(Math.max(R[j * d + j], 1e-300));
    for (var i = 0; i < d; i++) for (j = 0; j < d; j++) R[i * d + j] = i === j ? 1 : R[i * d + j] / (dg[i] * dg[j]);
    return { C: R, nSignal: d - nN, lplus: lp };
  }

  /* ============================== carteras ============================== */
  /* QP convexo de conjunto activo primal (Nocedal y Wright, §16.5): mín ½x'Hx + c'x  s.a.  Aeq x = beq,  G x ≥ h.
     Arranca de un x0 factible. Cada iteración resuelve el KKT del conjunto de trabajo por eliminación con pivoteo. */
  function solveLin(K, rhs, m) {
    var A = [], i, j, r; for (i = 0; i < m; i++) { var row = new Float64Array(m + 1); for (j = 0; j < m; j++) row[j] = K[i * m + j]; row[m] = rhs[i]; A.push(row); }
    for (i = 0; i < m; i++) {
      var piv = i; for (r = i + 1; r < m; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
      var t = A[i]; A[i] = A[piv]; A[piv] = t; if (Math.abs(A[i][i]) < 1e-15) return null;
      for (r = 0; r < m; r++) if (r !== i) { var f = A[r][i] / A[i][i]; if (f) for (j = i; j <= m; j++) A[r][j] -= f * A[i][j]; }
    }
    var x = new Float64Array(m); for (i = 0; i < m; i++) x[i] = A[i][m] / A[i][i]; return x;
  }
  function qp(H, c, Aeq, beq, Gm, h, x0, k) {
    var nE = beq.length, nI = h.length, x = Float64Array.from(x0), Wk = [], it, i, j, q;
    var tr = 0; for (i = 0; i < k; i++) tr += H[i * k + i]; var rg = 1e-12 * (tr / k || 1);
    function gi(r, v) { var s = 0; for (var t = 0; t < k; t++) s += Gm[r * k + t] * v[t]; return s; }
    for (i = 0; i < nI; i++) if (Math.abs(gi(i, x) - h[i]) < 1e-12) { /* activas desde el inicio, si son independientes de las demás */ Wk.push(i); }
    Wk = Wk.slice(0, Math.max(0, k - nE));
    for (it = 0; it < 400; it++) {
      var nW = Wk.length, m = k + nE + nW, K = new Float64Array(m * m), rhs = new Float64Array(m);
      for (i = 0; i < k; i++) { for (j = 0; j < k; j++) K[i * m + j] = H[i * k + j] + (i === j ? rg : 0); var g = c[i]; for (j = 0; j < k; j++) g += H[i * k + j] * x[j]; rhs[i] = -g; }
      for (q = 0; q < nE; q++) for (j = 0; j < k; j++) { K[(k + q) * m + j] = Aeq[q * k + j]; K[j * m + k + q] = Aeq[q * k + j]; }
      for (q = 0; q < nW; q++) for (j = 0; j < k; j++) { K[(k + nE + q) * m + j] = Gm[Wk[q] * k + j]; K[j * m + k + nE + q] = Gm[Wk[q] * k + j]; }
      var sol = solveLin(K, rhs, m);
      if (!sol) { if (nW) { Wk.pop(); continue; } break; }
      var pn = 0; for (i = 0; i < k; i++) pn += sol[i] * sol[i];
      if (pn < 1e-24) {
        /* multiplicadores: H p + g = A' λ → con la convención de arriba, λ_W = −sol[k+nE+q] */
        var worst = -1, wv = -1e-12; for (q = 0; q < nW; q++) { var lam = -sol[k + nE + q]; if (lam < wv) { wv = lam; worst = q; } }
        if (worst < 0) return x;
        Wk.splice(worst, 1); continue;
      }
      var alpha = 1, blk = -1;
      for (i = 0; i < nI; i++) { if (Wk.indexOf(i) >= 0) continue; var gp = gi(i, sol); if (gp < -1e-14) { var a2 = (h[i] - gi(i, x)) / gp; if (a2 < alpha) { alpha = Math.max(0, a2); blk = i; } } }
      for (i = 0; i < k; i++) x[i] += alpha * sol[i];
      if (blk >= 0) Wk.push(blk);
    }
    return x;
  }
  /* mínima varianza con 0 ≤ w ≤ cap, Σw = 1 (QP exacto) */
  function minVarQP(cov, k, cap) {
    var Gm = new Float64Array(2 * k * k), h = new Float64Array(2 * k), i, x0 = new Float64Array(k).fill(1 / k);
    for (i = 0; i < k; i++) { Gm[i * k + i] = 1; h[i] = 0; Gm[(k + i) * k + i] = -1; h[k + i] = -cap; }
    return normalizeW(qp(cov, new Float64Array(k), new Float64Array(k).fill(1), [1], Gm, h, x0, k), cap);
  }
  /* Máximo Sharpe por Charnes y Cooper (1962): con y = w/κ y e'y = 1, maximizar e'w/√(w'Σw) es mín y'Σy s.a. e'y = 1, y ≥ 0,
     y_i ≤ cap·Σy (el tope se vuelve lineal y homogéneo). w = y/Σy. Un QP convexo con óptimo global único (salvo empates),
     en lugar del ascenso por gradiente que se detenía antes. Si ninguna cartera factible tiene exceso positivo, null. */
  function maxSharpeQP(cov, e, k, cap) {
    var i, ord = []; for (i = 0; i < k; i++) ord.push(i); ord.sort(function (a, b) { return e[b] - e[a]; });
    var w0 = new Float64Array(k), left = 1; for (i = 0; i < k && left > 1e-12; i++) { var t = Math.min(cap, left); w0[ord[i]] = t; left -= t; }
    var ex = 0; for (i = 0; i < k; i++) ex += e[i] * w0[i]; if (!(ex > 1e-10)) return null;
    var y0 = new Float64Array(k); for (i = 0; i < k; i++) y0[i] = w0[i] / ex;
    var Gm = new Float64Array(2 * k * k), h = new Float64Array(2 * k), j;
    for (i = 0; i < k; i++) { Gm[i * k + i] = 1; for (j = 0; j < k; j++) Gm[(k + i) * k + j] = cap - (i === j ? 1 : 0); }
    var y = qp(cov, new Float64Array(k), Float64Array.from(e), [1], Gm, h, y0, k), s = 0;
    for (i = 0; i < k; i++) { if (y[i] < 0) y[i] = 0; s += y[i]; }
    if (!(s > 0)) return null;
    for (i = 0; i < k; i++) y[i] /= s; return normalizeW(y, cap);
  }
  function normalizeW(w, cap) { var k = w.length, s = 0, i; for (i = 0; i < k; i++) { w[i] = clamp(w[i], 0, cap + 1e-9); s += w[i]; } for (i = 0; i < k; i++) w[i] /= s || 1; return w; }
  /* tope por activo sin distorsionar proporciones: se corta en el tope y el excedente se reparte en proporción entre los demás */
  function capProportional(w, cap) {
    var k = w.length, fixed = new Uint8Array(k), i, it;
    for (it = 0; it <= k; it++) {
      var ex = 0, free = 0, nf = 0; for (i = 0; i < k; i++) { if (!fixed[i] && w[i] > cap) { ex += w[i] - cap; w[i] = cap; fixed[i] = 1; } }
      if (ex <= 1e-15) break;
      for (i = 0; i < k; i++) if (!fixed[i]) { free += w[i]; nf++; }
      if (!nf) break; /* todos topados: el tope es inalcanzable (cap·k < 1) */
      /* si los demás pesan 0 (p. ej. un activo sin varianza se llevó todo el árbol), el excedente se reparte parejo en vez de perderse */
      if (free > 0) { for (i = 0; i < k; i++) if (!fixed[i]) w[i] += ex * w[i] / free; }
      else { for (i = 0; i < k; i++) if (!fixed[i]) w[i] += ex / nf; }
    }
    return w;
  }
  /* Paridad Jerárquica de Riesgo (López de Prado, 2016):
     1) distancia d_ij = √(½(1 − ρ_ij)) y distancia entre columnas d̃_ij = ‖d_·i − d_·j‖; árbol por enlace simple.
     2) orden cuasi-diagonal: las hojas del árbol en profundidad (lo parecido queda junto).
     3) bisección recursiva: cada mitad recibe peso inverso a la varianza de su cartera de varianza inversa.
     No invierte Σ: no se derrumba con fondos casi idénticos (VOO + IVV + QQQ). */
  function hrp(cov, corr, k, cap) {
    if (k === 1) return Float64Array.from([1]);
    var D = new Float64Array(k * k), Dt = new Float64Array(k * k), i, j, q;
    for (i = 0; i < k; i++) for (j = 0; j < k; j++) D[i * k + j] = Math.sqrt(Math.max(0, 0.5 * (1 - corr[i * k + j])));
    for (i = 0; i < k; i++) for (j = i + 1; j < k; j++) { var s = 0; for (q = 0; q < k; q++) { var df = D[q * k + i] - D[q * k + j]; s += df * df; } Dt[i * k + j] = Dt[j * k + i] = Math.sqrt(s); }
    /* enlace simple aglomerativo: cada clúster guarda sus hojas en orden; al unir, izquierda + derecha */
    var cl = []; for (i = 0; i < k; i++) cl.push([i]);
    while (cl.length > 1) {
      var bi = 0, bj = 1, bd = Infinity;
      for (i = 0; i < cl.length; i++) for (j = i + 1; j < cl.length; j++) {
        var dm = Infinity; for (var a = 0; a < cl[i].length; a++) for (var b = 0; b < cl[j].length; b++) { var v = Dt[cl[i][a] * k + cl[j][b]]; if (v < dm) dm = v; }
        if (dm < bd - 1e-15) { bd = dm; bi = i; bj = j; }
      }
      var merged = cl[bi].concat(cl[bj]); cl.splice(bj, 1); cl[bi] = merged;
    }
    var order = cl[0], w = new Float64Array(k).fill(1);
    function cvar(items) { var iv = 0, t, u; for (t = 0; t < items.length; t++) iv += 1 / Math.max(cov[items[t] * k + items[t]], 1e-12); var v = 0; for (t = 0; t < items.length; t++) for (u = 0; u < items.length; u++) v += cov[items[t] * k + items[u]] / Math.max(cov[items[t] * k + items[t]], 1e-12) / Math.max(cov[items[u] * k + items[u]], 1e-12); return Math.max(v / (iv * iv), 1e-12); /* piso: varianza 0 deja al resto con peso ~0, no con 0 exacto */ }
    var stack = [order];
    while (stack.length) {
      var L = stack.pop(); if (L.length < 2) continue;
      var h1 = L.slice(0, L.length >> 1), h2 = L.slice(L.length >> 1), v1 = cvar(h1), v2 = cvar(h2), al = v1 + v2 > 0 ? 1 - v1 / (v1 + v2) : 0.5;
      h1.forEach(function (x) { w[x] *= al; }); h2.forEach(function (x) { w[x] *= 1 - al; }); stack.push(h1, h2);
    }
    var s2 = 0; for (i = 0; i < k; i++) s2 += w[i]; for (i = 0; i < k; i++) w[i] /= s2;
    return cap && cap < 1 ? capProportional(w, cap) : w;
  }

  /* Black-Litterman en forma de Woodbury: μ = Π + τΣPᵀ(τPΣPᵀ + Ω)⁻¹(Q − PΠ), Ω_jj = (1 − c_j)/c_j · τ(PΣPᵀ)_jj (Idzorek).
     Solo invierte la matriz K×K de las vistas (1–6), no la de N×N: estable aunque Σ sea casi singular. Σ plana k×k, P plana K×k. */
  function blWoodbury(Pi, S, P, Qv, conf, tau, k, K) {
    var SPt = new Float64Array(k * K), i, j, q, A = new Float64Array(K * K), r = new Float64Array(K);
    for (i = 0; i < k; i++) for (j = 0; j < K; j++) { var s = 0; for (q = 0; q < k; q++) s += S[i * k + q] * P[j * k + q]; SPt[i * K + j] = s; }
    for (i = 0; i < K; i++) { for (j = 0; j < K; j++) { var t = 0; for (q = 0; q < k; q++) t += P[i * k + q] * SPt[q * K + j]; A[i * K + j] = tau * t; } var pp = 0; for (q = 0; q < k; q++) pp += P[i * k + q] * Pi[q]; r[i] = Qv[i] - pp; }
    for (i = 0; i < K; i++) { var c = Math.min(0.99, Math.max(0.01, conf[i])); A[i * K + i] += (1 - c) / c * A[i * K + i]; }
    /* una vista sobre algo sin varianza (A_ii = 0: efectivo, deuda a tasa fija) no aporta información y dejaba la matriz singular:
       solveLin devolvía null y TODAS las vistas válidas se perdían. Se descarta ella sola (fila y columna neutras, r = 0). */
    for (i = 0; i < K; i++) if (!(A[i * K + i] > 1e-14)) { for (j = 0; j < K; j++) { A[i * K + j] = 0; A[j * K + i] = 0; } A[i * K + i] = 1; r[i] = 0; }
    var y = solveLin(A, r, K); if (!y) return Float64Array.from(Pi);
    var mu = Float64Array.from(Pi); for (i = 0; i < k; i++) { var a = 0; for (j = 0; j < K; j++) a += SPt[i * K + j] * y[j]; mu[i] += tau * a; }
    return mu;
  }

  /* ============================== motor Monte Carlo ============================== */
  var Q7 = [0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95], QK = ['p5', 'p10', 'p25', 'p50', 'p75', 'p90', 'p95'];
  function Book(k) { this.val = new Float64Array(k); this.bas = new Float64Array(k); this.ytd = [0, 0]; this.pool = [[], []]; this.tot = 0; }
  Book.prototype.init = function (val0, bas0, scale, k) { for (var i = 0; i < k; i++) { this.val[i] = val0[i] * scale; this.bas[i] = bas0[i] * scale; } this.ytd[0] = this.ytd[1] = 0; this.pool[0] = []; this.pool[1] = []; this.tot = 0; for (i = 0; i < k; i++) this.tot += this.val[i]; };
  /* ISR del año: ganancias menos pérdidas del año; si queda ganancia se descuentan pérdidas pendientes (las más viejas primero, hasta 10 años) */
  Book.prototype.settle = function (yr, RATE) {
    var tax = 0;
    for (var c = 0; c < 2; c++) {
      var g = this.ytd[c], pl = this.pool[c]; this.ytd[c] = 0;
      for (var e = pl.length - 1; e >= 0; e--) if (yr - pl[e].y > 10) pl.splice(e, 1);
      if (g > 0) { for (var e2 = 0; e2 < pl.length && g > 0; e2++) { var u = Math.min(pl[e2].a, g); pl[e2].a -= u; g -= u; } this.pool[c] = pl.filter(function (x) { return x.a > 1e-9; }); tax += g * RATE[c]; }
      else if (g < 0) pl.push({ y: yr, a: -g });
    }
    return tax;
  };
  /* retiro "solo con aportes": se vende primero lo más sobreponderado. Umbral θ de razón valor/peso tal que Σ máx(0, vᵢ − θ·Wᵢ) = need
     (lo que está por encima de θ·Wᵢ se vende; lo de peso objetivo 0 se vende entero). Solución exacta por tramos ordenando las razones
     (antes: 60 bisecciones, ~5× más lento por mes: inviable para recalcular el retiro seguro sobre el libro real). */
  var _stR = new Float64Array(0), _stO = new Int32Array(0);
  function sellThreshold(val, W, k, need) {
    if (_stR.length < k) { _stR = new Float64Array(k); _stO = new Int32Array(k); }
    var Z = 0, n = 0, i, j, rmax = 0;
    for (i = 0; i < k; i++) {
      if (!(W[i] > 0)) { Z += val[i]; continue; }
      var r = val[i] / W[i]; _stR[i] = r; if (r > rmax) rmax = r;
      for (j = n; j > 0 && _stR[_stO[j - 1]] < r; j--) _stO[j] = _stO[j - 1]; /* inserción: razones de mayor a menor */
      _stO[j] = i; n++;
    }
    if (need <= Z) return rmax;
    var SV = 0, SW = 0;
    for (j = 0; j < n; j++) {
      var ix = _stO[j]; SV += val[ix]; SW += W[ix];
      var rn = j + 1 < n ? _stR[_stO[j + 1]] : 0;
      if (Z + SV - rn * SW >= need) return (Z + SV - need) / SW;
    }
    return 0;
  }
  /* una cartera crece un mes, recibe su flujo (aporte > 0, retiro < 0), se rebalancea y paga ISR; devuelve el valor antes del flujo */
  function stepBook(b, P, gr, flow, m, k) {
    var W = P.W, val = b.val, bas = b.bas, tc = P.tc, taxOn = P.tax, tcl = P.tcl, i, pre = 0;
    for (i = 0; i < k; i++) { val[i] *= gr[i]; pre += val[i]; }
    var tot = pre, reb = P.reb;
    if (flow < 0 && tot > 0) { /* retiro: se vende para entregar |flow| neto de comisión */
      var need = -flow / (1 - tc);
      if (need >= tot) { for (i = 0; i < k; i++) { val[i] = 0; bas[i] = 0; } b.tot = 0; return pre; }
      if (reb === 'contrib') { /* se vende primero lo sobreponderado (a la inversa del reparto de aportes) */
        var th = sellThreshold(val, W, k, need); var sold = 0, cut = new Float64Array(k); for (i = 0; i < k; i++) { cut[i] = Math.max(0, val[i] - th * W[i]); sold += cut[i]; }
        var sc = sold > 0 ? need / sold : 0; for (i = 0; i < k; i++) { var x = cut[i] * sc; if (x > 0 && val[i] > 0) { var f = x / val[i]; if (taxOn && tcl[i] >= 0) b.ytd[tcl[i]] += x - f * bas[i]; bas[i] *= 1 - f; val[i] -= x; } }
      } else {
        for (i = 0; i < k; i++) { var x2 = need * val[i] / tot; if (x2 > 0) { var f2 = x2 / val[i]; if (taxOn && tcl[i] >= 0) b.ytd[tcl[i]] += x2 - f2 * bas[i]; bas[i] *= 1 - f2; val[i] -= x2; } }
      }
      tot -= need;
    }
    var c = flow > 0 ? flow : 0; tot += c;
    var doR = reb === 'annual' ? m % 12 === 0 : reb === 'quarterly' ? m % 3 === 0 : false;
    if (reb === 'band' && tot > 0) for (i = 0; i < k && !doR; i++) if (Math.abs((val[i] + c * W[i]) / tot - W[i]) > 0.05) doR = true;
    if (doR && tot > 0) {
      /* el aporte entra junto con el rebalanceo: comprar con él también paga comisión */
      var turn = 0; for (i = 0; i < k; i++) turn += Math.abs(W[i] * tot - val[i]);
      var post = tot - turn * tc;
      for (i = 0; i < k; i++) {
        var nv = W[i] * post, dd = nv - val[i];
        if (dd < 0 && val[i] > 0) { var fq = -dd / val[i]; if (taxOn && tcl[i] >= 0) b.ytd[tcl[i]] += -dd - fq * bas[i]; bas[i] *= 1 - fq; }
        else if (dd > 0) bas[i] += dd * (1 + tc);
        val[i] = nv;
      }
      tot = post;
    } else if (c > 0) {
      if (reb === 'contrib') { /* "solo con aportes": el aporte llena primero lo que está por debajo de su peso objetivo; no se vende nada */
        var bud = c / (1 + tc), lo2 = 0, hi2 = (tot) / Math.max(1e-9, minPos(W)), it2;
        for (it2 = 0; it2 < 60; it2++) { var th2 = (lo2 + hi2) / 2, s2 = 0; for (i = 0; i < k; i++) s2 += Math.max(0, th2 * W[i] - val[i]); if (s2 > bud) hi2 = th2; else lo2 = th2; }
        var add = 0, buy = new Float64Array(k); for (i = 0; i < k; i++) { buy[i] = Math.max(0, lo2 * W[i] - val[i]); add += buy[i]; }
        var rest = bud - add; tot = 0;
        for (i = 0; i < k; i++) { var bi = buy[i] + rest * W[i]; val[i] += bi; bas[i] += bi * (1 + tc); tot += val[i]; }
      } else { tot = 0; for (i = 0; i < k; i++) { var inv = c * W[i] / (1 + tc); val[i] += inv; bas[i] += c * W[i]; tot += val[i]; } }
    }
    if (taxOn && m % 12 === 0) { var tx = b.settle(m / 12, P.rate); if (tx > 0 && tot > 0) { var kf = Math.max(0, 1 - tx / tot); for (i = 0; i < k; i++) val[i] *= kf; tot *= kf; } }
    b.tot = tot;
    return pre;
  }
  function minPos(W) { var m = 1; for (var i = 0; i < W.length; i++) if (W[i] > 0 && W[i] < m) m = W[i]; return m; }

  /* simulate(P, nUse): trayectorias crudas. P es el paquete que arma pf-model.js (ver mcBundle). nUse = solo las primeras nUse
     (vista previa: es un subconjunto exacto de la corrida completa por la semilla por par). */
  function simulate(P, nUse) {
    var k = P.k, M = P.M, n = Math.min(P.n, nUse || P.n); n -= n % 2; if (n < 2) n = 2;
    var Mx = Math.max(M, P.Mx || M), nx = Math.min(n, P.nx || 0); nx -= nx % 2;
    var M1 = M + 1, regime = P.mode === 'regime', d = regime ? P.d : k, SUB = regime ? (P.sub || 1) : 1;
    var dist = regime ? 't' : P.dist, block = dist === 'block', anti = !block;
    var vals = new Float32Array(n * M1), ext = nx && Mx > M ? new Float32Array(nx * (Mx - M)) : null;
    var mdd = new Float32Array(n), uwd = new Int16Array(n), uwc = new Uint8Array(n), ruin = new Int16Array(n), seq = P.wd > 0 ? new Float32Array(n) : null;
    var TA = P.trackA ? new Float32Array(n) : null, TB = P.trackB ? new Float32Array(n) : null;
    var GR = P.keepG ? new Float32Array(n * M) : null, PIs = P.keepG ? new Float32Array(n * M1) : null;
    /* con 'solo con aportes' o ISR, el libro sombra de retiros a prorrata NO es el motor: swr() recalcula el retiro seguro sobre el libro
       real en las primeras nGA trayectorias, para lo que necesita el crecimiento de cada activo (nGA·M·k flotantes) */
    var nGA = P.keepG && P.swrQ && P.wd > 0 && (P.reb === 'contrib' || P.tax) ? Math.min(n, Math.max(200, Math.min(1500, Math.floor(2.5e5 / M))) & ~1) : 0;
    var GRA = nGA ? new Float32Array(nGA * M * k) : null;
    var stress = regime ? new Float32Array(M1) : null;
    /* tablas de la t: por régimen (modo 'regime') o una sola (v1 con t) */
    var nuS = regime ? P.nu : null, tbS = regime ? [tTable(nuS[0], P.tCap), tTable(nuS[1], P.tCap), tTable(nuS[2], P.tCap)] : null;
    /* subpasos semanales con GARCH los primeros GM meses (ahí importa el agrupamiento de volatilidad: arranca en la de hoy);
       después, pasos mensuales a la volatilidad del régimen (el GARCH ya revirtió: persistencia semanal ≤ 0.985 → φ^104 ≤ 0.21)
       con la t MENSUAL equivalente (la curtosis en exceso de una suma de 4.33 semanas es la semanal ÷ 4.33). ~3× más rápido. */
    var GM = regime ? (P.garchMonths == null ? 24 : P.garchMonths) : 0, nuM = regime ? nuS.map(function (v) { return Math.min(60, 4 + (v - 4) * 52 / 12); }) : null;
    var tbM = regime ? nuM.map(function (v) { return tTable(v, P.tCap); }) : null;
    var tb1 = !regime && dist === 't' ? tTable(P.nu1 || 5, P.tCap || 3) : null;
    var Lv1 = regime ? null : P.L, Lr = regime ? P.Lr : null;
    /* modo 'regime': todo lo del bucle caliente en arreglos locales, con la varianza objetivo (VB), el intercepto del GARCH (OM)
       y la deriva por subpaso (DR) ya calculados por régimen y factor */
    var dA = regime ? P.dA : 0, nF = regime ? (P.nF || 0) : 0, gch = regime && !!P.garch, feeM = P.feeM, MU = P.mu, FXO = P.fxOf, HEDG = !!P.hedged, HDR = P.hedgeDrift, dTh = P.dTheta;
    /* hipótesis con horizonte: P.dView (log mensual por activo) se suma a la deriva SOLO los primeros P.viewM meses */
    var DVW = P.dView || null, VMW = P.viewM || 0;
    var GA = P.ga, GG = P.gg, GB = P.gb, VB = null, OM = null, DR = null, KG = null, rF = regime ? new Float64Array(d) : null, TSC = TN / TS2;
    if (regime) {
      VB = new Float64Array(3 * d); OM = new Float64Array(3 * d); DR = new Float64Array(3 * d); KG = new Float64Array(d);
      for (var s0 = 0; s0 < 3; s0++) for (var j0 = 0; j0 < dA; j0++) {
        var mj0 = P.mult[s0 * P.nC + P.cls[j0]], v0 = mj0 * mj0 * P.vq[j0];
        VB[s0 * d + j0] = v0; OM[s0 * d + j0] = gch ? v0 * (1 - GA[j0] - GG[j0] / 2 - GB[j0]) : v0;
        DR[s0 * d + j0] = P.msub[j0] + P.dmu[s0 * P.nC + P.cls[j0]] / SUB + (j0 >= k ? P.fxLam[j0 - k] / SUB : 0);
      }
      for (j0 = k; j0 < dA; j0++) KG[j0] = P.kap[j0 - k] / (12 * SUB);
    }
    /* v1: corrección de la media por activo (t o bloques) para que E[e^r] siga siendo la del supuesto */
    var adj = new Float64Array(k), i, j, m, q, sd;
    if (!regime) for (i = 0; i < k; i++) {
      var sm2 = P.sig[i] * P.sig[i] / 12;
      if (dist === 't') adj[i] = sm2 / 2 - lmgf(tb1, sm2);
      else if (block) adj[i] = P.blockAdj[i];
    }
    /* estado por lado del par */
    var g = new Float64Array(d), uS = new Float64Array(SUB * d), zc = new Float64Array(k);
    var sides = [0, 1].map(function () {
      return { main: new Book(k), A: P.trackA ? new Book(k) : null, B: P.trackB ? new Book(k) : null, Gk: P.keepG ? new Book(k) : null, gx: 1, expm: new Float64Array(k), gr: new Float64Array(k),
        h: new Float64Array(d), ep: new Float64Array(d), gap: new Float64Array(P.nF || 0), pi: 0, Pi: 1, ix: 1, pk: 1, dd: 0, pkM: 0, wPkM: 0, wPk: 0, rec: true, dead: false,
        wd: P.wd, w0r: 0, retV: 0, ret0: 0, Pi0: 1 };
    });
    var Pdet = P.PiFix; /* inflación fija: índice determinista Π_m (hasta Mx) */
    var ou = regime && P.ou ? P.ou : null;
    var nPairs = n / 2, rng = new Rng(1);
    for (q = 0; q < nPairs; q++) {
      rng.a = seedFor(P.seed, q) | 0;
      var Mend = 2 * q < nx ? Mx : M;
      /* deriva por trayectoria (incertidumbre de parámetros): la misma extracción, con signo opuesto en el lado antitético */
      for (i = 0; i < d; i++) g[i] = rng.n();
      for (sd = 0; sd < 2; sd++) {
        var S0 = sides[sd], sg = sd ? -1 : 1;
        for (i = 0; i < k; i++) { var pu = 0; if (P.puS[i]) { var s = 0; for (j = 0; j <= i; j++) s += P.Lpu[i * k + j] * g[j]; pu = clamp(sg * s, -2, 2) * P.puS[i]; } S0.expm[i] = P.mu[i] + pu; }
        S0.main.init(P.val0, P.bas0, 1, k); if (S0.A) S0.A.init(P.val0, P.bas0, 1, k); if (S0.B) S0.B.init(P.val0, P.bas0, 0, k); if (S0.Gk) S0.Gk.init(P.val0, P.bas0, 1, k); S0.gx = 1;
        S0.ix = 1; S0.pk = 1; S0.dd = 0; S0.pkM = 0; S0.wPkM = 0; S0.wPk = 1; S0.rec = true; S0.dead = false; S0.wd = P.wd; S0.Pi = 1; S0.pi = ou ? ou.pi0 : 0; S0.retV = 0; S0.ret0 = 0;
        if (regime) { for (j = 0; j < d; j++) { S0.h[j] = P.h0 ? P.h0[j] : 0; S0.ep[j] = 0; } for (j = 0; j < (P.nF || 0); j++) S0.gap[j] = P.gap0[j]; }
        vals[(2 * q + sd) * M1] = P.V0;
      }
      /* estado inicial del régimen estratificado según ξ (el filtro de Hamilton de hoy): reduce la varianza de muestreo */
      var St = 0;
      if (regime) { var us = ((q + 0.5) / nPairs + rng.u() * 1e-9) % 1; St = us < P.xi[0] ? 0 : us < P.xi[0] + P.xi[1] ? 1 : 2; }
      for (m = 1; m <= Mend; m++) {
        if (regime) {
          if (m > 1) { var u = rng.u(), r0 = St * 3; St = u < P.Pm[r0] ? 0 : u < P.Pm[r0] + P.Pm[r0 + 1] ? 1 : 2; }
          if (stress && m <= M && St === 2) stress[m] += 1;
          var wk = m <= GM, nsb = wk ? SUB : 1, nuX = wk ? nuS[St] : nuM[St], tb = wk ? tbS[St] : tbM[St], L = Lr[St], o0;
          for (var sb = 0; sb < nsb; sb++) {
            for (i = 0; i < d; i++) g[i] = rng.n();
            var Wc = 2 * rng.gamma(nuX / 2), sc = Math.min(P.tCap, Math.sqrt((nuX - 2) / Wc)) * tb.fz;
            o0 = sb * d; for (i = 0; i < d; i++) { var s1 = 0, Li = i * d; for (j = 0; j <= i; j++) s1 += L[Li + j] * g[j]; uS[o0 + i] = s1 * sc; }
          }
        } else if (!block) {
          for (i = 0; i < k; i++) g[i] = rng.n();
          var sc1 = 1; if (tb1) { var W1 = 2 * rng.gamma((P.nu1 || 5) / 2); sc1 = Math.min(P.tCap || 3, Math.sqrt(((P.nu1 || 5) - 2) / W1)) * tb1.fz; }
          for (i = 0; i < k; i++) { var s3 = 0; for (j = 0; j <= i; j++) s3 += Lv1[i * k + j] * g[j]; zc[i] = s3 * sc1 / Math.sqrt(12); }
        }
        for (sd = 0; sd < 2; sd++) {
          var S = sides[sd], sgn = anti ? (sd ? -1 : 1) : 1, gr = S.gr, idx = (2 * q + sd), bk = S.main;
          if (S.dead && !S.Gk) { if (m <= M) vals[idx * M1 + m] = 0; else if (ext) ext[idx * (Mx - M) + m - M - 1] = 0; continue; }
          if (block) { var b0 = Math.floor(rng.u() * P.NR); for (i = 0; i < k; i++) { var sb2 = 0, xo = i * P.NR; for (var dd2 = 0; dd2 < 21; dd2++) sb2 += P.X[xo + (b0 + dd2) % P.NR]; zc[i] = sb2; } }
          /* --- rendimientos log del mes --- */
          var PiPrev = S.Pi;
          if (regime) {
            for (j = 0; j < d; j++) rF[j] = 0;
            var ro = St * d, lmT = tb.lm, slT = tb.slq, fS = SUB / nsb, gw = gch && wk;
            for (var sb3 = 0; sb3 < nsb; sb3++) {
              var o1 = sb3 * d;
              for (j = 0; j < dA; j++) { /* activos y divisas con GARCH anclado al régimen */
                var vbar = VB[ro + j] * fS, hj = gw && S.h[j] > 0 ? S.h[j] : vbar;
                var e1 = sgn * Math.sqrt(hj) * uS[o1 + j];
                /* log E[e^ε] de la t de este régimen, de la tabla (en línea: es el paso más caliente) */
                var fq = hj * TSC, jq = fq | 0, lmv = jq >= TN ? lmT[TN] + slT * (fq - TN) : lmT[jq] + (lmT[jq + 1] - lmT[jq]) * (fq - jq);
                rF[j] += (DR[ro + j] + (j >= k ? KG[j] * S.gap[j - k] : 0)) * fS - lmv + e1;
                if (gw) S.h[j] = OM[ro + j] + (GA[j] + (e1 < 0) * GG[j]) * e1 * e1 + GB[j] * hj;
              }
            }
            /* divisas: brecha frente a la paridad de poder de compra */
            for (j = 0; j < nF; j++) S.gap[j] += dTh[j] - rF[k + j];
            /* inflación de Ornstein-Uhlenbeck: π_m = π + κ(π̄ − π)/12 + σ/√12·z; el choque es el último factor de la cópula */
            if (ou) { var zp = 0; for (sb3 = 0; sb3 < nsb; sb3++) zp += uS[sb3 * d + d - 1]; zp *= sgn / Math.sqrt(nsb); S.pi += ou.kap * (ou.bar - S.pi) / 12 + ou.sig / Math.sqrt(12) * zp; S.Pi *= Math.exp(S.pi / 12); }
            else S.Pi = Pdet[Math.min(m, Pdet.length - 1)];
            for (i = 0; i < k; i++) {
              var fxi = FXO[i], rr = rF[i] + (S.expm[i] - MU[i]) + (DVW && m <= VMW ? DVW[i] : 0);
              if (fxi >= 0) rr += HEDG ? HDR[fxi] : rF[k + fxi];
              gr[i] = Math.exp(rr) * feeM;
            }
          } else {
            for (i = 0; i < k; i++) gr[i] = Math.exp(S.expm[i] + sgn * zc[i] + adj[i] + (DVW && m <= VMW ? DVW[i] : 0)) * P.feeM;
            S.Pi = Pdet[Math.min(m, Pdet.length - 1)];
          }
          /* --- flujos --- */
          var flow = 0, accM = P.accM;
          if (m <= accM) flow = P.c * (P.indexed ? S.Pi : 1);
          else if (S.wd > 0) {
            if (m === accM + 1) { S.retV = bk.tot / S.Pi; S.w0r = S.retV > 0 ? 12 * S.wd / S.retV : 0; S.ret0 = S.gx; S.Pi0 = S.Pi; }
            if (P.gk && m > accM + 1 && (m - accM - 1) % 12 === 0 && bk.tot > 0) { /* Guyton-Klinger: tasa de retiro corriente fuera de ±20 % de la inicial → ±10 % */
              var rate = 12 * S.wd * S.Pi / bk.tot; if (rate > 1.2 * S.w0r) S.wd *= 0.9; else if (rate < 0.8 * S.w0r) S.wd *= 1.1;
            }
            flow = -S.wd * S.Pi;
          }
          /* cartera sombra sin flujos: su rendimiento mensual es el de la cartera con retiros a prorrata (mismos pesos), aun después
             de una ruina — es lo que usan la tasa de retiro segura y el riesgo de secuencia */
          if (S.Gk) {
            /* rendimiento NETO del mes: tot (con comisión de rebalanceo e ISR de sus ventas), no el valor bruto que devuelve stepBook */
            var gp0 = S.Gk.tot; stepBook(S.Gk, P, gr, 0, m, k);
            var gg = gp0 > 0 ? S.Gk.tot / gp0 : 1; if (GR && m <= M) GR[idx * M + m - 1] = gg;
            if (GRA && idx < nGA && m <= M) { var oa = (idx * M + m - 1) * k; for (i = 0; i < k; i++) GRA[oa + i] = gr[i]; }
            if (PIs && m <= M) PIs[idx * M1 + m] = S.Pi; /* también en trayectorias ya arruinadas: swr() recorre sus meses con otro retiro */
            S.gx *= gg * (P.real ? PiPrev / S.Pi : 1);
          }
          if (S.dead) { if (m <= M) vals[idx * M1 + m] = 0; else if (ext) ext[idx * (Mx - M) + m - M - 1] = 0; continue; }
          var totPrev = bk.tot, pre = stepBook(bk, P, gr, flow, m, k);
          if (S.A) stepBook(S.A, P, gr, 0, m, k);
          if (S.B) stepBook(S.B, P, gr, m <= accM ? (P.indexed ? S.Pi : 1) : 0, m, k); /* aporte unitario: V_T = A + c·B */
          /* índice de rendimiento (sin flujos) para la caída máxima y el tiempo bajo el agua */
          if (totPrev > 0) {
            var gm2 = pre / totPrev, rf2 = P.real ? PiPrev / S.Pi : 1;
            S.ix *= gm2 * rf2;
            if (S.ix >= S.pk) { S.pk = S.ix; S.pkM = m; if (!S.rec && S.ix >= S.wPk) { S.rec = true; if (m <= M) uwd[idx] = m - S.wPkM; } }
            else { var ddn = 1 - S.ix / S.pk; if (ddn > S.dd) { S.dd = ddn; S.wPk = S.pk; S.wPkM = S.pkM; S.rec = false; } }
          }
          if (PIs && m <= M) PIs[idx * M1 + m] = S.Pi;
          if (seq && m === Math.min(M, accM + 36) && S.ret0 > 0) seq[idx] = S.gx / S.ret0 - 1;
          var dv = P.real ? 1 / S.Pi : 1, v = bk.tot * dv;
          if (bk.tot <= 0 && m > accM) { S.dead = true; ruin[idx] = m; v = 0; }
          if (m <= M) vals[idx * M1 + m] = v; else if (ext) ext[idx * (Mx - M) + m - M - 1] = v;
          if (m === M) {
            mdd[idx] = S.dd; if (!S.rec) { uwd[idx] = M - S.wPkM; uwc[idx] = 1; }
            if (TA) TA[idx] = S.A.tot * dv; if (TB) TB[idx] = S.B.tot * dv;
          }
        }
      }
      if (PIs) { PIs[(2 * q) * M1] = 1; PIs[(2 * q + 1) * M1] = 1; }
    }
    if (stress) for (m = 1; m <= M; m++) stress[m] /= nPairs;
    return { n: n, M: M, Mx: Mx, nx: nx, vals: vals, ext: ext, mdd: mdd, uwd: uwd, uwc: uwc, ruin: ruin, seq: seq, TA: TA, TB: TB, GR: GR, GRA: GRA, nGA: nGA, PIs: PIs, stress: stress };
  }

  /* TIR anual de un plan: V0·(1+r)^M + Σ c_m·(1+r)^(M−m) = VT */
  function irr(V0, flows, VT, M) {
    var put = V0 > 0 ? V0 : 0; for (var q = 1; q <= M; q++) put += Math.max(0, flows[q] || 0);
    if (!(put > 0) || !(VT >= 0)) return null;
    function fv(r) { var g = 1 + r, v = V0; for (var m = 1; m <= M; m++) v = v * g + (flows[m] || 0); return v; }
    var lo = -0.5, hi = 0.5; if (fv(lo) > VT || fv(hi) < VT) return null;
    for (var it = 0; it < 80; it++) { var mid = (lo + hi) / 2; if (fv(mid) < VT) lo = mid; else hi = mid; }
    return Math.pow(1 + (lo + hi) / 2, 12) - 1;
  }
  function fsort(a) { return Float32Array.from(a).sort(); }
  function qAt(s, f) { var n = s.length; return s[Math.min(n - 1, Math.max(0, Math.floor(f * (n - 1) + 0.5)))]; }

  /* resumen: percentiles por mes, campo de densidad, hilos de ejemplo, métricas de cola y de retiro */
  function summarize(P, R) {
    var n = R.n, M = R.M, M1 = M + 1, vals = R.vals, m, p, i;
    var pct = {}; QK.forEach(function (k) { pct[k] = new Float64Array(M1); });
    /* meses de la rejilla: todos hasta 120; con más, 121 meses repartidos (la gráfica remuestrea a 121 puntos de todos modos)
       y el resto se interpola. El último mes siempre es exacto. Ordenar 361 columnas de 10 000 costaba más que simular. */
    var grid = []; if (M <= 120) for (m = 0; m <= M; m++) grid.push(m); else { for (m = 0; m <= 120; m++) { var gm = Math.round(m * M / 120); if (!grid.length || grid[grid.length - 1] !== gm) grid.push(gm); } }
    var NG = grid.length, srt = new Float32Array(n * NG), col = new Float32Array(n), lo = Infinity, hi = -Infinity, goal = +P.goal || 0, above = goal ? new Float64Array(Math.max(M, R.Mx) + 1) : null;
    for (var gi = 0; gi < NG; gi++) {
      m = grid[gi];
      for (p = 0; p < n; p++) col[p] = vals[p * M1 + m];
      col.sort(); srt.set(col, gi * n);
      for (i = 0; i < 7; i++) pct[QK[i]][m] = qAt(col, Q7[i]);
      var a1 = col[Math.floor(n * 0.01)], a99 = col[Math.ceil(n * 0.99) - 1]; if (a1 > 0 && Math.log(a1) < lo) lo = Math.log(a1); if (Math.log(Math.max(a99, 1)) > hi) hi = Math.log(Math.max(a99, 1));
      if (above) { var l0 = 0, h0 = n; while (l0 < h0) { var md = (l0 + h0) >> 1; if (col[md] < goal) l0 = md + 1; else h0 = md; } above[m] = (n - l0) / n; }
    }
    for (gi = 1; gi < NG; gi++) for (m = grid[gi - 1] + 1; m < grid[gi]; m++) { var t = (m - grid[gi - 1]) / (grid[gi] - grid[gi - 1]); for (i = 0; i < 7; i++) { var A0 = pct[QK[i]]; A0[m] = A0[grid[gi - 1]] * (1 - t) + A0[grid[gi]] * t; } if (above) above[m] = above[grid[gi - 1]] * (1 - t) + above[grid[gi]] * t; }
    if (above && R.ext) { /* meses después del plazo, con las primeras nx trayectorias (solo para "cuándo llegas") */
      var MX = R.Mx - M; for (m = 1; m <= MX; m++) { var c2 = 0; for (p = 0; p < R.nx; p++) if (R.ext[p * MX + m - 1] >= goal) c2++; above[M + m] = c2 / R.nx; }
    }
    var dens = null;
    if (P.dens !== false) {
      var B = 56; dens = new Float32Array(M1 * B); var span = hi - lo || 1;
      for (gi = 0; gi < NG; gi++) { m = grid[gi]; for (p = 0; p < n; p++) { var v = srt[gi * n + p]; if (v <= 0) continue; var bi = Math.floor((Math.log(v) - lo) / span * B); if (bi >= 0 && bi < B) dens[m * B + bi] += 1 / n; } }
      for (gi = 1; gi < NG; gi++) for (m = grid[gi - 1] + 1; m < grid[gi]; m++) { var tt = (m - grid[gi - 1]) / (grid[gi] - grid[gi - 1]); for (var b2 = 0; b2 < B; b2++) dens[m * B + b2] = dens[grid[gi - 1] * B + b2] * (1 - tt) + dens[grid[gi] * B + b2] * tt; }
      dens = { bins: B, lo: lo, hi: hi, data: dens };
    }
    /* lo aportado (o retirado), en las unidades de la vista, con la inflación esperada */
    var inv = new Float64Array(M1), PiF = P.PiFix; inv[0] = P.V0;
    for (m = 1; m <= M; m++) { var pf = PiF[Math.min(m, PiF.length - 1)], fl = m <= P.accM ? P.c * (P.indexed ? pf : 1) : -(P.wd || 0) * pf; inv[m] = inv[m - 1] + fl * (P.real ? 1 / pf : 1); }
    var term = srt.slice((NG - 1) * n, NG * n), mdS = fsort(R.mdd);
    var ord = []; for (p = 0; p < n; p++) ord.push(p); ord.sort(function (a, b) { return vals[a * M1 + M] - vals[b * M1 + M]; });
    var ns = P.samples == null ? 18 : P.samples, samples = [];
    for (var s = 0; s < ns; s++) { var pi = ord[Math.round((0.04 + 0.92 * s / Math.max(1, ns - 1)) * (n - 1))]; samples.push(vals.slice(pi * M1, (pi + 1) * M1)); } /* copias: una vista arrastraría todo el búfer al Worker */
    var meanT = 0; for (p = 0; p < n; p++) meanT += term[p]; meanT /= n;
    function frac(fn) { var c = 0; for (var q = 0; q < n; q++) if (fn(term[q])) c++; return c / n; }
    var fails = []; if (goal) for (p = 0; p < n; p++) if (term[p] < goal) fails.push(goal - term[p]);
    fails.sort(function (a, b) { return a - b; });
    var piEnd = PiF[Math.min(M, PiF.length - 1)], nomK = P.real ? piEnd : 1, flowsN = new Float64Array(M1);
    for (m = 1; m <= M; m++) { var pf2 = PiF[Math.min(m, PiF.length - 1)]; flowsN[m] = m <= P.accM ? P.c * (P.indexed ? pf2 : 1) : -(P.wd || 0) * pf2; }
    function cagr(v) { if (P.wd > 0) return null; var r = irr(P.V0, flowsN, v * nomK, M); return r == null ? null : { nominal: r, real: (1 + r) / Math.pow(piEnd, 12 / M) - 1 }; } /* real SIEMPRE deflactado con Π_M: con "valor de hoy" apagado nomK = 1 y real salía igual al nominal */
    /* cola: CVaR 95 % = promedio del peor 5 % del valor final; CDaR 95 % = promedio del peor 5 % de la caída máxima */
    var n5 = Math.max(1, Math.floor(0.05 * n)), cv = 0, cd = 0; for (p = 0; p < n5; p++) { cv += term[p]; cd += mdS[n - 1 - p]; } cv /= n5; cd /= n5;
    var uw = Float32Array.from(R.uwd).sort(), cens = 0; for (p = 0; p < n; p++) if (R.uwc[p]) cens++;
    var st = { median: pct.p50[M], mean: meanT, p5: pct.p5[M], p10: pct.p10[M], p90: pct.p90[M], p95: pct.p95[M],
      pGoal: goal ? frac(function (v) { return v >= goal; }) : null, shortfall: fails.length ? fails[fails.length >> 1] : 0,
      pLoss: frac(function (v) { return v < inv[M]; }), cagr: { p10: cagr(pct.p10[M]), p50: cagr(pct.p50[M]), p90: cagr(pct.p90[M]) },
      mddMedian: mdS[n >> 1], mddP90: mdS[Math.floor(n * 0.9)], cvar95: cv, cdar95: cd,
      uwMedian: uw[n >> 1], uwP90: uw[Math.floor(n * 0.9)], uwCensored: cens / n };
    if (P.wd > 0) { /* retiro: supervivencia y riesgo de secuencia */
      var dead = 0, ry = []; for (p = 0; p < n; p++) if (R.ruin[p]) { dead++; ry.push(R.ruin[p]); }
      ry.sort(function (a, b) { return a - b; });
      st.pSurv = 1 - dead / n; st.ruinMedianM = ry.length ? ry[ry.length >> 1] : null;
      if (R.seq) { /* trayectorias con el peor 25 % de rendimiento en los primeros 3 años de retiro contra el resto */
        var sq = Float32Array.from(R.seq).sort(), cut = sq[Math.floor(n * 0.25)], nb = 0, sb = 0, ng = 0, sgd = 0;
        for (p = 0; p < n; p++) { var ok = R.ruin[p] ? 0 : 1; if (R.seq[p] <= cut) { nb++; sb += ok; } else { ng++; sgd += ok; } }
        st.sorr = { badStart: nb ? sb / nb : null, rest: ng ? sgd / ng : null, cut: cut };
      }
    }
    return { years: M / 12, months: M, n: n, V0: P.V0, real: !!P.real, invested: inv, pct: pct, samples: samples, dens: dens, terminal: term, above: above, stressShare: R.stress, stats: st };
  }

  /* tasa de retiro segura: el mayor retiro mensual (en valor de hoy) con el que al menos q de las trayectorias llega al final.
     Usa los rendimientos mensuales de cartera YA simulados (mismos números aleatorios): con retiros a prorrata los pesos no
     cambian, así que la cartera rinde lo mismo con cualquier monto; solo cambia la recursión V_m = V_{m−1}·G_m − w·Π_m.
     Supervivencia monótona en w → bisección. El rendimiento sombra es NETO de comisión de rebalanceo e ISR de esas ventas y la
     regla de Guyton-Klinger (si está activa) se aplica igual que en simulate().
     Con 'solo con aportes' o ISR el libro sombra NO es el motor (aquel nunca vende lo sobreponderado; este paga ISR por las ventas
     del retiro): ahí el retiro seguro se recalcula con el libro REAL (stepBook) en las primeras nGA trayectorias, y el cociente
     real/sombra de esa muestra corrige el resultado de las n trayectorias (misma muestra en ambos: casi sin ruido). */
  function swr(P, R, qs) {
    var n = R.n, M = R.M, M1 = M + 1, k = P.k, GR = R.GR, PIs = R.PIs, GRA = R.GRA, nGA = R.nGA || 0, accM = P.accM, tc = P.tc, gk = !!P.gk;
    function surv(w, nP) {
      var ok = 0;
      for (var p = 0; p < nP; p++) {
        var V = P.V0, o = p * M, alive = true, wc = w, w0r = 0;
        for (var m = 1; m <= M; m++) {
          var Pi = PIs[p * M1 + m] || 1;
          if (m > accM && gk) { /* Guyton-Klinger: igual que simulate() (V aquí es el valor antes del crecimiento del mes) */
            if (m === accM + 1) w0r = V > 0 ? 12 * w * Pi / V : 0;
            else if ((m - accM - 1) % 12 === 0 && V > 0) { var rate = 12 * wc * Pi / V; if (rate > 1.2 * w0r) wc *= 0.9; else if (rate < 0.8 * w0r) wc *= 1.1; }
          }
          V *= GR[o + m - 1];
          if (m <= accM) V += P.c * (P.indexed ? Pi : 1) / (1 + tc); else { V -= wc * Pi / (1 - tc); if (V <= 0) { alive = false; break; } }
        }
        if (alive) ok++;
      }
      return ok / nP;
    }
    var bk = GRA ? new Book(k) : null, gr = new Float64Array(k);
    function survReal(w) { /* el motor: stepBook con el rebalanceo, la comisión y el ISR de verdad */
      var ok = 0;
      for (var p = 0; p < nGA; p++) {
        bk.init(P.val0, P.bas0, 1, k); var alive = true, wc = w, w0r = 0;
        for (var m = 1; m <= M; m++) {
          var Pi = PIs[p * M1 + m] || 1, oa = (p * M + m - 1) * k, flow, i;
          for (i = 0; i < k; i++) gr[i] = GRA[oa + i];
          if (m <= accM) flow = P.c * (P.indexed ? Pi : 1);
          else {
            if (m === accM + 1) w0r = bk.tot > 0 ? 12 * w * Pi / bk.tot : 0;
            else if (gk && (m - accM - 1) % 12 === 0 && bk.tot > 0) { var rate = 12 * wc * Pi / bk.tot; if (rate > 1.2 * w0r) wc *= 0.9; else if (rate < 0.8 * w0r) wc *= 1.1; }
            flow = -wc * Pi;
          }
          stepBook(bk, P, gr, flow, m, k);
          if (bk.tot <= 0 && m > accM) { alive = false; break; }
        }
        if (alive) ok++;
      }
      return ok / nGA;
    }
    function solve(f, q, hi, grow, iters) {
      var lo = 0; if (grow) while (f(hi) >= q && hi < 1e12) hi *= 2;
      for (var it = 0; it < iters; it++) { var mid = (lo + hi) / 2; if (f(mid) >= q) lo = mid; else hi = mid; }
      return lo;
    }
    return qs.map(function (q) {
      var hi0 = Math.max(1, P.V0 / Math.max(1, M - accM) * 3), w = solve(function (x) { return surv(x, n); }, q, hi0, true, 22);
      if (GRA && w > 0) {
        var ws = solve(function (x) { return surv(x, nGA); }, q, hi0, true, 22);
        if (ws > 0) { var wr = solve(survReal, q, 2.5 * ws, false, 11); w *= Math.min(3, Math.max(0.2, wr / ws)); }
      }
      return { q: q, monthly: w };
    });
  }

  function run(P, nUse) {
    var R = simulate(P, nUse), out = summarize(P, R);
    if (P.trackA) { out.A = R.TA; out.B = R.TB; out.T = new Float32Array(R.n); for (var p = 0; p < R.n; p++) out.T[p] = R.vals[p * (R.M + 1) + R.M]; }
    if (P.wd > 0 && P.keepG && P.swrQ) out.swr = swr(P, R, P.swrQ);
    return out;
  }

  var API = { Rng: Rng, seedFor: seedFor, hashStr: hashStr, tTable: tTable, lmgf: lmgf, lgamma: lgamma,
    chol: chol, eigSym: eigSym, nearCorr: nearCorr, blWoodbury: blWoodbury, rmtClean: rmtClean, qp: qp, minVarQP: minVarQP, maxSharpeQP: maxSharpeQP, hrp: hrp, capProportional: capProportional,
    simulate: simulate, summarize: summarize, swr: swr, run: run, irr: irr, Q7: Q7, QK: QK };
  G.CampoQuant = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
