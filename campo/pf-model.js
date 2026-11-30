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
  var D = window.PORTIFY_DEMO, T = window.CampoTracker, R = window.CampoPfResumen;
  if (!D || !T || !R || !R.calc) return;
  var C = R.calc, TOT = 252, LAST = TOT - 1, NR = LAST;

  function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; var t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function hashStr(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function normal(rnd) { var s = null; return function () { if (s !== null) { var t = s; s = null; return t; } var u = 1 - rnd(), v = rnd(), r = Math.sqrt(-2 * Math.log(u)); s = r * Math.sin(2 * Math.PI * v); return r * Math.cos(2 * Math.PI * v); }; }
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
  function clsKey(t, ccy) {
    if (bondTerm(t)) return 'bond';
    var c = C.clsOf ? C.clsOf(t) : '';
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
  if (T.on) T.on('change', function (ev) { inCache = {}; shockCache = null; if (ev && ev.type === 'base') { FAC = null; syncBase(); } });
  /* una tasa o inflación que llegó después del arranque (datos.js) */
  if (window.addEventListener) window.addEventListener('campo:rates', function () { syncBase(); inCache = {}; shockCache = null; });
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
    var cov = [], corr = []; for (i = 0; i < k; i++) { cov.push(new Float64Array(k)); corr.push(new Float64Array(k)); }
    for (i = 0; i < k; i++) for (j = 0; j < k; j++) { var rr = i === j ? 1 : live[i] && live[j] ? (1 - delta) * S[i][j] / (sd[i] * sd[j]) + delta * rbar : 0; corr[i][j] = rr; cov[i][j] = rr * sd[i] * sd[j]; }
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
      assets: assets, cov: cov, corr: corr, chol: chol(cov), X: Xd, rbar: rbar, shrink: delta, A: A };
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
  function targets(inp) {
    var k = inp.k, eq = new Float64Array(k).fill(1 / k);
    return [
      { id: 'actual', name: 'Pesos actuales', note: 'Lo que tienes hoy.', w: Float64Array.from(weightsOf(inp)) },
      { id: 'iguales', name: 'Pesos iguales', note: 'Lo mismo en cada posición.', w: eq },
      { id: 'minvar', name: 'Mínima volatilidad', note: 'La mezcla que menos se mueve con tus mismas posiciones. Tope de ' + Math.round(capOf(k) * 100) + ' % por posición.', w: minVar(inp) },
      { id: 'paridad', name: 'Paridad de riesgo', note: 'Cada posición aporta el mismo riesgo. Tope de ' + Math.round(capOf(k) * 100) + ' % por posición.', w: riskParity(inp) },
      { id: 'sharpe', name: 'Máx. rendimiento por riesgo', note: 'Máximo Sharpe con la deriva encogida al prior (no con el último año). Tope de ' + Math.round(capOf(k) * 100) + ' %.', w: maxSharpe(inp) }
    ].map(function (t) { t.stats = stats(inp, t.w); return t; });
  }

  /* ============================== plan de rebalanceo ==============================
     o.mode: 'full' (compra y vende) | 'contrib' (solo compra con el efectivo y la aportación: no genera impuestos)
     o.extra: aportación adicional en MXN · o.useCash: usar el efectivo disponible (sí) · o.minTrade: operación mínima (MXN 500) */
  function lotStep(a) { return a.ck === 'crypto' ? 1e-4 : 1; }
  function taxRate(a) { return a.ck === 'crypto' ? A.isrCrypto : a.ck === 'debt' ? 0 : A.isr; }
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
      if (t.amount < 0) { sells -= t.amount; var f = -t.amount / a.mv; t.gain = -t.amount - f * a.basis; if (a.ck === 'crypto') gCr += t.gain; else if (a.ck !== 'debt') gSec += t.gain; }
      t.valueAfter = a.mv + t.amount;
    });
    var taxSec = Math.max(0, gSec) * A.isr, taxCr = Math.max(0, gCr) * A.isrCrypto;
    trades.forEach(function (t) { if (t.gain > 0) t.tax = t.gain * (t.ck === 'crypto' ? A.isrCrypto : t.ck === 'debt' ? 0 : A.isr); });
    var Va = 0; trades.forEach(function (t) { Va += t.valueAfter; }); var wA = trades.map(function (t) { t.wAfter = Va ? t.valueAfter / Va : 0; return t.wAfter; });
    function dist(x) { var s = 0; for (var i = 0; i < k; i++) s += Math.abs(x[i] - w[i]); return s / 2; }
    return { mode: mode, trades: trades, target: w,
      totals: { buys: buys, sells: sells, commission: commT, gainSec: gSec, gainCrypto: gCr, taxSec: taxSec, taxCrypto: taxCr, tax: taxSec + taxCr,
        cashBefore: cash0, cashAfter: cashLeft(), turnover: V ? (buys + sells) / 2 / V : 0, ops: trades.filter(function (t) { return t.amount; }).length },
      before: stats(inp, weightsOf(inp)), after: stats(inp, wA), distBefore: dist(weightsOf(inp)), distAfter: dist(wA) };
  }

  /* ============================== Monte Carlo ==============================
     Mensual, por activo, con correlaciones (Cholesky). Choques cacheados por (portafolio, horizonte, distribución, semilla):
     mover la aportación, la comisión o el rebalanceo reutiliza los MISMOS números aleatorios → el cono cambia suave, sin parpadeo. */
  var shockCache = null;
  function shocks(inp, M, n, dist, seed) {
    var key = inp.uid + '|' + inp.k + '|' + M + '|' + n + '|' + dist + '|' + seed;
    if (shockCache && shockCache.key === key) return shockCache;
    var k = inp.k, L = inp.chol, rnd = mulberry32(seed), g = normal(rnd), Z = new Float32Array(n * M * k), PU = new Float32Array(n * k), z = new Float64Array(k), s12 = 1 / Math.sqrt(12), p, m, i, j, s, sc2 = 0, nsc = 0;
    for (p = 0; p < n; p++) {
      for (i = 0; i < k; i++) z[i] = g();
      for (i = 0; i < k; i++) { s = 0; for (j = 0; j <= i; j++) s += L[i][j] * z[j]; PU[p * k + i] = s; }
      for (m = 0; m < M; m++) {
        var o = (p * M + m) * k;
        if (dist === 'block') { /* bloque de 21 días hábiles consecutivos de la muestra (circular), sin su media */
          var b0 = Math.floor(rnd() * NR); for (i = 0; i < k; i++) { s = 0; var x = inp.X[i]; for (var d = 0; d < 21; d++) s += x[(b0 + d) % NR]; Z[o + i] = s; }
        } else {
          var sc = 1; if (dist === 't') { var c2 = 0; for (var q = 0; q < A.nu; q++) { var h = g(); c2 += h * h; } sc = Math.min(A.tCap, Math.sqrt((A.nu - 2) / c2)); sc2 += sc * sc; nsc++; }
          for (i = 0; i < k; i++) z[i] = g();
          for (i = 0; i < k; i++) { s = 0; for (j = 0; j <= i; j++) s += L[i][j] * z[j]; Z[o + i] = s * s12 * sc; }
        }
      }
    }
    /* t truncada: se devuelve la varianza a la del modelo; y con t o bloques, la MEDIA: E[e^Z] se ajusta a la de la normal con la misma
       varianza (e^{σ²/2}), para que el rendimiento aritmético esperado siga siendo el supuesto y las colas pesadas no inventen rendimiento. */
    if (dist === 't' && nsc) { var fz = 1 / Math.sqrt(sc2 / nsc); for (var zz = 0; zz < Z.length; zz++) Z[zz] *= fz; }
    if (dist !== 'normal') for (i = 0; i < k; i++) {
      var em = 0, cnt = n * M, r0; for (r0 = 0; r0 < cnt; r0++) em += Math.exp(Z[r0 * k + i]); em /= cnt;
      var adj = inp.cov[i][i] / 24 - Math.log(em); for (r0 = 0; r0 < cnt; r0++) Z[r0 * k + i] += adj;
    }
    return (shockCache = { key: key, Z: Z, PU: PU });
  }
  function irr(V0, flows, VT, M) { /* tasa anual tal que V0·(1+r)^M + Σ c_m·(1+r)^(M−m) = VT, mensual; flows[m] = aportación al cierre del mes m */
    var put = V0 > 0 ? V0 : 0; for (var q = 1; q <= M; q++) put += Math.max(0, flows[q] || 0);
    if (!(put > 0) || !(VT >= 0)) return null; /* sin dinero no hay tasa: irr(0, [0], 0) daba −99.98 % */
    function fv(r) { var g = 1 + r, v = V0; for (var m = 1; m <= M; m++) v = v * g + (flows[m] || 0); return v; }
    var lo = -0.5, hi = 0.5; if (fv(lo) > VT || fv(hi) < VT) return null;
    for (var it = 0; it < 80; it++) { var mid = (lo + hi) / 2; if (fv(mid) < VT) lo = mid; else hi = mid; }
    return Math.pow(1 + (lo + hi) / 2, 12) - 1;
  }
  /* o: { years, monthly, indexed, real, dist: 'normal'|'t'|'block', drift: 'blend'|'prior'|'sample', fee, rebalance: 'annual'|'quarterly'|'band'|'none',
         tax, tradeCost, paramUnc, goal, weights, n, seed, samples } */
  function mc(inp, o) {
    o = o || {};
    var years = clamp(Math.round(o.years || 10), 1, 40), M = years * 12, k = inp.k, i, m, p;
    var n = o.n || (M * k > 3000 ? 600 : 1000), dist = o.dist === 't' || o.dist === 'block' ? o.dist : 'normal', seed = o.seed || ((hashStr(inp.id + '·mc') ^ 0x5eed) >>> 0);
    var drift = o.drift || 'blend', ws = drift === 'prior' ? 0 : drift === 'sample' ? 1 : inp.Y / (inp.Y + A.kappa);
    var mu = inp.assets.map(function (a) { return (ws * a.muS + (1 - ws) * a.muP) / 12; });
    var W = o.weights ? Array.prototype.slice.call(o.weights) : weightsOf(inp), sW = sum(W); W = W.map(function (x) { return x / sW; });
    var monthly = Math.max(0, +o.monthly || 0), infl = o.infl == null ? A.infl : +o.infl, real = !!o.real, feeM = Math.pow(1 - (o.fee || 0), 1 / 12);
    var reb = o.rebalance || 'annual', tc = o.tradeCost == null ? A.commission * (1 + A.iva) : +o.tradeCost, taxOn = !!o.tax;
    /* incertidumbre de la deriva por trayectoria: σ_i/√(Y+30) al año, con tope A.puCap, y cada extracción cortada en ±2σ */
    var puY = o.paramUnc === false ? 0 : 1 / Math.sqrt(inp.Y + A.kUnc), puS = inp.assets.map(function (a) { return a.sigma > 1e-9 ? Math.min(a.sigma * puY, A.puCap) / 12 : 0; });
    /* Invariantes del ciclo (cada uno era un error):
       - arranca con la suma de val = V0 en los pesos W (con pesos objetivo, no con los de hoy hasta el primer rebalanceo; con
         efectivo negativo, sin el salto del mes 1 que daba sumar las posiciones y partir de un V0 menor);
       - el costo de operar se cobra también al invertir la aportación fuera de un rebalanceo, y el costo fiscal (bas) incluye la comisión;
       - ISR anual con compensación de pérdidas del mismo año y pérdidas pendientes hasta 10 años, por régimen (bolsa 10 %, cripto);
       - con cifras reales, la caída máxima también es real. */
    var S = shocks(inp, M, n, dist, seed), Z = S.Z, PU = S.PU, V0 = Math.max(0, inp.value);
    var tcl = inp.assets.map(function (a) { return a.ck === 'crypto' ? 1 : a.ck === 'debt' ? -1 : 0; }), RATE = [A.isr, A.isrCrypto];
    var cAt = new Float64Array(M + 1), defl = new Float64Array(M + 1);
    for (m = 0; m <= M; m++) { cAt[m] = m ? monthly * (o.indexed ? Math.pow(1 + infl, m / 12) : 1) : 0; defl[m] = real ? Math.pow(1 + infl, -m / 12) : 1; }
    var vals = new Float32Array(n * (M + 1)), val = new Float64Array(k), bas = new Float64Array(k), mdd = new Float32Array(n), expm = new Float64Array(k);
    var mvAll = 0, basAll = 0; inp.assets.forEach(function (a) { mvAll += a.mv; basAll += a.basis; });
    var cash0 = V0 - mvAll, val0 = new Float64Array(k), bas0 = new Float64Array(k);
    for (i = 0; i < k; i++) {
      val0[i] = V0 * W[i];
      bas0[i] = o.weights ? (basAll + cash0) * W[i] : inp.assets[i].basis + cash0 * W[i]; /* lo que ya tienes conserva su costo; el efectivo entra a su valor */
    }
    var ytd = [0, 0], pool = [[], []];
    function settle(yr) { /* ISR del año: ganancias menos pérdidas del año; si queda ganancia se descuentan pérdidas pendientes (las más viejas primero, hasta 10 años) */
      var tax = 0;
      for (var c2 = 0; c2 < 2; c2++) {
        var g = ytd[c2], pl = pool[c2]; ytd[c2] = 0;
        for (var e = pl.length - 1; e >= 0; e--) if (yr - pl[e].y > 10) pl.splice(e, 1);
        if (g > 0) { for (var e2 = 0; e2 < pl.length && g > 0; e2++) { var u = Math.min(pl[e2].a, g); pl[e2].a -= u; g -= u; } pool[c2] = pl.filter(function (x) { return x.a > 1e-9; }); tax += g * RATE[c2]; }
        else if (g < 0) pl.push({ y: yr, a: -g });
      }
      return tax;
    }
    for (p = 0; p < n; p++) {
      for (i = 0; i < k; i++) { val[i] = val0[i]; bas[i] = bas0[i]; expm[i] = mu[i] + (puS[i] ? clamp(PU[p * k + i] / inp.assets[i].sigma, -2, 2) * puS[i] : 0); }
      ytd[0] = ytd[1] = 0; pool[0] = []; pool[1] = [];
      var tot = V0, ix = 1, pk = 1, dd = 0; vals[p * (M + 1)] = V0 * defl[0];
      for (m = 1; m <= M; m++) {
        var o2 = (p * M + m - 1) * k, pre = 0;
        for (i = 0; i < k; i++) { val[i] *= Math.exp(expm[i] + Z[o2 + i]) * feeM; pre += val[i]; }
        if (tot > 0) { ix *= pre / tot * (real ? defl[m] / defl[m - 1] : 1); if (ix > pk) pk = ix; else if (1 - ix / pk > dd) dd = 1 - ix / pk; }
        var c = cAt[m]; tot = pre + c;
        var doR = reb === 'annual' ? m % 12 === 0 : reb === 'quarterly' ? m % 3 === 0 : false;
        if (reb === 'band') for (i = 0; i < k && !doR; i++) if (tot > 0 && Math.abs((val[i] + c * W[i]) / tot - W[i]) > 0.05) doR = true;
        if (doR) {
          var turn = 0; for (i = 0; i < k; i++) turn += Math.abs(W[i] * tot - val[i]);
          var post = tot - turn * tc;
          for (i = 0; i < k; i++) {
            var nv = W[i] * post, d = nv - val[i];
            if (d < 0 && val[i] > 0) { var f = -d / val[i], gn = -d - f * bas[i]; if (taxOn && tcl[i] >= 0) ytd[tcl[i]] += gn; bas[i] *= 1 - f; }
            else if (d > 0) bas[i] += d * (1 + tc); /* lo comprado más su comisión */
            val[i] = nv;
          }
          tot = post;
        } else if (c) { tot = pre; for (i = 0; i < k; i++) { var inv = c * W[i] / (1 + tc); val[i] += inv; bas[i] += c * W[i]; tot += inv; } }
        if (taxOn && m % 12 === 0) { var tx = settle(m / 12); if (tx > 0 && tot > 0) { var kf = Math.max(0, 1 - tx / tot); for (i = 0; i < k; i++) val[i] *= kf; tot *= kf; } }
        vals[p * (M + 1) + m] = tot * defl[m];
      }
      mdd[p] = dd;
    }
    /* percentiles por mes + campo de densidad (log-valor, 56 franjas) */
    var Q = { p5: .05, p10: .10, p25: .25, p50: .50, p75: .75, p90: .90, p95: .95 }, pct = {}, keyQ = Object.keys(Q);
    keyQ.forEach(function (q) { pct[q] = new Float64Array(M + 1); });
    var srt = new Float32Array(n * (M + 1)), col = new Float32Array(n), lo = Infinity, hi = -Infinity;
    for (m = 0; m <= M; m++) {
      for (p = 0; p < n; p++) col[p] = vals[p * (M + 1) + m];
      col.sort(); srt.set(col, m * n);
      keyQ.forEach(function (q) { pct[q][m] = col[Math.min(n - 1, Math.floor(Q[q] * (n - 1) + 0.5))]; });
      var a1 = col[Math.floor(n * .01)], a99 = col[Math.ceil(n * .99) - 1]; if (a1 > 0 && Math.log(a1) < lo) lo = Math.log(a1); if (Math.log(Math.max(a99, 1)) > hi) hi = Math.log(Math.max(a99, 1));
    }
    var B = 56, dens = new Float32Array((M + 1) * B), span = hi - lo || 1;
    for (m = 0; m <= M; m++) for (p = 0; p < n; p++) { var v = srt[m * n + p]; if (v <= 0) continue; var bi = Math.floor((Math.log(v) - lo) / span * B); if (bi >= 0 && bi < B) dens[m * B + bi] += 1 / n; }
    var inv = new Float64Array(M + 1); inv[0] = V0; for (m = 1; m <= M; m++) inv[m] = inv[m - 1] + cAt[m] * defl[m];
    var term = srt.subarray(M * n, (M + 1) * n), goal = o.goal ? +o.goal : 0;
    function frac(fn) { var c = 0; for (var q = 0; q < n; q++) if (fn(term[q])) c++; return c / n; }
    var sortedMdd = Float32Array.from(mdd).sort(), nomK = real ? Math.pow(1 + infl, years) : 1, flowsN = Array.prototype.slice.call(cAt);
    function cagr(v) { var r = irr(V0, flowsN, v * nomK, M); return r == null ? null : { nominal: r, real: (1 + r) / (1 + infl) - 1 }; }
    var fails = []; if (goal) for (var q = 0; q < n; q++) if (term[q] < goal) fails.push(goal - term[q]);
    var ord = []; for (p = 0; p < n; p++) ord.push(p); ord.sort(function (a, b) { return vals[a * (M + 1) + M] - vals[b * (M + 1) + M]; });
    var ns = o.samples == null ? 18 : o.samples, samples = [];
    for (var sI = 0; sI < ns; sI++) { var pi = ord[Math.round((0.04 + 0.92 * sI / Math.max(1, ns - 1)) * (n - 1))]; samples.push(vals.subarray(pi * (M + 1), (pi + 1) * (M + 1))); }
    var meanT = 0; for (p = 0; p < n; p++) meanT += term[p]; meanT /= n;
    var wst = stats(inp, W);
    return { years: years, months: M, n: n, V0: V0, real: real, invested: inv, pct: pct, samples: samples,
      dens: { bins: B, lo: lo, hi: hi, data: dens },
      terminal: term,
      stats: { median: pct.p50[M], mean: meanT, p5: pct.p5[M], p10: pct.p10[M], p90: pct.p90[M], p95: pct.p95[M],
        pGoal: goal ? frac(function (v) { return v >= goal; }) : null, shortfall: fails.length ? fails.sort(function (a, b) { return a - b; })[fails.length >> 1] : 0,
        pLoss: frac(function (v) { return v < inv[M]; }), cagr: { p10: cagr(pct.p10[M]), p50: cagr(pct.p50[M]), p90: cagr(pct.p90[M]) },
        mddMedian: sortedMdd[n >> 1], mddP90: sortedMdd[Math.floor(n * 0.9)] },
      assumptions: { drift: drift, driftWeightSample: ws, dist: dist, fee: o.fee || 0, rebalance: reb, tradeCost: tc, tax: taxOn, infl: infl, rf: A.rf, paramUnc: o.paramUnc !== false,
        er: wst.er, sigma: wst.sigma, mu: wst.mu, weights: W,
        assets: inp.assets.map(function (a, i) { return { ticker: a.ticker, clsName: a.clsName, w: W[i], prior: a.prior, sample: Math.exp(a.muS + a.sigma * a.sigma / 2) - 1, used: Math.exp(mu[i] * 12 + a.sigma * a.sigma / 2) - 1, sigma: a.sigma }; }) } };
  }

  /* ============================== Metas ==============================
     g: { target (MXN; en pesos de hoy si real), years, monthly, indexed, real (sí), start (lo asignado hoy; por omisión, todo el valor), weights }
     Rendimiento del portafolio a nivel agregado (rebalanceo continuo), mensual, con incertidumbre de deriva por trayectoria.
     En cada trayectoria V_T = A + c·B (A = lo que hoy vale creciendo; B = Σ factores de cada aportación) → c* = (meta − A)/B.
     P(éxito con c) = fracción de c* ≤ c; la aportación para una probabilidad q es el cuantil q de c*. Exacto, sin bisección. */
  function goal(inp, g) {
    g = g || {};
    var years = clamp(+g.years || 10, 0.5, 50), M = Math.round(years * 12), target = Math.max(0, +g.target || 0), monthly = Math.max(0, +g.monthly || 0);
    var real = g.real !== false, infl = A.infl, n = g.n || 4000, V0 = g.start != null ? Math.max(0, +g.start) : inp.value, W = g.weights || weightsOf(inp), st = stats(inp, W);
    var mu = st.mu / 12, sg = st.sigma / Math.sqrt(12), du = Math.min(st.sigma / Math.sqrt(inp.Y + A.kUnc), A.puCap) / 12; /* con el tope del Monte Carlo */
    var rnd = mulberry32(hashStr(inp.id + '·meta')), gz = normal(rnd), HM = Math.max(M, 480);
    /* above[m]: trayectorias que ese mes están en la meta o arriba. "Cuándo llegas con q %" = el primer mes desde el que la
       probabilidad de ESTAR en la meta ya no baja de q (la misma probabilidad que la del anillo). Antes era el primer cruce de cada
       trayectoria: una cartera volátil "llegaba en 2 años con 80 %" y, en la misma tarjeta, tenía 29 % de estar ahí al final. */
    var cs = new Float64Array(n), above = new Float64Array(HM + 1), fanY = Math.floor(years), fan = [], y, p, m, fI = new Float64Array(HM + 1), dF = new Float64Array(HM + 1);
    for (m = 0; m <= HM; m++) { fI[m] = g.indexed ? Math.pow(1 + infl, m / 12) : 1; dF[m] = real ? Math.pow(1 + infl, -m / 12) : 1; }
    for (y = 0; y <= fanY; y++) fan.push(new Float64Array(n));
    var gN = real ? target / dF[M] : target;
    /* hasta el plazo, todas las trayectorias; después del plazo (solo sirve para "cuándo") basta una submuestra de NW: así el
       costo no crece con 40 años × 4 000 trayectorias. above[m] se lee contra su propio denominador (nAt). */
    var NW = Math.min(n, 1000), nAt = function (mm) { return mm <= M ? n : NW; };
    for (p = 0; p < n; p++) {
      var a = V0, b = 0, d = clamp(gz(), -2, 2) * du, lim = target && p < NW ? HM : M; fan[0][p] = a;
      for (m = 1; m <= lim; m++) {
        var gr = Math.exp(mu + d + sg * gz()); a *= gr; b = b * gr + fI[m];
        var v = (a + monthly * b) * dF[m];
        if (target && v >= target && (m <= M || p < NW)) above[m]++;
        if (m === M) cs[p] = b > 0 ? (gN - a) / b : (a >= gN ? -Infinity : Infinity);
        if (m % 12 === 0 && m / 12 <= fanY) fan[m / 12][p] = v;
      }
    }
    var csS = Float64Array.from(cs).sort();
    function pAt(c) { var lo = 0, hi = n; while (lo < hi) { var md = (lo + hi) >> 1; if (csS[md] <= c) lo = md + 1; else hi = md; } return lo / n; }
    function need(q) { var v = csS[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))]; return v === Infinity ? null : Math.max(0, v); }
    function when(q) { if (!target) return null; var at = null; for (var mm = HM; mm >= 1; mm--) { if (above[mm] / nAt(mm) >= q) at = mm; else break; } return at == null ? null : at / 12; }
    var fq = fan.map(function (col) { var s = Float64Array.from(col).sort(); return { p10: s[Math.floor(n * .1)], p50: s[n >> 1], p90: s[Math.floor(n * .9)] }; });
    return { target: target, years: years, monthly: monthly, start: V0, real: real, er: st.er, sigma: st.sigma,
      p: target ? pAt(monthly) : null, pAt: pAt, need: { p50: need(.5), p80: need(.8), p90: need(.9) }, needFor: need,
      when: { p50: when(.5), p80: when(.8), p90: when(.9) }, whenFor: when, fan: fq };
  }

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
    var l = function (x) { return Math.log(1 + (x || 0)); }, fx = sh.fx || 0, B = T.base || 'MXN';
    /* efecto cambiario por la moneda REAL del activo (EUR, GBP… incluidas) y la base de la vista.
       Escenarios: sh.fx es el movimiento del USD/MXN y se supone un choque del peso (las demás monedas se mueven como el dólar
       frente a él): en base EUR un activo en dólares ya no recibe el +35 % del USD/MXN. Deslizador: sh.fxBase es el movimiento
       de la moneda "de fuera" frente a la base, tal como lo rotula (en base USD, "Peso frente al dólar +10 %" sube 10 % lo que está en pesos). */
    function fxOf(c) {
      c = c || B; if (c === B) return 0; if (sh.fxBase != null) return sh.fxBase;
      var g = function (x) { if (x === 'MXN') return 1; var v = hist && x !== 'USD' ? real(x + 'MXN=X') : null; return 1 + (v != null ? v : fx); }; return g(c) / g(B) - 1;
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
    function wh(tk, ccy) {
      var t = A.divWh, c = lcOf[tk] || ccy || 'MXN', ck = clsKey(tk, c);
      if (ck === 'fibra') return t.fibra; if (ck === 'crypto') return 0;
      if (c === 'USD' || ck === 'eq-us' || ck === 'bond') return t.us;
      return c === 'MXN' ? t.mx : t.intl;
    }
    /* e.roc: la emisora está marcada como reembolso de capital (datos.js, P.capitalReturn): no retiene ISR */
    var rec = L.events.filter(function (e) { return e.t === 'div'; }).map(function (e) { var w = e.roc ? 0 : e.mxn * wh(e.tk, e.ccy); return { date: e.date, ticker: e.tk, name: e.name, qty: e.qty, dps: e.px, ccy: e.ccy, fx: e.fx, gross: e.mxn, withholding: w, net: e.mxn - w, roc: !!e.roc }; });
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
        var pk = x.ticker + '|' + x.date + '|' + x.dps; if (seenPay[pk]) return; seenPay[pk] = 1;
        var d = isoAddDays(x.date, 365); if (d <= asOf || d > to) return;
        var amt = r.qty * x.dps * rNow(r), w = x.roc ? 0 : wh(r.ticker, r.ccy);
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
      totals: { ttm: ttm, ttmNet: ttmNet, projected: pj, projectedNet: pjNet, allTime: sum(rec.map(function (r) { return r.gross; })), yield: L.value ? pj / L.value : 0, yoc: costAll ? pj / costAll : 0, payers: perA.length } };
  }

  window.CampoModel = { A: A, CLS: CLS, ledger: ledger, inputs: inputs, stats: stats, targets: targets, rebalance: rebalance, mc: mc, goal: goal,
    alternatives: ALTS, counterfactual: counterfactual, closed: closed, scenarios: SCENARIOS, stress: stress, replayLoad: replayLoad, dividends: dividends, irr: irr,
    WH_DEF: WH_DEF, WH_KEY: WH_K };
})();
