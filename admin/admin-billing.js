/* Portify · Centro de Control · 3. Facturación & Stripe: MRR neto, Waterfall, cobro efectivo, dunning y conciliación. */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt, range = '30d', sub = 'subs', st = { status: '', page: 1, refunded: false };

  function kpi(l, v, s, cls) { return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: l }), h('span', { class: 'kpi-v num' + (cls ? ' ' + cls : ''), text: v }), s ? h('span', { class: 'kpi-s', text: s }) : null); }
  function th(cols) { return h('thead', null, h('tr', null, cols.map(function (c) { var r = c.charAt(0) === '>'; return h('th', { class: r ? 'r' : '', scope: 'col', text: r ? c.slice(1) : c }); }))); }
  function td(t, cls) { return h('td', { class: cls || '' }, t); }
  var SUB_CHIP = { active: 'ok', trialing: 'info', past_due: 'warn', unpaid: 'bad', canceled: '', incomplete: 'warn', incomplete_expired: '' };

  function chart(d) {
    var c = h('canvas', { role: 'img', 'aria-label': 'Waterfall de MRR por periodo' }), m = d.waterfall.movements;
    var legend = h('div', { class: 'legend' }, [['new', 'Nuevo', 'new'], ['expansion', 'Expansión', 'exp'], ['reactivation', 'Reactivación', 'rea'], ['contraction', 'Contracción', 'con'], ['churn', 'Churn', 'chu']].map(function (k) { return h('span', null, h('i', { class: k[2] }), k[1] + ' ' + f.usd(m[k[0]].deltaCents) + ' (' + m[k[0]].count + ')'); }));
    var card = h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'MRR Waterfall' }), h('span', { class: 'sp' }), h('span', { class: 'muted', text: 'Neto del periodo ' + f.usd(d.waterfall.netNewMrrCents) })),
      h('div', { class: 'card-b' }, legend, d.series.length ? h('div', { class: 'chart' }, c) : A.empty('Sin movimientos de MRR en este rango', 'Llegan con el webhook de Stripe o con sync-stripe.')));
    if (d.series.length) A.chart(c, function (cl) {
      var S = d.series, ds = function (k, label, color) { return { label: label, data: S.map(function (r) { return r[k] / 100; }), backgroundColor: color, borderRadius: 3, stack: 's' }; };
      return { type: 'bar', data: { labels: S.map(function (r) { return r.period; }), datasets: [ds('new', 'Nuevo', cl.neu), ds('expansion', 'Expansión', cl.exp), ds('reactivation', 'Reactivación', cl.rea), ds('contraction', 'Contracción', cl.con), ds('churn', 'Churn', cl.chu)] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (x) { return x.dataset.label + ': ' + f.usdv(x.parsed.y); } } } }, scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, grid: { color: cl.grid }, ticks: { callback: function (v) { return '$' + v; } } } } } };
    });
    return card;
  }

  function pager(r, go) {
    var pages = Math.max(1, Math.ceil(r.total / r.pageSize));
    return h('div', { class: 'pager' }, h('span', { text: f.n(r.total) + ' registros · página ' + r.page + ' de ' + pages }),
      h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Anterior', disabled: r.page <= 1, on: { click: function () { st.page--; go(); } } }),
      h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Siguiente', disabled: r.page >= pages, on: { click: function () { st.page++; go(); } } }));
  }
  function who(row) { return h('div', { class: 'who-c' }, h('b', { text: row.email || row.uid || '—' }), h('span', { text: row.uid ? '' : '' })); }

  var VIEWS = {
    async subs(box) {
      var sel = h('select', { class: 'sel', 'aria-label': 'Estado', on: { change: function (e) { st.status = e.target.value; st.page = 1; VIEWS.subs(box); } } },
        [['', 'Todos los estados'], ['active', 'Activas'], ['past_due', 'Pago pendiente'], ['trialing', 'En prueba'], ['canceled', 'Canceladas'], ['unpaid', 'Impagas']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: st.status === o[0] }); }));
      var r = await A.api('/billing/subscriptions?page=' + st.page + (st.status ? '&status=' + st.status : ''));
      A.mount(box, h('div', { class: 'row' }, sel), r.subscriptions.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Cliente', 'Plan', 'Estado', '>MRR bruto', '>MRR neto', 'Descuento', 'Renueva']),
        h('tbody', null, r.subscriptions.map(function (s) {
          return h('tr', { data: { open: 1 }, tabindex: 0, on: { click: function () { if (s.uid) A.go('#/clients/' + s.uid); } } }, td(who(s)), td(s.plan ? s.plan + (s.cycle === 'yearly' ? ' · anual' : '') : '—'), td(A.chip(s.status, SUB_CHIP[s.status])), td(f.usd(s.grossMrrCents), 'r num'), td(f.usd(s.netMrrCents), 'r num'),
            td(s.discountKind ? (s.discountKind === 'percent' ? s.discountPercent + ' %' : 'fijo') + (s.promo ? ' · código' : '') : '—'), td(s.cancelAtPeriodEnd ? 'Cancela ' + f.date(s.currentPeriodEnd) : f.date(s.currentPeriodEnd), 'nw'));
        })))) : A.empty('Sin suscripciones en el libro', 'Ejecuta «sync-stripe» en Conciliación para traer el historial.'), pager(r, function () { VIEWS.subs(box); }));
    },
    async invoices(box) {
      var sel = h('select', { class: 'sel', 'aria-label': 'Estado', on: { change: function (e) { st.status = e.target.value; st.page = 1; VIEWS.invoices(box); } } },
        [['', 'Todas'], ['paid', 'Pagadas'], ['open', 'Abiertas'], ['uncollectible', 'Incobrables'], ['void', 'Anuladas']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: st.status === o[0] }); }));
      var chk = h('input', { type: 'checkbox', checked: st.refunded, on: { change: function (e) { st.refunded = e.target.checked; st.page = 1; VIEWS.invoices(box); } } });
      var r = await A.api('/billing/invoices?page=' + st.page + (st.status ? '&status=' + st.status : '') + (st.refunded ? '&refunded=true' : ''));
      A.mount(box, h('div', { class: 'row' }, sel, h('label', { class: 'check' }, chk, h('span', { text: 'Solo con reembolso' }))), r.invoices.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Fecha', 'Cliente', 'Estado', '>Cobrado', '>Reembolso', '>Descuento', '>Comisión']),
        h('tbody', null, r.invoices.map(function (i) {
          return h('tr', { data: { open: 1 }, tabindex: 0, on: { click: function () { if (i.uid) A.go('#/clients/' + i.uid); } } }, td(f.date(i.createdAt), 'nw'), td(who(i)), td(A.chip(i.status, i.status === 'paid' ? 'ok' : i.status === 'open' ? 'warn' : '')), td(f.usd(i.amountPaidCents), 'r num'),
            td(i.refundedCents ? f.usd(i.refundedCents) : '—', 'r num'), td(i.discountCents ? f.usd(i.discountCents) : '—', 'r num'), td(h('span', { text: (i.feeEstimated ? '≈ ' : '') + f.usd(i.feeCents), title: i.feeEstimated ? 'Estimada con la tarifa publicada: sync-stripe trae la real.' : 'Comisión real de Stripe' }), 'r num'));
        })))) : A.empty('Sin facturas'), pager(r, function () { VIEWS.invoices(box); }));
    },
    async dunning(box) {
      var r = await A.api('/billing/dunning');
      A.mount(box, r.queue.length ? h('div', { class: 'grid' }, h('p', { class: 'muted', text: f.usd(r.totalDueCents) + ' por recuperar en ' + r.queue.length + ' facturas. Stripe reintenta solo; el recordatorio avisa en la app y por correo.' }),
        h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Cliente', 'Plan', '>Monto', '>Intento', 'Siguiente intento', 'Motivo', '']),
          h('tbody', null, r.queue.map(function (q) {
            return h('tr', null, td(who(q)), td(q.plan || '—'), td(f.usd(q.amountDueCents), 'r num'), td(String(q.attempt), 'r num'), td(q.nextAttemptAt ? f.date(q.nextAttemptAt) : '—', 'nw'), td(q.failureCode || '—'),
              td(h('div', { class: 'row' }, A.can('billing.write') ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Recordar', on: { click: async function (e) {
                var b = e.currentTarget; b.disabled = true;
                try { var x = await A.api('/billing/dunning/' + encodeURIComponent(q.invoiceId) + '/remind', { method: 'POST' }); A.toast(x.emailSent ? 'Recordatorio enviado (app y correo).' : 'Aviso en la app enviado; el correo no salió (SMTP).'); } catch (er) { A.toast(A.errText(er), 'err'); }
                b.disabled = false; } } }) : null, q.hostedInvoiceUrl ? h('a', { class: 'lnk xs', href: q.hostedInvoiceUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Factura' }) : null)));
          }))))) : A.empty('Sin cobros fallidos', 'Cuando un cobro falle aparecerá aquí con su recordatorio en un clic.'));
    },
    async webhooks(box) {
      var r = await A.api('/billing/webhooks'), C = { processed: 'ok', stale: 'info', orphan: 'warn', error: 'bad', legacy: '' };
      A.mount(box, h('div', { class: 'row' }, Object.keys(r.counts7d).map(function (k) { return A.chip(k + ' · ' + r.counts7d[k], C[k]); }), h('span', { class: 'muted', text: 'últimos 7 días' })),
        r.events.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Recibido', 'Evento', 'Estado', 'Objeto', 'Detalle']),
          h('tbody', null, r.events.map(function (e) { return h('tr', null, td(f.dt(e.receivedAt), 'nw'), td(h('span', { class: 'mono', text: e.type })), td(A.chip(e.status, C[e.status])), td(e.invoiceId || e.subscriptionId || '—', 'mono'), td(e.error || (e.summary && e.summary.movement ? 'MRR: ' + e.summary.movement : e.status === 'stale' ? 'Llegó fuera de orden: el plan no se tocó, el dinero sí se registró.' : '—'))); })))) : A.empty('Sin eventos'));
    },
    async sync(box) {
      var days = h('input', { class: 'inp', type: 'number', min: 1, max: 730, value: 90, 'aria-label': 'Días hacia atrás' }), fix = h('input', { type: 'checkbox' }), out = h('div', { class: 'grid' });
      var run = async function (dry) {
        out.textContent = ''; A.mount(out, A.skeleton(2));
        try {
          var r = await A.api('/billing/sync-stripe', { method: 'POST', body: { dryRun: dry, sinceDays: +days.value || 90, fixPlans: fix.checked }, stepUp: !dry });
          A.mount(out, h('div', { class: 'grid g3' }, [['Suscripciones', r.subscriptions], ['Facturas', r.invoices]].map(function (g) { return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: g[0] + ' · ' + (r.dryRun ? 'simulacro' : 'aplicado') }), h('div', { class: 'stat-list' }, Object.keys(g[1]).map(function (k) { return h('div', null, h('span', { text: { missing: 'Faltan en la base', drift: 'Con deriva', orphan: 'Sin usuario', ok: 'Cuadran', updated: 'Distintas' }[k] || k }), h('b', { class: 'num', text: String(g[1][k]) })); }))); }),
            h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: 'Otros' }), h('div', { class: 'stat-list' }, h('div', null, h('span', { text: 'Planes con deriva' }), h('b', { class: 'num', text: String(r.planDrift) })), h('div', null, h('span', { text: 'Comisiones traídas' }), h('b', { class: 'num', text: String(r.feesFilled) }))))),
            r.samples.length ? h('div', { class: 'tl' }, r.samples.map(function (s) { return h('div', null, h('div', { class: 'meta' }, A.chip(s.kind, 'warn'), h('span', { class: 'mono', text: s.id })), h('p', { text: s.detail })); })) : null);
          if (!dry) A.toast('Conciliación aplicada (quedó en la bitácora).');
        } catch (e) { if (e.message === 'cancelled') { A.clear(out); return; } A.mount(out, A.errBox(e)); }
      };
      A.mount(box, h('p', { class: 'muted', text: 'Compara Stripe con PostgreSQL: trae suscripciones, facturas y comisiones, y detecta derivas de plan. El simulacro no escribe nada; aplicar pide tu código 2FA.' }),
        h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', { text: 'Días hacia atrás' }), days), h('label', { class: 'check' }, fix, h('span', { text: 'Corregir también el plan de quien derive' })), h('span', { class: 'sp' }),
          A.can('billing.write') ? h('button', { class: 'btn btn-secondary', type: 'button', text: 'Simular', on: { click: function () { run(true); } } }) : null, A.can('billing.write') ? h('button', { class: 'btn btn-primary', type: 'button', text: 'Aplicar', on: { click: function () { run(false); } } }) : null), out);
    }
  };

  A.register('billing', {
    title: 'Facturación & Stripe',
    async render(ctx) {
      var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Rango', css: { '--n': 3, '--i': ['30d', '90d', '12m'].indexOf(range) } }, h('span', { class: 'seg-pill', aria: { hidden: 'true' } }),
        [['30d', '30 días'], ['90d', '90 días'], ['12m', '12 meses']].map(function (r) { return h('button', { type: 'button', aria: { pressed: String(range === r[0]) }, text: r[1], on: { click: function () { range = r[0]; ctx.reload(); } } }); }));
      A.mount(ctx.controls, seg);
      var d = await A.api('/billing/summary?range=' + range), m = d.mrr, c = d.cash;
      var box = h('div', { class: 'card-b' });
      /* Conciliación llama a sync-stripe (billing.write): quien no puede escribir no ve una pestaña que solo le daría 403 */
      var tabs = [['subs', 'Suscripciones'], ['invoices', 'Facturas y reembolsos'], ['dunning', 'Dunning'], ['webhooks', 'Webhooks']].concat(A.can('billing.write') ? [['sync', 'Conciliación']] : []);
      if (sub === 'sync' && !A.can('billing.write')) sub = 'subs';
      var nav = h('div', { class: 'filters', role: 'group', 'aria-label': 'Sección' }, tabs.map(function (t) { return h('button', { type: 'button', text: t[1], aria: { pressed: String(sub === t[0]) }, on: { click: function (e) { sub = t[0]; st.page = 1; st.status = ''; A.$$('button', nav).forEach(function (b) { b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); go(); } } }); }));
      var go = function () { A.mount(box, A.skeleton(2)); VIEWS[sub](box).catch(function (e) { A.mount(box, A.errBox(e, go)); }); };
      A.mount(ctx.view,
        h('div', { class: 'grid g4' }, kpi('Net MRR', f.usd(m.netMrrCents), 'Bruto ' + f.usd(m.grossMrrCents)), kpi('ARR', f.usd(m.arrCents), 'ARPA ' + f.usd(m.arpaCents)),
          kpi('Descuento otorgado', f.usd(m.discountDragCents), m.freeOrDiscounted100 + ' suscripciones al 100 %'), kpi('MRR en riesgo', f.usd(m.atRiskMrrCents), m.pastDue + ' con pago pendiente', m.atRiskMrrCents ? 'warn' : '')),
        h('div', { class: 'grid g4' }, kpi('Cobrado (' + range + ')', f.usd(c.collectedCents), c.paidInvoices + ' facturas pagadas'), kpi('Reembolsos', f.usd(c.refundedCents), 'devueltos en el rango'),
          kpi('Comisiones de Stripe', f.usd(c.stripeFeesCents), c.stripeFeesEstimatedCents ? '≈ ' + f.usd(c.stripeFeesEstimatedCents) + ' estimadas con la tarifa publicada' : 'Reales (balance transactions)'),
          kpi('Efectivo neto', f.usd(c.netCashCents), 'cobrado − reembolsos − comisiones')),
        chart(d), h('div', { class: 'card' }, h('div', { class: 'card-h' }, nav), box));
      go();
    }
  });
})();
