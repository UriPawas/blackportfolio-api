/* Portify · Centro de Control · 4. Producto, retención e IA: embudo de activación, cohortes, uso de módulos y economía de la IA. */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt;

  function card(title, body, right) { return h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: title }), h('span', { class: 'sp' }), right || null), h('div', { class: 'card-b' }, body)); }
  function kpi(l, v, s, cls) { return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: l }), h('span', { class: 'kpi-v num' + (cls ? ' ' + cls : ''), text: v }), s ? h('span', { class: 'kpi-s', text: s }) : null); }
  function th(cols) { return h('thead', null, h('tr', null, cols.map(function (c) { var r = c.charAt(0) === '>'; return h('th', { class: r ? 'r' : '', scope: 'col', text: r ? c.slice(1) : c }); }))); }
  function td(t, cls) { return h('td', { class: cls || '' }, t); }

  function funnel(d) {
    var top = d.steps[0] ? d.steps[0].count : 0, t = d.timeToFirstPortfolioHours;
    return card('Embudo de activación', h('div', { class: 'grid' },
      d.steps.map(function (s, i) {
        var kind = i === d.steps.length - 1 ? 'ok' : '';
        return h('div', { class: 'bar-row' }, h('span', { text: s.label }), A.bar(top ? 100 * s.count / top : 0, kind), h('span', { class: 'num', text: f.n(s.count) + ' · ' + f.pct(s.pctOfTotal) }));
      }),
      h('div', { class: 'stat-list' }, h('div', null, h('span', { text: 'Tiempo al primer portafolio (mediana)' }), h('b', { class: 'num', text: t.median == null ? '—' : (t.median < 48 ? t.median + ' h' : Math.round(t.median / 24) + ' d') })),
        h('div', null, h('span', { text: 'Rango intercuartil' }), h('b', { class: 'num', text: t.p25 == null ? '—' : t.p25 + ' – ' + t.p75 + ' h' })), h('div', null, h('span', { text: 'Muestras' }), h('b', { class: 'num', text: String(t.samples) }))),
      h('p', { class: 'muted', text: d.note })));
  }

  function cohorts(d) {
    var rows = d.weekly, n = rows.reduce(function (m, r) { return Math.max(m, r.retentionPct.length); }, 0), cols = Math.min(n, 9);
    var head = h('div', { class: 'hm-r', css: { '--n': cols } }, h('span', { class: 'hm-h', text: 'Cohorte' }), h('span', { class: 'hm-h', text: 'Altas' }), Array.apply(null, Array(cols)).map(function (_, i) { return h('span', { class: 'hm-h', text: 'S' + i }); }));
    var grid = h('div', { class: 'hm', role: 'table', 'aria-label': 'Retención semanal por cohorte de alta' }, head, rows.map(function (r) {
      return h('div', { class: 'hm-r', role: 'row', css: { '--n': cols } }, h('span', { class: 'hm-l', text: f.date(r.cohort + 'T12:00:00') }), h('span', { class: 'hm-l num', text: String(r.size) }),
        r.retentionPct.slice(0, cols).map(function (p) { return p == null ? h('span', { class: 'hm-c na', text: '·' }) : h('span', { class: 'hm-c num' + (p > 55 ? ' hi' : ''), css: { '--v': Math.min(85, p) }, text: Math.round(p) + '' }); }));
    }));
    var pill = function (l, v, e) { return h('div', null, h('b', { class: 'num', text: v == null ? '—' : f.pct(v) }), h('span', { text: l + ' · ' + e + ' cuentas' })); };
    return card('Retención por cohorte', h('div', { class: 'grid' }, h('div', { class: 'kpi-3' }, pill('D1', d.d1Pct, d.eligible.d1), pill('D7', d.d7Pct, d.eligible.d7), pill('D30', d.d30Pct, d.eligible.d30)),
      rows.length ? grid : A.empty('Sin cohortes todavía', 'La telemetría diaria empezó' + (d.telemetryStartsOn ? ' el ' + d.telemetryStartsOn : ' hace poco') + ': las cohortes se llenan con los días.'),
      h('p', { class: 'muted', text: 'Cada celda es el % de la cohorte con actividad en esa semana (S0 = semana del alta). «·» = periodo futuro o anterior a la telemetría.' })));
  }

  function features(d) {
    var c = h('canvas', { role: 'img', 'aria-label': 'Usuarios activos por día' }), max = Math.max.apply(null, [1].concat(d.events.map(function (e) { return e.count; })));
    var line = card('Usuarios activos por día', d.dauSeries.length ? h('div', { class: 'chart sm' }, c) : A.empty('Sin actividad registrada aún'));
    if (d.dauSeries.length) A.chart(c, function (cl) {
      return { type: 'line', data: { labels: d.dauSeries.map(function (r) { return r.day.slice(5); }), datasets: [{ label: 'Usuarios', data: d.dauSeries.map(function (r) { return r.users; }), borderColor: cl.accent, backgroundColor: cl.accent, tension: 0.3, pointRadius: 2 }] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false } }, scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: cl.grid }, ticks: { precision: 0 } } } } };
    });
    var use = card('Uso de módulos de Campo (' + d.days + ' d)', d.events.length ? h('div', { class: 'grid' }, d.events.map(function (e) { return h('div', { class: 'bar-row' }, h('span', { text: e.event }), A.bar(100 * e.count / max), h('span', { class: 'num', text: f.n(e.count) + ' · ' + e.users + ' usr' })); })) : A.empty('Sin eventos', 'Los 10 eventos de Campo se llenan cuando la gente usa la app.'),
      d.routes.length ? h('span', { class: 'muted', text: 'Sección más vista: ' + d.routes[0].route }) : null);
    return h('div', { class: 'grid g12' }, line, use);
  }

  function ai(d) {
    var t = d.totals, s = d.saved, m = d.margin, c = h('canvas', { role: 'img', 'aria-label': 'Costo diario de IA' });
    var tbl = function (rows, label, key) {
      return h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th([label, '>Llamadas', '>Caché', '>Costo']), h('tbody', null, rows.length ? rows.map(function (r) { return h('tr', null, td(r[key]), td(f.n(r.calls), 'r num'), td(f.n(r.cacheHits), 'r num'), td(f.usdv(r.costUsd, 4), 'r num')); }) : h('tr', null, h('td', { colspan: 4 }, A.empty('Sin llamadas'))))));
    };
    var plans = Object.keys(m.byPlan);
    var out = [
      h('div', { class: 'grid g4' }, kpi('Costo de IA (' + d.days + ' d)', f.usdv(t.costUsd, 2), f.n(t.tokens) + ' tokens'), kpi('Llamadas', f.n(t.calls), t.errors + ' con error'),
        kpi('Aciertos de caché', f.pct(t.cacheHitRatePct), f.n(t.cacheHits) + ' respuestas sin costo'), kpi('Ahorro estimado', f.usdv(s.estimatedSavedUsd, 2), 'aciertos × costo medio ' + f.usdv(s.avgCallCostUsd, 4))),
      h('div', { class: 'grid g12' }, card('Costo diario', d.daily.length ? h('div', { class: 'chart sm' }, c) : A.empty('Sin gasto registrado')),
        card('Margen bruto por plan (30 d)', h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Plan', '>MRR neto', '>Comisión', '>IA', '>Margen']),
          h('tbody', null, plans.map(function (p) { var r = m.byPlan[p]; return h('tr', null, td(p), td(f.usdv(r.netMrrUsd), 'r num'), td(f.usdv(r.stripeFeesUsd), 'r num'), td(f.usdv(r.aiCostUsd, 2), 'r num'), td(r.grossMarginPct == null ? f.usdv(r.marginUsd) : f.pct(r.grossMarginPct), 'r num ' + (r.marginUsd < 0 ? 'loss' : ''))); }))), h('p', { class: 'muted', text: 'Margen = Net MRR − comisiones de Stripe (tarifa publicada) − costo de IA real. Explorer no aporta MRR: su fila es inversión.' })))),
      h('div', { class: 'grid g3' }, card('Por modelo', tbl(d.byModel, 'Modelo', 'model')), card('Por función', tbl(d.byEndpoint, 'Función', 'endpoint')), card('Por plan', tbl(d.byPlan, 'Plan', 'plan'))),
      card('Usuarios con margen negativo', d.negativeMarginUsers.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Cuenta', 'Tipo', '>MRR neto', '>Costo IA', '>Margen']), h('tbody', null, d.negativeMarginUsers.map(function (u) {
        return h('tr', { data: { open: 1 }, tabindex: 0, on: { click: function () { if (u.uid) A.go('#/clients/' + u.uid); } } }, td(u.uid || 'oculto'), td(A.chip(u.plan + (u.kind === 'subsidized' ? ' · subsidiado' : ''), u.kind === 'paying' ? 'bad' : 'warn')), td(f.usdv(u.netMrrUsd), 'r num'), td(f.usdv(u.aiCostUsd, 2), 'r num'), td(f.usdv(u.marginUsd, 2), 'r num loss'));
      })))) : A.empty('Nadie cuesta más de lo que aporta', 'Se revisan los últimos 30 días.'))
    ];
    if (d.daily.length) A.chart(c, function (cl) {
      return { type: 'bar', data: { labels: d.daily.map(function (r) { return r.day.slice(5); }), datasets: [{ label: 'USD', data: d.daily.map(function (r) { return r.costUsd; }), backgroundColor: cl.accent, borderRadius: 3 }] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (x) { return f.usdv(x.parsed.y, 4); } } } }, scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: cl.grid }, ticks: { callback: function (v) { return '$' + v; } } } } } };
    });
    return out;
  }

  A.register('product', {
    title: 'Producto, retención e IA',
    async render(ctx) {
      var want = ['/product/funnel', '/product/cohorts', '/product/features?days=30'].concat(A.can('ai.read') ? ['/ai-economics?days=30'] : []);
      var r = await Promise.all(want.map(function (p) { return A.api(p); }));
      A.mount(ctx.view, h('div', { class: 'grid g12' }, funnel(r[0]), cohorts(r[1])), features(r[2]),
        h('h2', { class: 'sec-t', text: 'Economía de la IA' }), r[3] ? ai(r[3]) : A.empty('Sin permiso para ver la economía de la IA', 'Tu rol no incluye finanzas.'));
    }
  });
})();
