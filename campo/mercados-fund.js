/* Campo · Mercados · fundamentales, estacionalidad y rotación sectorial (Ola 2, 12).
   Escucha 'campo:mk-symbol' (mercados.js) y pinta, para el símbolo elegido:
   - Estados financieros resumidos (/api/financials: ingresos, márgenes, utilidad por acción), los de la app anterior.
   - Estacionalidad de 10 años con cierres mensuales ajustados (/api/history-monthly): promedio y % de años en positivo por mes.
   Y una vez: rotación de los 11 sectores del S&P 500 (ETFs SPDR) contra el índice, a 1, 3, 6 y 12 meses. */
(function () {
  'use strict';
  var D = window.PORTIFY_DEMO, RL = window.CAMPO_REAL, doc = document;
  if (!D || !RL || !RL.api || !RL.historyMonthly) return;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(id) { return doc.getElementById(id); }
  function pct(v, d) { return D.fmt.pct(v * 100, d == null ? 1 : d); }
  var MES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  var SECTORS = [['Tecnología', 'XLK'], ['Salud', 'XLV'], ['Financiero', 'XLF'], ['Consumo discrecional', 'XLY'], ['Comunicaciones', 'XLC'], ['Industrial', 'XLI'],
    ['Consumo básico', 'XLP'], ['Energía', 'XLE'], ['Servicios públicos', 'XLU'], ['Bienes raíces', 'XLRE'], ['Materiales', 'XLB']];
  function noFin(sym) { return /^\^|=X$|=F$|-USD$|-USDT$/.test(sym); }
  var cur = '', finCache = {};

  /* ---------- estados financieros ---------- */
  function row(sec, re) { var r = (sec && sec.rows || []).filter(function (x) { return re.test(x.label); })[0]; return r ? r.values : null; }
  function finHTML(sym, j) {
    var inc = j && j.income; if (!inc || !inc.dates || !inc.dates.length) return '';
    var rev = row(inc, /^Ingresos Totales/), gp = row(inc, /^Utilidad Bruta/), op = row(inc, /^Utilidad Operativa/), ni = row(inc, /^Utilidad Neta/), eps = row(inc, /^EPS Diluido/) || row(inc, /^EPS Básico/);
    if (!rev) return '';
    var n = Math.min(inc.dates.length, 5), m = function (v) { return v == null ? '—' : D.fmt.num(v / 1000, Math.abs(v) >= 1e6 ? 0 : 1) + ' M'; };
    var cols = []; for (var i = 0; i < n; i++) cols.push(i);
    var bal = j.balance, debt = row(bal, /^Deuda Total/), eq = row(bal, /^Patrimonio Total/), cash = row(bal, /^Efectivo/);
    var cf = j.cashflow, fcf = row(cf, /libre/i);
    /* el flujo de efectivo puede traer otras fechas (p. ej. sin la columna TTM): se empata por la etiqueta de fecha, no por posición */
    if (fcf && cf.dates) fcf = inc.dates.map(function (d) { var k = cf.dates.indexOf(d); return k < 0 ? null : fcf[k]; });
    var y = function (d) { return d === 'TTM' ? 'Últ. 12 m' : String(d).split('/').pop(); };
    var h = '<div class="panel-head"><h2>Estados financieros</h2><span class="muted">' + esc(sym) + ' · millones, moneda de reporte</span></div><div class="an-tw"><table class="an-tb mkf-t"><thead><tr><th scope="col"></th>' +
      cols.map(function (i) { return '<th scope="col">' + esc(y(inc.dates[i])) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      '<tr><th scope="row">Ingresos</th>' + cols.map(function (i) { return '<td class="num">' + m(rev[i]) + '</td>'; }).join('') + '</tr>' +
      '<tr><th scope="row">Crecimiento</th>' + cols.map(function (i) { var g = inc.dates[i] === 'TTM' || rev[i] == null || !(rev[i + 1] > 0) ? null : rev[i] / rev[i + 1] - 1; return '<td class="num ' + (g == null ? '' : g >= 0 ? 'gain' : 'loss') + '">' + (g == null ? '—' : pct(g)) + '</td>'; }).join('') + '</tr>' +
      (gp ? '<tr><th scope="row">Margen bruto</th>' + cols.map(function (i) { return '<td class="num">' + (gp[i] != null && rev[i] > 0 ? D.fmt.num(gp[i] / rev[i] * 100, 1) + ' %' : '—') + '</td>'; }).join('') + '</tr>' : '') +
      (op ? '<tr><th scope="row">Margen operativo</th>' + cols.map(function (i) { return '<td class="num">' + (op[i] != null && rev[i] > 0 ? D.fmt.num(op[i] / rev[i] * 100, 1) + ' %' : '—') + '</td>'; }).join('') + '</tr>' : '') +
      (ni ? '<tr><th scope="row">Margen neto</th>' + cols.map(function (i) { return '<td class="num ' + (ni[i] != null && ni[i] < 0 ? 'loss' : '') + '">' + (ni[i] != null && rev[i] > 0 ? D.fmt.num(ni[i] / rev[i] * 100, 1) + ' %' : '—') + '</td>'; }).join('') + '</tr>' : '') +
      (eps ? '<tr><th scope="row">Utilidad por acción</th>' + cols.map(function (i) { return '<td class="num">' + (eps[i] != null ? D.fmt.num(eps[i], 2) : '—') + '</td>'; }).join('') + '</tr>' : '') +
      (fcf ? '<tr><th scope="row">Flujo libre</th>' + cols.map(function (i) { return '<td class="num">' + m(fcf[i]) + '</td>'; }).join('') + '</tr>' : '') +
      '</tbody></table></div>';
    var d0 = debt && debt[0], e0 = eq && eq[0], c0 = cash && cash[0];
    if (d0 != null || e0 != null) h += '<p class="an-note">Último balance: deuda ' + m(d0) + ' · capital ' + m(e0) + (d0 != null && e0 > 0 ? ' · deuda/capital ' + D.fmt.num(d0 / e0, 2) + '×' : '') + (c0 != null ? ' · efectivo ' + m(c0) : '') + '.</p>';
    return h;
  }
  /* ---------- estacionalidad ---------- */
  function seasHTML(sym, pts) {
    if (!pts || pts.length < 25) return '';
    var by = []; for (var k = 0; k < 12; k++) by.push([]);
    for (var i = 1; i < pts.length; i++) { var a = pts[i - 1][1], b = pts[i][1]; if (a > 0 && b > 0) by[+pts[i][0].slice(5, 7) - 1].push(b / a - 1); }
    var nowM = new Date().getMonth(), stats = by.map(function (r) { var n = r.length, s = 0, p = 0; r.forEach(function (x) { s += x; if (x > 0) p++; }); return { n: n, avg: n ? s / n : null, pos: n ? p / n : null }; });
    var cap = Math.max(0.02, Math.max.apply(null, stats.map(function (x) { return x.avg == null ? 0 : Math.abs(x.avg); })));
    var years = Math.round((pts.length - 1) / 12);
    return '<div class="panel-head"><h2>Estacionalidad</h2><span class="muted">' + esc(sym) + ' · ' + years + ' años de cierres mensuales</span></div>' +
      '<div class="mkf-seas" role="img" aria-label="Rendimiento promedio de cada mes del año">' + stats.map(function (x, m) {
        var h = x.avg == null ? 0 : Math.abs(x.avg) / cap * 100;
        return '<div class="mkf-sm' + (m === nowM ? ' now' : '') + '" title="' + MES[m] + ': promedio ' + (x.avg == null ? '—' : pct(x.avg)) + ', ' + (x.pos == null ? '—' : Math.round(x.pos * 100) + ' %') + ' de los años en positivo (' + x.n + ')">' +
          '<span class="mkf-bw"><i class="' + (x.avg >= 0 ? 'up' : 'dn') + '" style="--h:' + h.toFixed(1) + '%"></i></span><b class="num ' + (x.avg >= 0 ? 'gain' : 'loss') + '">' + (x.avg == null ? '—' : D.fmt.num(x.avg * 100, 1)) + '</b><span class="mkf-ml">' + MES[m] + '</span><span class="mkf-pp num">' + (x.pos == null ? '' : Math.round(x.pos * 100) + ' %') + '</span></div>';
      }).join('') + '</div><p class="an-note">Barra: rendimiento promedio del mes (%). Abajo: en qué porcentaje de los años ese mes terminó en positivo. Lo que pasó antes no garantiza que se repita.</p>';
  }
  function onSymbol(sym) {
    cur = sym; var fe = $('mkFund'), se = $('mkSeas'); if (!fe || !se) return;
    fe.hidden = true; se.hidden = true;
    RL.historyMonthly([sym]).then(function (H) { if (cur !== sym) return; var x = H[sym]; var html = seasHTML(sym, x && x.points); se.innerHTML = html; se.hidden = !html; });
    if (noFin(sym)) return;
    var p = finCache[sym] || (finCache[sym] = RL.api('/financials/' + encodeURIComponent(sym)));
    p.then(function (j) { if (!j) delete finCache[sym]; /* un fallo (null) no se cachea para siempre: la próxima vez se reintenta */ if (cur !== sym) return; var html = finHTML(sym, j); fe.innerHTML = html; fe.hidden = !html; }, function () { delete finCache[sym]; });
  }
  /* ---------- rotación sectorial ---------- */
  var rotDone = false;
  function rotation() {
    var el = $('mkRot'); if (!el || rotDone) return; rotDone = true;
    el.innerHTML = '<div class="panel-head"><h2>Rotación sectorial</h2><span class="muted">Los 11 sectores del S&amp;P 500 (ETFs SPDR), en dólares</span></div><p class="an-note">Cargando…</p>';
    RL.historyMonthly(SECTORS.map(function (s) { return s[1]; }).concat('^GSPC')).then(function (H) {
      function r(sym, n) { var p = H[sym] && H[sym].points; if (!p || p.length <= n) return null; var a = p[p.length - 1 - n][1], b = p[p.length - 1][1]; return a > 0 ? b / a - 1 : null; }
      var spx = { r1: r('^GSPC', 1), r3: r('^GSPC', 3), r6: r('^GSPC', 6), r12: r('^GSPC', 12) };
      var rows = SECTORS.map(function (s) { var o = { name: s[0], sym: s[1], r1: r(s[1], 1), r3: r(s[1], 3), r6: r(s[1], 6), r12: r(s[1], 12) }; o.rs = o.r12 != null && spx.r12 != null ? (1 + o.r12) / (1 + spx.r12) - 1 : null; return o; })
        .filter(function (o) { return o.r3 != null; }).sort(function (a, b) { return b.r3 - a.r3; });
      if (!rows.length) { el.innerHTML = el.innerHTML.replace('Cargando…', 'Sin datos por ahora.'); return; }
      var cap = Math.max.apply(null, rows.map(function (o) { return Math.abs(o.rs || 0); }).concat([0.05]));
      var c = function (v) { return '<td class="num ' + (v == null ? '' : v >= 0 ? 'gain' : 'loss') + '">' + (v == null ? '—' : pct(v)) + '</td>'; };
      el.innerHTML = '<div class="panel-head"><h2>Rotación sectorial</h2><span class="muted">Los 11 sectores del S&amp;P 500 (ETFs SPDR), en dólares · ordenados por 3 meses</span></div><div class="an-tw"><table class="an-tb mkf-t"><thead><tr><th scope="col">Sector</th><th scope="col">1 mes</th><th scope="col">3 meses</th><th scope="col">6 meses</th><th scope="col">12 meses</th><th scope="col">Contra el S&amp;P, 12 meses</th></tr></thead><tbody>' +
        rows.map(function (o) { return '<tr><th scope="row">' + esc(o.name) + '<span>' + o.sym + '</span></th>' + c(o.r1) + c(o.r3) + c(o.r6) + c(o.r12) + '<td class="num mkf-rs"><span class="mkf-rb"><i class="' + (o.rs >= 0 ? 'up' : 'dn') + '" style="--w:' + (o.rs == null ? 0 : Math.abs(o.rs) / cap * 50).toFixed(1) + '%"></i></span>' + (o.rs == null ? '—' : (o.rs >= 0 ? '+' : '−') + D.fmt.num(Math.abs(o.rs) * 100, 1) + ' pts') + '</td></tr>'; }).join('') +
        '<tr class="mkf-ref"><th scope="row">S&amp;P 500</th>' + c(spx.r1) + c(spx.r3) + c(spx.r6) + c(spx.r12) + '<td></td></tr></tbody></table></div><p class="an-note">Cierres mensuales ajustados por dividendos; el último mes va al cierre más reciente. Fuerza relativa: cuánto más (o menos) rindió el sector que el S&amp;P 500 en 12 meses.</p>';
    }, function () { el.innerHTML = el.innerHTML.replace('Cargando…', 'Sin datos por ahora.'); });
  }
  doc.addEventListener('campo:mk-symbol', function (e) { var s = e && e.detail && e.detail.sym; if (s) onSymbol(s); rotation(); });
})();
