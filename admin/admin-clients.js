/* Portify · Centro de Control · 2. Clientes & CRM 360°: tabla con filtros en el servidor y cajón del cliente.
   Privacy-Safe: solo CONTEOS y divisas de los portafolios; jamás tickers, cantidades, precios ni saldos. */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt;
  var PLANS = ['Explorer', 'Investor', 'Advisor Pro', 'Wealth Desk'];
  var STAGES = [['', 'Todas las etapas'], ['lead', 'Lead'], ['onboarding', 'Onboarding'], ['active_free', 'Activo gratis'], ['trial_beta', 'Beta'], ['paying', 'De pago'], ['at_risk', 'En riesgo'], ['churned', 'Perdido'], ['vip', 'VIP']];
  var QUICK = [['all', 'Todos'], ['active7', 'Activos 7 d'], ['inactive14', 'Inactivos > 14 d'], ['paying', 'De pago'], ['at_risk', 'En riesgo'], ['no2fa', 'Sin 2FA'], ['unverified', 'Sin verificar']];
  var st = { filter: 'all', q: '', plan: '', stage: '', page: 1, sort: 'lastSeen', dir: 'desc' };

  function opt(v, t, sel) { return h('option', { value: v, text: t, selected: sel }); }
  function cell(t, cls) { return h('td', { class: cls || '' }, t); }

  /* ───────────── lista ───────────── */
  async function list(box, ctx) {
    A.mount(box, A.skeleton(3));
    var body = { filter: st.filter, q: st.q, plan: st.plan || undefined, stage: st.stage || undefined, page: st.page, pageSize: 25, sort: st.sort, dir: st.dir };
    var r = await A.api('/clients/query', { method: 'POST', body: body });
    var pages = Math.max(1, Math.ceil(r.total / r.pageSize));
    var th = function (label, key, cls) { return h('th', { class: cls || '', scope: 'col' }, key ? h('button', { class: 'lnk', type: 'button', text: label + (st.sort === key ? (st.dir === 'asc' ? ' ↑' : ' ↓') : ''), on: { click: function () { st.dir = st.sort === key && st.dir === 'desc' ? 'asc' : 'desc'; st.sort = key; st.page = 1; list(box, ctx); } } }) : label); };
    A.mount(box, r.clients.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, th('Cliente', 'email'), th('Plan'), th('Etapa'), th('MRR', null, 'r'), th('Último acceso', 'lastSeen'), th('Alta', 'created'), th('Portafolios', null, 'r'), th('Seguridad'))),
      h('tbody', null, r.clients.map(function (c) {
        return h('tr', { data: { open: c.uid }, tabindex: 0, role: 'link', 'aria-label': 'Abrir ' + (c.email || c.uid), on: { click: function () { A.go('#/clients/' + c.uid); }, keydown: function (e) { if (e.key === 'Enter') A.go('#/clients/' + c.uid); } } },
          cell(h('div', { class: 'who-c' }, h('b', { text: c.name || c.email || c.uid }), h('span', { text: c.name ? c.email : c.uid }))),
          cell(A.chip(c.plan, c.isPaying ? 'ok' : '')), cell(A.stageChip(c.stage)), cell(c.netMrrCents ? f.usd(c.netMrrCents) : '—', 'r num'),
          cell(h('span', { text: f.ago(c.lastSeenAt), title: f.dt(c.lastSeenAt) }), 'nw'), cell(f.date(c.createdAt), 'nw'),
          cell(c.portfolios.count ? c.portfolios.count + ' · ' + c.portfolios.positions + ' pos.' : '—', 'r num nw'),
          cell(h('span', { class: 'row' }, c.twofa ? A.chip('2FA', 'ok') : A.chip('Sin 2FA', 'warn'), c.verified ? null : A.chip('Sin verificar', 'bad'))));
      })))) : A.empty('Sin resultados', 'Prueba con otro filtro o búsqueda.'),
      h('div', { class: 'pager' }, h('span', { text: f.n(r.total) + ' clientes · página ' + r.page + ' de ' + pages }),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Anterior', disabled: r.page <= 1, on: { click: function () { st.page--; list(box, ctx); } } }),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Siguiente', disabled: r.page >= pages, on: { click: function () { st.page++; list(box, ctx); } } })));
  }

  /* ───────────── cajón 360° ───────────── */
  async function openClient(uid) {
    var dr = A.drawer.open('Cliente');
    try {
      var d = await A.api('/clients/' + encodeURIComponent(uid)); if (!A.drawer.alive(dr)) return;
      document.getElementById('drawerTitle').textContent = d.name || d.email || d.uid;
      A.mount(dr.head, h('div', { class: 'row' }, A.chip(d.plan, d.plan !== 'Explorer' ? 'ok' : ''), A.stageChip(d.stage), d.verified ? A.chip('Correo verificado', 'ok') : A.chip('Sin verificar', 'bad'), d.twofa ? A.chip('2FA', 'ok') : A.chip('Sin 2FA', 'warn'), d.role === 'admin' ? A.chip('Admin', 'accent') : null),
        d.name ? h('span', { class: 'muted', text: d.email }) : null);
      var tabs = [['profile', 'Perfil & CRM', profile], ['billing', 'Facturación', billing], ['usage', 'Uso & IA', usage], ['support', 'Soporte', support], ['security', 'Seguridad', security]];
      var show = function (i) {
        A.$$('button', dr.tabs).forEach(function (b, j) { b.setAttribute('aria-selected', String(i === j)); });
        /* tras guardar CRM, plan o 2FA se repinta TAMBIÉN la tabla (A.reload reabre el cajón por el hash); antes la fila seguía con el plan y los chips viejos */
        A.mount(dr.body, tabs[i][2](d, function () { A.reload(); })); dr.body.scrollTop = 0;
      };
      A.mount(dr.tabs, tabs.map(function (t, i) { return h('button', { type: 'button', role: 'tab', text: t[1], on: { click: function () { show(i); } } }); })); dr.tabs.setAttribute('role', 'tablist');
      show(0);
    } catch (e) { if (A.drawer.alive(dr)) A.mount(dr.body, A.errBox(e, function () { openClient(uid); })); }
  }

  function kv(rows) { var dl = h('dl', { class: 'kv' }); rows.forEach(function (r) { if (r[1] == null || r[1] === '') return; dl.appendChild(h('dt', { text: r[0] })); dl.appendChild(h('dd', null, r[1])); }); return dl; }

  function profile(d, reload) {
    var p = d.portfolio, b = d.billing, c = d.crm, wrap = h('div', { class: 'grid' });
    var grant = b.compGrant ? 'Cortesía ' + b.compGrant.plan + (b.compGrant.expiresAt ? ' hasta ' + f.date(b.compGrant.expiresAt) : ' sin vencimiento') : (b.betaGrant ? 'Beta ' + b.betaGrant.plan + (b.betaGrant.expired ? ' (vencida)' : ' hasta ' + f.date(b.betaGrant.expiresAt)) : null);
    wrap.appendChild(kv([['Alta', f.date(d.createdAt)], ['Último acceso', f.ago(d.lastSeenAt) + (d.daysInactive != null ? ' · ' + d.daysInactive + ' d sin actividad' : '')], ['Acceso con', d.provider], ['Plan', d.plan + (d.storedPlan !== d.plan ? ' (guardado: ' + d.storedPlan + ')' : '')],
      ['Estado de cobro', b.status], ['Acceso especial', grant],
      ['Portafolios', p ? p.portfolios + ' · ' + p.positions + ' posiciones · ' + p.transactions + ' movimientos' : 'Sin portafolio'], ['Divisas', p && p.currencies.length ? p.currencies.join(' · ') : null], ['Última edición', p ? f.dt(p.updatedAt) : null]]));
    wrap.appendChild(h('p', { class: 'muted', text: 'Por privacidad el panel solo muestra conteos y divisas: nunca emisoras, cantidades ni saldos.' }));

    /* CRM */
    var stage = h('select', { class: 'sel', 'aria-label': 'Etapa' }, opt('', 'Automática (según actividad)', !c.stage), STAGES.slice(1).map(function (s) { return opt(s[0], s[1], c.stage === s[0]); }));
    var tags = h('input', { class: 'inp', value: (c.tags || []).join(', '), placeholder: 'fundador, beta, referido', 'aria-label': 'Etiquetas' });
    var src = h('input', { class: 'inp', value: c.leadSource || '', maxlength: 60, placeholder: 'referido, redes, evento…', 'aria-label': 'Origen' });
    var health = h('input', { class: 'inp', type: 'number', min: 0, max: 100, value: c.healthScore != null ? c.healthScore : '', 'aria-label': 'Salud 0 a 100' });
    var fu = h('input', { class: 'inp', type: 'date', value: c.nextFollowupAt ? c.nextFollowupAt.slice(0, 10) : '', 'aria-label': 'Próximo seguimiento' });
    var owner = h('select', { class: 'sel', 'aria-label': 'Responsable' }, opt('', 'Sin asignar', !c.ownerUid), A.me ? opt(A.me.uid, 'Yo (' + A.me.role + ')', c.ownerUid === A.me.uid) : null,
      c.ownerUid && A.me && c.ownerUid !== A.me.uid ? opt(c.ownerUid, 'Otro (' + c.ownerUid.slice(0, 8) + ')', true) : null);
    var save = h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Guardar CRM', disabled: !A.can('clients.crm_write'), on: { click: async function () {
      try {
        await A.api('/clients/' + d.uid + '/crm', { method: 'PATCH', body: { stage: stage.value || null, ownerUid: owner.value || null, tags: tags.value.split(',').map(function (t) { return t.trim(); }).filter(Boolean), leadSource: src.value || null, healthScore: health.value === '' ? null : +health.value, nextFollowupAt: fu.value ? fu.value + 'T09:00:00Z' : null, clearFollowup: !fu.value } });
        A.toast('CRM actualizado.'); reload();
      } catch (e) { A.toast(A.errText(e), 'err'); }
    } } });
    wrap.appendChild(h('h3', { text: 'Relación con el cliente' }));
    wrap.appendChild(h('div', { class: 'form' }, h('div', { class: 'cols' }, h('label', { class: 'field' }, h('span', { text: 'Etapa' }), stage), h('label', { class: 'field' }, h('span', { text: 'Salud (0–100)' }), health), h('label', { class: 'field' }, h('span', { text: 'Seguimiento' }), fu)),
      h('div', { class: 'cols' }, h('label', { class: 'field' }, h('span', { text: 'Etiquetas' }), tags), h('label', { class: 'field' }, h('span', { text: 'Origen' }), src), h('label', { class: 'field' }, h('span', { text: 'Responsable' }), owner)), h('div', null, save)));

    /* notas */
    var body = h('textarea', { class: 'txt', maxlength: 4000, placeholder: 'Nota interna (el cliente nunca la ve)…', 'aria-label': 'Nueva nota' });
    var kind = h('select', { class: 'sel', 'aria-label': 'Tipo' }, [['note', 'Nota'], ['call', 'Llamada'], ['email', 'Correo'], ['billing', 'Cobro'], ['escalation', 'Escalación']].map(function (k) { return opt(k[0], k[1]); }));
    var pin = h('input', { type: 'checkbox' });
    wrap.appendChild(h('h3', { text: 'Notas internas' }));
    if (A.can('clients.crm_write')) wrap.appendChild(h('div', { class: 'form' }, body, h('div', { class: 'row' }, kind, h('label', { class: 'check' }, pin, h('span', { text: 'Fijar' })), h('span', { class: 'sp' }),
      h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Agregar nota', on: { click: async function () {
        if (!body.value.trim()) return; try { await A.api('/clients/' + d.uid + '/notes', { method: 'POST', body: { body: body.value, kind: kind.value, pinned: pin.checked } }); A.toast('Nota guardada.'); reload(); } catch (e) { A.toast(A.errText(e), 'err'); }
      } } }))));
    wrap.appendChild(d.notes.length ? h('div', { class: 'tl' }, d.notes.map(function (n) { return h('div', { class: n.pinned ? 'pin' : '' }, h('div', { class: 'meta' }, A.chip(n.kind), h('span', { text: n.author || 'equipo' }), h('span', { text: f.dt(n.createdAt) }), n.pinned ? A.chip('Fijada', 'accent') : null), h('p', { text: n.body })); })) : A.empty('Sin notas'));

    /* acciones */
    var acts = h('div', { class: 'acts' });
    if (A.can('clients.plan')) acts.appendChild(h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Cambiar plan', on: { click: function () { changePlan(d, reload); } } }));
    if (A.can('clients.notify')) acts.appendChild(h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Enviar aviso', on: { click: function () { notify(d); } } }));
    if (A.can('clients.revoke_sessions')) acts.appendChild(h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Cerrar sesiones', on: { click: async function () {
      var r = await A.confirm({ title: 'Cerrar todas las sesiones', body: 'La persona tendrá que iniciar sesión de nuevo en todos sus dispositivos.', label: 'Cerrar sesiones', field: { label: 'Motivo (opcional)', type: 'text' } }); if (!r) return;
      try { await A.api('/clients/' + d.uid + '/revoke-sessions', { method: 'POST', body: { reason: r.value }, stepUp: true }); A.toast('Sesiones cerradas.'); } catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); }
    } } }));
    if (A.can('clients.reset_2fa') && d.twofa) acts.appendChild(h('button', { class: 'btn warn btn-sm', type: 'button', text: 'Reiniciar 2FA', on: { click: async function () {
      var r = await A.confirm({ title: 'Reiniciar el 2FA', body: 'Se desactiva su autenticador y deberá activarlo otra vez. Verifica su identidad antes de hacerlo.', label: 'Reiniciar 2FA', danger: true, field: { label: 'Motivo (mín. 5 caracteres)', min: 5 } }); if (!r) return;
      try { await A.api('/clients/' + d.uid + '/reset-2fa', { method: 'POST', body: { reason: r.value }, stepUp: true }); A.toast('2FA reiniciado.'); reload(); } catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); }
    } } }));
    if (A.can('clients.delete') && !d.isDemo) acts.appendChild(h('button', { class: 'btn danger btn-sm', type: 'button', text: 'Eliminar cuenta', on: { click: async function () {
      var r = await A.confirm({ title: 'Eliminar la cuenta por completo', body: 'Borra su perfil, portafolios, CRM y la identidad de Firebase; cancela su suscripción. No se puede deshacer. Escribe su correo para confirmar.', label: 'Eliminar para siempre', danger: true, confirmText: d.email, field: { label: 'Correo de la cuenta', type: 'text' } }); if (!r) return;
      var why = await A.confirm({ title: 'Motivo de la baja', label: 'Eliminar', danger: true, field: { label: 'Motivo (mín. 5 caracteres)', min: 5 } }); if (!why) return;
      try { await A.api('/clients/' + d.uid, { method: 'DELETE', body: { confirmEmail: r.value, reason: why.value }, stepUp: true }); A.toast('Cuenta eliminada.'); A.drawer.close(); A.go('#/clients'); A.reload(); /* sin esto la fila de la cuenta borrada se quedaba en la tabla */ } catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); }
    } } }));
    if (acts.children.length) { wrap.appendChild(h('h3', { text: 'Acciones' })); wrap.appendChild(acts); }
    return wrap;
  }

  async function changePlan(d, reload) {
    var r = await A.dialog(function (box, done) {
      var plan = h('select', { class: 'sel', 'aria-label': 'Plan' }, PLANS.map(function (p) { return opt(p, p, p === d.plan); }));
      var exp = h('input', { class: 'inp', type: 'date', 'aria-label': 'Vence' }), why = h('input', { class: 'inp', maxlength: 200, placeholder: 'Socio fundador, compensación…', 'aria-label': 'Motivo' });
      box.appendChild(h('h2', { text: 'Cambiar plan' }));
      box.appendChild(h('p', { text: 'Sin suscripción de Stripe esto crea una cortesía (con vencimiento opcional) que la beta no pisa. Con suscripción activa te pedirá confirmación.' }));
      box.appendChild(h('form', { class: 'form', on: { submit: function (e) { e.preventDefault(); done({ plan: plan.value, expiresAt: exp.value ? exp.value + 'T23:59:00Z' : null, reason: why.value }); } } },
        h('label', { class: 'field' }, h('span', { text: 'Plan' }), plan), h('label', { class: 'field' }, h('span', { text: 'Vence (opcional)' }), exp), h('label', { class: 'field' }, h('span', { text: 'Motivo' }), why),
        h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancelar', on: { click: function () { done(null); } } }), h('button', { class: 'btn btn-primary', type: 'submit', text: 'Aplicar' }))));
    });
    if (!r) return;
    try { await A.api('/clients/' + d.uid + '/plan', { method: 'PUT', body: Object.assign({}, r, { acknowledgeStripeConflict: false }), stepUp: true }); A.toast('Plan actualizado.'); reload(); }
    catch (e) {
      if (e.detail === 'stripe_subscription_active') {
        var c = await A.confirm({ title: 'Suscripción de Stripe activa', body: 'Este cliente paga con Stripe. Cambiar su plan a mano puede dejarlo distinto de lo que cobra y el próximo evento de Stripe lo revertirá. ¿Continuar de todos modos?', label: 'Continuar', danger: true });
        if (c) return changePlanAck(d, r, reload);
      } else if (e.message !== 'cancelled') A.toast(A.errText(e), 'err');
    }
  }
  async function changePlanAck(d, body, reload) {
    try { await A.api('/clients/' + d.uid + '/plan', { method: 'PUT', body: Object.assign({}, body, { acknowledgeStripeConflict: true }), stepUp: true }); A.toast('Plan actualizado.'); reload(); }
    catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); }
  }

  async function notify(d) {
    var r = await A.dialog(function (box, done) {
      var t = h('input', { class: 'inp', maxlength: 160, 'aria-label': 'Título' }), m = h('textarea', { class: 'txt', maxlength: 400, 'aria-label': 'Mensaje' }), em = h('input', { type: 'checkbox' });
      box.appendChild(h('h2', { text: 'Enviar aviso' }));
      box.appendChild(h('form', { class: 'form', on: { submit: function (e) { e.preventDefault(); if (t.value.trim()) done({ title: t.value, body: m.value, email: em.checked }); } } },
        h('label', { class: 'field' }, h('span', { text: 'Título' }), t), h('label', { class: 'field' }, h('span', { text: 'Mensaje' }), m), h('label', { class: 'check' }, em, h('span', { text: 'Enviar también por correo' })),
        h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancelar', on: { click: function () { done(null); } } }), h('button', { class: 'btn btn-primary', type: 'submit', text: 'Enviar' }))));
    });
    if (!r) return;
    try { var x = await A.api('/clients/' + d.uid + '/notify', { method: 'POST', body: r }); A.toast(r.email ? (x.emailSent ? 'Aviso y correo enviados.' : 'Aviso enviado; el correo no salió (revisa SMTP).') : 'Aviso enviado.'); } catch (e) { A.toast(A.errText(e), 'err'); }
  }

  function billing(d) {
    var b = d.billing, w = h('div', { class: 'grid' });
    w.appendChild(h('h3', { text: 'Suscripciones' }));
    w.appendChild(b.subscriptions.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Plan', 'Estado', 'MRR neto', 'Descuento', 'Renueva'].map(function (t, i) { return h('th', { class: i === 2 ? 'r' : '', text: t }); }))),
      h('tbody', null, b.subscriptions.map(function (s) { return h('tr', null, cell(s.plan + (s.cycle ? ' · ' + (s.cycle === 'yearly' ? 'anual' : 'mensual') : '')), cell(A.chip(s.status, s.status === 'active' ? 'ok' : s.status === 'past_due' ? 'warn' : '')), cell(f.usd(s.netMrrCents), 'r num'),
        cell(s.discountKind ? (s.discountKind === 'percent' ? s.discountPercent + ' %' : 'monto fijo') : '—'), cell(s.cancelAtPeriodEnd ? 'Cancela ' + f.date(s.currentPeriodEnd) : f.date(s.currentPeriodEnd))); })))) : A.empty('Sin suscripciones en el libro', b.hasStripeCustomer ? 'Tiene cliente en Stripe: ejecuta sync-stripe.' : null));
    w.appendChild(h('h3', { text: 'Facturas' }));
    w.appendChild(b.invoices.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Fecha', 'Estado', 'Cobrado', 'Reembolso', 'Descuento'].map(function (t, i) { return h('th', { class: i > 1 ? 'r' : '', text: t }); }))),
      h('tbody', null, b.invoices.map(function (i) { return h('tr', null, cell(f.date(i.createdAt), 'nw'), cell(A.chip(i.status, i.status === 'paid' ? 'ok' : i.status === 'open' && i.attempt ? 'warn' : '')), cell(f.usd(i.amountPaidCents), 'r num'), cell(i.refundedCents ? f.usd(i.refundedCents) : '—', 'r num'), cell(i.discountCents ? f.usd(i.discountCents) : '—', 'r num')); })))) : A.empty('Sin facturas'));
    return w;
  }
  function usage(d) {
    var u = d.usage, w = h('div', { class: 'grid' }), max = Math.max.apply(null, [1].concat(u.events30d.map(function (e) { return e.count; })));
    w.appendChild(kv([['Días activos (30 d)', String(u.activeDays30d)]]));
    w.appendChild(h('h3', { text: 'Eventos de producto (30 d)' }));
    w.appendChild(u.events30d.length ? h('div', { class: 'grid' }, u.events30d.map(function (e) { return h('div', { class: 'bar-row' }, h('span', { text: e.event }), A.bar(100 * e.count / max), h('span', { class: 'num', text: f.n(e.count) })); })) : A.empty('Sin eventos', 'Aún no hay telemetría de esta cuenta.'));
    w.appendChild(h('h3', { text: 'Uso de IA (30 d)' }));
    w.appendChild(u.ai30d.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Función', 'Llamadas', 'Tokens', 'Costo'].map(function (t, i) { return h('th', { class: i ? 'r' : '', text: t }); }))),
      h('tbody', null, u.ai30d.map(function (a) { return h('tr', null, cell(a.endpoint || '—'), cell(f.n(a.calls), 'r num'), cell(f.n(a.tokens), 'r num'), cell(f.usdv(a.costUsd, 4), 'r num')); })))) : A.empty('Sin uso de IA'));
    return w;
  }
  function support(d) {
    return d.support.length ? h('div', { class: 'tl' }, d.support.map(function (s) { return h('div', null, h('div', { class: 'meta' }, A.chip(s.category), A.chip(s.status, s.status === 'new' ? 'warn' : s.status === 'resolved' ? 'ok' : ''), s.priority ? A.chip(s.priority) : null, h('span', { text: f.dt(s.createdAt) })), h('p', { text: s.message })); })) : A.empty('Sin mensajes de soporte');
  }
  function security(d) {
    return d.security.length ? h('div', { class: 'tl' }, d.security.map(function (s) { return h('div', null, h('div', { class: 'meta' }, A.chip(s.event), h('span', { text: f.dt(s.createdAt) })), s.detail ? h('p', { text: s.detail }) : null); })) : A.empty('Sin actividad de seguridad');
  }

  /* ───────────── módulo ───────────── */
  A.register('clients', {
    title: 'Clientes & CRM 360°',
    async render(ctx) {
      var box = h('div', { class: 'card-b' }), t = 0;
      var search = h('input', { class: 'inp', type: 'search', placeholder: 'Buscar por correo, nombre o uid…', value: st.q, 'aria-label': 'Buscar clientes', autocomplete: 'off', on: { input: function (e) { clearTimeout(t); t = setTimeout(function () { st.q = e.target.value.trim(); st.page = 1; list(box, ctx).catch(fail); }, 300); } } });
      var fail = function (e) { A.mount(box, A.errBox(e, function () { list(box, ctx).catch(fail); })); };
      var quick = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filtros rápidos' }, QUICK.map(function (q) {
        return h('button', { type: 'button', text: q[1], aria: { pressed: String(st.filter === q[0]) }, on: { click: function (e) { st.filter = q[0]; st.page = 1; A.$$('button', quick).forEach(function (b) { b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); list(box, ctx).catch(fail); } } });
      }));
      var plan = h('select', { class: 'sel', 'aria-label': 'Plan', on: { change: function (e) { st.plan = e.target.value; st.page = 1; list(box, ctx).catch(fail); } } }, opt('', 'Todos los planes'), PLANS.map(function (p) { return opt(p, p, st.plan === p); }));
      var stg = h('select', { class: 'sel', 'aria-label': 'Etapa', on: { change: function (e) { st.stage = e.target.value; st.page = 1; list(box, ctx).catch(fail); } } }, STAGES.map(function (s) { return opt(s[0], s[1], st.stage === s[0]); }));
      A.mount(ctx.view, h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Clientes' }), h('span', { class: 'sp' }), A.can('exports.read') ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Exportar CSV', on: { click: function () { A.download('/exports/clients.csv', 'portify-clientes.csv'); } } }) : null),
        h('div', { class: 'card-b' }, h('div', { class: 'row' }, h('div', { class: 'grow' }, search), plan, stg), quick), box));
      await list(box, ctx).catch(fail);
      if (ctx.arg) openClient(decodeURIComponent(ctx.arg));
    },
    onArg: function (arg) { if (arg) openClient(decodeURIComponent(arg)); else A.drawer.close(true); }
  });
})();
