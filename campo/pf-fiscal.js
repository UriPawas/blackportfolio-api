/* Campo · Portafolio · pestaña "Fiscal" — window.CampoPfFiscal.render(mount, portfolio|'todos', CampoTracker) -> { destroy }.
   Hoja de trabajo del año (NO es una constancia fiscal):
   - Posiciones cerradas: cada venta con su costo promedio por acción ACTUALIZADO por inflación (INPC; factor del art. 17-A del
     CFF: INPC del mes anterior al más reciente ÷ INPC del mes anterior al más antiguo, nunca menor a 1), en pesos al tipo de cambio
     de cada fecha. Bolsa (BMV y SIC, art. 129 LISR): ganancias y pérdidas del año se compensan y sobre lo neto se estima 10 %.
     Cripto se acumula a tus demás ingresos (tasa marginal); las FIBRAs y la deuda van aparte.
   - Dividendos del año por régimen, con la retención estimada de Ajustes.
   - Pérdidas latentes que compensarían ganancias si vendes antes del 31 de diciembre (tax-loss harvesting).
   - CSV para tu contador. */
(function () {
  'use strict';
  var D = window.PORTIFY_DEMO, M = window.CampoModel, T = window.CampoTracker, R = window.CampoPfResumen;
  if (!D || !M || !T || !R || !R.calc) return;
  var C = R.calc, RL = window.CAMPO_REAL, LAST = T.dates.length - 1, doc = document;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var nf0 = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 0 }), nf4 = new Intl.NumberFormat('es-MX', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  function mxn(v) { var a = Math.round(Math.abs(v)); return (v < 0 && a ? '−' : '') + '$' + nf0.format(a); }
  function smxn(v) { var a = Math.round(Math.abs(v)); return (a === 0 ? '' : v < 0 ? '−' : '+') + '$' + nf0.format(a); }
  function dTxt(iso) { return new Date(iso + 'T12:00:00').toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, ''); }
  function sg(v) { return v > 0.5 ? 'gain' : v < -0.5 ? 'loss' : ''; }

  /* ============================== INPC ============================== */
  var INPC = null, inpcP = null, mCache = {};
  function loadInpc() {
    if (inpcP) return inpcP;
    inpcP = (RL && RL.api ? RL.api('/price-index?currency=MXN&kind=inpc') : Promise.resolve(null)).then(function (j) { INPC = j && j.points && j.points.length ? j : null; mCache = {}; return INPC; }, function () { return null; });
    return inpcP;
  }
  /* INPC del mes "AAAA-MM": serie mensual → su valor; UDIS diarias → promedio del mes; después del último dato, el último */
  function inpcOf(ym) {
    if (!INPC) return null; if (mCache[ym] != null) return mCache[ym];
    var P = INPC.points, v = null, s = 0, n = 0;
    if (INPC.freq === 'M') { for (var i = 0; i < P.length; i++) if (P[i][0].slice(0, 7) === ym) v = P[i][1]; }
    else { P.forEach(function (p) { if (p[0].slice(0, 7) === ym) { s += p[1]; n++; } }); if (n) v = s / n; }
    if (v == null) { var last = P[P.length - 1], first = P[0]; v = ym > last[0].slice(0, 7) ? last[1] : ym < first[0].slice(0, 7) ? first[1] : null; }
    return (mCache[ym] = v);
  }
  function prevMonth(ym) { var y = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1; if (m === 0) { y--; m = 12; } return y + '-' + (m < 10 ? '0' : '') + m; }
  function factor(d1, d2) { if (!INPC || !d1 || !d2 || d2 <= d1) return 1; var a = inpcOf(prevMonth(d2.slice(0, 7))), b = inpcOf(prevMonth(d1.slice(0, 7))); return a > 0 && b > 0 ? Math.max(1, a / b) : 1; }

  /* ============================== cálculo ============================== */
  /* cls: la clase que el libro guardó en el movimiento. T.catalog solo trae lo que se tuvo en el último año: una cripto o FIBRA vendida antes
     caía a «Otros» y se contaba como bolsa (su pérdida bajaba el ISR de las acciones). */
  function regime(tk, cls) { var c = C.clsOf ? C.clsOf(tk) : ''; if ((!c || c === 'Otros') && cls) c = cls; return /Cripto/.test(c) ? 'cripto' : /Deuda/.test(c) ? 'deuda' : /FIBRA/i.test(c) ? 'fibra' : 'bolsa'; }
  function idxOf(iso) { var lo = 0, hi = LAST, k = -1; while (lo <= hi) { var m = (lo + hi) >> 1; if (T.dates[m] <= iso) { k = m; lo = m + 1; } else hi = m - 1; } return k; }
  /* el libro está en la moneda de la vista: a pesos con el tipo de cambio de la fecha de cada movimiento */
  function toMxn(v, idx, iso) { var B = T.base || 'MXN'; if (B === 'MXN' || !RL || !RL.mxnAt) return v; return v * RL.mxnAt(B, idx, iso); }
  /* Pérdidas netas de bolsa de años anteriores (art. 129 LISR): se restan de las ganancias de bolsa de los 10 años siguientes,
     actualizadas con el INPC de diciembre de su año a diciembre del año que se declara. `prev` = {año: resultado neto de bolsa}.
     Una ganancia neta anterior consume primero las pérdidas más viejas (ya estaba declarada así). Devuelve lo aplicado a `net` y
     lo que queda por amortizar. */
  function carryLosses(prev, year, net) {
    var pools = [];
    /* factor() toma el INPC del mes ANTERIOR a cada fecha: con el 31 de diciembre usaba noviembre (nov→nov). Se le pasa el 1.º de enero
       siguiente para que sea el de DICIEMBRE de cada año (dic→dic). */
    function dec(y) { return (+y + 1) + '-01-01'; }
    function take(y, room) {
      var used = 0;
      pools.forEach(function (p) {
        if (room - used <= 1e-9 || p.left <= 1e-9 || +y - p.y > 10) return;
        var f = factor(dec(p.y), dec(y)), u = Math.min(room - used, p.left * f);
        p.left -= u / f; used += u;
      });
      return used;
    }
    Object.keys(prev).sort().forEach(function (y) { if (prev[y] < 0) pools.push({ y: +y, left: -prev[y] }); else take(y, prev[y]); });
    var used = net > 0 ? take(year, net) : 0, left = 0;
    /* lo que queda por amortizar son los años SIGUIENTES: una pérdida de 2016 se aplica hasta 2026 y, ya declarado 2026, vence (< 10, no <= 10) */
    pools.forEach(function (p) { if (+year - p.y < 10) left += p.left * factor(dec(p.y), dec(year)); });
    return { used: used, left: left };
  }
  function compute(pf, year) {
    var L = M.ledger(pf); if (!L) return null;
    var ev = L.events.filter(function (e) { return (e.t === 'buy' || e.t === 'sell') && e.tk && e.date && e.date.slice(0, 4) <= year; }).slice()
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.seq || 0) - (b.seq || 0); });
    var st = {}, sales = [], prev = {};
    ev.forEach(function (e) {
      var s = st[e.tk] || (st[e.tk] = { tk: e.tk, name: e.name || e.tk, q: 0, avg: 0, d: null, reg: regime(e.tk, e.cls) }), amt = toMxn(e.mxn, e.idx, e.date);
      if (e.t === 'buy') {
        if (s.q > 1e-9 && s.d) s.avg *= factor(s.d, e.date);
        s.avg = (s.q * s.avg + amt) / (s.q + e.qty); s.q += e.qty; s.d = e.date;
      } else {
        var f = s.d ? factor(s.d, e.date) : 1, avgU = s.avg * f, have = Math.min(e.qty, s.q), cost = avgU * have;
        if (!e.adj && e.date.slice(0, 4) === year) sales.push({ date: e.date, tk: e.tk, name: s.name, qty: e.qty, proceeds: amt, cost: cost, costHist: s.avg * have, factor: f, gain: amt - cost, reg: s.reg, incomplete: s.q < e.qty - 1e-6 });
        else if (!e.adj && s.reg === 'bolsa') prev[e.date.slice(0, 4)] = (prev[e.date.slice(0, 4)] || 0) + amt - cost; /* años anteriores: solo su resultado neto, para el arrastre de pérdidas */
        s.avg = avgU; if (s.d) s.d = e.date; s.q = Math.max(0, s.q - e.qty);
      }
    });
    var tot = { gains: 0, losses: 0, net: 0, tax: 0, fibra: 0, cripto: 0, deuda: 0, proceeds: 0 };
    sales.forEach(function (x) { tot.proceeds += x.proceeds; if (x.reg === 'bolsa') { if (x.gain >= 0) tot.gains += x.gain; else tot.losses += x.gain; } else tot[x.reg] += x.gain; });
    tot.net = tot.gains + tot.losses;
    var cf = carryLosses(prev, year, tot.net); /* pérdidas de bolsa de años anteriores que se restan de esta ganancia, y las que quedan */
    tot.carry = cf.used; tot.carryLeft = cf.left; tot.taxable = Math.max(0, tot.net - cf.used); tot.tax = tot.taxable * 0.10;
    /* dividendos del año (CampoModel.dividends ya separa la retención por tipo de activo) */
    var dv = M.dividends(pf), divs = { mx: 0, ext: 0, fibra: 0, wh: 0, n: 0 };
    (dv && dv.received || []).forEach(function (r) {
      if (!r.date || r.date.slice(0, 4) !== year) return;
      var ix = idxOf(r.date), g = toMxn(r.gross, ix, r.date), w = toMxn(r.withholding, ix, r.date), reg = regime(r.ticker, r.cls);
      divs.n++; divs.wh += w; if (reg === 'fibra') divs.fibra += g; else if ((r.lc || r.ccy) === 'MXN' && !/EE\. UU\./.test(C.clsOf && C.clsOf(r.ticker) !== 'Otros' ? C.clsOf(r.ticker) : (r.cls || ''))) divs.mx += g; else divs.ext += g;
    });
    /* pérdidas latentes de bolsa (al día de hoy, con el costo actualizado a hoy) */
    var today = T.dates[LAST], fxNow = toMxn(1, LAST, today), tlh = [], room = tot.taxable;
    Object.keys(st).forEach(function (k) {
      var s = st[k]; if (!(s.q > 1e-9) || s.reg !== 'bolsa') return;
      var r = (L.rows || []).filter(function (x) { return x.ticker === k; })[0]; if (!r || !(r.mv > 0) || !(r.qty > 0)) return;
      var value = r.mv * Math.min(1, s.q / r.qty) * fxNow, costU = s.avg * factor(s.d, today) * s.q, u = value - costU;
      if (u < -0.5) tlh.push({ tk: k, name: s.name, qty: s.q, value: value, cost: costU, loss: u });
    });
    tlh.sort(function (a, b) { return a.loss - b.loss; });
    tlh.forEach(function (x) { x.offset = Math.min(-x.loss, room); room -= x.offset; x.saving = x.offset * 0.10; });
    return { year: year, sales: sales.sort(function (a, b) { return a.date < b.date ? 1 : -1; }), tot: tot, divs: divs, tlh: tlh, current: year === today.slice(0, 4), today: today, inpc: INPC };
  }
  function csv(F, pfName) {
    /* celdas de TEXTO que empiezan con = + - @ se leen como fórmula en Excel (inyección de fórmulas): se les antepone ' (los números se quedan numéricos) */
    var q = function (v) { var s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.?\d+)?$/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }, n2 = function (v) { return (Math.round(v * 100) / 100).toFixed(2); };
    var rows = [['Hoja de trabajo fiscal ' + F.year + ' · ' + pfName + ' · NO es una constancia oficial: confírmalo con tu casa de bolsa y tu contador'], [],
      ['Tipo', 'Fecha', 'Emisora', 'Títulos', 'Importe (MXN)', 'Costo actualizado (MXN)', 'Costo histórico (MXN)', 'Factor de actualización', 'Ganancia o pérdida (MXN)', 'Régimen', 'Nota']];
    F.sales.forEach(function (x) { rows.push(['Venta', x.date, x.tk, x.qty, n2(x.proceeds), n2(x.cost), n2(x.costHist), x.factor.toFixed(4), n2(x.gain), { bolsa: 'Bolsa 10 % (art. 129 LISR)', cripto: 'Cripto (acumulable)', fibra: 'FIBRA', deuda: 'Deuda' }[x.reg], x.incomplete ? 'Faltan compras registradas: costo incompleto' : '']); });
    rows.push([], ['Resumen bolsa', '', '', '', '', '', '', '', n2(F.tot.net), 'ISR estimado 10 %', n2(F.tot.tax)]);
    if (F.tot.carry > 0.005) rows.push(['Pérdidas de bolsa de años anteriores restadas (actualizadas con INPC)', '', '', '', '', '', '', '', n2(-F.tot.carry)]);
    rows.push(['Dividendos México', '', '', '', n2(F.divs.mx)], ['Dividendos del extranjero', '', '', '', n2(F.divs.ext)], ['Distribuciones de FIBRAs', '', '', '', n2(F.divs.fibra)], ['Retención estimada', '', '', '', n2(F.divs.wh)]);
    return '﻿' + rows.map(function (r) { return r.map(q).join(','); }).join('\r\n');
  }

  /* ============================== interfaz ============================== */
  function render(mount, pf, TT) {
    var dead = false, name = pf === 'todos' || (pf && pf.id === 'todos') ? 'Todos los portafolios' : (pf && pf.name) || 'Portafolio';
    /* todos los años con movimientos (hasta 6): antes solo el actual y el anterior, y una venta de hace 3 años no se podía revisar */
    var L0 = M.ledger(pf), yNow = T.dates[LAST].slice(0, 4), yMin = (L0 && L0.events || []).reduce(function (m, e) { var y = e && e.date && e.date.slice(0, 4); return y && y < m ? y : m; }, yNow);
    var years = [], year = yNow; for (var yi = 0, yn = Math.max(2, Math.min(6, +yNow - +yMin + 1)); yi < yn; yi++) years.push(String(+yNow - yi));
    mount.innerHTML = '<div class="pff"><section class="panel an-s pff-s"><div class="panel-head"><h2>Hoja de trabajo fiscal</h2><div class="seg pff-y" role="group" aria-label="Año" style="--n:' + years.length + '">' +
      years.map(function (y, i) { return '<button type="button" data-y="' + y + '" aria-pressed="' + (i === 0) + '">' + y + '</button>'; }).join('') + '<i class="seg-pill" aria-hidden="true"></i></div></div>' +
      '<p class="an-note pff-warn"><strong>No es una constancia fiscal.</strong> Es una estimación con tus movimientos registrados en Portify para preparar tu declaración anual; la constancia de tu casa de bolsa y tu contador mandan.</p>' +
      '<div class="pff-body" aria-live="polite"><p class="an-note">Calculando…</p></div></section></div>';
    var body = mount.querySelector('.pff-body'), seg = mount.querySelector('.pff-y'), F = null;
    function segPaint() { seg.querySelectorAll('button').forEach(function (b, i) { var on = b.dataset.y === year; b.setAttribute('aria-pressed', String(on)); if (on) seg.style.setProperty('--i', i); }); }
    segPaint();
    seg.addEventListener('click', function (e) { var b = e.target.closest('button[data-y]'); if (!b || b.dataset.y === year) return; year = b.dataset.y; segPaint(); paint(); });
    function paint() {
      if (dead) return; F = compute(pf, year); if (!F) { body.innerHTML = '<p class="an-note">Sin datos.</p>'; return; }
      var t = F.tot, inc = F.sales.filter(function (x) { return x.incomplete; }).length;
      var h = '<dl class="an-dl an-dl3">' +
        '<div><dt>Ganancia neta en bolsa</dt><dd class="num ' + sg(t.net) + '">' + smxn(t.net) + '</dd><span>Ganancias ' + mxn(t.gains) + ' · pérdidas ' + mxn(t.losses) + '</span></div>' +
        '<div><dt>ISR estimado (10 %)</dt><dd class="num">' + mxn(t.tax) + '</dd><span>' + (t.net < 0 ? 'Pérdida neta: no hay impuesto y se puede amortizar contra ganancias de bolsa de los 10 años siguientes' : t.carry > 0.5 ? 'Sobre la ganancia neta de BMV y SIC, después de restar ' + mxn(t.carry) + ' de pérdidas de años anteriores actualizadas con INPC' + (t.carryLeft > 0.5 ? ' (quedan ' + mxn(t.carryLeft) + ')' : '') : 'Sobre la ganancia neta de BMV y SIC' + (t.carryLeft > 0.5 ? ' · pérdidas de años anteriores por amortizar: ' + mxn(t.carryLeft) : '')) + '</span></div>' +
        '<div><dt>Cripto (se acumula)</dt><dd class="num ' + sg(t.cripto) + '">' + smxn(t.cripto) + '</dd><span>Va con tus demás ingresos, a tu tasa del año</span></div>' +
        '<div><dt>Dividendos del año</dt><dd class="num">' + mxn(F.divs.mx + F.divs.ext + F.divs.fibra) + '</dd><span>México ' + mxn(F.divs.mx) + ' · extranjero ' + mxn(F.divs.ext) + ' · FIBRAs ' + mxn(F.divs.fibra) + '</span></div>' +
        '<div><dt>Retención estimada en dividendos</dt><dd class="num">' + mxn(F.divs.wh) + '</dd><span>Con las tasas de Ajustes</span></div>' +
        '<div><dt>Ventas del año</dt><dd class="num">' + F.sales.length + '</dd><span>Por ' + mxn(t.proceeds) + '</span></div></dl>';
      if (F.sales.length) {
        h += '<div class="an-tw"><table class="an-tb"><caption>Posiciones cerradas en ' + esc(year) + '</caption><thead><tr><th scope="col">Venta</th><th scope="col">Títulos</th><th scope="col">Importe</th><th scope="col">Costo actualizado</th><th scope="col">Factor</th><th scope="col">Ganancia</th><th scope="col">Régimen</th></tr></thead><tbody>' +
          F.sales.map(function (x) {
            return '<tr><th scope="row">' + esc(x.tk) + '<span>' + dTxt(x.date) + (x.incomplete ? ' · faltan compras' : '') + '</span></th><td class="num">' + D.fmt.num(x.qty, x.qty % 1 ? 4 : 0) + '</td><td class="num">' + mxn(x.proceeds) + '</td><td class="num">' + mxn(x.cost) + '</td><td class="num">' + nf4.format(x.factor) + '</td><td class="num ' + sg(x.gain) + '">' + smxn(x.gain) + '</td><td>' + { bolsa: 'Bolsa 10 %', cripto: 'Cripto', fibra: 'FIBRA', deuda: 'Deuda' }[x.reg] + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      } else h += '<p class="an-note">No registraste ventas en ' + esc(year) + '.</p>';
      if (F.current && F.tlh.length) {
        var save = F.tlh.reduce(function (a, x) { return a + x.saving; }, 0);
        h += '<div class="pff-tlh"><h3>Antes del 31 de diciembre</h3><p>' + (t.taxable > 0 ? 'Tienes ' + mxn(t.taxable) + ' de ganancia gravable en bolsa. Estas posiciones tienen pérdidas latentes que la compensarían si las vendes este año' + (save > 0.5 ? ' (alrededor de ' + mxn(save) + ' menos de ISR)' : '') + ':' : 'Estas posiciones tienen pérdidas latentes; venderlas este año aumentaría tu pérdida amortizable:') + '</p>' +
          '<ul>' + F.tlh.slice(0, 6).map(function (x) { return '<li><b>' + esc(x.tk) + '</b> <span class="num loss">' + smxn(x.loss) + '</span>' + (x.offset > 0.5 ? ' · compensa ' + mxn(x.offset) : '') + '</li>'; }).join('') + '</ul>' +
          '<p class="an-note">Vender para reconocer una pérdida es una decisión de inversión: si vuelves a comprar de inmediato, el SAT puede cuestionar la operación. Habla con tu contador antes.</p></div>';
      }
      h += '<div class="pff-acts"><button type="button" class="btn btn-secondary btn-sm" data-csv>Descargar CSV para tu contador</button></div>' +
        '<p class="an-note">Costo promedio por acción actualizado con ' + esc(F.inpc ? F.inpc.label : 'factor 1 (sin INPC disponible por ahora)') + '; tipo de cambio de mercado de cada fecha (el oficial del DOF puede variar unos centavos). ' +
        'FIBRAs: la venta en bolsa puede estar exenta para personas físicas; confírmalo. Deuda: sus intereses los informa tu casa de bolsa.' + (inc ? ' ' + inc + (inc === 1 ? ' venta no tiene' : ' ventas no tienen') + ' todas sus compras registradas: su costo está incompleto y la ganancia sale de más.' : '') + '</p>';
      body.innerHTML = h;
      var b = body.querySelector('[data-csv]');
      if (b) b.addEventListener('click', function () {
        var blob = new Blob([csv(F, name)], { type: 'text/csv;charset=utf-8' }), a = doc.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'portify-fiscal-' + year + '.csv'; doc.body.appendChild(a); a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      });
    }
    paint(); loadInpc().then(function () { if (!dead) paint(); });
    return { destroy: function () { dead = true; mount.innerHTML = ''; } };
  }

  window.CampoPfFiscal = { render: render, calc: { compute: compute, factor: factor, loadInpc: loadInpc, csv: csv } };
})();
