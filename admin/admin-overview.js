/* Portify · Centro de Control · 1. Resumen ejecutivo (North-Star, Waterfall de MRR, mezcla de planes y cola de acción). */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt, range = '30d';

  function kpi(label, value, sub, cls) {
    return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: label }), h('span', { class: 'kpi-v num' + (cls ? ' ' + cls : ''), text: value }), sub ? h('span', { class: 'kpi-s', text: sub }) : null);
  }
  function triple(label, items, sub) {
    return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: label }),
      h('div', { class: 'kpi-3' }, items.map(function (i) { return h('div', null, h('b', { class: 'num', text: f.n(i[1]) }), h('span', { text: i[0] })); })),
      sub ? h('span', { class: 'kpi-s', text: sub }) : null);
  }

  function waterfallCard(d) {
    var m = d.waterfall.movements, c = h('canvas', { role: 'img', 'aria-label': 'MRR Waterfall: nuevo, expansión, reactivación, contracción y churn por periodo' });
    var usd = function (k) { return f.usd(m[k].deltaCents); };
    var card = h('div', { class: 'card' },
      h('div', { class: 'card-h' }, h('h2', { text: 'MRR Waterfall' }), h('span', { class: 'sp' }), h('span', { class: 'muted', text: 'Movimiento neto: ' + f.usd(d.waterfall.netNewMrrCents) })),
      h('div', { class: 'card-b' },
        h('div', { class: 'legend' },
          h('span', null, h('i', { class: 'new' }), 'Nuevo ' + usd('new')), h('span', null, h('i', { class: 'exp' }), 'Expansión ' + usd('expansion')),
          h('span', null, h('i', { class: 'rea' }), 'Reactivación ' + usd('reactivation')), h('span', null, h('i', { class: 'con' }), 'Contracción ' + usd('contraction')),
          h('span', null, h('i', { class: 'chu' }), 'Churn ' + usd('churn'))),
        d.waterfallSeries.length ? h('div', { class: 'chart' }, c) : A.empty('Aún no hay movimientos de MRR', 'Se llenan con cada evento de Stripe; usa «sync-stripe» en Facturación para traer el historial.')));
    if (d.waterfallSeries.length) A.chart(c, function (cl) {
      var S = d.waterfallSeries, ds = function (k, label, color) { return { label: label, data: S.map(function (r) { return r[k] / 100; }), backgroundColor: color, borderRadius: 3, stack: 's' }; };
      return { type: 'bar', data: { labels: S.map(function (r) { return r.period; }), datasets: [ds('new', 'Nuevo', cl.neu), ds('expansion', 'Expansión', cl.exp), ds('reactivation', 'Reactivación', cl.rea), ds('contraction', 'Contracción', cl.con), ds('churn', 'Churn', cl.chu)] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (x) { return x.dataset.label + ': ' + f.usdv(x.parsed.y); } } } },
          scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, grid: { color: cl.grid }, ticks: { callback: function (v) { return '$' + v; } } } } } };
    });
    return card;
  }

  function planMix(u) {
    var order = ['Explorer', 'Investor', 'Advisor Pro', 'Wealth Desk'], rows = order.filter(function (p) { return u.byPlan[p] != null; });
    return h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Mezcla de planes' }), h('span', { class: 'sp' }), h('span', { class: 'muted', text: u.byPlanSum + ' cuentas' })),
      h('div', { class: 'card-b' }, rows.length ? rows.map(function (p) {
        var n = u.byPlan[p], pc = u.total ? 100 * n / u.total : 0;
        return h('div', { class: 'bar-row' }, h('span', { text: p }), A.bar(pc), h('span', { class: 'num', text: f.n(n) + ' · ' + f.pct(pc) }));
      }) : A.empty('Sin usuarios todavía')));
  }

  var TABS = { dunning: 'billing', paying_inactive: 'clients', unverified: 'clients', feedback_sla: 'support', feedback_open: 'support', followups: 'clients', webhook_issues: 'billing', admin_no_2fa: 'system', ledger_incomplete: 'billing' };
  function queue(d) {
    var q = d.actionQueue;
    return h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Cola de acción del fundador' })),
      h('div', { class: 'card-b' }, q.length ? h('div', { class: 'q' }, q.map(function (i) {
        var amt = i.amountCents ? ' · ' + f.usd(i.amountCents) : '';
        return h('button', { type: 'button', class: i.severity, on: { click: function () { A.go('#/' + (TABS[i.kind] || i.tab || 'overview')); } } },
          h('span', { class: 'dot', aria: { hidden: 'true' } }), h('span', { text: i.label + amt }), h('b', { class: 'num', text: f.n(i.count) }));
      })) : A.empty('Todo en orden', 'No hay pendientes que requieran tu atención.')));
  }

  A.register('overview', {
    title: 'Resumen ejecutivo',
    async render(ctx) {
      var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Rango', css: { '--n': 3, '--i': ['30d', '90d', '12m'].indexOf(range) } }, h('span', { class: 'seg-pill', aria: { hidden: 'true' } }),
        [['30d', '30 días'], ['90d', '90 días'], ['12m', '12 meses']].map(function (r) {
          return h('button', { type: 'button', aria: { pressed: String(range === r[0]) }, text: r[1], on: { click: function () { range = r[0]; ctx.reload(); } } });
        }));
      A.mount(ctx.controls, seg);
      var d = ctx.first && range === '30d' ? ctx.first : await A.api('/overview?range=' + range), u = d.users, r = d.revenue;
      A.badges({ billing: (d.actionQueue.filter(function (i) { return i.kind === 'dunning' || i.kind === 'webhook_issues'; }).reduce(function (a, i) { return a + i.count; }, 0)),
        support: (d.actionQueue.filter(function (i) { return i.kind === 'feedback_sla'; }).reduce(function (a, i) { return a + i.count; }, 0)) });
      A.mount(ctx.view,
        h('div', { class: 'grid g4' },
          triple('Usuarios activos', [['Hoy (DAU)', u.dau], ['7 días (WAU)', u.wau], ['30 días (MAU)', u.mau]], 'sobre ' + f.n(u.total) + ' cuentas (sin la demo)'),
          triple('Inactivos', [['> 7 días', u.inactive7], ['> 14 días', u.inactive14], ['> 30 días', u.inactive30]], 'sin actividad real en el servidor'),
          h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: 'Salud de cuentas' }), h('div', { class: 'stat-list' },
            [['Verificaron correo', u.verified], ['2FA activo', u.withTwofa], ['Crearon portafolio', u.withPortfolio], ['Altas en ' + (range === '12m' ? '12 meses' : range.replace('d', ' días')), u.newInRange]].map(function (x) {
              return h('div', null, h('span', { text: x[0] }), h('b', { class: 'num', text: f.n(x[1]) + (u.total && x[0] !== 'Altas en ' + (range === '12m' ? '12 meses' : range.replace('d', ' días')) ? ' · ' + f.pct(100 * x[1] / u.total) : '') }));
            }))),
          kpi('Clientes de pago', f.n(r.payingCustomers), 'Conversión a pago ' + f.pct(r.conversionFreeToPaidPct) + (r.freeOrDiscounted100 ? ' · ' + r.freeOrDiscounted100 + ' con 100 % de descuento' : ''))),
        h('div', { class: 'grid g4' },
          kpi('Net MRR', f.usd(r.netMrrCents), 'Bruto ' + f.usd(r.grossMrrCents) + ' · descuento ' + f.usd(r.discountDragCents)),
          kpi('ARR', f.usd(r.arrCents), 'ARPA ' + f.usd(r.arpaCents) + ' / mes'),
          kpi('MRR en riesgo', f.usd(r.atRiskMrrCents), r.pastDue + ' con pago pendiente · ' + f.usd(r.cancellingMrrCents) + ' cancelan al fin del periodo', r.atRiskMrrCents > 0 ? 'warn' : ''),
          kpi('Margen bruto IA (30 d)', f.pct(d.ai.grossMarginPct), 'Costo IA ' + f.usdv(d.ai.costUsd30d, 2) + ' · ' + f.n(d.ai.calls30d) + ' llamadas · caché ' + f.pct(d.ai.cacheHitRatePct))),
        h('div', { class: 'grid g12' }, waterfallCard(d), planMix(u)),
        queue(d));
    }
  });
})();
