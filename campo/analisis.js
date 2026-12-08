/* Campo · Análisis financiero (Ola 2) — window.CampoAnalisis. Sin interfaz propia: cálculos y bloques de HTML que usan el Inicio,
   Desempeño e Informes.
   7) Poder adquisitivo real: lo aportado se actualiza por inflación con el índice de precios de la moneda de la vista (UDIS de
      Banxico en pesos, IPC de EE. UU. en dólares; CampoTracker.rates). Valor de hoy = Aportado + Lo que pide la inflación + Crecimiento real.
   8) Costo de oportunidad del efectivo: lo que habría pagado la tasa libre de riesgo de la moneda de cada portafolio (Cetes 28 o
      T-Bill, la vigente cada día) sobre el efectivo que estuvo sin invertir; y, por posición, si de verdad le ganó a esa tasa. */
(function () {
  'use strict';
  var T = window.CampoTracker, R = window.CampoPfResumen, D = window.PORTIFY_DEMO;
  if (!T || !R || !R.calc || !T.rates) return;
  var C = R.calc, LAST = T.dates.length - 1, doc = document;
  function ms(d) { return Date.parse(d + 'T00:00:00Z'); }
  function days(t) { return Math.max(0, (ms(T.dates[t]) - ms(T.dates[t - 1])) / 864e5); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  /* ============================== preferencia Nominal | Real ============================== */
  var RK = 'campo.real.v1';
  function realMode() { try { return localStorage.getItem(RK) === '1'; } catch (e) { return false; } }
  function setRealMode(on) {
    try { localStorage.setItem(RK, on ? '1' : '0'); } catch (e) { }
    try { doc.dispatchEvent(new CustomEvent('campo:real', { detail: { on: !!on } })); } catch (e) { }
  }
  /* control "Nominal | Real": el mismo segmentado de la moneda (campo.css .seg) */
  function realSeg(host, label) {
    if (!host) return null;
    host.classList.add('seg', 'real-seg'); host.setAttribute('role', 'group'); host.setAttribute('aria-label', label || 'Cifras nominales o en poder adquisitivo real');
    host.innerHTML = '<button type="button" data-v="0" aria-pressed="false">Nominal</button><button type="button" data-v="1" aria-pressed="false" title="Descontando la inflación: cifras en poder adquisitivo de hoy">Real</button><i class="seg-pill" aria-hidden="true"></i>';
    host.style.setProperty('--n', 2);
    function paint() { var on = realMode(); host.querySelectorAll('button').forEach(function (b, i) { var p = (b.dataset.v === '1') === on; b.setAttribute('aria-pressed', String(p)); if (p) host.style.setProperty('--i', i); }); }
    host.addEventListener('click', function (e) { var b = e.target.closest('button[data-v]'); if (!b) return; var on = b.dataset.v === '1'; if (on === realMode()) return; setRealMode(on); });
    doc.addEventListener('campo:real', paint); paint();
    return { paint: paint, destroy: function () { doc.removeEventListener('campo:real', paint); } };
  }

  /* ============================== 7 · poder adquisitivo ============================== */
  /* Ventana (s, e] del libro L en la moneda ccy (la de la vista). Lo aportado = valor al inicio + aportaciones − retiros; actualizado
     = cada monto × I(e) ÷ I(su fecha). Lo que pide la inflación = actualizado − aportado; crecimiento real = valor − actualizado.
     Rendimiento real = (1 + TWR) ÷ (1 + inflación del periodo) − 1, sesión por sesión es lo mismo. */
  function real(L, s, e, ccy) {
    var rt = T.rates(ccy || T.base || 'MXN');
    if (!L || !rt.piOk) return { ok: false, ccy: rt.ccy, why: 'Sin índice de precios para ' + rt.ccy + ': solo hay cifras nominales.' };
    s = Math.max(0, s || 0); e = e == null ? LAST : e;
    var V = L.V, F = L.F, Ie = rt.piAt(e), Is = rt.piAt(s), apN = V[s], apR = V[s] * Ie / Is, t;
    for (t = s + 1; t <= e; t++) if (F[t]) { apN += F[t]; apR += F[t] * Ie / rt.piAt(t); }
    var infl = Ie / Is - 1, twr = C.twr(V, F, s, e);
    return { ok: true, ccy: rt.ccy, name: rt.piName, s: s, e: e, from: T.dates[s], to: T.dates[e], value: V[e], contributed: apN, contributedReal: apR,
      erosion: apR - apN, realGain: V[e] - apR, nominalGain: V[e] - apN, inflation: infl, twr: twr, twrReal: (1 + twr) / (1 + infl) - 1 };
  }
  /* rendimiento simple deflactado entre dos sesiones (para las tablas por periodo) */
  function deflate(r, s, e, ccy) { var rt = T.rates(ccy || T.base || 'MXN'); if (!rt.piOk) return null; return (1 + r) / (rt.piAt(e) / rt.piAt(s)) - 1; }

  /* ============================== 8 · efectivo y tasa libre de riesgo ============================== */
  /* Lo que habría pagado la tasa vigente cada día (Cetes 28 en pesos, T-Bill en dólares: la de la moneda de CADA portafolio) sobre el
     efectivo del cierre anterior, por días naturales. En "Todos" se suma portafolio por portafolio. */
  function cashDrag(L, s, e) {
    if (!L || !L.cashAt) return null;
    s = Math.max(0, s || 0); e = e == null ? LAST : e;
    var parts = L.parts || [L], lost = 0, cashSum = 0, valSum = 0, n = 0, t, names = {}, yearNow = 0, cashParts = 0;
    parts.forEach(function (P) {
      var rt = T.rates(P.pfCcy || T.base || 'MXN'); names[rt.rfName] = 1;
      for (t = s + 1; t <= e; t++) { var c = Math.max(0, P.cashAt[t - 1]); if (c > 0) lost += c * (Math.pow(1 + rt.rfAt(t), days(t) / 365) - 1); }
      /* la proyección usa la tasa de la MISMA moneda que el historial: el efectivo de un portafolio en dólares rinde T-Bill aunque
         se vea en pesos (antes, con la tasa de la base de la vista, un portafolio en USD visto en MXN salía ~1.5-1.8× más caro) */
      var cn = Math.max(0, P.cashAt[e]); cashParts += cn; yearNow += cn * rt.rf;
    });
    for (t = s + 1; t <= e; t++) { cashSum += Math.max(0, L.cashAt[t - 1]); valSum += Math.max(0, L.V[t - 1]); n++; }
    var rtB = T.rates(T.base || 'MXN');
    return { s: s, e: e, from: T.dates[s], to: T.dates[e], lost: lost, idleAvg: n ? cashSum / n : 0, share: valSum > 0 ? cashSum / valSum : 0, cashNow: Math.max(0, L.cashAt[e]),
      rfNow: cashParts > 0 ? yearNow / cashParts : rtB.rf, rfName: Object.keys(names).join(' · '), yearNow: cashParts > 0 ? yearNow : Math.max(0, L.cashAt[e]) * rtB.rf };
  }
  /* Cada posición que tienes hoy, desde que la tienes (dentro de la ventana): su rendimiento en la moneda de la vista contra la tasa
     libre de riesgo de esa moneda en las mismas fechas, el Sharpe (exceso anualizado ÷ volatilidad) y la t del exceso medio: con un
     año de datos casi ninguna diferencia es estadísticamente concluyente, y se dice. */
  function vsCetes(L, s, e) {
    if (!L) return [];
    s = Math.max(0, s || 0); e = e == null ? LAST : e;
    var rt = T.rates(T.base || 'MXN'), by = {};
    (L.parts || [L]).forEach(function (P) {
      (P.held || []).forEach(function (h) {
        var q = 0, first = Infinity; h.lots.forEach(function (l) { if (l.idx <= e) { q += l.q; if (l.idx < first) first = l.idx; } });
        if (!(q > 1e-9) || !h.path) return;
        var o = by[h.ticker]; if (o) { o.start = Math.min(o.start, Math.max(s, first)); return; }
        by[h.ticker] = { ticker: h.ticker, h: h, start: Math.max(s, first < 0 ? s : first) };
      });
    });
    return Object.keys(by).map(function (k) {
      var o = by[k], h = o.h, a = o.start, n = 0, sum = 0, ss = 0, rfG = 1, t;
      var px = function (t2) { return h.path[t2] * (T.rate ? T.rate(h.ccy, t2) : 1); };
      for (t = a + 1; t <= e; t++) {
        var p0 = px(t - 1), p1 = px(t); if (!(p0 > 0 && p1 > 0)) continue;
        var rf = Math.pow(1 + rt.rfAt(t), days(t) / 365) - 1, ex = p1 / p0 - 1 - rf; rfG *= 1 + rf; n++; sum += ex; ss += ex * ex;
      }
      if (n < 20) return { ticker: k, name: h.name || k, n: n, short: true };
      var mean = sum / n, sd = Math.sqrt(Math.max(0, (ss - n * mean * mean) / (n - 1))), years = (ms(T.dates[e]) - ms(T.dates[a])) / 864e5 / 365, ppy = years > 0 ? n / years : 252;
      var ret = px(e) / px(a) - 1, cet = rfG - 1;
      return { ticker: k, name: h.name || k, n: n, from: T.dates[a], ret: ret, rf: cet, excess: ret - cet, vol: sd * Math.sqrt(ppy),
        sharpe: sd > 0 ? mean * ppy / (sd * Math.sqrt(ppy)) : null, tstat: sd > 0 ? mean / sd * Math.sqrt(n) : 0 };
    }).sort(function (x, y) { return (y.excess || -9) - (x.excess || -9); });
  }

  /* ============================== bloques de HTML ============================== */
  function money(v) { var a = Math.round(Math.abs(v)); return (v < 0 && a ? '−' : '') + (D && D.fmt ? D.fmt.mxn(a, 0) : a); }
  function smoney(v) { var a = Math.round(Math.abs(v)); return (a === 0 ? '' : v < 0 ? '−' : '+') + (D && D.fmt ? D.fmt.mxn(a, 0) : a); }
  function pct(v, d) { return D && D.fmt ? D.fmt.pct(v * 100, d == null ? 1 : d) : (v * 100).toFixed(1) + ' %'; }
  function dTxt(iso) { return new Date(iso + 'T12:00:00').toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, ''); }
  /* barra apilada: aportado | lo que pide la inflación | crecimiento real (o lo que falta para empatar) */
  function realBlock(r) {
    if (!r || !r.ok) return '<p class="an-note">' + esc(r && r.why ? r.why : 'Sin datos de inflación.') + '</p>';
    var pos = Math.max(0, r.contributed) + Math.max(0, r.erosion) + Math.max(0, r.realGain), w = function (v) { return pos > 0 ? Math.max(0, v) / pos * 100 : 0; };
    var short = r.realGain < 0;
    return '<div class="an-real">' +
      '<div class="an-bar" role="img" aria-label="Aportado ' + money(r.contributed) + ', para empatar la inflación ' + money(r.erosion) + ', crecimiento real ' + smoney(r.realGain) + '">' +
      '<i class="an-b0" style="--w:' + w(r.contributed).toFixed(2) + '%"></i><i class="an-b1" style="--w:' + w(r.erosion).toFixed(2) + '%"></i><i class="an-b2' + (short ? ' neg' : '') + '" style="--w:' + w(r.realGain).toFixed(2) + '%"></i></div>' +
      '<dl class="an-dl">' +
      '<div><dt><i class="an-k0"></i>Aportado</dt><dd class="num">' + money(r.contributed) + '</dd><span>Lo que valía al ' + dTxt(r.from) + ' más aportaciones, menos retiros</span></div>' +
      '<div><dt><i class="an-k1"></i>Para empatar la inflación</dt><dd class="num">' + money(r.erosion) + '</dd><span>Lo que tenía que crecer solo para no perder poder de compra (' + pct(r.inflation) + ' de inflación)</span></div>' +
      '<div><dt><i class="an-k2"></i>Crecimiento real</dt><dd class="num ' + (short ? 'loss' : 'gain') + '">' + smoney(r.realGain) + '</dd><span>' + (short ? 'Le faltó esto para empatar la inflación' : 'Lo que ganaste de verdad, en poder de compra de hoy') + '</span></div>' +
      '<div class="an-tot"><dt>Valor de hoy</dt><dd class="num">' + money(r.value) + '</dd><span>Rendimiento real ' + pct(r.twrReal) + ' · nominal ' + pct(r.twr) + '</span></div>' +
      '</dl><p class="an-note">Índice: ' + esc(r.name) + '. Cada aportación se actualiza desde su fecha.</p></div>';
  }
  function cashBlock(d) {
    if (!d) return '';
    return '<div class="an-cash"><dl class="an-dl">' +
      '<div><dt>Efectivo promedio sin invertir</dt><dd class="num">' + money(d.idleAvg) + '</dd><span>' + pct(d.share) + ' del patrimonio, en promedio</span></div>' +
      '<div><dt>Lo que dejó de ganar</dt><dd class="num ' + (d.lost > 0.5 ? 'loss' : '') + '">' + money(d.lost) + '</dd><span>Con la tasa vigente cada día · ' + esc(d.rfName) + '</span></div>' +
      '<div><dt>Si lo inviertes hoy</dt><dd class="num">' + money(d.yearNow) + ' al año</dd><span>' + money(d.cashNow) + ' de efectivo a ' + pct(d.rfNow, 2) + '</span></div></dl></div>';
  }
  /* tabla por posición: ¿le ganó a la tasa libre de riesgo? (va a todo lo ancho) */
  function vsBlock(rows) {
    var h = '', ok = (rows || []).filter(function (x) { return !x.short; });
    if (ok.length) {
      h += '<div class="an-tw"><table class="an-tb"><caption class="an-vh">Contra la tasa libre de riesgo, desde que tienes cada posición</caption><thead><tr><th scope="col">Posición</th><th scope="col">Rendimiento</th><th scope="col">Tasa libre</th><th scope="col">Diferencia</th><th scope="col">Sharpe</th><th scope="col">Veredicto</th></tr></thead><tbody>' +
        ok.map(function (x) {
          var sig = Math.abs(x.tstat) >= 1.96, v = x.excess > 0 ? (sig ? 'Le ganó' : 'Le ganó, sin certeza estadística') : (sig ? 'Quedó abajo' : 'Quedó abajo, sin certeza estadística');
          return '<tr><th scope="row">' + esc(x.ticker) + '<span>desde ' + dTxt(x.from) + '</span></th><td class="num ' + (x.ret >= 0 ? 'gain' : 'loss') + '">' + pct(x.ret) + '</td><td class="num">' + pct(x.rf) + '</td><td class="num ' + (x.excess >= 0 ? 'gain' : 'loss') + '">' + pct(x.excess) + '</td><td class="num">' + (x.sharpe == null ? '—' : D.fmt.num(x.sharpe, 2)) + '</td><td>' + v + '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<p class="an-note">Rendimiento en la moneda de la vista, desde que tienes la posición (o desde el inicio del periodo), contra la tasa libre de riesgo en las mismas fechas. Sharpe = exceso anualizado ÷ volatilidad. "Sin certeza estadística": con este periodo, la diferencia cabe en el ruido diario (|t| &lt; 1.96).</p>';
    }
    return h || '<p class="an-note">Todavía no hay suficientes días con tus posiciones para compararlas.</p>';
  }

  /* ============================== 10 · tu mezcla de hoy, hacia atrás (3, 5 y 10 años) ==============================
     Con la historia MENSUAL real de cada posición (cierres ajustados por dividendos y splits, /api/history-monthly) y los pesos de
     hoy, rebalanceados cada mes, en la moneda de la vista (cada mes con su tipo de cambio). No es tu historial: es cómo se habría
     comportado la mezcla que tienes. Un mes cuenta si cotizaba al menos la mitad del peso; lo que aún no existía se reparte entre
     lo que sí. Tasa libre de riesgo del mes: Cetes 28 (pesos) o ^IRX (dólares). */
  var MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  function fxSym(c) { return c === 'USD' ? 'MXN=X' : c + 'MXN=X'; }
  function normCcy(c) { c = String(c || '').toUpperCase(); return c === 'GBP' || c === 'GBX' ? 'GBP' : c; } /* GBp (peniques) → libra: el rendimiento no cambia */
  function mixHistory(L) {
    var RL = window.CAMPO_REAL; if (!RL || !RL.historyMonthly || !L) return Promise.resolve(null);
    var B = T.base || 'MXN', rows = (L.rows || []).filter(function (r) { return r.mv > 0; }), tot = 0;
    rows.forEach(function (r) { tot += r.mv; }); if (!(tot > 0)) return Promise.resolve(null);
    var syms = { '^GSPC': 1, 'MXN=X': 1 }; rows.forEach(function (r) { syms[r.ticker] = 1; var c = normCcy(r.lc || r.ccy); if (c && c !== 'MXN' && c !== 'USD') syms[fxSym(c)] = 1; });
    if (B !== 'MXN' && B !== 'USD') syms[fxSym(B)] = 1;
    var rfSym = B === 'MXN' ? 'CETES28' : B === 'USD' ? '^IRX' : null; if (rfSym) syms[rfSym] = 1;
    /* la deuda (Cetes, fondos de deuda) no tiene historia mensual en Yahoo: se compone con la tasa libre de riesgo de SU moneda en vez
       de omitirla (antes 60 % VOO / 40 % Cetes se simulaba como 100 % VOO, con ~67 % más de riesgo y rendimiento) */
    var proxy = {}; rows.forEach(function (r) { if (/Deuda/.test(r.cls || '')) { var c = normCcy(r.lc || r.ccy); proxy[r.ticker] = c; if (c === 'MXN') syms.CETES28 = 1; else if (c === 'USD') syms['^IRX'] = 1; } });
    return RL.historyMonthly(Object.keys(syms)).then(function (H) {
      function map(s) { var o = {}; ((H[s] && H[s].points) || []).forEach(function (p) { o[p[0]] = +p[1]; }); return o; }
      var fx = { MXN: null, USD: map('MXN=X') };
      function mxn(c, m) { c = normCcy(c); if (c === 'MXN') return 1; if (!fx[c]) fx[c] = map(fxSym(c)); return fx[c][m]; }
      function toB(c, m) { var a = mxn(c, m), b = mxn(B, m); return a > 0 && b > 0 ? a / b : NaN; }
      var bench = map('^GSPC'), months = Object.keys(bench).sort().slice(-121), rf = rfSym ? map(rfSym) : {};
      var assets = rows.map(function (r) { var h = H[r.ticker] || {}, p = map(r.ticker), px = !Object.keys(p).length && proxy[r.ticker]; return { tk: r.ticker, w: r.mv / tot, ccy: normCcy(h.ccy || px || r.lc || r.ccy), p: p, proxy: px || null }; });
      var out = { base: B, months: [], ret: [], bench: [], rf: [], cov: [], assets: assets.map(function (a) { return { ticker: a.tk, w: a.w, first: Object.keys(a.p).sort()[0] || null, proxy: !!a.proxy }; }) };
      var cetes = map('CETES28'), irx = map('^IRX');
      /* rendimiento mensual de una posición de deuda en su moneda: la tasa del mes (Cetes 28 / ^IRX) o la de referencia de la moneda */
      function debtRet(c, m0, m1) { var t = c === 'MXN' ? cetes : c === 'USD' ? irx : null, y = t ? (t[m1] != null ? t[m1] : t[m0]) : null; return Math.pow(1 + (y != null && isFinite(y) ? y / 100 : T.rates(c).rf), 1 / 12) - 1; }
      for (var k = 1; k < months.length; k++) {
        var m0 = months[k - 1], m1 = months[k], sw = 0, sr = 0;
        assets.forEach(function (a) {
          var p0 = a.p[m0], p1 = a.p[m1], f0 = toB(a.ccy, m0), f1 = toB(a.ccy, m1);
          if (a.proxy) { if (f0 > 0 && f1 > 0) { sw += a.w; sr += a.w * ((1 + debtRet(a.ccy, m0, m1)) * f1 / f0 - 1); } return; }
          if (p0 > 0 && p1 > 0 && f0 > 0 && f1 > 0) { sw += a.w; sr += a.w * (p1 * f1 / (p0 * f0) - 1); }
        });
        var b0 = bench[m0] * toB('USD', m0), b1 = bench[m1] * toB('USD', m1), y = rf[m1] != null ? rf[m1] : rf[m0];
        out.months.push(m1); out.cov.push(sw); out.ret.push(sw >= 0.5 ? sr / sw : null); out.bench.push(b0 > 0 && b1 > 0 ? b1 / b0 - 1 : null);
        out.rf.push(Math.pow(1 + (y != null && isFinite(y) ? y / 100 : T.rates(B).rf), 1 / 12) - 1);
      }
      return out.months.length ? out : null;
    });
  }
  /* estadísticas de los últimos n meses de una serie mensual (con huecos null) */
  function histStats(Hs, key, n) {
    var a = Hs[key], N = a.length, s = Math.max(0, N - n), r = [], ex = [], g = 1, pk = 1, mdd = 0, i;
    for (i = s; i < N; i++) { if (a[i] == null) continue; r.push(a[i]); ex.push(a[i] - Hs.rf[i]); g *= 1 + a[i]; if (g > pk) pk = g; mdd = Math.min(mdd, g / pk - 1); }
    if (r.length < 12) return null;
    var m = 0; r.forEach(function (x) { m += x; }); m /= r.length; var v = 0; r.forEach(function (x) { v += (x - m) * (x - m); }); var sd = Math.sqrt(v / (r.length - 1));
    var me = 0; ex.forEach(function (x) { me += x; }); me /= ex.length;
    var roll = function (W) { var out = []; for (var j = s + W - 1; j < N; j++) { var p = 1, ok = true; for (var q = j - W + 1; q <= j; q++) { if (a[q] == null) { ok = false; break; } p *= 1 + a[q]; } out.push(ok ? (W > 12 ? Math.pow(p, 12 / W) - 1 : p - 1) : null); } return out; };
    var r12 = roll(12).filter(function (x) { return x != null; });
    return { n: r.length, ann: Math.pow(g, 12 / r.length) - 1, vol: sd * Math.sqrt(12), sharpe: sd > 0 ? me * 12 / (sd * Math.sqrt(12)) : null, mdd: mdd,
      best12: r12.length ? Math.max.apply(null, r12) : null, worst12: r12.length ? Math.min.apply(null, r12) : null, pos12: r12.length ? r12.filter(function (x) { return x > 0; }).length / r12.length : null };
  }
  function rolling(Hs, key, W, from) {
    var a = Hs[key], out = [];
    for (var j = Math.max(W - 1, from); j < a.length; j++) { var p = 1, ok = true; for (var q = j - W + 1; q <= j; q++) { if (a[q] == null) { ok = false; break; } p *= 1 + a[q]; } out.push(ok ? (W > 12 ? Math.pow(p, 12 / W) - 1 : p - 1) : null); }
    return out;
  }
  /* sección completa de Desempeño, con carga diferida (al entrar en pantalla) */
  function historySection(host, L, title) {
    if (!host) return { destroy: function () { } };
    var dead = false, Hs = null, yrs = 5, io = null;
    host.innerHTML = '<div class="panel-head"><h2>' + esc(title || 'Tu mezcla de hoy, hacia atrás') + '</h2><div class="seg an-hy" role="group" aria-label="Años de historia" style="--n:3"><button type="button" data-y="3" aria-pressed="false">3 años</button><button type="button" data-y="5" aria-pressed="true">5 años</button><button type="button" data-y="10" aria-pressed="false">10 años</button><i class="seg-pill" aria-hidden="true"></i></div></div>' +
      '<p class="an-note an-lead">Cómo se habría comportado la mezcla que tienes hoy (mismos pesos, rebalanceada cada mes) con la historia real de cada posición, en ' + esc(T.base || 'MXN') + '. No es tu historial: tus compras y ventas reales están arriba.</p><div class="an-hbody" aria-live="polite"><p class="an-note">Trayendo hasta 10 años de historia…</p></div>';
    var body = host.querySelector('.an-hbody'), seg = host.querySelector('.an-hy');
    function segPaint() { seg.querySelectorAll('button').forEach(function (b, i) { var on = +b.dataset.y === yrs; b.setAttribute('aria-pressed', String(on)); if (on) seg.style.setProperty('--i', i); }); }
    segPaint();
    seg.addEventListener('click', function (e) { var b = e.target.closest('button[data-y]'); if (!b) return; yrs = +b.dataset.y; segPaint(); paint(); });
    function chart(n) {
      var from = Math.max(0, Hs.ret.length - n), a = rolling(Hs, 'ret', 12, from), b = rolling(Hs, 'ret', 36, from), bb = rolling(Hs, 'bench', 12, from);
      var len = Hs.ret.length - Math.max(11, from), W = 640, Hh = 190, pl = 44, pr = 10, pt = 10, pb = 22;
      if (len < 2) return '';
      var all = a.concat(b, bb).filter(function (x) { return x != null; }), lo = Math.min(0, Math.min.apply(null, all)), hi = Math.max(0, Math.max.apply(null, all)); if (hi - lo < 0.02) hi = lo + 0.02;
      function X(i, off) { return pl + (i + off) / (len - 1) * (W - pl - pr); }
      function Y(v) { return pt + (hi - v) / (hi - lo) * (Hh - pt - pb); }
      function line(arr, off, cls) { var d = '', pen = false; arr.forEach(function (v, i) { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(i, off).toFixed(1) + ' ' + Y(v).toFixed(1); pen = true; }); return d ? '<path class="' + cls + '" d="' + d + '"/>' : ''; }
      var ticks = [], step = (hi - lo) > 0.6 ? 0.2 : (hi - lo) > 0.3 ? 0.1 : 0.05; for (var t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) ticks.push(t);
      var off36 = Math.max(35, from) - Math.max(11, from);
      var yrLab = ''; for (var i = Math.max(11, from); i < Hs.months.length; i++) if (Hs.months[i].slice(5) === '01') yrLab += '<text class="an-ax" x="' + X(i - Math.max(11, from), 0).toFixed(1) + '" y="' + (Hh - 6) + '" text-anchor="middle">' + Hs.months[i].slice(0, 4) + '</text>';
      return '<figure class="an-fig"><svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="Rendimiento rodante de 12 meses y anualizado de 36 meses">' +
        ticks.map(function (t2) { return '<line class="an-gl' + (Math.abs(t2) < 1e-9 ? ' z' : '') + '" x1="' + pl + '" x2="' + (W - pr) + '" y1="' + Y(t2).toFixed(1) + '" y2="' + Y(t2).toFixed(1) + '"/><text class="an-ax" x="' + (pl - 6) + '" y="' + (Y(t2) + 4).toFixed(1) + '" text-anchor="end">' + Math.round(t2 * 100) + ' %</text>'; }).join('') + yrLab +
        line(bb, 0, 'an-l3') + line(b, off36, 'an-l2') + line(a, 0, 'an-l1') + '</svg>' +
        '<figcaption><span><i class="an-l1k"></i>12 meses</span><span><i class="an-l2k"></i>36 meses, anualizado</span><span><i class="an-l3k"></i>S&amp;P 500, 12 meses</span></figcaption></figure>';
    }
    function heat(n) {
      var from = Math.max(0, Hs.ret.length - n), by = {}, cap = 0.08;
      for (var i = from; i < Hs.ret.length; i++) { var y = Hs.months[i].slice(0, 4), m = +Hs.months[i].slice(5) - 1; (by[y] = by[y] || new Array(12))[m] = Hs.ret[i]; if (Hs.ret[i] != null) cap = Math.max(cap, Math.abs(Hs.ret[i])); }
      var years = Object.keys(by).sort().reverse();
      return '<div class="an-hm"><table class="an-hmt"><caption>Rendimiento de cada mes</caption><thead><tr><th scope="col">Año</th>' + MONTHS.map(function (m) { return '<th scope="col">' + m + '</th>'; }).join('') + '<th scope="col">Año</th></tr></thead><tbody>' +
        years.map(function (y) {
          var g = 1, any = false;
          var tds = ''; for (var m = 0; m < 12; m++) { var v = by[y][m]; if (v == null) { tds += '<td class="e"></td>'; continue; } any = true; g *= 1 + v; var k = Math.min(1, Math.abs(v) / cap); tds += '<td class="num" style="--a:' + Math.round(12 + k * 58) + '%" data-s="' + (v >= 0 ? 'p' : 'n') + '">' + D.fmt.num(v * 100, 1) + '</td>'; }
          return '<tr><th scope="row">' + y + '</th>' + tds + '<td class="num an-y ' + (g >= 1 ? 'gain' : 'loss') + '">' + (any ? D.fmt.pct((g - 1) * 100, 1) : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    function paint() {
      if (dead || !Hs) return;
      var n = yrs * 12, s = histStats(Hs, 'ret', n), sb = histStats(Hs, 'bench', n), avail = Hs.ret.filter(function (x) { return x != null; }).length;
      if (!s) { body.innerHTML = '<p class="an-note">No hay suficiente historia de tus posiciones para este periodo.</p>'; return; }
      var short = avail < n, cov = Hs.assets.filter(function (a) { return a.first && a.first > Hs.months[Math.max(0, Hs.months.length - n)]; });
      var prx = Hs.assets.filter(function (a) { return a.proxy; }), mis = Hs.assets.filter(function (a) { return !a.first && !a.proxy; });
      body.innerHTML = '<dl class="an-dl an-dl3">' +
        '<div><dt>Rendimiento anualizado</dt><dd class="num ' + (s.ann >= 0 ? 'gain' : 'loss') + '">' + pct(s.ann) + '</dd><span>' + (sb ? 'S&amp;P 500 en ' + esc(Hs.base) + ': ' + pct(sb.ann) : '') + '</span></div>' +
        '<div><dt>Volatilidad</dt><dd class="num">' + pct(s.vol).replace('+', '') + '</dd><span>Sharpe ' + (s.sharpe == null ? '—' : D.fmt.num(s.sharpe, 2)) + (sb && sb.sharpe != null ? ' · S&amp;P ' + D.fmt.num(sb.sharpe, 2) : '') + '</span></div>' +
        '<div><dt>Caída máxima</dt><dd class="num loss">' + pct(s.mdd) + '</dd><span>' + (sb ? 'S&amp;P 500: ' + pct(sb.mdd) : '') + '</span></div>' +
        '<div><dt>Mejor 12 meses</dt><dd class="num gain">' + (s.best12 == null ? '—' : pct(s.best12)) + '</dd><span>Peor: ' + (s.worst12 == null ? '—' : pct(s.worst12)) + '</span></div>' +
        '<div><dt>Ventanas de 12 meses en positivo</dt><dd class="num">' + (s.pos12 == null ? '—' : D.fmt.num(s.pos12 * 100, 0) + ' %') + '</dd><span>' + s.n + ' meses con datos</span></div>' +
        '<div><dt>Sharpe de 36 meses, hoy</dt><dd class="num">' + (function () { var h = histStats(Hs, 'ret', 36); return h && h.sharpe != null ? D.fmt.num(h.sharpe, 2) : '—'; })() + '</dd><span>De 12 meses: ' + (function () { var h = histStats(Hs, 'ret', 12); return h && h.sharpe != null ? D.fmt.num(h.sharpe, 2) : '—'; })() + '</span></div></dl>' +
        chart(n) + heat(n) +
        '<p class="an-note">' + (short ? 'Solo hay ' + avail + ' meses con al menos la mitad de tu mezcla cotizando. ' : '') + (cov.length ? 'Empiezan después: ' + cov.map(function (a) { return esc(a.ticker) + ' (' + a.first.slice(0, 4) + ')'; }).join(', ') + '; mientras no cotizaban, su peso se repartió entre las demás. ' : '') +
        (prx.length ? esc(prx.map(function (a) { return a.ticker; }).join(', ')) + ' (deuda) se calculó con la tasa libre de riesgo de su moneda, sin historia de precios. ' : '') +
        (mis.length ? 'Sin historia en Yahoo, y por eso fuera de este cálculo (' + Math.round(mis.reduce(function (t, a) { return t + a.w; }, 0) * 100) + ' % del portafolio): ' + esc(mis.map(function (a) { return a.ticker; }).join(', ')) + '. ' : '') +
        'Cierres mensuales ajustados por dividendos y splits; Sharpe contra ' + (Hs.base === 'MXN' ? 'Cetes 28' : Hs.base === 'USD' ? 'el T-Bill (^IRX)' : 'la tasa de hoy') + ' de cada mes.</p>';
    }
    function load() {
      if (Hs || dead) return; io && io.disconnect();
      mixHistory(L).then(function (h) { if (dead) return; Hs = h; if (!h) { body.innerHTML = '<p class="an-note">No se pudo traer la historia multianual por ahora.</p>'; return; } paint(); }, function () { if (!dead) body.innerHTML = '<p class="an-note">No se pudo traer la historia multianual por ahora.</p>'; });
    }
    if (window.IntersectionObserver) { io = new IntersectionObserver(function (es) { if (es.some(function (e) { return e.isIntersecting; })) load(); }, { rootMargin: '200px' }); io.observe(host); } else load();
    return { destroy: function () { dead = true; if (io) io.disconnect(); }, load: load, data: function () { return Hs; } };
  }

  /* ============================== 12 · radiografía de riesgo ============================== */
  /* Jacobi cíclico para matrices simétricas: valores propios y vectores propios (columnas de vecs) */
  function jacobi(S) {
    var n = S.length, A = [], V = [], i, j, k;
    for (i = 0; i < n; i++) { A.push(Float64Array.from(S[i])); V.push(new Float64Array(n)); V[i][i] = 1; }
    for (var sw = 0; sw < 80; sw++) {
      var off = 0; for (i = 0; i < n; i++) for (j = i + 1; j < n; j++) off += A[i][j] * A[i][j]; if (off < 1e-24) break;
      for (var p = 0; p < n - 1; p++) for (var q = p + 1; q < n; q++) {
        if (Math.abs(A[p][q]) < 1e-30) continue;
        var th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (k = 0; k < n; k++) { var a1 = A[k][p], a2 = A[k][q]; A[k][p] = c * a1 - s * a2; A[k][q] = s * a1 + c * a2; }
        for (k = 0; k < n; k++) { var b1 = A[p][k], b2 = A[q][k]; A[p][k] = c * b1 - s * b2; A[q][k] = s * b1 + c * b2; }
        for (k = 0; k < n; k++) { var v1 = V[k][p], v2 = V[k][q]; V[k][p] = c * v1 - s * v2; V[k][q] = s * v1 + c * v2; }
      }
    }
    return { vals: A.map(function (r, i2) { return r[i2]; }), vecs: V };
  }
  /* Número efectivo de apuestas (Meucci, 2009): las posiciones se reescriben como apuestas sin correlación entre sí (componentes
     principales de la covarianza); p_k = parte de la varianza que aporta cada una y N = exp(−Σ p_k ln p_k). 1/HHI cuenta
     posiciones; esto cuenta fuentes de riesgo independientes: VOO + IVV + SPY son 3 posiciones y ~1 apuesta. */
  function effBets(cov, w) {
    var E = jacobi(cov), n = w.length, b, v = 0, contrib = [], k, i;
    for (k = 0; k < n; k++) { b = 0; for (i = 0; i < n; i++) b += E.vecs[i][k] * w[i]; var c = b * b * Math.max(0, E.vals[k]); contrib.push(c); v += c; }
    if (!(v > 0)) return null; var H = 0; contrib.forEach(function (c2) { var p = c2 / v; if (p > 1e-12) H -= p * Math.log(p); });
    var top = Math.max.apply(null, contrib) / v;
    return { n: Math.exp(H), top: top };
  }
  /* mínimos cuadrados con intercepto, con errores estándar: y ~ b0 + Σ bj·xj. Ridge λ = 1e-6 en los coeficientes (no en el
     intercepto): un factor casi plano o dos casi idénticos dejaban XᵀX singular y se perdían los nueve factores (reg = null). */
  var RIDGE = 1e-6, FACTOR_VAR_MIN = 1e-10;
  function olsSE(y, X) {
    var n = y.length, p = X.length + 1, XtX = [], Xty = new Float64Array(p), i, j, t, row = new Float64Array(p);
    for (i = 0; i < p; i++) XtX.push(new Float64Array(p));
    for (t = 0; t < n; t++) { row[0] = 1; for (j = 1; j < p; j++) row[j] = X[j - 1][t]; for (i = 0; i < p; i++) { Xty[i] += row[i] * y[t]; for (j = 0; j < p; j++) XtX[i][j] += row[i] * row[j]; } }
    for (i = 1; i < p; i++) XtX[i][i] += RIDGE;
    /* inversa por Gauss-Jordan */
    var M = XtX.map(function (r, i2) { var o = new Float64Array(2 * p); for (var c = 0; c < p; c++) o[c] = r[c]; o[p + i2] = 1; return o; });
    for (i = 0; i < p; i++) {
      var piv = i; for (j = i + 1; j < p; j++) if (Math.abs(M[j][i]) > Math.abs(M[piv][i])) piv = j;
      var tmp = M[i]; M[i] = M[piv]; M[piv] = tmp; var d = M[i][i]; if (Math.abs(d) < 1e-18) return null;
      for (j = 0; j < 2 * p; j++) M[i][j] /= d;
      for (var r2 = 0; r2 < p; r2++) if (r2 !== i) { var f = M[r2][i]; if (f) for (j = 0; j < 2 * p; j++) M[r2][j] -= f * M[i][j]; }
    }
    var inv = M.map(function (r) { return Array.prototype.slice.call(r, p); }), beta = new Float64Array(p);
    for (i = 0; i < p; i++) for (j = 0; j < p; j++) beta[i] += inv[i][j] * Xty[j];
    var my = 0; for (t = 0; t < n; t++) my += y[t]; my /= n; var sse = 0, sst = 0, fit = new Float64Array(n);
    for (t = 0; t < n; t++) { var f2 = beta[0]; for (j = 1; j < p; j++) f2 += beta[j] * X[j - 1][t]; fit[t] = f2; sse += (y[t] - f2) * (y[t] - f2); sst += (y[t] - my) * (y[t] - my); }
    var s2 = sse / Math.max(1, n - p);
    return { beta: beta, se: inv.map(function (r, i2) { return Math.sqrt(Math.max(0, s2 * r[i2])); }), r2: sst > 0 ? 1 - sse / sst : 0, fit: fit, y: y };
  }
  function lrsOf(a) { var n = a.length - 1, r = new Float64Array(n); for (var i = 1; i <= n; i++) r[i - 1] = a[i] > 0 && a[i - 1] > 0 ? Math.log(a[i] / a[i - 1]) : 0; return r; }
  /* nueve factores de mercado, con los cierres diarios del año que ya trajo datos.js */
  function factors() {
    function hist(sym, extra) { var a = extra ? ((window.CAMPO_REAL && window.CAMPO_REAL.extraMarkets) || []) : (D.markets || []); for (var i = 0; i < a.length; i++) if (a[i].sym === sym && a[i].hist && a[i].hist.length === LAST + 1) return a[i].hist; return null; }
    var sp = hist('S&P 500'), nd = hist('Nasdaq 100'), out = [];
    /* un factor sin variación (serie plana o rellenada con el último cierre) no explica nada y vuelve singular la regresión: fuera */
    function add(name, desc, s) {
      if (!s || !s.length) return;
      var m = 0, v = 0, i2; for (i2 = 0; i2 < s.length; i2++) m += s[i2]; m /= s.length; for (i2 = 0; i2 < s.length; i2++) v += (s[i2] - m) * (s[i2] - m);
      if (v / s.length >= FACTOR_VAR_MIN) out.push({ name: name, desc: desc, s: s });
    }
    if (sp) add('S&P 500', 'Bolsa de EE. UU.', lrsOf(sp));
    if (sp && nd) { var a = lrsOf(nd), b = lrsOf(sp); add('Tecnología', 'Nasdaq 100 por encima del S&P', a.map(function (x, i) { return x - b[i]; })); }
    var ipc = hist('S&P/BMV IPC'); if (ipc) add('Bolsa mexicana', 'S&P/BMV IPC', lrsOf(ipc));
    var fx = hist('USD/MXN'); if (fx) add('Dólar frente al peso', 'USD/MXN', lrsOf(fx));
    var btc = hist('Bitcoin'); if (btc) add('Bitcoin', 'Cripto', lrsOf(btc));
    var au = hist('Oro'); if (au) add('Oro', 'Refugio', lrsOf(au));
    var tn = hist('Bono 10a EE. UU.'); if (tn) { var d = new Float64Array(LAST); for (var i = 1; i <= LAST; i++) d[i - 1] = (tn[i] - tn[i - 1]) / 100; add('Tasas de EE. UU.', 'Cambio del rendimiento del bono a 10 años', d); }
    var oil = hist('Petróleo WTI', true); if (oil) add('Petróleo', 'WTI', lrsOf(oil));
    var dxy = hist('Índice dólar (DXY)', true); if (dxy) add('Dólar global', 'Índice DXY', lrsOf(dxy));
    return out;
  }
  function riskXray(pf) {
    var M = window.CampoModel; if (!M || !M.inputs) return null;
    var inp = M.inputs(pf); if (!inp || !inp.k) return null;
    var w = inp.assets.map(function (a) { return a.w; }), k = inp.k, NR = inp.X[0] ? inp.X[0].length : 0, i, t;
    var hhi = 0; w.forEach(function (x) { hhi += x * x; });
    var bets = k > 1 ? effBets(inp.cov, w) : { n: 1, top: 1 };
    /* rendimiento diario de la mezcla de hoy (en la moneda de la vista) contra los nueve factores */
    var y = new Float64Array(NR); for (t = 0; t < NR; t++) { var s = 0; for (i = 0; i < k; i++) s += w[i] * inp.X[i][t]; y[t] = s; }
    var F = factors(), reg = F.length >= 3 && NR > 60 ? olsSE(y, F.map(function (f) { return f.s; })) : null, facs = [];
    if (reg) {
      var vy = 0, my = 0; for (t = 0; t < NR; t++) my += y[t]; my /= NR; for (t = 0; t < NR; t++) vy += (y[t] - my) * (y[t] - my);
      var mf = 0; for (t = 0; t < NR; t++) mf += reg.fit[t]; mf /= NR;
      F.forEach(function (f, j) {
        /* parte de la varianza que explica cada factor (asignación de Euler): β_j·Cov(f_j, ajuste) ÷ Var(y); suman el R² */
        var mj = 0; for (t = 0; t < NR; t++) mj += f.s[t]; mj /= NR; var cv = 0; for (t = 0; t < NR; t++) cv += (f.s[t] - mj) * (reg.fit[t] - mf);
        facs.push({ name: f.name, desc: f.desc, beta: reg.beta[j + 1], t: reg.se[j + 1] > 0 ? reg.beta[j + 1] / reg.se[j + 1] : 0, share: vy > 0 ? reg.beta[j + 1] * cv / vy : 0 });
      });
      facs.sort(function (a, b) { return b.share - a.share; });
    }
    /* moneda económica: lo cotizado en pesos que en realidad se mueve con el dólar (acciones extranjeras del SIC, ETFs de EE. UU.
       listados en la BMV): regresión de su rendimiento EN PESOS contra el USD/MXN */
    var fxH = null; (D.markets || []).forEach(function (m) { if (m.sym === 'USD/MXN') fxH = m.hist; });
    var fxR = fxH ? lrsOf(fxH) : null, econ = {}, nomi = {}, flagged = [];
    inp.assets.forEach(function (a) {
      var nc = a.lc && a.lc !== a.ccy ? a.lc : a.ccy, ec = nc;
      if (nc === 'MXN' && fxR && T.pricePath) {
        var p = null; try { p = T.pricePath({ ticker: a.ticker, price: a.price, d1: 0, currency: a.ccy }); } catch (e) { p = null; }
        if (p && p.length === LAST + 1) { var rr = olsSE(lrsOf(p), [fxR]); if (rr && rr.beta[1] >= 0.6 && rr.r2 >= 0.25) { ec = 'USD'; flagged.push({ ticker: a.ticker, beta: rr.beta[1], r2: rr.r2 }); } }
      }
      nomi[nc] = (nomi[nc] || 0) + a.w; econ[ec] = (econ[ec] || 0) + a.w;
    });
    /* cubrir a pesos lo que es dólar (solo con la vista en pesos): sin cobertura gana o pierde el USD/MXN; cubierto gana el
       rendimiento en dólares más el diferencial de tasas (Cetes − T-Bill) */
    var hedge = null, B = T.base || 'MXN';
    if (B === 'MXN' && fxH) {
      var sw = 0, ru = 0; inp.assets.forEach(function (a, j) {
        var isUsd = (a.lc && a.lc !== a.ccy ? a.lc : a.ccy) === 'USD' || flagged.some(function (f) { return f.ticker === a.ticker; }); if (!isUsd) return;
        var pm = T.pricePathMxn ? T.pricePathMxn({ ticker: a.ticker, price: a.price, d1: 0, currency: a.ccy }) : null; if (!pm || !(pm[0] > 0)) return;
        sw += a.w; ru += a.w * (pm[LAST] / pm[0] - 1);
      });
      if (sw > 0.05) {
        ru /= sw; var fxMove = fxH[LAST] / fxH[0] - 1, local = (1 + ru) / (1 + fxMove) - 1, yrs = (ms(T.dates[LAST]) - ms(T.dates[0])) / 864e5 / 365;
        var carry = Math.pow(1 + T.rates('MXN').rfOver(0, LAST), yrs) / Math.pow(1 + T.rates('USD').rfOver(0, LAST), yrs) - 1;
        hedge = { weight: sw, unhedged: ru, local: local, carry: carry, hedged: (1 + local) * (1 + carry) - 1, fx: fxMove };
      }
    }
    return { k: k, effN: hhi > 0 ? 1 / hhi : 0, bets: bets, r2: reg ? reg.r2 : null, factors: facs, nominal: nomi, economic: econ, flagged: flagged, hedge: hedge, assets: inp.assets, base: B };
  }
  var SECT_ES = { 'Technology': 'Tecnología', 'Healthcare': 'Salud', 'Financial Services': 'Financiero', 'Consumer Cyclical': 'Consumo discrecional',
    'Communication Services': 'Comunicaciones', 'Industrials': 'Industrial', 'Consumer Defensive': 'Consumo básico', 'Energy': 'Energía', 'Utilities': 'Servicios públicos',
    'Real Estate': 'Bienes raíces', 'Basic Materials': 'Materiales' };
  /* múltiplos ponderados: P/U armónico (el promedio correcto para cocientes de precio), ROE y deuda/capital ponderados */
  function fundamentals(X) {
    var RL = window.CAMPO_REAL; if (!X || !RL || !RL.api) return Promise.resolve(null);
    var syms = X.assets.map(function (a) { return a.ticker; });
    return RL.api('/fundamentals?symbols=' + syms.map(encodeURIComponent).join(',')).then(function (j) {
      if (!j || !j.symbols) return null;
      var sPE = 0, wPE = 0, sROE = 0, wROE = 0, sDE = 0, wDE = 0, sec = {};
      X.assets.forEach(function (a) {
        var f = j.symbols[a.ticker] || {}, w = a.w;
        if (f.pe > 0 && f.pe < 1000) { sPE += w / f.pe; wPE += w; }
        if (typeof f.roe === 'number' && Math.abs(f.roe) < 5) { sROE += w * f.roe; wROE += w; }
        if (typeof f.de === 'number' && f.de >= 0 && f.de < 5000) { sDE += w * f.de; wDE += w; }
        var s = SECT_ES[f.sector] || f.sector || (f.type === 'ETF' ? 'ETF' : f.type === 'CRYPTOCURRENCY' ? 'Cripto' : 'Sin dato'); sec[s] = (sec[s] || 0) + w;
      });
      return { pe: sPE > 0 ? wPE / sPE : null, peCov: wPE, roe: wROE ? sROE / wROE : null, roeCov: wROE, de: wDE ? sDE / wDE / 100 : null, deCov: wDE,
        sectors: Object.keys(sec).map(function (k) { return { name: k, w: sec[k] }; }).sort(function (a, b) { return b.w - a.w; }) };
    }, function () { return null; });
  }
  var CCY_N = { MXN: 'Pesos', USD: 'Dólares', EUR: 'Euros', GBP: 'Libras', CAD: 'Dólares canadienses', JPY: 'Yenes', BRL: 'Reales', CHF: 'Francos' };
  function xrayBlock(X) {
    if (!X) return '<p class="an-note">Sin posiciones para analizar.</p>';
    var num = function (v, d) { return D.fmt.num(v, d == null ? 1 : d); };
    var h = '<dl class="an-dl an-dl3">' +
      '<div><dt>Posiciones equivalentes</dt><dd class="num">' + num(X.effN) + '</dd><span>De ' + X.k + ' posiciones: 1 ÷ suma de pesos al cuadrado</span></div>' +
      '<div><dt>Apuestas independientes</dt><dd class="num">' + (X.bets ? num(X.bets.n) : '—') + '</dd><span>Fuentes de riesgo sin correlación entre sí (Meucci)' + (X.bets && X.bets.top > 0.5 ? '; la mayor carga ' + D.fmt.num(X.bets.top * 100, 0) + ' % del riesgo' : '') + '</span></div>' +
      '<div><dt>Riesgo de mercado</dt><dd class="num">' + (X.r2 == null ? '—' : D.fmt.num(X.r2 * 100, 0) + ' %') + '</dd><span>' + (X.r2 == null ? 'Sin suficientes datos' : 'Lo explican los 9 factores; el ' + D.fmt.num((1 - X.r2) * 100, 0) + ' % restante es propio de tus posiciones') + '</span></div></dl>';
    if (X.factors.length) {
      h += '<div class="an-tw"><table class="an-tb an-fx"><caption class="an-vh">Sensibilidad a cada factor (último año, rendimientos diarios en ' + esc(X.base) + ')</caption><thead><tr><th scope="col">Factor</th><th scope="col">Si sube 1 %, tu cartera</th><th scope="col">Confianza</th><th scope="col">Explica del riesgo</th></tr></thead><tbody>' +
        X.factors.map(function (f) {
          var conf = Math.abs(f.t) >= 3 ? 'Alta' : Math.abs(f.t) >= 1.96 ? 'Media' : 'Baja', unit = f.name === 'Tasas de EE. UU.' ? ' (por cada punto de tasa)' : '';
          var mv = f.name === 'Tasas de EE. UU.' ? f.beta * 0.01 : f.beta * 0.01;
          return '<tr><th scope="row">' + esc(f.name) + '<span>' + esc(f.desc) + esc(unit) + '</span></th><td class="num ' + (mv >= 0 ? 'gain' : 'loss') + '">' + D.fmt.pct(mv * 100, 2) + '</td><td>' + conf + '</td><td class="num"><span class="an-sh" style="--w:' + Math.max(0, Math.min(100, f.share * 100)).toFixed(1) + '%"></span>' + (Math.abs(f.share) < 0.005 ? '0' : D.fmt.num(f.share * 100, 0)) + ' %</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    var ccys = Object.keys(X.economic).concat(Object.keys(X.nominal)).filter(function (c, i, a) { return a.indexOf(c) === i; }).sort(function (a, b) { return (X.economic[b] || 0) - (X.economic[a] || 0); });
    h += '<div class="an-ccy"><h3>Moneda: cotizada y económica</h3><table class="an-tb"><thead><tr><th scope="col">Moneda</th><th scope="col">Cotizada en</th><th scope="col">Riesgo económico</th></tr></thead><tbody>' +
      ccys.map(function (c) { return '<tr><th scope="row">' + esc(CCY_N[c] || c) + '</th><td class="num">' + D.fmt.num((X.nominal[c] || 0) * 100, 1) + ' %</td><td class="num">' + D.fmt.num((X.economic[c] || 0) * 100, 1) + ' %</td></tr>'; }).join('') + '</tbody></table>' +
      (X.flagged.length ? '<p class="an-note">Cotizan en pesos pero se mueven con el dólar: ' + X.flagged.map(function (f) { return esc(f.ticker) + ' (β ' + D.fmt.num(f.beta, 2) + ' al USD/MXN)'; }).join(', ') + '. Su riesgo cambiario es el de una acción en dólares.</p>' : '') + '</div>';
    if (X.hedge) {
      var hg = X.hedge;
      h += '<div class="an-hedge"><h3>¿Y si hubieras cubierto el dólar?</h3><dl class="an-dl an-dl3">' +
        '<div><dt>Sin cobertura</dt><dd class="num ' + (hg.unhedged >= 0 ? 'gain' : 'loss') + '">' + pct(hg.unhedged) + '</dd><span>Lo que hizo tu parte en dólares (' + D.fmt.num(hg.weight * 100, 0) + ' %), en pesos; el dólar se movió ' + pct(hg.fx) + '</span></div>' +
        '<div><dt>Cubierta a pesos</dt><dd class="num ' + (hg.hedged >= 0 ? 'gain' : 'loss') + '">' + pct(hg.hedged) + '</dd><span>Rendimiento en dólares ' + pct(hg.local) + ' + diferencial de tasas ' + pct(hg.carry) + ' (Cetes − T-Bill)</span></div>' +
        '<div><dt>Diferencia</dt><dd class="num ' + (hg.unhedged - hg.hedged >= 0 ? 'gain' : 'loss') + '">' + D.fmt.num((hg.unhedged - hg.hedged) * 100, 1) + ' pts</dd><span>' + (hg.unhedged >= hg.hedged ? 'No cubrir te convino este año' : 'Cubrir te habría convenido este año') + '</span></div></dl>' +
        '<p class="an-note">Último año. Una cobertura con forwards gana aproximadamente el diferencial de tasas entre las dos monedas y elimina el movimiento del tipo de cambio; no incluye costos de la cobertura.</p></div>';
    }
    return h + '<div class="an-fund" data-fund><p class="an-note">Trayendo los múltiplos de tus posiciones…</p></div>';
  }
  function fundBlock(Fd) {
    if (!Fd) return '<p class="an-note">Múltiplos fundamentales no disponibles por ahora.</p>';
    var cov = function (w) { return w < 0.995 ? ' · con datos para ' + D.fmt.num(w * 100, 0) + ' % de la cartera' : ''; };
    return '<h3>Múltiplos de la cartera</h3><dl class="an-dl an-dl3">' +
      '<div><dt>P/U ponderado</dt><dd class="num">' + (Fd.pe ? D.fmt.num(Fd.pe, 1) + '×' : '—') + '</dd><span>Media armónica por peso' + cov(Fd.peCov) + '</span></div>' +
      '<div><dt>ROE ponderado</dt><dd class="num">' + (Fd.roe != null ? D.fmt.num(Fd.roe * 100, 1) + ' %' : '—') + '</dd><span>Rentabilidad sobre el capital' + cov(Fd.roeCov) + '</span></div>' +
      '<div><dt>Deuda / capital</dt><dd class="num">' + (Fd.de != null ? D.fmt.num(Fd.de, 2) + '×' : '—') + '</dd><span>Ponderada por peso' + cov(Fd.deCov) + '</span></div></dl>' +
      '<p class="an-note">Sectores: ' + Fd.sectors.map(function (s) { return esc(s.name) + ' ' + D.fmt.num(s.w * 100, 0) + ' %'; }).join(' · ') + '. Datos de Yahoo Finance; los ETFs y la cripto no tienen P/U propio.</p>';
  }

  /* ============================== 12 · bola de nieve de dividendos ==============================
     Con el dividendo neto de hoy (proyección a 12 meses ÷ valor de las posiciones, después de la retención de Ajustes) y el
     rendimiento esperado del modelo (CampoModel: tasa libre de riesgo + prima por clase): el precio crece a ese rendimiento menos el
     dividendo bruto, y el dividendo por acción crece con el precio (rendimiento por dividendo constante). Dos caminos: cobrarlo o
     reinvertirlo. Es una proyección con supuestos, no una promesa. */
  function drip(pf, years) {
    var M = window.CampoModel; if (!M || !M.dividends || !M.inputs) return null;
    var dv = null, inp = null; try { dv = M.dividends(pf); inp = M.inputs(pf); } catch (e) { return null; }
    if (!dv || !inp || !inp.k) return null;
    var mv = 0; inp.assets.forEach(function (a) { mv += a.mv; }); if (!(mv > 0)) return null;
    var yG = dv.totals.projected / mv, yN = dv.totals.projectedNet / mv, er = inp.port.er, gp = Math.max(-0.5, er - yG);
    if (!(yN > 0)) return null;
    var a = mv, b = mv, cum = 0, cumB = 0, rows = [];
    for (var t = 1; t <= years; t++) { var dA = a * yN, dB = b * yN; cum += dA; cumB += dB; rows.push({ t: t, incA: dA, incB: dB }); a *= 1 + gp; b = (b + dB) * (1 + gp); }
    return { mv: mv, yN: yN, yG: yG, er: er, gp: gp, years: years, rows: rows, valA: a, cumA: cum, valB: b, cumB: cumB };
  }
  function dripSection(host, pf) {
    if (!host) return { destroy: function () { } };
    var yrs = 20, first = drip(pf, 30);
    if (!first) { host.hidden = true; return { destroy: function () { } }; }
    host.innerHTML = '<div class="panel-head"><h2>Bola de nieve de dividendos</h2><div class="seg an-hy" role="group" aria-label="Años" style="--n:3"><button type="button" data-y="10" aria-pressed="false">10 años</button><button type="button" data-y="20" aria-pressed="true">20 años</button><button type="button" data-y="30" aria-pressed="false">30 años</button><i class="seg-pill" aria-hidden="true"></i></div></div><div data-db></div>';
    var seg = host.querySelector('.an-hy'), body = host.querySelector('[data-db]');
    function paint() {
      var d = drip(pf, yrs); if (!d) return;
      seg.querySelectorAll('button').forEach(function (b, i) { var on = +b.dataset.y === yrs; b.setAttribute('aria-pressed', String(on)); if (on) seg.style.setProperty('--i', i); });
      var last = d.rows[d.rows.length - 1], W = 640, H = 150, pl = 8, pr = 8, pt = 8, pb = 18, n = d.rows.length, mx = last.incB || 1, bw = (W - pl - pr) / n;
      var bars = d.rows.map(function (r, i) { var x = pl + i * bw, hA = r.incA / mx * (H - pt - pb), hB = r.incB / mx * (H - pt - pb); return '<rect class="an-dB" x="' + (x + bw * 0.12).toFixed(1) + '" y="' + (H - pb - hB).toFixed(1) + '" width="' + (bw * 0.76).toFixed(1) + '" height="' + hB.toFixed(1) + '" rx="2"/><rect class="an-dA" x="' + (x + bw * 0.12).toFixed(1) + '" y="' + (H - pb - hA).toFixed(1) + '" width="' + (bw * 0.76).toFixed(1) + '" height="' + hA.toFixed(1) + '" rx="2"/>' + ((r.t % 5 === 0 || r.t === 1) ? '<text class="an-ax" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle">' + r.t + '</text>' : ''); }).join('');
      body.innerHTML = '<dl class="an-dl an-dl3">' +
        '<div><dt>Dividendos del año ' + yrs + ', cobrándolos</dt><dd class="num">' + money(last.incA) + '</dd><span>Hoy: ' + money(d.rows[0].incA) + ' al año (' + pct(d.yN, 2) + ' neto)</span></div>' +
        '<div><dt>Reinvirtiéndolos</dt><dd class="num gain">' + money(last.incB) + '</dd><span>' + D.fmt.num(last.incB / last.incA, 1) + ' veces más ingreso ese año</span></div>' +
        '<div><dt>Patrimonio al año ' + yrs + '</dt><dd class="num">' + money(d.valB) + '</dd><span>Cobrándolos: ' + money(d.valA) + ' más ' + money(d.cumA) + ' cobrados</span></div></dl>' +
        '<figure class="an-fig"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Dividendos de cada año, cobrándolos y reinvirtiéndolos">' + bars + '</svg><figcaption><span><i class="an-dAk"></i>Cobrándolos</span><span><i class="an-dBk"></i>Reinvirtiéndolos</span></figcaption></figure>' +
        '<p class="an-note">Supuestos: rendimiento esperado del modelo ' + pct(d.er) + ' al año (tasa libre de riesgo + prima por clase), del que ' + pct(d.yG) + ' es dividendo bruto y ' + pct(d.gp) + ' es crecimiento del precio; el dividendo por acción crece con el precio y se reinvierte neto de retención. En ' + esc(T.base || 'MXN') + ' nominales. Es una proyección con supuestos, no una promesa.</p>';
    }
    seg.addEventListener('click', function (e) { var b = e.target.closest('button[data-y]'); if (!b) return; yrs = +b.dataset.y; paint(); });
    paint();
    return { destroy: function () { } };
  }

  /* Inicio: el selector vive junto a la moneda; si quedó en "Real" de la sesión anterior, el registro de cifras se vuelve a pintar */
  realSeg(doc.getElementById('homeReal'), 'Cifras del Inicio: nominales o en poder adquisitivo real');
  if (realMode()) setTimeout(function () { try { doc.dispatchEvent(new CustomEvent('campo:real', { detail: { on: true } })); } catch (e) { } }, 0);

  window.CampoAnalisis = { realMode: realMode, setRealMode: setRealMode, realSeg: realSeg, real: real, deflate: deflate, cashDrag: cashDrag, vsCetes: vsCetes,
    realBlock: realBlock, cashBlock: cashBlock, vsBlock: vsBlock, mixHistory: mixHistory, histStats: histStats, historySection: historySection,
    jacobi: jacobi, effBets: effBets, riskXray: riskXray, fundamentals: fundamentals, xrayBlock: xrayBlock, fundBlock: fundBlock, drip: drip, dripSection: dripSection };
})();
