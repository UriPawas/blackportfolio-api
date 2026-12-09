/* Campo · Motor de cálculo de Rebalanceo, Monte Carlo, Metas, What-If y Dividendos — window.CampoModel.
   UNA fuente de supuestos, covarianzas y precios para esas pestañas, la misma de Resumen, Desempeño y Correlación:
   precios = CampoTracker.pricePathMxn (modelo de factores) y libro de movimientos = CampoPfResumen.calc.buildLedger.
   Correcciones respecto al producto real (main.js), escritas a propósito:
   1) La merma por volatilidad se descuenta UNA vez: el supuesto es un rendimiento aritmético E y la deriva log es ln(1+E) − σ²/2.
   2) Con 1 año de historia la media muestral es ruido: la deriva mezcla muestra y prior por clase (κ = 9 → 10 % / 90 %).
   3) Pesos de hoy con la inflación de México y aportaciones indexadas opcionales; la meta "real" se compara en las mismas unidades.
   4) Covarianza con correlaciones encogidas hacia la media; Máx. Sharpe usa la deriva encogida y un tope por activo.
   5) Metas exactas por linealidad: en cada trayectoria V_T = A + c·B, así que la aportación necesaria es un cuantil, sin bisección.
   6) What-If con TUS flujos en sus fechas (no un monto inicial) y pruebas de estrés con betas estimadas por clase.
   En producción, con los datos reales de campo/datos.js. */
(function () {
  'use strict';
  var D = window.PORTIFY_DEMO, T = window.CampoTracker, R = window.CampoPfResumen, Q = window.CampoQuant;
  if (!D || !T || !R || !R.calc || !Q) return; /* sin el núcleo (quant-core.js) no hay motor: las pestañas muestran su estado vacío */
  var C = R.calc, TOT = 252, LAST = TOT - 1, NR = LAST;

  function hashStr(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function sum(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }

  /* ============================== supuestos ============================== */
  var A = {
    rf: 0, infl: 0,     /* tasa libre de riesgo e inflación de la moneda de la vista: CampoTracker.rates (Cetes 28 y UDIS de Banxico, ^IRX y
                           FRED T10YIE, o la meta del banco central), en syncBase. Antes: 7.25 % y 3.8 % fijos, distintos de los de Desempeño */
    kappa: 9,           /* fuerza del prior en años de historia: con 1 año de muestra, la muestra pesa 1/(1+9) = 10 % */
    kUnc: 30,           /* incertidumbre de la deriva: el prior equivale a 30 años de historia → σ/√(Y+30) por año */
    puCap: 0.03,        /* …con tope: a lo más ±3 pp al año de desviación típica, y cada extracción se corta en ±2σ (sin tope, la
                           cripto a 30 años daba una media 18 000 veces la mediana) */
    cap: 0.35,          /* tope por activo en los objetivos sugeridos */
    commission: 0.0025, iva: 0.16,               /* comisión por operación + IVA */
    isr: 0.10, isrCrypto: 0.30,                  /* ISR: 10 % sobre ganancia en BMV/SIC; cripto se acumula (aquí, tasa marginal estimada) */
    /* retención de dividendos por tipo de activo, editable en Ajustes (campo.divwh.v1): BMV 10 % (ISR definitivo); FIBRAs 30 % (sobre
       el resultado fiscal; el reembolso de capital no retiene); EE. UU. 10 % con W-8BEN + 10 % de ISR en México sobre el bruto; otros
       países, 20 % de referencia. Antes: 10 % a todo, también a las FIBRAs */
    divWh: { mx: 0.10, fibra: 0.30, us: 0.20, intl: 0.20 },
    nu: 5, tCap: 3      /* t-Student de 5 grados, truncada: el factor de escala no pasa de 3× (la t pura no tiene E[eˣ] finita) */
  };
  var WH_K = 'campo.divwh.v1', WH_DEF = { mx: 0.10, fibra: 0.30, us: 0.20, intl: 0.20 };
  function loadWh() {
    Object.keys(WH_DEF).forEach(function (k) { A.divWh[k] = WH_DEF[k]; });
    try { var o = JSON.parse(localStorage.getItem(WH_K) || 'null'); if (o) Object.keys(WH_DEF).forEach(function (k) { var v = +o[k]; if (o[k] != null && isFinite(v) && v >= 0 && v <= 0.6) A.divWh[k] = v; }); } catch (e) { }
  }
  loadWh();
  /* Ajustes guarda la tabla y avisa con este evento */
  if (window.addEventListener) window.addEventListener('campo:divwh', function () { loadWh(); });
  /* prior por clase = tasa libre de riesgo VIVA de la moneda de la vista + prima por clase (aritmética, anual; supuestos de largo plazo,
     no pronósticos). Antes la prima salía de restarle 7.25 % fijo a un rendimiento en pesos: las acciones de EE. UU. quedaban con 2.25 %
     sobre Cetes, y con otra tasa la prima se movía sola. Primas: acciones de EE. UU. 4.5 % (la prima implícita que publica Damodaran
     ha rondado 4–5 %), México 5 % (lleva riesgo país), FIBRAs 4 %, cripto 6 %; deuda en pesos, la tasa; bonos en dólares, prima por
     plazo de 1 % (largo), 0.5 % (medio) y 0 (corto). En otra moneda base basta la tasa: por paridad, la que rinde más se espera que se deprecie. */
  var CLS = { 'eq-us': ['Renta variable EE. UU.', 0.045], 'eq-mx': ['Renta variable México', 0.05], fibra: ['FIBRAs', 0.04], debt: ['Deuda en pesos', 0], bond: ['Bonos en dólares', 0], crypto: ['Cripto', 0.06] };
  var TERM = { long: 0.01, int: 0.005, short: 0 };
  function priorOf(ck, term) { return A.rf + (ck === 'bond' ? (TERM[term] || 0) : CLS[ck][1]); }
  /* ETFs de bonos en dólares por plazo (lista de markowitz.js): antes caían en 'ETF' → renta variable EE. UU., con prior de 9.5 % y
     betas contra el S&P, y en la prueba de 2022 TLT "ganaba" +4.6 % cuando cayó −31 %. Cada plazo responde a su propio choque. */
  var BOND_L = /^(TLT|VGLT|SPTL|EDV|ZROZ|GOVZ|TLH|LTPZ|IGLB|VCLT|SCHQ|BLV)$/, BOND_S = /^(BIL|SHV|SGOV|TBIL|SHY|VGSH|SCHO|SPTS|BSV|MINT|JPST|ICSH|NEAR|GSY|USFR|TFLO|FLOT|FLRN|GBIL|VCSH|IGSB|SLQD|STIP|VTIP|ISTB|SPSB)$/;
  var BOND_I = /^(IEF|GOVT|TIP|VGIT|SCHR|SPTI|BND|AGG|BNDX|BOND|LQD|VCIT|IGIB|HYG|JNK|FALN|ANGL|USHY|SHYG|HYLB|MUB|VTEB|TFI|HYD|EMB|PCY|LEMB|IAGG|BWX|IGOV|SPIP|TIPX|PFF|PFFD|PSK|JAAA|AAA|CLOA)$/;
  function bondTerm(t) { var u = String(t || '').toUpperCase(); return BOND_L.test(u) ? 'long' : BOND_S.test(u) ? 'short' : BOND_I.test(u) ? 'int' : null; }
  /* tasa libre de riesgo e inflación de la MONEDA BASE de la vista (producción: cada portafolio en su moneda): la misma tabla de Desempeño */
  function syncBase() { var r = T.rates ? T.rates(T.base || 'MXN') : null; A.rf = r ? r.rf : 0.062; A.infl = r ? r.infl : 0.03; A.rfName = r ? r.rfName : ''; A.inflName = r ? r.inflName : ''; A.rfLive = !!(r && r.rfLive); A.inflLive = !!(r && r.inflLive); }
  function clsKey(t, ccy, cls) {
    if (bondTerm(t)) return 'bond';
    var c = C.clsOf ? C.clsOf(t) : ''; if ((!c || c === 'Otros') && cls) c = cls;   /* cls: la del movimiento, para lo ya vendido (fuera del catálogo) */
    if (/Cripto/.test(c)) return 'crypto'; if (/Deuda/.test(c)) return 'debt'; if (/FIBRA/i.test(c)) return 'fibra';
    if (/MX/.test(c)) return 'eq-mx'; if (/EE\. UU\./.test(c)) return 'eq-us'; return ccy === 'USD' ? 'eq-us' : 'eq-mx';
  }

  /* ============================== datos base ============================== */
  function ledger(pf) {
    if (pf === 'todos' || (pf && pf.id === 'todos')) return C.aggregate(T);
    var p = typeof pf === 'string' ? T.get(pf) : pf; return p ? C.buildLedger(T, p) : null;
  }
  function mk(sym) { var h = null; D.markets.forEach(function (m) { if (m.sym === sym) h = m.hist; }); return h ? h.slice(h.length - TOT) : null; }
  function lrs(a) { var r = new Float64Array(NR); for (var i = 1; i < TOT; i++) r[i - 1] = Math.log(a[i] / a[i - 1]); return r; }
  var FAC = null;
  syncBase();
  /* cualquier cambio de datos o de moneda invalida TODO lo derivado: entradas, choques del Monte Carlo y factores.
     Antes la caché de choques se identificaba por (portafolio, k, horizonte…) sin la moneda ni la covarianza: una cartera de bonos
     en pesos vista en dólares mostraba σ 12.8 % en la tabla pero simulaba con los choques de 0.05 % de su versión en pesos. */
  if (T.on) T.on('change', function (ev) { inCache = {}; if (ev && ev.type === 'base') { FAC = null; syncBase(); } });
  /* una tasa o inflación que llegó después del arranque (datos.js) */
  if (window.addEventListener) window.addEventListener('campo:rates', function () { syncBase(); inCache = {}; });
  function fac() {
    if (FAC) return FAC;
    var S = lrs(mk('S&P 500')), N = lrs(mk('Nasdaq 100')), Tc = new Float64Array(NR);
    for (var i = 0; i < NR; i++) Tc[i] = N[i] - S[i];
    return (FAC = { SP: S, TEC: Tc, IPC: lrs(mk('S&P/BMV IPC')), BTC: lrs(mk('Bitcoin')), FX: lrs(T.fx.series), B: lrs(window.CAMPO_REAL ? C.benchOf(T, 'S&P 500').a : D.series.benchmark.slice(-TOT)) });
  }
  /* mínimos cuadrados con intercepto: y ~ b0 + Σ bj·xj (eliminación gaussiana con pivoteo) */
  function ols(y, cols) {
    var p = cols.length + 1, M = [], i, j, t, r;
    for (i = 0; i < p; i++) M.push(new Float64Array(p + 1));
    var x = new Float64Array(p); x[0] = 1;
    for (t = 0; t < NR; t++) { for (j = 1; j < p; j++) x[j] = cols[j - 1][t]; for (i = 0; i < p; i++) { for (j = 0; j < p; j++) M[i][j] += x[i] * x[j]; M[i][p] += x[i] * y[t]; } }
    for (i = 0; i < p; i++) {
      var piv = i; for (r = i + 1; r < p; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
      var tmp = M[i]; M[i] = M[piv]; M[piv] = tmp; if (Math.abs(M[i][i]) < 1e-18) continue;
      for (r = 0; r < p; r++) if (r !== i) { var f = M[r][i] / M[i][i]; for (j = i; j <= p; j++) M[r][j] -= f * M[i][j]; }
    }
    var b = []; for (i = 0; i < p; i++) b.push(Math.abs(M[i][i]) < 1e-18 ? 0 : M[i][p] / M[i][i]); return b;
  }
  function chol(S) {
    var n = S.length, L = [], i, j, q; for (i = 0; i < n; i++) L.push(new Float64Array(n));
    for (i = 0; i < n; i++) for (j = 0; j <= i; j++) { var s = S[i][j]; for (q = 0; q < j; q++) s -= L[i][q] * L[j][q]; if (i === j) L[i][i] = Math.sqrt(Math.max(s, 1e-14)); else L[i][j] = s / L[j][j]; }
    return L;
  }

  /* ============================== entradas por portafolio ==============================
     inputs(pf, drift) → activos con peso, σ, β, deriva (muestra / prior / mezcla), covarianza encogida y su Cholesky. */
  var inCache = {}, inSeq = 0; /* uid: identifica ESTAS entradas (moneda, posiciones y covarianza) en las cachés de choques y de Metas */
  function inputs(pf, drift) {
    drift = drift || 'blend';
    var L = ledger(pf); if (!L) return null;
    var key = (T.base || '') + '|' + (T.txVersion || 0) + '|' + L.id + '|' + drift + '|' + Math.round(L.value) + '|' + L.rows.length; if (inCache[key]) return inCache[key];
    var F = fac(), rows = L.rows.filter(function (r) { return r.mv > 0; }), k = rows.length, Y = NR / 252, i, j, t;
    var X = rows.map(function (r) { return lrs(T.pricePathMxn({ ticker: r.ticker, price: r.price, d1: r.d1, currency: r.ccy })); });
    var mean = X.map(function (x) { return sum(x) / NR; });
    var Xd = X.map(function (x, i) { var o = new Float64Array(NR); for (var t = 0; t < NR; t++) o[t] = x[t] - mean[i]; return o; });
    var S = []; for (i = 0; i < k; i++) S.push(new Float64Array(k));
    for (i = 0; i < k; i++) for (j = i; j < k; j++) { var c = 0; for (t = 0; t < NR; t++) c += Xd[i][t] * Xd[j][t]; S[i][j] = S[j][i] = c / (NR - 1) * 252; }
    var sd = []; for (i = 0; i < k; i++) sd.push(Math.sqrt(Math.max(S[i][i], 1e-12)));
    /* Covarianza encogida de Ledoit y Wolf (2004), con objetivo de correlación constante y la intensidad ÓPTIMA que dan los datos:
       δ* = máx(0, mín(1, (π − ρ) ÷ γ ÷ T)) sobre los rendimientos diarios. Antes se encogía SIEMPRE 25 % hacia la media: VOO e IVV
       (ρ ≈ 0.999) quedaban en 0.85, una diversificación inventada entre dos fondos idénticos.
       Solo entran los activos que de verdad varían (σ anual > 0.01 %): una deuda a tasa fija no tiene correlación con nada, y antes
       heredaba 25 % de la correlación media (Cetes "acoplados" a Bitcoin). */
    var live = sd.map(function (x) { return x > 1e-4; });
    var rbar = 0, np = 0; for (i = 0; i < k; i++) for (j = i + 1; j < k; j++) if (live[i] && live[j]) { rbar += S[i][j] / (sd[i] * sd[j]); np++; } rbar = np ? rbar / np : 0;
    var delta = 0;
    if (np > 0) {
      var s1 = [], piS = 0, rhoS = 0, gam = 0, q;
      for (i = 0; i < k; i++) { s1.push(new Float64Array(k)); for (j = 0; j < k; j++) { q = 0; for (t = 0; t < NR; t++) q += Xd[i][t] * Xd[j][t]; s1[i][j] = q / NR; } }
      for (i = 0; i < k; i++) if (live[i]) for (j = 0; j < k; j++) if (live[j]) {
        var pij = 0, tii = 0, tjj = 0;
        for (t = 0; t < NR; t++) { var xij = Xd[i][t] * Xd[j][t] - s1[i][j]; pij += xij * xij; if (i !== j) { tii += (Xd[i][t] * Xd[i][t] - s1[i][i]) * xij; tjj += (Xd[j][t] * Xd[j][t] - s1[j][j]) * xij; } }
        pij /= NR; piS += pij;
        if (i === j) rhoS += pij;
        else {
          rhoS += rbar / 2 * (Math.sqrt(s1[j][j] / s1[i][i]) * tii / NR + Math.sqrt(s1[i][i] / s1[j][j]) * tjj / NR);
          var fij = rbar * Math.sqrt(s1[i][i] * s1[j][j]); gam += (fij - s1[i][j]) * (fij - s1[i][j]);
        }
      }
      delta = gam > 1e-9 * piS ? clamp((piS - rhoS) / gam / NR, 0, 1) : 0; /* con dos activos el objetivo ES la muestra (γ ≈ 0): no hay nada que encoger */
    }
    /* Marchenko-Pastur sobre la correlación muestral de los activos vivos (con 5 o más): los eigenvalores que no se distinguen
       del ruido de una matriz aleatoria se reemplazan por su promedio (CampoQuant.rmtClean). Luego la mezcla de Ledoit-Wolf con
       la intensidad δ* de arriba. Con 10 activos y 251 días, típicamente sobreviven 2–3 factores; los demás eran ruido que los
       optimizadores convertían en apuestas. */
    var Cs = null, liveIx = [], rmt = null; for (i = 0; i < k; i++) if (live[i]) liveIx.push(i);
    if (Q && liveIx.length >= 5) {
      var nl = liveIx.length, Cf = new Float64Array(nl * nl), a1, b1;
      for (a1 = 0; a1 < nl; a1++) for (b1 = 0; b1 < nl; b1++) Cf[a1 * nl + b1] = a1 === b1 ? 1 : S[liveIx[a1]][liveIx[b1]] / (sd[liveIx[a1]] * sd[liveIx[b1]]);
      rmt = Q.rmtClean(Cf, nl, NR); Cs = {}; for (a1 = 0; a1 < nl; a1++) for (b1 = 0; b1 < nl; b1++) Cs[liveIx[a1] * k + liveIx[b1]] = rmt.C[a1 * nl + b1];
    }
    var cov = [], corr = []; for (i = 0; i < k; i++) { cov.push(new Float64Array(k)); corr.push(new Float64Array(k)); }
    for (i = 0; i < k; i++) for (j = 0; j < k; j++) { var rr = i === j ? 1 : live[i] && live[j] ? (1 - delta) * (Cs ? Cs[i * k + j] : S[i][j] / (sd[i] * sd[j])) + delta * rbar : 0; corr[i][j] = rr; cov[i][j] = rr * sd[i] * sd[j]; }
    var bm = sum(F.B) / NR, vB = 0; for (t = 0; t < NR; t++) vB += (F.B[t] - bm) * (F.B[t] - bm);
    var tot = 0; rows.forEach(function (r) { tot += r.mv; });
    var ws = drift === 'prior' ? 0 : drift === 'sample' ? 1 : Y / (Y + A.kappa);
    var assets = rows.map(function (r, i) {
      var cb = 0; for (t = 0; t < NR; t++) cb += Xd[i][t] * (F.B[t] - bm);
      var ck = clsKey(r.ticker, r.ccy), E0 = priorOf(ck, bondTerm(r.ticker)), s2 = sd[i] * sd[i], muS = mean[i] * 252, muP = Math.log(1 + E0) - s2 / 2, mu = ws * muS + (1 - ws) * muP;
      /* betas locales por clase para las pruebas de estrés (rendimiento en su moneda: a los activos en USD se les quita el USD/MXN) */
      var loc = X[i]; if (r.isU) { var lpth = T.pricePath({ ticker: r.ticker, price: r.price, d1: r.d1, currency: r.ccy }); if (window.CAMPO_REAL && lpth) loc = lrs(lpth); else { loc = new Float64Array(NR); for (t = 0; t < NR; t++) loc[t] = X[i][t] - F.FX[t]; } }
      var fb = {};
      if (ck === 'eq-us') { var b1 = ols(loc, [F.SP, F.TEC]); fb = { SP: b1[1], TEC: b1[2] }; }
      else if (ck === 'eq-mx' || ck === 'fibra') { var b2 = ols(loc, [F.IPC, F.SP]); fb = { IPC: b2[1], SP: b2[2] }; }
      else if (ck === 'crypto') { var b3 = ols(loc, [F.BTC, F.SP]); fb = { BTC: b3[1], SP: b3[2] }; }
      return { ticker: r.ticker, name: r.name, cls: r.cls, ck: ck, clsName: CLS[ck][0], ccy: r.ccy, lc: r.lc || r.ccy, term: bondTerm(r.ticker), isU: r.isU, qty: r.qty, price: r.price,
        pxMxn: r.price * (T.rate ? T.rate(r.ccy) : (r.isU ? T.fx.usdmxn : 1)), mv: r.mv, w: r.mv / tot, basis: r.cost, sigma: sd[i], beta: vB ? cb / vB : 0,
        muS: muS, muP: muP, mu: mu, er: Math.exp(mu + s2 / 2) - 1, prior: E0, fb: fb };
    });
    var out = { uid: ++inSeq, id: L.id, name: L.name, pf: pf, L: L, drift: drift, value: L.value, cash: Math.max(0, L.cashEnd || 0), invested: L.dep - L.wd, k: k, Y: Y,
      assets: assets, cov: cov, corr: corr, chol: chol(cov), X: Xd, rbar: rbar, shrink: delta, A: A,
      rmt: rmt ? { n: liveIx.length, signal: rmt.nSignal, lplus: rmt.lplus } : null };
    out.port = stats(out);
    return (inCache[key] = out);
  }
  function weightsOf(inp) { return inp.assets.map(function (a) { return a.w; }); }

  /* riesgo y rendimiento esperados de unos pesos (rebalanceo continuo) */
  function stats(inp, w) {
    w = w || weightsOf(inp);
    var k = w.length, cov = inp.cov, Sw = new Float64Array(k), v = 0, er = 0, beta = 0, i, j;
    for (i = 0; i < k; i++) { for (j = 0; j < k; j++) Sw[i] += cov[i][j] * w[j]; v += w[i] * Sw[i]; er += w[i] * inp.assets[i].er; beta += w[i] * inp.assets[i].beta; }
    var sig = Math.sqrt(Math.max(v, 0)), mu = Math.log(1 + er) - v / 2, rc = [];
    for (i = 0; i < k; i++) rc.push(v ? w[i] * Sw[i] / v : 0);
    return { er: er, sigma: sig, mu: mu, sharpe: sig ? (er - A.rf) / sig : 0, beta: beta, rc: rc,
      loss1y95: 1 - Math.exp(mu - 1.6449 * sig) /* pérdida a 1 año que solo se supera 1 de cada 20 años */ };
  }

  /* ============================== objetivos sugeridos ============================== */
  function capOf(k) { return Math.max(A.cap, 1 / k + 0.05); }
  function project(v, cap) { /* proyección euclidiana sobre {0 ≤ w ≤ cap, Σw = 1} */
    var k = v.length, lo = Infinity, hi = -Infinity, i, w = new Float64Array(k), it, tau, s;
    for (i = 0; i < k; i++) { if (v[i] < lo) lo = v[i]; if (v[i] > hi) hi = v[i]; } lo -= cap;
    for (it = 0; it < 90; it++) { tau = (lo + hi) / 2; s = 0; for (i = 0; i < k; i++) s += Math.min(cap, Math.max(0, v[i] - tau)); if (s > 1) lo = tau; else hi = tau; }
    tau = (lo + hi) / 2; s = 0; for (i = 0; i < k; i++) { w[i] = Math.min(cap, Math.max(0, v[i] - tau)); s += w[i]; }
    for (i = 0; i < k; i++) w[i] /= s; return w;
  }
  function lmax(cov) { var k = cov.length, x = new Float64Array(k).fill(1), l = 0; for (var it = 0; it < 40; it++) { var y = new Float64Array(k), n = 0; for (var i = 0; i < k; i++) { for (var j = 0; j < k; j++) y[i] += cov[i][j] * x[j]; n += y[i] * y[i]; } n = Math.sqrt(n); l = n / Math.sqrt(sum(x.map(function (q) { return q * q; }))); for (i = 0; i < k; i++) x[i] = y[i] / n; } return l; }
  function mulv(cov, w) { var k = w.length, o = new Float64Array(k); for (var i = 0; i < k; i++) for (var j = 0; j < k; j++) o[i] += cov[i][j] * w[j]; return o; }
  function minVar(inp) {
    var cov = inp.cov, k = cov.length, cap = capOf(k), w = new Float64Array(k).fill(1 / k), step = 1 / (2 * lmax(cov) + 1e-12);
    for (var it = 0; it < 800; it++) { var g = mulv(cov, w), v = new Float64Array(k); for (var i = 0; i < k; i++) v[i] = w[i] - step * 2 * g[i]; w = project(v, cap); }
    return w;
  }
  /* Paridad de riesgo (ERC) con tope por activo. Contribución al riesgo RC_i = w_i·(Σw)_i.
     Con los activos topados fijos, el óptimo de ½·w'Σw − λ·Σ ln w_i (libres) cumple w_i·(Σw)_i = λ: TODOS los libres aportan lo
     mismo. Se resuelve por descenso cíclico por coordenadas (Griveau-Billion, Richard y Roncalli, 2013): cada w_i es la raíz
     positiva de Σ_ii·w² + c_i·w − λ = 0, con c_i = Σ_{j≠i} Σ_ij·w_j; λ se ajusta por bisección para que los pesos sumen 1, y el
     conjunto activo fija en el tope a quien lo rebasa (y suelta a quien, topado, aportaría más de λ). La barrera logarítmica deja
     w_i > 0 aunque haya coberturas (covarianzas negativas).
     Antes: un paso multiplicativo seguido de la proyección al tope aplastaba a los no topados y los dejaba casi iguales (con dos
     bonos al 35 %, VOO, NVDA, WALMEX y BTC a ~7.5 % cada uno: BTC cargaba ~50 % del riesgo y VOO ~11 %). */
  function riskParity(inp) {
    var cov = inp.cov, k = cov.length, cap = capOf(k), i;
    if (k === 1) return Float64Array.from([1]);
    var capped = new Uint8Array(k), w = new Float64Array(k), lam = 0;
    for (i = 0; i < k; i++) w[i] = 1 / Math.sqrt(Math.max(cov[i][i], 1e-12)) / k;
    function ccd(l) {
      for (var sw = 0; sw < 300; sw++) {
        var dmax = 0;
        for (var a = 0; a < k; a++) {
          if (capped[a]) continue;
          var c = 0; for (var b = 0; b < k; b++) if (b !== a) c += cov[a][b] * w[b];
          var s2 = Math.max(cov[a][a], 1e-12), x = (-c + Math.sqrt(c * c + 4 * s2 * l)) / (2 * s2);
          if (Math.abs(x - w[a]) > dmax) dmax = Math.abs(x - w[a]); w[a] = x;
        }
        if (dmax < 1e-13) break;
      }
      var t = 0; for (var q = 0; q < k; q++) if (!capped[q]) t += w[q]; return t;
    }
    for (var round = 0; round <= k; round++) {
      var mc = 0; for (i = 0; i < k; i++) if (capped[i]) { w[i] = cap; mc += cap; }
      var free = 1 - mc;
      if (free <= 1e-9) { for (i = 0; i < k; i++) if (!capped[i]) w[i] = 0; break; }
      var lo = 0, hi = 1; while (ccd(hi) < free && hi < 1e8) hi *= 4;
      for (var it = 0; it < 90; it++) { var mid = (lo + hi) / 2; if (ccd(mid) < free) lo = mid; else hi = mid; }
      lam = hi; ccd(lam);
      var changed = false;
      for (i = 0; i < k; i++) if (!capped[i] && w[i] > cap + 1e-12) { capped[i] = 1; changed = true; }
      if (!changed) { var Sw = mulv(cov, w); for (i = 0; i < k; i++) if (capped[i] && w[i] * Sw[i] > lam * (1 + 1e-6)) { capped[i] = 0; changed = true; } }
      if (!changed) break;
    }
    var s = 0; for (i = 0; i < k; i++) s += w[i]; for (i = 0; i < k; i++) w[i] /= s || 1;
    return w;
  }
  function maxSharpe(inp) {
    var cov = inp.cov, k = cov.length, cap = capOf(k), e = inp.assets.map(function (a) { return a.er - A.rf; }), i;
    if (Math.max.apply(null, e) <= 0) return minVar(inp);
    function f(w) { var s = Math.sqrt(Math.max(1e-16, sum(Array.prototype.map.call(mulv(cov, w), function (x, i) { return x * w[i]; })))), r = 0; for (var i = 0; i < k; i++) r += e[i] * w[i]; return r / s; }
    /* ascenso por gradiente proyectado con paso ADAPTATIVO (crece si mejora, se reduce y se rechaza si no) desde dos arranques
       (pesos iguales y mínima varianza). El paso fijo decreciente de antes se estancaba antes del óptimo y dejaba hasta +27 % de
       volatilidad sin mejorar el Sharpe. */
    function climb(w) {
      var fw = f(w), step = 0.05;
      for (var it = 0; it < 2000 && step > 1e-7; it++) {
        var Sw = mulv(cov, w), v = 0, ex = 0; for (i = 0; i < k; i++) { v += w[i] * Sw[i]; ex += e[i] * w[i]; }
        var s = Math.sqrt(Math.max(v, 1e-16)), g = new Float64Array(k), gn = 0;
        for (i = 0; i < k; i++) { g[i] = e[i] / s - ex * Sw[i] / (s * s * s); gn += g[i] * g[i]; } gn = Math.sqrt(gn) || 1;
        var n = new Float64Array(k); for (i = 0; i < k; i++) n[i] = w[i] + step * g[i] / gn;
        var w2 = project(n, cap), f2 = f(w2);
        if (f2 > fw + 1e-13) { w = w2; fw = f2; step *= 1.25; } else step *= 0.5;
      }
      return { w: w, f: fw };
    }
    var a = climb(new Float64Array(k).fill(1 / k)), b = climb(minVar(inp));
    return a.f >= b.f ? a.w : b.w;
  }
  function flat(Mx) { var k = Mx.length, o = new Float64Array(k * k); for (var i = 0; i < k; i++) for (var j = 0; j < k; j++) o[i * k + j] = Mx[i][j]; return o; }
  /* exactos por QP de conjunto activo (CampoQuant): mínima varianza y Máximo Sharpe por Charnes-Cooper. El ascenso por gradiente
     de arriba queda como respaldo si el núcleo no cargó. */
  function minVarX(inp) { return Q ? Q.minVarQP(flat(inp.cov), inp.k, capOf(inp.k)) : minVar(inp); }
  function maxSharpeX(inp) {
    if (!Q) return maxSharpe(inp);
    var e = Float64Array.from(inp.assets.map(function (a) { return a.er - A.rf; })), w = Q.maxSharpeQP(flat(inp.cov), e, inp.k, capOf(inp.k));
    return w || minVarX(inp); /* ninguna mezcla factible rinde más que la tasa libre de riesgo: la de menor riesgo */
  }
  function hrpW(inp) { return Q ? Q.hrp(flat(inp.cov), flat(inp.corr), inp.k, capOf(inp.k)) : riskParity(inp); }
  function targets(inp) {
    var k = inp.k, eq = new Float64Array(k).fill(1 / k), cp = Math.round(capOf(k) * 100), tg = [
      { id: 'actual', name: 'Pesos actuales', note: 'Lo que tienes hoy.', w: Float64Array.from(weightsOf(inp)) },
      { id: 'iguales', name: 'Pesos iguales', note: 'Lo mismo en cada posición.', w: eq },
      { id: 'minvar', name: 'Mínima volatilidad', note: 'La mezcla que menos se mueve con tus mismas posiciones. Tope de ' + cp + ' % por posición.', w: minVarX(inp) },
      { id: 'paridad', name: 'Paridad de riesgo', note: 'Cada posición aporta el mismo riesgo. Tope de ' + cp + ' % por posición.', w: riskParity(inp) }
    ];
    /* Paridad jerárquica (López de Prado): Investor en adelante */
    if (tier().hrp && k >= 3) tg.push({ id: 'hrp', name: 'Paridad jerárquica', note: 'Agrupa tus activos parecidos antes de repartir el riesgo, para no duplicar apuestas: dos fondos del mismo índice cuentan casi como uno. No depende de invertir la matriz de covarianzas, así que no se dispara con ruido. Tope de ' + cp + ' % por posición.', w: hrpW(inp) });
    tg.push({ id: 'sharpe', name: 'Máx. rendimiento por riesgo', note: 'Máximo Sharpe exacto con la deriva encogida al prior (no con el último año). Tope de ' + cp + ' %.', w: maxSharpeX(inp) });
    return tg.map(function (t) { t.stats = stats(inp, t.w); return t; });
  }
  /* capacidades por plan (matriz de monetización): trayectorias y módulos. Sin cuenta (vista de muestra) o en la demo, todo. */
  function tier() {
    var R0 = window.CAMPO_REAL, p = R0 && R0.plan ? R0.plan : 'Wealth Desk', all = !R0 || R0.demo || (R0.limit && R0.limit.admin);
    if (all) p = 'Wealth Desk';
    var inv = p !== 'Explorer', adv = p === 'Advisor Pro' || p === 'Wealth Desk';
    return { plan: p, n: p === 'Explorer' ? 2000 : p === 'Investor' ? 5000 : 10000, regime: inv, fx: inv, retire: inv, hrp: inv, tactical: inv, factors: adv, tails: adv, ai: adv };
  }

  /* ============================== plan de rebalanceo ==============================
     o.mode: 'full' (compra y vende) | 'contrib' (solo compra con el efectivo y la aportación: no genera impuestos)
     o.extra: aportación adicional en MXN · o.useCash: usar el efectivo disponible (sí) · o.minTrade: operación mínima (MXN 500) */
  function lotStep(a) { return a.ck === 'crypto' ? 1e-4 : 1; }
  /* FIBRAs sin ISR del 10 %: igual que la pestaña Fiscal (la venta en bolsa de CBFIs puede estar exenta para personas físicas) */
  function taxRate(a) { return a.ck === 'crypto' ? A.isrCrypto : a.ck === 'debt' || a.ck === 'fibra' ? 0 : A.isr; }
  function rebalance(inp, target, o) {
    o = o || {};
    /* operación mínima: 500 PESOS en la moneda de la vista (en dólares ≈ 25), no 500 unidades de la base (500 dólares bloqueaban rebalanceos de 400) */
    var mxnB = T.rate ? T.rate('MXN') : 1, mode = o.mode === 'contrib' ? 'contrib' : 'full', extra = Math.max(0, +o.extra || 0), minTrade = o.minTrade == null ? 500 * mxnB : +o.minTrade, fee = A.commission * (1 + A.iva);
    var as = inp.assets, k = as.length, cash0 = (o.useCash === false ? 0 : inp.cash) + extra, V = 0, i;
    as.forEach(function (a) { V += a.mv; });
    var w = Array.prototype.slice.call(target), sw = sum(w); w = w.map(function (x) { return sw ? x / sw : 1 / k; });
    var tv = new Float64Array(k);
    if (mode === 'full') {
      var comm = 0; for (var it = 0; it < 5; it++) { var turn = 0; for (i = 0; i < k; i++) { tv[i] = w[i] * (V + cash0 - comm); turn += Math.abs(tv[i] - as[i].mv); } comm = turn * fee; }
    } else {
      var budget = cash0 / (1 + fee), lo = 0, hi = (V + budget) / Math.max(1e-9, Math.min.apply(null, w.filter(function (x) { return x > 0; }).concat([1])));
      for (var b = 0; b < 100; b++) { var th = (lo + hi) / 2, s = 0; for (i = 0; i < k; i++) s += Math.max(0, th * w[i] - as[i].mv); if (s > budget) hi = th; else lo = th; }
      for (i = 0; i < k; i++) tv[i] = as[i].mv + Math.max(0, lo * w[i] - as[i].mv);
    }
    var trades = as.map(function (a, i) {
      var d = tv[i] - a.mv, st = lotStep(a), q = d / a.pxMxn;
      q = q > 0 ? Math.floor(q / st + 1e-9) * st : -Math.floor(-q / st + 1e-9) * st;
      if (q < 0 && -q > a.qty) q = -a.qty;
      var amt = q * a.pxMxn; if (Math.abs(amt) < minTrade) { q = 0; amt = 0; }
      return { ticker: a.ticker, name: a.name, ck: a.ck, isU: a.isU, price: a.price, pxMxn: a.pxMxn, qty: +q.toFixed(st < 1 ? 4 : 0), amount: amt, side: amt > 0 ? 'buy' : amt < 0 ? 'sell' : 'hold',
        wNow: a.w, wTarget: w[i], valueNow: a.mv, valueTarget: tv[i], commission: Math.abs(amt) * fee, gain: 0, tax: 0 };
    });
    function cashLeft() { var c = cash0; trades.forEach(function (t) { c -= t.amount + t.commission; }); return c; }
    /* el redondeo nunca deja el efectivo en negativo: se recorta un lote a la compra más grande hasta cuadrar */
    for (var guard = 0, lack; (lack = -cashLeft()) > 0.005 && guard < 50; guard++) {
      var big = null; trades.forEach(function (t) { if (t.amount > 0 && (!big || t.amount > big.amount)) big = t; }); if (!big) break;
      var a0 = as[trades.indexOf(big)], st0 = lotStep(a0), lots = Math.min(Math.round(big.qty / st0), Math.ceil(lack / (st0 * a0.pxMxn * (1 + fee)) - 1e-9));
      big.qty = +(big.qty - lots * st0).toFixed(st0 < 1 ? 4 : 0); big.amount = big.qty * a0.pxMxn; big.commission = Math.abs(big.amount) * fee;
      if (big.qty <= 0 || Math.abs(big.amount) < minTrade) { big.qty = 0; big.amount = 0; big.commission = 0; big.side = 'hold'; }
    }
    var gSec = 0, gCr = 0, buys = 0, sells = 0, commT = 0;
    trades.forEach(function (t, i) {
      var a = as[i]; commT += t.commission;
      if (t.amount > 0) buys += t.amount;
      if (t.amount < 0) { sells -= t.amount; var f = -t.amount / a.mv; t.gain = -t.amount - t.commission - f * a.basis; /* la comisión (con IVA) de la venta es deducible: sin ella el ISR salía de más */ if (a.ck === 'crypto') gCr += t.gain; else if (a.ck !== 'debt' && a.ck !== 'fibra') gSec += t.gain; }
      t.valueAfter = a.mv + t.amount;
    });
    var taxSec = Math.max(0, gSec) * A.isr, taxCr = Math.max(0, gCr) * A.isrCrypto;
    trades.forEach(function (t) { if (t.gain > 0) t.tax = t.gain * taxRate(t); });
    var Va = 0; trades.forEach(function (t) { Va += t.valueAfter; }); var wA = trades.map(function (t) { t.wAfter = Va ? t.valueAfter / Va : 0; return t.wAfter; });
    function dist(x) { var s = 0; for (var i = 0; i < k; i++) s += Math.abs(x[i] - w[i]); return s / 2; }
    return { mode: mode, trades: trades, target: w,
      totals: { buys: buys, sells: sells, commission: commT, gainSec: gSec, gainCrypto: gCr, taxSec: taxSec, taxCrypto: taxCr, tax: taxSec + taxCr,
        cashBefore: cash0, cashAfter: cashLeft(), turnover: V ? (buys + sells) / 2 / V : 0, ops: trades.filter(function (t) { return t.amount; }).length },
      before: stats(inp, weightsOf(inp)), after: stats(inp, wA), distBefore: dist(weightsOf(inp)), distAfter: dist(wA) };
  }

  /* ============================== Monte Carlo ==============================
     El cálculo vive en campo/quant-core.js (CampoQuant): el MISMO código corre aquí (mc, goal: síncronos) y en el Worker
     (mcAsync, goalAsync: campo/quant-mc.worker.js), así que la vista previa, la corrida completa y la de Metas coinciden.
     Esta capa arma el paquete de números (mcBundle) con los supuestos de esta pestaña y decora el resultado.
     Números aleatorios comunes: la semilla depende del portafolio y cada PAR de trayectorias tiene la suya (variables
     antitéticas), así que mover la aportación, la comisión o el rebalanceo deforma el abanico sin parpadeo. */
  /* supuestos por omisión del Monte Carlo; Metas usa los mismos para dar la MISMA probabilidad con la misma meta y plazo */
  var MC_DEF = { dist: 'regime', drift: 'blend', rebalance: 'annual', fee: 0, tax: false, indexed: false, paramUnc: true, real: true }; /* 'regime' cae a 'normal' sin calibración */
  function mcBundle(inp, o) {
    o = o || {};
    var years = clamp(Math.round(o.years || 10), 1, 40), M = years * 12, k = inp.k, i, j, m, t;
    /* trayectorias: las del plan, pero acotadas por el trabajo (meses × costo por mes, que crece con el cuadrado de los factores)
       para que una corrida completa no pase de ~2.5 s: 10 000 a plazos cortos, menos a 20–40 años, nunca menos de 2 000. Depende
       solo del plazo y del portafolio (no del equipo), así que Metas y el Monte Carlo usan las mismas y dan la misma cifra. */
    var dEst = o.dist === 'regime' ? k + 2 : k, work = M * (dEst * dEst + 10 * dEst);
    var n = o.n || Math.max(Math.min(2000, tier().n), Math.min(tier().n, Math.floor(1.7e8 / work)));
    n += n % 2;
    var wantReg = o.dist === 'regime' && regimeReady(), dist = o.dist === 't' || o.dist === 'block' ? o.dist : 'normal', seed = o.seed || ((hashStr(inp.id + '·mc') ^ 0x5eed) >>> 0);
    var drift = o.drift || 'blend', ws = drift === 'prior' ? 0 : drift === 'sample' ? 1 : inp.Y / (inp.Y + A.kappa);
    var mu = new Float64Array(k), sig = new Float64Array(k);
    for (i = 0; i < k; i++) { var a = inp.assets[i]; mu[i] = (ws * a.muS + (1 - ws) * a.muP) / 12; sig[i] = a.sigma; }
    var W0 = o.weights ? Array.prototype.slice.call(o.weights) : weightsOf(inp), sW = sum(W0), W = new Float64Array(k); for (i = 0; i < k; i++) W[i] = W0[i] / sW;
    var infl = o.infl == null ? A.infl : +o.infl, Mx = Math.max(M, o.Mx || M), PiFix = new Float64Array(Mx + 1);
    for (m = 0; m <= Mx; m++) PiFix[m] = Math.pow(1 + infl, m / 12);
    /* incertidumbre de la deriva por trayectoria: σ_i/√(Y+30) al año, con tope A.puCap, y cada extracción cortada en ±2σ */
    var puY = o.paramUnc === false ? 0 : 1 / Math.sqrt(inp.Y + A.kUnc), puS = new Float64Array(k);
    for (i = 0; i < k; i++) puS[i] = inp.assets[i].sigma > 1e-9 ? Math.min(inp.assets[i].sigma * puY, A.puCap) / 12 : 0;
    /* arranca con V0 en los pesos W; lo que ya tienes conserva su costo fiscal y el efectivo entra a su valor. Metas pasa la parte
       asignada (start) y todo se escala */
    var Vall = Math.max(0, inp.value), V0 = o.start != null ? Math.max(0, +o.start) : Vall, sc = Vall > 0 ? V0 / Vall : 0;
    var mvAll = 0, basAll = 0; inp.assets.forEach(function (a) { mvAll += a.mv; basAll += a.basis; });
    var cash0 = Vall - mvAll, val0 = new Float64Array(k), bas0 = new Float64Array(k), tcl = new Int8Array(k);
    for (i = 0; i < k; i++) {
      val0[i] = V0 * W[i]; bas0[i] = (o.weights ? (basAll + cash0) * W[i] : inp.assets[i].basis + cash0 * W[i]) * sc;
      tcl[i] = inp.assets[i].ck === 'crypto' ? 1 : inp.assets[i].ck === 'debt' || inp.assets[i].ck === 'fibra' ? -1 : 0;   /* FIBRA: ganancia de capital exenta (0 %) como la deuda */
    }
    /* bloques: la media exacta de e^{suma de 21 días} sobre los NR arranques posibles, para quitarle a los bloques el rendimiento
       del último año (la deriva ya es la del supuesto) */
    var X = null, blockAdj = null;
    if (dist === 'block') {
      X = new Float64Array(k * NR); blockAdj = new Float64Array(k);
      for (i = 0; i < k; i++) { for (t = 0; t < NR; t++) X[i * NR + t] = inp.X[i][t]; var em = 0; for (var b0 = 0; b0 < NR; b0++) { var s = 0; for (var dd = 0; dd < 21; dd++) s += inp.X[i][(b0 + dd) % NR]; em += Math.exp(s); } blockAdj[i] = inp.cov[i][i] / 24 - Math.log(em / NR); }
    }
    var retire = o.mode === 'retire', wd = retire ? Math.max(0, +o.withdraw || 0) : 0, accM = retire ? 0 : Mx;
    var Lpu = new Float64Array(k * k), Lc = chol(inp.corr); for (i = 0; i < k; i++) for (j = 0; j < k; j++) Lpu[i * k + j] = Lc[i][j];
    var P = { mode: 'v1', k: k, M: M, Mx: Mx, nx: o.nx || 0, n: n, seed: seed, dist: dist, nu1: A.nu, tCap: A.tCap, muShow: mu,
      mu: mu, sig: sig, L: flat(inp.chol), Lpu: Lpu, puS: puS, X: X, NR: NR, blockAdj: blockAdj,
      W: W, V0: V0, val0: val0, bas0: bas0, c: retire ? 0 : Math.max(0, +o.monthly || 0), indexed: !!o.indexed, accM: accM, wd: wd, gk: !!o.gk,
      feeM: Math.pow(1 - (o.fee || 0), 1 / 12), reb: o.rebalance || MC_DEF.rebalance, tc: o.tradeCost == null ? A.commission * (1 + A.iva) : +o.tradeCost, tax: !!o.tax, tcl: tcl, rate: [A.isr, A.isrCrypto],
      real: o.real == null ? MC_DEF.real : !!o.real, PiFix: PiFix, infl: infl, goal: +o.goal || 0, samples: o.samples == null ? 18 : o.samples, dens: o.dens !== false,
      keepG: wd > 0, swrQ: wd > 0 ? [0.9, 0.95] : null, trackA: !!o.trackA, trackB: !!o.trackB,
      drift: drift, driftWeightSample: ws, paramUnc: o.paramUnc !== false, feeY: o.fee || 0 };
    if (o.views && o.views.length) applyViews(P, inp, o.views, +o.viewMonths || 0);
    return wantReg ? toRegime(P, inp, o) : P;
  }
  /* ---------- hipótesis → vistas de Black-Litterman ----------
     Catálogo que ve el modelo de lenguaje: cada activo, cada clase presente y el tipo de cambio si hay activos en dólares.
     Una vista es un cambio (δ) del rendimiento anual esperado de su objetivo (absoluta) o del diferencial contra otro
     (relativa), con una confianza. El posterior se calcula aquí, con la covarianza del portafolio: Π = el rendimiento
     esperado de hoy (el del supuesto), τ = 1/(años de historia + 30) como la incertidumbre de la deriva del Monte Carlo. */
  function viewUniverse(inp) {
    var B = T.base || 'MXN', u = [], seen = {};
    inp.assets.forEach(function (a) { u.push({ id: 'asset:' + a.ticker, label: a.ticker + (a.name && a.name !== a.ticker ? ' (' + a.name + ')' : '') }); if (!seen[a.ck]) { seen[a.ck] = 1; u.push({ id: 'class:' + a.ck, label: CLS[a.ck][0] }); } });
    var usd = inp.assets.some(function (a) { return (a.lc || a.ccy) === 'USD'; }), mxn = inp.assets.some(function (a) { return (a.lc || a.ccy) === 'MXN'; });
    if ((B === 'MXN' && usd) || (B === 'USD' && mxn)) u.push({ id: 'factor:USDMXN', label: 'Tipo de cambio USD/MXN (positivo = el dólar sube frente al peso)' });
    return u;
  }
  function viewRow(inp, id) {
    var k = inp.k, row = new Float64Array(k), B = T.base || 'MXN', n = 0, sg = 1, i;
    var m = /^(asset|class|factor):(.+)$/.exec(id || ''); if (!m) return null;
    for (i = 0; i < k; i++) {
      var a = inp.assets[i], c = a.lc || a.ccy, hit = m[1] === 'asset' ? a.ticker === m[2] : m[1] === 'class' ? a.ck === m[2] : m[2] === 'USDMXN' && ((B === 'MXN' && c === 'USD') || (B === 'USD' && c === 'MXN'));
      if (hit) { row[i] = 1; n++; }
    }
    if (!n) return null;
    if (m[1] === 'factor' && B === 'USD') sg = -1; /* en base USD, que el dólar suba le resta a lo que está en pesos */
    for (i = 0; i < k; i++) row[i] /= n;
    return { row: row, sign: sg };
  }
  /* viewM: meses que rige la hipótesis (horizon_months del modelo de lenguaje). Antes se descartaba y un choque de 12 meses se aplicaba
     todo el plazo (30 años). Con viewM < plazo, la deriva de base (P.mu) queda intacta y la diferencia de las vistas (P.dView, log
     mensual) solo se suma los primeros viewM meses; después el activo vuelve al supuesto de largo plazo. */
  function applyViews(P, inp, views, viewM) {
    var k = inp.k, Pi = new Float64Array(k), i, rows = [], Qv = [], cf = [], m0 = P.mu;
    for (i = 0; i < k; i++) Pi[i] = Math.exp(P.mu[i] * 12 + P.sig[i] * P.sig[i] / 2) - 1;
    /* el tipo de cambio no es un portafolio de activos: en la moneda base, una vista sobre él caería sobre las mismas emisoras que
       una vista de sus acciones y Black-Litterman las "promediaría" (y la contagiaría por covarianza a lo que no está en dólares).
       Se aplica como desplazamiento c·δ solo a lo que está en esa moneda — lo mismo que daría una vista sola — y el resto va a BL. */
    /* fxViewShift: lo que las vistas de tipo de cambio le sumaron a cada activo; con cobertura cambiaria toRegime() lo descuenta */
    var fvs = new Float64Array(k); P.fxViewShift = fvs;
    views.forEach(function (v) {
      if (!/^factor:/.test(v.target || '') || v.kind === 'relative') return;
      var t = viewRow(inp, v.target); if (!t) return;
      var sh = t.sign * clamp(+v.delta || 0, -0.35, 0.35) * clamp(+v.confidence || 0.5, 0.1, 0.9);
      for (i = 0; i < k; i++) if (t.row[i] > 0) { Pi[i] += sh; fvs[i] += sh; }
    });
    views.forEach(function (v) {
      if (/^factor:/.test(v.target || '') && v.kind !== 'relative') return;
      var t = viewRow(inp, v.target); if (!t) return;
      /* el signo vive en la FILA (objetivo y benchmark por igual): en base USD, "el dólar sube" resta a lo que está en pesos. Con
         el signo en la fila, Q = P·Π + δ ya es la diferencia que pidió la hipótesis; antes el objetivo no lo llevaba en la fila
         y se lo ponía a δ, así que "USDMXN le gana a VOO por 5 pp" empujaba a VOO hacia arriba en vez de hacia abajo */
      var row = new Float64Array(k); for (i = 0; i < k; i++) row[i] = t.sign * t.row[i];
      if (v.kind === 'relative') { var b = viewRow(inp, v.benchmark); if (!b) return; for (i = 0; i < k; i++) row[i] -= b.sign * b.row[i]; }
      var pp = 0; for (i = 0; i < k; i++) pp += row[i] * Pi[i];
      rows.push(row); Qv.push(pp + clamp(+v.delta || 0, -0.35, 0.35)); cf.push(clamp(+v.confidence || 0.5, 0.1, 0.9));
    });
    var K = rows.length, Pf = new Float64Array(K * k); rows.forEach(function (r, j) { Pf.set(r, j * k); });
    var mu = K ? Q.blWoodbury(Pi, flat(inp.cov), Pf, Qv, cf, 1 / (inp.Y + A.kUnc), k, K) : Pi;
    var m2 = new Float64Array(k); for (i = 0; i < k; i++) m2[i] = (Math.log(Math.max(1e-6, 1 + mu[i])) - P.sig[i] * P.sig[i] / 2) / 12;
    P.muShow = m2; P.views = views.length;
    if (viewM >= 1 && viewM < P.M) { var dv = new Float64Array(k); for (i = 0; i < k; i++) dv[i] = m2[i] - m0[i]; P.dView = dv; P.viewM = Math.round(viewM); }
    else P.mu = m2;
    return P;
  }
  function blViews(inp, prompt) {
    var R0 = window.CAMPO_REAL; if (!R0 || !R0.quant || !R0.quant.blViews) return Promise.resolve({ error: 'No disponible en esta vista.' });
    return R0.quant.blViews({ prompt: prompt, universe: viewUniverse(inp), base: T.base || 'MXN' }).then(function (r) {
      if (r.status === 200) return r.json;
      return { error: (r.json && r.json.detail) || (r.status === 0 ? 'Sin conexión.' : 'No se pudo traducir la hipótesis (' + r.status + ').') };
    });
  }
  /* ============================== Capa 2: régimen de mercado ==============================
     El servidor calibra (quant_engine.py) y aquí se arma el paquete del modo 'regime' de CampoQuant:
     - factores = cada activo en su moneda NATIVA + una divisa por moneda extranjera (base = nativa + divisa, exacto) [+ inflación];
     - cadena de Markov de 3 estados con la matriz mensual y el estado de hoy (filtro de Hamilton);
     - por régimen: multiplicador de volatilidad y desplazamiento de deriva de su clase (Σπ·m² = 1 y Σπ·δ = 0, así el largo
       plazo sigue siendo el supuesto), correlaciones desplazadas por lo que cambian las de las clases en ese régimen, y la t;
     - GJR-GARCH(1,1) por emisora (5 años semanales) anclado a la varianza del régimen, 4 subpasos por mes;
     - divisas: paridad descubierta amortiguada (λ = 0.45, prima de carry 1.5 pp) + reversión a la paridad de poder de compra
       (vida media 3.5 años) que avanza con el diferencial de inflación; o con cobertura (diferencial de tasas − 0.5 pp);
     - inflación en pesos de Ornstein-Uhlenbeck (κ y σ de las UDIS, nivel de largo plazo = la inflación esperada de hoy).
     Sin calibración del servidor no se inventa nada: el motor de siempre ('v1'). */
  var QD = { regime: null, inputs: {}, busy: null, tries: 0, v: 0 }, CLS7 = ['eq-us', 'eq-mx', 'fibra', 'debt', 'bond', 'crypto'], SUB = 4, HEDGE_COST = 0.005;
  function quantLoad(inp) {
    var R0 = window.CAMPO_REAL; if (!R0 || !R0.quant || !tier().regime) return Promise.resolve(null);
    var tks = inp ? inp.assets.filter(function (a) { return a.ck !== 'debt'; }).map(function (a) { return a.ticker; }) : [];
    var need = tks.filter(function (t) { return !(t in QD.inputs); });
    var jobs = [];
    if (!QD.regime && !QD.busy) jobs.push(QD.busy = R0.quant.regime().then(function (j) {
      QD.busy = null;
      if (j && j.ready && j.regime) QD.regime = j;
      else if (QD.tries++ < 6) setTimeout(function () { quantLoad(inp); }, 30000); /* el servidor aún calibra */
    }));
    if (need.length) { need.forEach(function (t) { QD.inputs[t] = null; }); jobs.push(R0.quant.inputs(need).then(function (j) { if (j && j.assets) { Object.keys(j.assets).forEach(function (t) { QD.inputs[t] = j.assets[t]; }); QD.corr = QD.corr || {}; (j.names || []).forEach(function (a, i) { (j.names || []).forEach(function (b, k) { var v = j.corr[i][k]; if (v != null) QD.corr[a + '|' + b] = v; }); }); } })); }
    /* cualquier dato nuevo (régimen o emisoras) cambia el paquete: versión nueva y un solo aviso a las pestañas */
    return Promise.all(jobs).then(function () { if (jobs.length) { QD.v++; fire(); } return QD.regime; });
  }
  function fire() { try { window.dispatchEvent(new CustomEvent('campo:quant')); } catch (e) { } }
  function regimeReady() { return !!(QD.regime && QD.regime.regime && tier().regime); }
  function regimeInfo() { return regimeReady() ? QD.regime : null; }
  function quantVersion() { return QD.v; }
  /* riesgo táctico a 90 días (servidor: HAR-RV + regresión cuantílica + logística con validación fuera de muestra) */
  var TAC = {};
  function tactical(inp) {
    var R0 = window.CAMPO_REAL; if (!R0 || !R0.quant || !R0.quant.volForecast || !tier().tactical) return Promise.resolve(null);
    var as = inp.assets.filter(function (a) { return a.ck !== 'debt' && a.w > 0; });
    if (!as.length) return Promise.resolve(null);
    var body = { tickers: as.map(function (a) { return a.ticker; }), weights: as.map(function (a) { return +a.w.toFixed(4); }), ccys: as.map(function (a) { return a.lc || a.ccy || ''; }), base: T.base || 'MXN' };
    var key = JSON.stringify(body);
    return TAC[key] || (TAC[key] = R0.quant.volForecast(body).then(function (j) { if (!j) delete TAC[key]; return j; }));
  }
  function lnr(x) { return Math.log(Math.max(1e-9, x)); }
  /* ---------- estrés condicional (Escenarios): contagio y plausibilidad ----------
     Con la covarianza de los factores EN EL RÉGIMEN DE ESTRÉS (correlaciones y volatilidades por régimen del servidor, a un
     trimestre), los factores que tú no moviste toman su valor esperado dado lo que sí moviste: x_B = Σ_BA·Σ_AA⁻¹·x_A (en log).
     La distancia de Mahalanobis d = √(xᵀΣ⁻¹x) del escenario completo se compara con la de las crisis reales (2022, Covid,
     2008) medidas con la MISMA matriz: así "severo" significa algo verificable. El tipo de cambio va como USD/MXN; en base USD,
     el deslizador mueve el peso y el signo se invierte. En otras monedas base no hay factor de tipo de cambio calibrado. */
  var CF = ['spx', 'ndx', 'ipc', 'btc', 'fx'], CF_CLS = ['eq-us', 'tech', 'eq-mx', 'crypto', 'fx'];
  function stressCov() {
    var G = regimeInfo(); if (!G) return null;
    var Rg = G.regime, cc = Rg.classCorr || {}, nm = cc.names || [], V = Rg.classVol || {}, MU = Rg.classVolMult || {};
    var ix = CF_CLS.map(function (c) { return nm.indexOf(c); });
    if (ix.some(function (x) { return x < 0; }) || CF_CLS.some(function (c) { return !(V[c] > 0) || !MU[c]; })) return null;
    var n = CF.length, S = new Float64Array(n * n), R5 = new Float64Array(n * n), i, j;
    for (i = 0; i < n; i++) for (j = 0; j < n; j++) { var rho = i === j ? 1 : cc.byRegime[2][ix[i]][ix[j]]; R5[i * n + j] = rho == null ? 0 : rho; }
    /* correlaciones por pares de muestras distintas pueden no ser una correlación (λmín < 0): xᵀS⁻¹x salía negativo, se recortaba a
       d = 0 y todo escenario quedaba "menor que las crisis de referencia"; y con S singular el contagio se apagaba en silencio */
    R5 = Q.nearCorr(R5, n);
    for (i = 0; i < n; i++) for (j = 0; j < n; j++)
      S[i * n + j] = R5[i * n + j] * V[CF_CLS[i]] * MU[CF_CLS[i]][2] * V[CF_CLS[j]] * MU[CF_CLS[j]][2] * 0.25; /* un trimestre */
    for (i = 0; i < n; i++) S[i * n + i] *= 1 + 1e-6; /* tope de estabilidad numérica */
    return S;
  }
  function solveSmall(Mx, b, n) { /* Gauss con pivoteo para n ≤ 5 */
    var A = [], i, j, r; for (i = 0; i < n; i++) { A.push([]); for (j = 0; j < n; j++) A[i].push(Mx[i * n + j]); A[i].push(b[i]); }
    for (i = 0; i < n; i++) { var p = i; for (r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; var t = A[i]; A[i] = A[p]; A[p] = t; if (Math.abs(A[i][i]) < 1e-14) return null; for (r = 0; r < n; r++) if (r !== i) { var f = A[r][i] / A[i][i]; for (j = i; j <= n; j++) A[r][j] -= f * A[i][j]; } }
    var x = []; for (i = 0; i < n; i++) x.push(A[i][n] / A[i][i]); return x;
  }
  /* P(χ²_k > x) = Q(k/2, x/2), gamma incompleta regularizada (serie o fracción continua, Numerical Recipes §6.2) */
  function chi2Sf(x, k) {
    var a = k / 2, z = x / 2; if (z <= 0) return 1;
    var lg = Q.lgamma(a);
    if (z < a + 1) { var ap = a, s = 1 / a, del = s; for (var n = 0; n < 200; n++) { ap++; del *= z / ap; s += del; if (Math.abs(del) < Math.abs(s) * 1e-12) break; } return 1 - s * Math.exp(-z + a * Math.log(z) - lg); }
    var b = z + 1 - a, c = 1e300, dd = 1 / b, h = dd; for (var i = 1; i < 200; i++) { var an = -i * (i - a); b += 2; dd = an * dd + b; if (Math.abs(dd) < 1e-300) dd = 1e-300; c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300; dd = 1 / dd; var del2 = dd * c; h *= del2; if (Math.abs(del2 - 1) < 1e-12) break; }
    return Math.exp(-z + a * Math.log(z) - lg) * h;
  }
  function mahal(S, x) { var y = solveSmall(S, x, x.length); if (!y) return null; var d = 0; for (var i = 0; i < x.length; i++) d += x[i] * y[i]; return Math.sqrt(Math.max(0, d)); }
  /* vals: { spx, ndx, ipc, btc, fx } en % (fx = moneda "de fuera" frente a la base, como el deslizador); moved: { clave: true } */
  function contagion(vals, moved) {
    var S = stressCov(), B = T.base || 'MXN'; if (!S) return null;
    var fxS = B === 'MXN' ? 1 : B === 'USD' ? -1 : 0, n = CF.length;
    var x = CF.map(function (k) { var v = Math.max(-0.99, (+vals[k] || 0) / 100); /* −100 % daba log(0) = −∞ y NaN en todo */ if (k === 'fx') { if (!fxS) return 0; v = fxS > 0 ? v : 1 / (1 + v) - 1; } return Math.log(1 + v); });
    var A = [], Bk = []; CF.forEach(function (k, i) { if (k === 'fx' && !fxS) return; (moved[k] ? A : Bk).push(i); });
    var out = {};
    if (A.length && Bk.length) {
      var SAA = new Float64Array(A.length * A.length); A.forEach(function (a, i) { A.forEach(function (b, j) { SAA[i * A.length + j] = S[a * n + b]; }); });
      var w = solveSmall(SAA, A.map(function (a) { return x[a]; }), A.length);
      if (w) Bk.forEach(function (bi) { var v = 0; A.forEach(function (a, j) { v += S[bi * n + a] * w[j]; }); x[bi] = v; });
    }
    CF.forEach(function (k, i) { var v = Math.exp(x[i]) - 1; if (k === 'fx' && fxS < 0) v = 1 / (1 + v) - 1; out[k] = v * 100; });
    /* plausibilidad frente a crisis reales, con la misma matriz */
    var keep = CF.map(function (k, i) { return i; }).filter(function (i) { return CF[i] !== 'fx' || fxS; });
    var Sk = new Float64Array(keep.length * keep.length); keep.forEach(function (a, i) { keep.forEach(function (b, j) { Sk[i * keep.length + j] = S[a * n + b]; }); });
    var d = mahal(Sk, keep.map(function (i) { return x[i]; }));
    var refs = ['y2022', 'covid', 'gfc'].map(function (id) {
      var sc = SCENARIOS.filter(function (z) { return z.id === id; })[0], sh = sc.sh;
      var xv = keep.map(function (i) { var k = CF[i], v = k === 'fx' ? sh.fx : sh[k]; return Math.log(1 + (v || 0)); });
      return { id: id, name: sc.name, when: sc.when, d: mahal(Sk, xv) };
    }).filter(function (r) { return r.d != null; }).sort(function (a, b) { return a.d - b.d; });
    var label = 'Menor que las crisis de referencia', near = null;
    for (var q = 0; q < refs.length; q++) if (d >= refs[q].d * 0.95) { label = q === refs.length - 1 ? 'Extremo' : 'Severo'; near = refs[q]; }
    /* con normalidad en el régimen de estrés, d² ~ χ² con tantos grados como factores: qué tan seguido se ve algo así de lejos */
    var pOut = d == null ? null : chi2Sf(d * d, keep.length);
    return { values: out, d: d, label: label, near: near, refs: refs, pOut: pOut, asOf: regimeInfo().asOf };
  }

  /* convierte un paquete v1 en uno del modo 'regime' */
  function toRegime(P, inp, o) {
    var G = QD.regime, Rg = G.regime, k = inp.k, B = T.base || 'MXN', i, j, s, t;
    var rB = T.rates ? T.rates(B) : { rf: A.rf, infl: A.infl }, F = [], fxOf = new Int16Array(k);
    for (i = 0; i < k; i++) { var c = inp.assets[i].lc || inp.assets[i].ccy || B; if (c === B) fxOf[i] = -1; else { if (F.indexOf(c) < 0) F.push(c); fxOf[i] = F.indexOf(c); } }
    var nF = F.length, ou = B === 'MXN' && G.inflOU && G.inflOU.MXN && o.inflation !== 'fixed' ? G.inflOU.MXN : null, dA = k + nF, d = dA + (ou ? 1 : 0);
    /* 1) rendimientos diarios del último año: nativo = base − divisa (exacto), divisa = Δ ln(base por unidad) */
    var fxR = F.map(function (c) { var r = new Float64Array(NR); for (t = 1; t < TOT; t++) r[t - 1] = Math.log(T.rate(c, t) / T.rate(c, t - 1)); return r; });
    var Xn = []; for (i = 0; i < k; i++) { var x = new Float64Array(NR); for (t = 0; t < NR; t++) x[t] = inp.X[i][t] - (fxOf[i] >= 0 ? fxR[fxOf[i]][t] : 0); Xn.push(x); }
    var all = Xn.concat(fxR), sd = new Float64Array(dA), Cc = new Float64Array(dA * dA), mm = all.map(function (x) { return sum(x) / NR; });
    for (i = 0; i < dA; i++) for (j = i; j < dA; j++) { var q = 0; for (t = 0; t < NR; t++) q += (all[i][t] - mm[i]) * (all[j][t] - mm[j]); Cc[i * dA + j] = Cc[j * dA + i] = q / (NR - 1) * 252; }
    for (i = 0; i < dA; i++) sd[i] = Math.sqrt(Math.max(Cc[i * dA + i], 0));
    var R = new Float64Array(dA * dA); for (i = 0; i < dA; i++) for (j = 0; j < dA; j++) R[i * dA + j] = i === j ? 1 : sd[i] > 1e-4 && sd[j] > 1e-4 ? Cc[i * dA + j] / (sd[i] * sd[j]) : 0;
    /* 2) si llegaron, volatilidad y correlaciones de 5 años semanales (en su moneda) del servidor; el USD/MXN es MXN=X */
    var sym = function (j2) { if (j2 < k) return inp.assets[j2].ticker; var c2 = F[j2 - k]; return (B === 'MXN' && c2 === 'USD') || (B === 'USD' && c2 === 'MXN') ? 'MXN=X' : null; };
    var sgn = function (j2) { return j2 >= k && B === 'USD' && F[j2 - k] === 'MXN' ? -1 : 1; }, n5 = 0;
    for (i = 0; i < dA; i++) { var qi = QD.inputs[sym(i)]; if (qi && qi.sigma && qi.weeks >= 150 && !(i < k && inp.assets[i].ck === 'debt')) { sd[i] = qi.sigma; n5++; } }
    if (QD.corr) for (i = 0; i < dA; i++) for (j = 0; j < dA; j++) { if (i === j) continue; var v5 = QD.corr[sym(i) + '|' + sym(j)]; if (v5 != null && sd[i] > 1e-4 && sd[j] > 1e-4) R[i * dA + j] = v5 * sgn(i) * sgn(j); }
    R = Q.nearCorr(R, dA);
    /* 3) correlaciones por régimen: la de cada par se desplaza lo que se desplaza la de sus clases en ese régimen */
    var cc = Rg.classCorr || {}, names = cc.names || [], cIx = function (j2) { var nm = j2 < k ? inp.assets[j2].ck : (sym(j2) ? 'fx' : null); return names.indexOf(nm); };
    var Lr = [], st;
    for (st = 0; st < 3; st++) {
      var Rs = new Float64Array(d * d);
      for (i = 0; i < d; i++) for (j = 0; j < d; j++) {
        if (i >= dA || j >= dA) { Rs[i * d + j] = i === j ? 1 : 0; continue; }
        var base = R[i * dA + j], a1 = cIx(i), b1 = cIx(j), sh = 0;
        if (i !== j && a1 >= 0 && b1 >= 0 && a1 !== b1 && cc.byRegime && cc.byRegime[st][a1][b1] != null && cc.all[a1][b1] != null) sh = (cc.byRegime[st][a1][b1] - cc.all[a1][b1]) * sgn(i) * sgn(j);
        Rs[i * d + j] = i === j ? 1 : clamp(base + sh, -0.99, 0.99);
      }
      Lr.push(Q.chol(Q.nearCorr(Rs, d), d));
    }
    /* 4) por factor: deriva, varianza por subpaso, régimen, GARCH */
    var mult = new Float64Array(3 * d).fill(1), dmu = new Float64Array(3 * d), cls = new Int16Array(d), vq = new Float64Array(d), msub = new Float64Array(d), ga = new Float64Array(d), gg = new Float64Array(d), gb = new Float64Array(d), h0 = new Float64Array(d), useG = false;
    var VM = Rg.classVolMult || {}, DS = Rg.classDriftShift || {};
    for (j = 0; j < d; j++) {
      cls[j] = j; if (j >= dA) continue;
      var cn = j < k ? inp.assets[j].ck : (sym(j) ? 'fx' : null), vm = cn && VM[cn], ds = cn && DS[cn];
      for (st = 0; st < 3; st++) { if (vm) mult[st * d + j] = vm[st]; if (ds) dmu[st * d + j] = ds[st] * sgn(j) / 12; }
      vq[j] = sd[j] * sd[j] / (12 * SUB);
      var gq = QD.inputs[sym(j)], gp = gq && gq.garch;
      if (gp && sd[j] > 1e-4) { ga[j] = gp.alpha; gg[j] = gp.gamma; gb[j] = gp.beta; h0[j] = clamp(gp.hRatio, 0.2, 6) * vq[j]; useG = true; }
    }
    /* 5) derivas: el rendimiento esperado en la moneda base de v1 se separa en nativo + divisa con paridad descubierta COMPLETA
       (con λ = 1, sin carry ni PPP, se recupera exactamente el supuesto de v1); luego la divisa sigue el modelo amortiguado */
    var U = G.uip || { lambda: 0.45, carryPremium: 0.015, pppKappa: 0.198 }, fxLam = new Float64Array(nF), kap = new Float64Array(nF), dTh = new Float64Array(nF), hedge = new Float64Array(nF), gap0 = new Float64Array(nF);
    var rC = F.map(function (c) { return T.rates ? T.rates(c) : { rf: 0.03, infl: 0.02 }; });
    for (j = 0; j < nF; j++) {
      var dif = rB.rf - rC[j].rf, carry = (dif > 0 ? 1 : -1) * Math.max(0, Math.abs(dif) - U.carryPremium);
      fxLam[j] = Math.log(1 + U.lambda * carry) / 12; kap[j] = U.pppKappa; dTh[j] = Math.log((1 + rB.infl) / (1 + rC[j].infl)) / 12; hedge[j] = Math.log(1 + dif - HEDGE_COST) / 12;
    }
    /* con cobertura no hay covarianza con la divisa (el rendimiento en la base es el nativo + el diferencial de tasas): el término
       exp(−cov) solo existe para que el rendimiento SIN cobertura reproduzca el supuesto, y aplicado a la cobertura inventaba un
       sesgo de ±1–2 pp al año según el signo de la correlación con la divisa. Tampoco una vista de tipo de cambio mueve lo cubierto. */
    var hed = o.fx === 'hedged', fvs = P.fxViewShift;
    for (i = 0; i < k; i++) {
      /* con horizonte (P.dView) P.mu es la deriva de BASE, sin vistas: lo que sumó la vista de divisa va dentro de dView */
      var a = inp.assets[i], Eb = Math.exp(P.mu[i] * 12 + a.sigma * a.sigma / 2) - 1 - (hed && fvs && !P.dView ? fvs[i] : 0), En = Eb;
      if (fxOf[i] >= 0) { var fj = fxOf[i], uipF = (1 + rB.rf) / (1 + rC[fj].rf) - 1, cv = hed ? 0 : R[i * dA + k + fj] * sd[i] * sd[k + fj]; En = (1 + Eb) / (1 + uipF) * Math.exp(-cv) - 1; }
      msub[i] = lnr(1 + En) / (12 * SUB);
      if (hed && fvs && P.dView) { /* la parte de la vista que era de divisa no mueve lo cubierto */
        var eV = Math.exp(P.muShow[i] * 12 + a.sigma * a.sigma / 2) - 1 - fvs[i];
        P.dView[i] = (lnr(1 + eV) - lnr(1 + Eb)) / 12;
      }
    }
    var nu = (Rg.nuWeekly || [12, 7, 4.5]).map(function (x) { return clamp(+x || 12, 4.5, 60); });
    var Pm = new Float64Array(9); for (i = 0; i < 3; i++) for (j = 0; j < 3; j++) Pm[i * 3 + j] = Rg.transitionMonthly[i][j];
    var Lflat = Lr.map(function (L) { return L; });
    P.mode = 'regime'; P.d = d; P.dA = dA; P.nF = nF; P.sub = SUB; P.nC = d; P.cls = cls; P.mult = mult; P.dmu = dmu; P.vq = vq; P.msub = msub; P.Lr = Lflat; P.nu = nu; P.tCap = A.tCap;
    P.garch = useG; P.ga = ga; P.gg = gg; P.gb = gb; P.h0 = useG ? h0 : null; P.Pm = Pm; P.xi = Float64Array.from(Rg.probs);
    P.fxOf = fxOf; P.fxLam = fxLam; P.kap = kap; P.dTheta = dTh; P.gap0 = gap0; P.hedged = o.fx === 'hedged'; P.hedgeDrift = hedge;
    P.ou = ou ? { pi0: ou.pi0, bar: rB.infl, kap: ou.kappa, sig: ou.sigma } : null; P.mu = new Float64Array(k); P.sig = Float64Array.from(sd.subarray(0, k));
    P.regimeMeta = { current: Rg.current, probs: Rg.probs, asOf: G.asOf, foreign: F, vol5y: n5, garch: useG, ou: !!ou, hedged: P.hedged, uip: U };
    return P;
  }

  /* supuestos que la pestaña muestra junto al resultado */
  function decorate(r, P, inp) {
    var W = P.W, wst = stats(inp, W);
    /* el rendimiento esperado del portafolio es el de la deriva QUE SE SIMULÓ (mezcla, prior o muestra, y las vistas de Black-
       Litterman), no el de las entradas por omisión: la fila "Portafolio" de la tabla quedaba congelada en el supuesto base */
    var erU = 0, ui; for (ui = 0; ui < W.length; ui++) erU += W[ui] * (Math.exp(P.muShow[ui] * 12 + inp.assets[ui].sigma * inp.assets[ui].sigma / 2) - 1);
    wst = Object.assign({}, wst, { er: erU, mu: Math.log(1 + erU) - wst.sigma * wst.sigma / 2 });
    r.assumptions = { engine: P.mode, drift: P.drift, driftWeightSample: P.driftWeightSample, dist: P.dist, fee: P.feeY, rebalance: P.reb, tradeCost: P.tc, tax: P.tax, infl: P.infl, rf: A.rf, paramUnc: P.paramUnc,
      er: wst.er, sigma: wst.sigma, mu: wst.mu, weights: Array.prototype.slice.call(W),
      assets: inp.assets.map(function (a, i) { return { ticker: a.ticker, clsName: a.clsName, w: W[i], prior: a.prior, sample: Math.exp(a.muS + a.sigma * a.sigma / 2) - 1, used: Math.exp(P.muShow[i] * 12 + a.sigma * a.sigma / 2) - 1, sigma: a.sigma, sigmaSim: P.sig[i] }; }), regime: P.regimeMeta || null };
    if (P.wd > 0) r.withdraw = P.wd;
    return r;
  }
  /* o: { years, monthly, indexed, real, dist: 'normal'|'t'|'block', drift: 'blend'|'prior'|'sample', fee, rebalance: 'annual'|'quarterly'|'band'|'none'|'contrib',
         tax, tradeCost, paramUnc, goal, weights, n, seed, samples, mode: 'accumulate'|'retire', withdraw, gk } */
  function mc(inp, o) { var P = mcBundle(inp, o); return decorate(Q.run(P), P, inp); }

  /* ---------- Worker: una cola con "gana la última" por canal ----------
     Cada pestaña (canal) pide una corrida; si llega otra antes de empezar, la vieja se descarta, y si ya terminó una vieja su
     resultado no se entrega. Primero una vista previa de 1 000 trayectorias (subconjunto exacto de la corrida completa) y luego
     la completa, que se omite si ya hay una petición más nueva del mismo canal. Sin Worker (o si falla), se corre aquí. */
  var WK = null, wkBroken = typeof Worker === 'undefined', wkBusy = null, wkQ = [], chGen = {}, wkSeq = 0;
  function worker() {
    if (WK || wkBroken) return WK;
    try {
      WK = new Worker('campo/quant-mc.worker.js?v=' + (window.CAMPO_V || ''));
      WK.onmessage = function (e) { var j = wkBusy; wkBusy = null; if (j && e.data && e.data.id === j.id) done(j, e.data.error ? null : e.data.r, e.data.error); pump(); };
      WK.onerror = function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); wkBroken = true; WK = null; var j = wkBusy; wkBusy = null; if (j) wkQ.unshift(j); pump(); };
    } catch (e) { wkBroken = true; WK = null; }
    return WK;
  }
  function done(j, r, err) {
    if (chGen[j.ch] !== j.gen) return; /* llegó otra petición del mismo canal: este resultado ya no le sirve a nadie */
    if (!r) { if (window.console) console.warn('El Monte Carlo del Worker falló; se corre en la página.', err); r = Q.run(j.P, j.nUse); }
    j.cb(r, !!j.nUse);
    if (j.nUse && j.nUse < j.P.n && !wkQ.some(function (x) { return x.ch === j.ch; })) wkQ.unshift({ id: ++wkSeq, ch: j.ch, gen: j.gen, P: j.P, nUse: 0, cb: j.cb });
  }
  function pump() {
    if (wkBusy || !wkQ.length) return;
    var j = wkQ.shift();
    if (chGen[j.ch] !== j.gen) { pump(); return; }
    var w = worker();
    if (!w) { wkBusy = j; setTimeout(function () { wkBusy = null; var r = null, er = null; try { r = Q.run(j.P, j.nUse); } catch (e) { er = e; } if (r) done(j, r); else if (window.console) console.error(er); pump(); }, 0); return; }
    wkBusy = j; w.postMessage({ id: j.id, P: j.P, nUse: j.nUse });
  }
  function submit(ch, P, cb, preview) {
    var gen = chGen[ch] = (chGen[ch] || 0) + 1;
    wkQ = wkQ.filter(function (x) { return x.ch !== ch; });
    /* si el Worker está corriendo una petición vieja de ESTE canal (p. ej. 10 000 trayectorias de otro plazo), se aborta:
       un Worker no se puede interrumpir a media corrida, pero sí terminar, y el siguiente arranca en ~50 ms. Antes, cambiar
       de plazo esperaba a que acabara la corrida anterior (varios segundos con el motor de regímenes). */
    if (wkBusy && wkBusy.ch === ch && WK) { try { WK.terminate(); } catch (e) { } WK = null; wkBusy = null; }
    wkQ.push({ id: ++wkSeq, ch: ch, gen: gen, P: P, nUse: preview && P.n > preview ? preview : 0, cb: cb }); pump();
    return gen;
  }
  /* mcAsync(inp, o, canal, cb(resultado, esVistaPrevia)) */
  function mcAsync(inp, o, ch, cb) { var P = mcBundle(inp, o); return submit(ch || 'mc', P, function (r, pv) { cb(decorate(r, P, inp), pv); }, o && o.preview === false ? 0 : 1000); }

  /* ============================== Metas ==============================
     g: { target (en pesos de hoy si real), years, monthly, indexed, real (sí), start (lo asignado hoy; por omisión, todo el valor), weights }
     El MISMO motor y los MISMOS supuestos por omisión que el Monte Carlo (rebalanceo anual, costo por operación, incertidumbre de
     la deriva, mismas trayectorias): con la misma meta, plazo, aporte y todo el portafolio, la probabilidad es la misma que la
     del Monte Carlo. Antes era un modelo aparte (un solo activo normal, sin rebalanceo ni costos) que daba otra cifra.
     Linealidad: en cada trayectoria V_T(c) = A + c·B, con A = la cartera sin aportes y B = (V_T(c) − A)/c de la corrida con tu
     aporte (o la de aporte unitario si es 0): exacta en 0 y en tu aporte, así el anillo coincide con el Monte Carlo en tu cifra,
     y la aportación necesaria para una probabilidad q es un cuantil, sin bisección. */
  function goalBundle(inp, g) {
    var years = clamp(Math.round(+g.years || 10), 1, 40);
    return mcBundle(inp, { n: g.n, years: years, monthly: Math.max(0, +g.monthly || 0), goal: Math.max(0, +g.target || 0), real: g.real !== false, indexed: !!g.indexed, start: g.start, weights: g.weights,
      dist: MC_DEF.dist, drift: MC_DEF.drift, rebalance: MC_DEF.rebalance, fee: MC_DEF.fee, tax: MC_DEF.tax, paramUnc: MC_DEF.paramUnc,
      Mx: 480, nx: 1000, trackA: true, trackB: !(+g.monthly > 0), dens: false, samples: 0 });
  }
  function goalFrom(r, P, inp) {
    var n = r.n, target = P.goal, c0 = P.c, cs = new Float64Array(n), p, st = stats(inp, P.W);
    for (p = 0; p < n; p++) {
      var a = r.A[p], b = c0 > 0 ? (r.T[p] - a) / c0 : r.B[p];
      cs[p] = b > 1e-12 ? (target - a) / b : (a >= target ? -Infinity : Infinity);
    }
    var csS = Float64Array.from(cs).sort(), pExact = r.stats.pGoal;
    function pAt(c) { if (c === c0 && pExact != null) return pExact; var lo = 0, hi = n; while (lo < hi) { var md = (lo + hi) >> 1; if (csS[md] <= c) lo = md + 1; else hi = md; } return lo / n; }
    function need(q) { var v = csS[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))]; return v === Infinity ? null : Math.max(0, v); }
    /* "cuándo llegas con q": el primer mes desde el que la probabilidad de ESTAR en la meta ya no baja de q (la del anillo) */
    var ab = r.above, HM = ab ? ab.length - 1 : 0;
    function when(q) { if (!target || !ab) return null; var at = null; for (var mm = HM; mm >= 1; mm--) { if (ab[mm] >= q) at = mm; else break; } return at == null ? null : at / 12; }
    var fanY = Math.floor(P.M / 12), fan = []; for (var y = 0; y <= fanY; y++) { var m = y * 12; fan.push({ p10: r.pct.p10[m], p50: r.pct.p50[m], p90: r.pct.p90[m] }); }
    return { target: target, years: P.M / 12, monthly: c0, start: P.V0, real: P.real, er: st.er, sigma: st.sigma, n: n,
      p: target ? pAt(c0) : null, pAt: pAt, need: { p50: need(.5), p80: need(.8), p90: need(.9) }, needFor: need,
      when: { p50: when(.5), p80: when(.8), p90: when(.9) }, whenFor: when, fan: fan };
  }
  function goal(inp, g) { var P = goalBundle(inp, g || {}); return goalFrom(Q.run(P), P, inp); }
  /* goalAsync(inp, g, canal, cb(meta)) — sin vista previa: el anillo espera la cifra exacta */
  function goalAsync(inp, g, ch, cb) { var P = goalBundle(inp, g || {}); return submit(ch, P, function (r) { cb(goalFrom(r, P, inp)); }, 0); }
  /* ============================== What-If ==============================
     counterfactual: el portafolio arranca con su valor real al inicio del periodo y recibe TUS aportaciones y retiros en sus fechas,
     pero invertidos en la alternativa. Convención del libro: las aportaciones entran al abrir t y los retiros salen al cerrarlo. */
  var ALTS = [
    { id: 'sp500', name: 'S&P 500 (en pesos)' }, { id: 'nasdaq', name: 'Nasdaq 100 (en pesos)' }, { id: 'ipc', name: 'S&P/BMV IPC' },
    { id: 'cetes', name: 'Cetes 28 días' }, { id: 'btc', name: 'Bitcoin (en pesos)' }, { id: 'oro', name: 'Oro (en pesos)' }, { id: 'iguales', name: 'Tus posiciones, en pesos iguales' }];
  function altSeries(id, inp) {
    var fx = T.fx.series, a = new Float64Array(TOT), i, h, RL = !!window.CAMPO_REAL;
    function rt(c, k) { return T.rate ? T.rate(c, k) : (c === 'USD' ? fx[k] : 1); }
    if (RL && id === 'sp500') { h = mk('S&P 500'); for (i = 0; i < TOT; i++) a[i] = h[i] * rt('USD', i); return a; }
    if (RL && (id === 'nasdaq' || id === 'oro' || id === 'btc')) { h = mk(id === 'nasdaq' ? 'Nasdaq 100' : id === 'oro' ? 'Oro' : 'Bitcoin'); for (i = 0; i < TOT; i++) a[i] = h[i] * rt('USD', i); return a; }
    if (RL && id === 'ipc') { h = mk('S&P/BMV IPC'); for (i = 0; i < TOT; i++) a[i] = h[i] * rt('MXN', i); return a; }
    /* Cetes: la tasa de la subasta semanal de Banxico vigente cada día, por días naturales (sin historia, la de hoy). Antes: 7.25 % fijo.
       Rinden en pesos: en otra moneda base se suma el movimiento del peso. */
    if (RL && id === 'cetes') {
      var rm = T.rates ? T.rates('MXN') : null; a[0] = 100;
      for (i = 1; i < TOT; i++) { var yr = rm ? rm.rfAt(i) : A.rf, dd = (Date.parse(T.dates[i] + 'T00:00:00Z') - Date.parse(T.dates[i - 1] + 'T00:00:00Z')) / 864e5; a[i] = a[i - 1] * Math.pow(1 + yr, dd / 365); }
      for (i = 0; i < TOT; i++) a[i] *= rt('MXN', i); return a;
    }
    if (id === 'sp500') { var b = D.series.benchmark.slice(-TOT); for (i = 0; i < TOT; i++) a[i] = b[i]; }
    else if (id === 'nasdaq' || id === 'oro') { h = mk(id === 'nasdaq' ? 'Nasdaq 100' : 'Oro'); for (i = 0; i < TOT; i++) a[i] = h[i] * fx[i]; }
    else if (id === 'ipc') { h = mk('S&P/BMV IPC'); for (i = 0; i < TOT; i++) a[i] = h[i]; }
    else if (id === 'btc') { var bp = T.pricePathMxn('BTC'); for (i = 0; i < TOT; i++) a[i] = bp[i]; }
    else if (id === 'cetes') { var dr = Math.pow(1 + A.rf, 1 / 252); a[0] = 100; for (i = 1; i < TOT; i++) a[i] = a[i - 1] * dr; }
    else { /* pesos iguales rebalanceados a diario entre las posiciones de hoy */
      var X = inp.assets.map(function (x) { return T.pricePathMxn({ ticker: x.ticker, price: x.price, d1: inp.L.rows.filter(function (r) { return r.ticker === x.ticker; })[0].d1, currency: x.ccy }); });
      a[0] = 100; for (i = 1; i < TOT; i++) { var g = 0; X.forEach(function (x) { g += x[i] / x[i - 1]; }); a[i] = a[i - 1] * g / X.length; }
    }
    return a;
  }
  /* X_t = (X_{t−1} + aportaciones_t)·a_t/a_{t−1} − retiros_t */
  function counterfactual(inp, altId, days) {
    var L = inp.L, N = Math.min(LAST, days || LAST), s = LAST - N, a = altSeries(altId, inp), X = new Float64Array(N + 1), act = new Float64Array(N + 1), t;
    X[0] = L.V[s]; act[0] = L.V[s];
    /* misma regla que el TWR: la aportación entra al abrir el día y el retiro sale al cerrarlo */
    for (t = s + 1; t <= LAST; t++) { var din = L.F.dep ? L.F.dep[t] : L.F[t]; X[t - s] = Math.max(0, (X[t - s - 1] + din) * a[t] / a[t - 1] - (din - L.F[t])); act[t - s] = L.V[t]; } /* no se retira más de lo que habría: sin saldos negativos */
    var tw = C.twr(L.V, L.F, s, LAST), alt = 1; for (t = s + 1; t <= LAST; t++) alt *= a[t] / a[t - 1];
    var flows = 0; for (t = s + 1; t <= LAST; t++) flows += L.F[t];
    return { alt: altId, name: (ALTS.filter(function (x) { return x.id === altId; })[0] || {}).name || altId, start: T.dates[s], days: N,
      alternative: X, actual: act, dates: T.dates.slice(s), end: X[N], actualEnd: act[N], diff: act[N] - X[N], flows: flows,
      twrActual: tw, twrAlt: alt - 1 };
  }
  /* posiciones vendidas dentro de la ventana: cuánto valdrían hoy si no se hubieran vendido. Toda venta real cuenta (total o
     parcial); los ajustes de cantidad no. Antes se exigía .closed, que solo traían los datos de muestra: en producción, siempre vacío. */
  function closed(inp) {
    var L = inp.L, out = [];
    L.events.forEach(function (e) {
      if (e.t !== 'sell' || e.adj || !(e.idx >= 0) || !(e.qty > 0)) return;
      var hp = (L.held || (L.parts || []).reduce(function (s, x) { return s.concat(x.held || []); }, [])).filter(function (h) { return h.ticker === e.tk; })[0]; if (!hp) return;
      var fxN = T.rate ? T.rate(e.ccy || 'MXN') : (e.ccy === 'USD' ? T.fx.usdmxn : 1), now = e.qty * hp.path[LAST] * fxN;
      out.push({ ticker: e.tk, name: e.name, ccy: e.ccy, date: e.date, qty: e.qty, proceeds: e.mxn, valueToday: now, diff: now - e.mxn, path: hp.path, idx: e.idx });
    });
    return out;
  }
  /* pruebas de estrés: choques por factor; el activo responde con su beta de clase; en USD se suma el movimiento del peso.
     sh: { spx, ndx, ipc, btc, fx (USD/MXN), fibra, debt } como rendimientos simples. Se ignora lo idiosincrático. */
  var SCENARIOS = [
    { id: 'covid', name: 'Covid-19', when: '19 feb – 23 mar 2020', kind: 'Histórico', note: 'El S&P cayó 34 % en dólares, pero el dólar subió 33 % frente al peso: en pesos, la caída fue de 12 %.',
      sh: { spx: -0.339, ndx: -0.28, ipc: -0.28, fx: 0.331, btc: -0.334, fibra: -0.35, debt: 0.006, bondL: 0.14, bondI: -0.02, bondS: 0.002 } },
    { id: 'gfc', name: 'Crisis financiera', when: 'sep 2008 – mar 2009', kind: 'Histórico', note: 'El S&P cayó 47 % y el dólar subió 50 % frente al peso. Bitcoin y las FIBRAs aún no existían.',
      sh: { spx: -0.473, ndx: -0.45, ipc: -0.33, fx: 0.4985, btc: -0.70, fibra: -0.35, debt: 0.04, bondL: 0.13, bondI: 0.03, bondS: 0.01 } },
    { id: 'y2022', name: 'Inflación y alza de tasas', when: '2022', kind: 'Histórico', note: 'Tecnología y cripto cayeron fuerte; el peso se apreció 5 % y los Cetes pagaron cerca de 7.6 %.',
      sh: { spx: -0.194, ndx: -0.33, ipc: -0.09, fx: -0.05, btc: -0.64, fibra: -0.05, debt: 0.076, bondL: -0.312, bondI: -0.13, bondS: 0.015 } },
    { id: 'y2015', name: 'Devaluación china y petróleo', when: '10 ago 2015 – 11 feb 2016', kind: 'Histórico', note: 'El S&P cayó 13 % y el peso se depreció 17 % frente al dólar: en pesos, lo que tenías en EE. UU. casi no se movió.',
      sh: { spx: -0.131, ndx: -0.134, ipc: -0.065, fx: 0.174, btc: 0.436, fibra: -0.04, debt: 0.017, bondL: 0.103, bondI: 0.061, bondS: 0.008 } },
    { id: 'spx20', name: 'Corrección del S&P 500', when: 'Hipotético', kind: 'Hipotético', note: 'S&P −20 %, Nasdaq −25 %; el dólar sube 8 % por aversión al riesgo.',
      sh: { spx: -0.20, ndx: -0.25, ipc: -0.12, fx: 0.08, btc: -0.35, fibra: -0.08, debt: 0, bondL: 0.06, bondI: 0.02, bondS: 0 } },
    { id: 'mxndown', name: 'El peso se deprecia', when: 'Hipotético', kind: 'Hipotético', note: 'USD/MXN +15 %; la bolsa mexicana baja 6 %.', sh: { fx: 0.15, ipc: -0.06, fibra: -0.05 } },
    { id: 'mxnup', name: 'El peso se aprecia', when: 'Hipotético', kind: 'Hipotético', note: 'USD/MXN −10 %: lo que tienes en dólares vale menos en pesos.', sh: { fx: -0.10 } },
    { id: 'crypto', name: 'Invierno cripto', when: 'Hipotético', kind: 'Hipotético', note: 'Bitcoin −60 %, con contagio leve a tecnología.', sh: { btc: -0.60, ndx: -0.04, spx: -0.02 } },
    { id: 'banxico', name: 'Banxico sube 200 pb', when: 'Hipotético', kind: 'Hipotético', note: 'Golpe a FIBRAs y bolsa local; la deuda de corto plazo casi no se mueve.', sh: { ipc: -0.08, fibra: -0.12, fx: -0.03, debt: -0.001 } }
  ];
  /* Crisis reales (datos.js → /api/stress-replay): lo que hizo cada emisora en cada ventana histórica, en su moneda, con dividendos.
     Si cotizaba, se usa eso; si no (Bitcoin o las FIBRAs en 2008) o no hay dato, se proyecta con su clase y la fila lo dice. Los
     índices y el USD/MXN también salen de la historia real cuando llegan. Antes todo era beta × choque de índice, y a lo que no
     existía se le suponía un número sin avisar. */
  var RP = null, rpBusy = null;
  var IDX = { spx: '^GSPC', ndx: '^NDX', ipc: '^MXX', btc: 'BTC-USD' };
  function replayLoad(inp) {
    var R0 = window.CAMPO_REAL; if (!R0 || !R0.replay) return Promise.resolve(null);
    var want = { 'MXN=X': 1 }; Object.keys(IDX).forEach(function (k) { want[IDX[k]] = 1; });
    inp.assets.forEach(function (a) { if (a.ck !== 'debt') want[a.ticker] = 1; var c = a.lc || a.ccy; if (c && c !== 'MXN' && c !== 'USD') want[c + 'MXN=X'] = 1; });
    var need = Object.keys(want).filter(function (s) { return !RP || !RP.symbols[s]; });
    if (!need.length) return Promise.resolve(RP);
    if (rpBusy) return rpBusy;
    return (rpBusy = R0.replay(need).then(function (j) {
      rpBusy = null; if (!j) return RP;
      RP = RP || { windows: null, symbols: {} }; RP.windows = j.windows || RP.windows; Object.keys(j.symbols || {}).forEach(function (s) { RP.symbols[s] = j.symbols[s]; });
      return RP;
    }, function () { rpBusy = null; return RP; }));
  }
  function stress(inp, sc) {
    if (typeof sc === 'string') sc = SCENARIOS.filter(function (x) { return x.id === sc; })[0];
    var hist = RP && RP.windows && RP.windows[sc.id] ? sc.id : null;
    function real(sym) { var x = hist && RP.symbols[sym]; return x && x.r && x.r[hist] != null && isFinite(x.r[hist]) ? +x.r[hist] : null; }
    var sh = {}; Object.keys(sc.sh || {}).forEach(function (k) { sh[k] = sc.sh[k]; });
    if (hist) { Object.keys(IDX).forEach(function (k) { var v = real(IDX[k]); if (v != null) sh[k] = v; }); var vf = real('MXN=X'); if (vf != null) sh.fx = vf; }
    /* dominio: un rendimiento simple no baja de −100 % (el precio no es negativo) ni puede ser NaN/∞. Sin esto, spx = −1 daba
       ln 0 = −∞ y beta 0 × (−∞) = NaN en toda la fila, y bondL = −1.5 dejaba precios negativos (−150 %) */
    Object.keys(sh).forEach(function (k) { var v = +sh[k]; sh[k] = isFinite(v) ? Math.max(v, -1) : 0; });
    var TINY = 1e-9, l = function (x) { return Math.log(Math.max(1 + (x || 0), TINY)); }, fx = sh.fx || 0, B = T.base || 'MXN';
    /* efecto cambiario por la moneda REAL del activo (EUR, GBP… incluidas) y la base de la vista.
       Escenarios: sh.fx es el movimiento del USD/MXN y se supone un choque del peso (las demás monedas se mueven como el dólar
       frente a él): en base EUR un activo en dólares ya no recibe el +35 % del USD/MXN. Deslizador: sh.fxBase es el movimiento
       de la moneda "de fuera" (T.fx.foreign) frente a la base, tal como lo rotula (en base USD, "Peso frente al dólar +10 %" sube
       10 % lo que está en pesos). Solo la moneda rotulada se mueve: en base EUR, "Dólar frente al euro +20 %" mueve lo que está
       en dólares, NO lo que está en pesos (antes todo lo que no fuera la base recibía +20 %). La excepción es la base MXN, donde
       el deslizador es un choque del peso y, como en los escenarios, las demás monedas se mueven como el dólar. */
    var FOR = (T.fx && T.fx.foreign) || (B === 'USD' ? 'MXN' : 'USD');
    function fxOf(c) {
      c = c || B; if (c === B) return 0;
      if (sh.fxBase != null) return c === FOR || B === 'MXN' ? sh.fxBase : 0;
      var g = function (x) { if (x === 'MXN') return 1; var v = hist && x !== 'USD' ? real(x + 'MXN=X') : null; return Math.max(1 + (v != null ? v : fx), TINY); }; return g(c) / g(B) - 1;
    }
    var fSP = l(sh.spx), fTEC = sh.ndx != null ? l(sh.ndx) - l(sh.spx) : 0, fIPC = l(sh.ipc), fBTC = l(sh.btc), imp = 0, impL = 0;
    var nReal = 0, proj = [];
    var rows = inp.assets.map(function (a) {
      var b = a.fb || {}, loc, src = hist ? 'proj' : 'factor', lr = hist && a.ck !== 'debt' ? real(a.ticker) : null;
      if (lr != null) { loc = lr; src = 'real'; nReal++; }
      else if (a.ck === 'debt') { loc = sh.debt || 0; if (hist) src = 'debt'; }
      else if (a.ck === 'bond') loc = (a.term === 'long' ? sh.bondL : a.term === 'short' ? sh.bondS : sh.bondI) || 0;
      else if (a.ck === 'fibra' && sh.fibra != null) loc = sh.fibra;
      else loc = Math.exp((b.SP || 0) * fSP + (b.TEC || 0) * fTEC + (b.IPC || 0) * fIPC + (b.BTC || 0) * fBTC) - 1;
      if (!isFinite(loc)) loc = 0; loc = Math.max(loc, -1); /* tope de la pérdida: −100 % */
      /* el escenario mueve el USD/MXN; lo que eso le hace a ESTE activo depende de su moneda y de la base de la vista */
      var fxm = fxOf(a.lc || a.ccy);
      var mx = (1 + loc) * (1 + fxm) - 1; imp += a.mv * mx; impL += a.mv * loc;
      if (src === 'proj') proj.push(a.ticker);
      return { ticker: a.ticker, name: a.name, clsName: a.clsName, w: a.w, mv: a.mv, isU: a.isU, local: loc, mxn: mx, impact: a.mv * mx, src: src,
        since: src === 'proj' && RP && RP.symbols[a.ticker] ? RP.symbols[a.ticker].first : null };
    });
    return { id: sc.id, name: sc.name, when: sc.when, kind: sc.kind, note: sc.note, sh: sh, rows: rows, hist: !!hist, nReal: nReal, projected: proj,
      impact: imp, pct: inp.value ? imp / inp.value : 0, impactLocal: impL, pctLocal: inp.value ? impL / inp.value : 0, fxEffect: imp - impL };
  }

  /* ============================== Dividendos ==============================
     Recibidos = movimientos 'div' del libro (brutos, en MXN con el TC de su fecha). Proyección a 12 meses con el dividendo
     trimestral vigente, la cantidad de hoy y el TC de hoy. Retención estimada por tipo de activo (A.divWh). */
  function isoAddDays(iso, d) { var t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); }
  function dividends(pf) {
    var L = ledger(pf), asOf = T.dates[LAST], DPS = C.DPS || {}, fxNow = T.fx.usdmxn, rNow = function (r) { return T.rate ? T.rate(r.ccy || 'MXN') : (r.isU ? fxNow : 1); }, from = isoAddDays(asOf, -365), to = isoAddDays(asOf, 365);
    /* retención por tipo de activo (A.divWh, editable en Ajustes): FIBRAs, emisoras de la BMV, EE. UU. y otros países, por la moneda
       REAL de la emisora (lc: un dividendo de SAP llega en pesos, pero es alemán) */
    var lcOf = {}; L.rows.forEach(function (r) { lcOf[r.ticker] = r.lc || r.ccy; });
    function wh(tk, ccy, cls) {
      var t = A.divWh, c = lcOf[tk] || ccy || 'MXN', ck = clsKey(tk, c, cls);
      if (ck === 'fibra') return t.fibra; if (ck === 'crypto') return 0;
      /* EUR, GBP… (SAP.DE, AZN.L): otro país, aunque el catálogo los clasifique «Acción EE. UU.» por no ser mexicanos */
      if (c !== 'USD' && c !== 'MXN') return t.intl;
      if (c === 'USD' || ck === 'eq-us' || ck === 'bond') return t.us;
      return c === 'MXN' ? t.mx : t.intl;
    }
    /* e.roc: la emisora está marcada como reembolso de capital (datos.js, P.capitalReturn): no retiene ISR */
    var rec = L.events.filter(function (e) { return e.t === 'div'; }).map(function (e) { var w = e.roc ? 0 : e.mxn * wh(e.tk, e.lc || e.ccy, e.cls); return { date: e.date, ticker: e.tk, name: e.name, cls: e.cls, qty: e.qty, dps: e.px, lpx: e.lpx, ccy: e.ccy, lc: lcOf[e.tk] || e.lc || e.ccy, fx: e.fx, gross: e.mxn, withholding: w, net: e.mxn - w, roc: !!e.roc }; });
    var last = {}; rec.forEach(function (r) { if (!last[r.ticker] || r.date > last[r.ticker]) last[r.ticker] = r.date; });
    var proj = [], per = {};
    /* producción: sin tabla de dividendos fija. Se repite, un año después, cada pago que recibiste en los últimos 12 meses
       (mismo mes, mismo dividendo por acción) con la cantidad y el TC de hoy. Si no cobraste nada de una emisora, no se proyecta. */
    /* en "Todos" la misma emisora en K portafolios trae K cobros del mismo día (uno por portafolio) y el renglón ya suma las
       cantidades: se proyecta UNA vez por (emisora, fecha, dividendo por acción) contra la cantidad consolidada (antes salía K veces) */
    var seenPay = {};
    if (window.CAMPO_REAL) L.rows.forEach(function (r) {
      if (!(r.qty > 0)) return;
      rec.forEach(function (x) {
        if (x.ticker !== r.ticker || x.date <= from || !(x.dps > 0)) return;
        var pk = x.ticker + '|' + x.date + '|' + (+x.dps).toFixed(4); if (seenPay[pk]) return; seenPay[pk] = 1;
        var d = isoAddDays(x.date, 365); if (d <= asOf || d > to) return;
        /* en la moneda local del pago (lpx · TC de hoy de lc): con dps (ya convertido) × TC de r.ccy se convertía dos veces */
        var amt = x.lpx > 0 && T.rate ? r.qty * x.lpx * T.rate(x.lc || r.ccy) : r.qty * x.dps * rNow(r), w = x.roc ? 0 : wh(r.ticker, r.ccy);
        proj.push({ date: d, ticker: r.ticker, name: r.name, qty: r.qty, dps: x.dps, ccy: r.ccy, gross: amt, withholding: amt * w, net: amt * (1 - w), estimated: true, roc: x.roc });
      });
    });
    else L.rows.forEach(function (r) {
      if (!DPS[r.ticker] || !(r.qty > 0)) return;
      var d = last[r.ticker] || asOf, amt = r.qty * DPS[r.ticker] * (r.isU ? fxNow : 1);
      for (var q = 0; q < 6; q++) { d = isoAddDays(d, 91); if (d <= asOf) continue; if (d > to) break; proj.push({ date: d, ticker: r.ticker, name: r.name, qty: r.qty, dps: DPS[r.ticker], ccy: r.ccy, gross: amt, withholding: amt * wh(r.ticker, r.ccy), net: amt * (1 - wh(r.ticker, r.ccy)), estimated: true }); }
    });
    proj.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    L.rows.forEach(function (r) { per[r.ticker] = { ticker: r.ticker, name: r.name, cls: r.cls, mv: r.mv, cost: r.cost, ttm: 0, projected: 0, payments: 0 }; });
    var ttm = 0, ttmNet = 0, pj = 0, pjNet = 0, bm = {};
    rec.forEach(function (r) { var k = r.date.slice(0, 7); if (r.date > from) { ttm += r.gross; ttmNet += r.net; if (per[r.ticker]) per[r.ticker].ttm += r.gross; } bm[k] = bm[k] || { month: k, received: 0, projected: 0 }; bm[k].received += r.gross; });
    proj.forEach(function (r) { var k = r.date.slice(0, 7); pj += r.gross; pjNet += r.net; if (per[r.ticker]) { per[r.ticker].projected += r.gross; per[r.ticker].payments++; } bm[k] = bm[k] || { month: k, received: 0, projected: 0 }; bm[k].projected += r.gross; });
    var perA = Object.keys(per).map(function (k) { var x = per[k]; x.yield = x.mv ? x.projected / x.mv : 0; x.yoc = x.cost ? x.projected / x.cost : 0; return x; }).filter(function (x) { return x.ttm || x.projected; }).sort(function (a, b) { return b.projected - a.projected; });
    var mvAll = 0, costAll = 0; L.rows.forEach(function (r) { mvAll += r.mv; costAll += r.cost; });
    return { asOf: asOf, received: rec, projected: proj, perAsset: perA, byMonth: Object.keys(bm).sort().map(function (k) { return bm[k]; }),
      totals: { ttm: ttm, ttmNet: ttmNet, projected: pj, projectedNet: pjNet, allTime: sum(rec.map(function (r) { return r.gross; })), yield: L.value > 0 ? pj / L.value : 0, yoc: costAll ? pj / costAll : 0, payers: perA.length } };
  }

  function irr(V0, flows, VT, M) { return Q.irr(V0, flows, VT, M); }
  window.CampoModel = { A: A, CLS: CLS, ledger: ledger, inputs: inputs, stats: stats, targets: targets, rebalance: rebalance, mc: mc, goal: goal,
    mcAsync: mcAsync, goalAsync: goalAsync, mcBundle: mcBundle, tier: tier, MC_DEF: MC_DEF, hrp: hrpW, quantLoad: quantLoad, regimeInfo: regimeInfo, regimeReady: regimeReady, quantVersion: quantVersion, tactical: tactical, contagion: contagion, blViews: blViews, viewUniverse: viewUniverse,
    alternatives: ALTS, counterfactual: counterfactual, closed: closed, scenarios: SCENARIOS, stress: stress, replayLoad: replayLoad, dividends: dividends, irr: irr,
    WH_DEF: WH_DEF, WH_KEY: WH_K };
})();
