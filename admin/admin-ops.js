/* Portify · Centro de Control · 6. Soporte & feedback y 7. Sistema, seguridad & bitácora. */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt;

  function th(cols) { return h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { scope: 'col', text: c }); }))); }
  function td(t, cls) { return h('td', { class: cls || '' }, t); }
  function kpi(l, v, s, cls) { return h('div', { class: 'card kpi' }, h('span', { class: 'kpi-l', text: l }), h('span', { class: 'kpi-v num' + (cls ? ' ' + cls : ''), text: v }), s ? h('span', { class: 'kpi-s', text: s }) : null); }

  /* ───────────── Soporte ───────────── */
  var sFilter = 'open';
  function slaChip(fb) {
    if (fb.status === 'resolved' || fb.firstResponseAt) return fb.firstResponseAt ? A.chip('Respondido', 'ok') : null;
    var left = (new Date(fb.slaDueAt).getTime() - Date.now()) / 3600000;
    return fb.slaBreached ? A.chip('SLA vencido hace ' + Math.max(1, Math.round(-left)) + ' h', 'bad') : A.chip('SLA en ' + Math.max(1, Math.round(left)) + ' h', left < 6 ? 'warn' : '');
  }
  function fbCard(fb, reload) {
    var canW = A.can('support.write');
    var pri = h('select', { class: 'sel', 'aria-label': 'Prioridad', disabled: !canW, on: { change: async function (e) { try { await A.api('/feedback/' + fb.id, { method: 'PATCH', body: { priority: e.target.value } }); A.toast('Prioridad actualizada.'); } catch (er) { A.toast(A.errText(er), 'err'); } } } },
      [['low', 'Baja'], ['normal', 'Normal'], ['high', 'Alta'], ['urgent', 'Urgente']].map(function (o) { return h('option', { value: o[0], text: o[1], selected: fb.priority === o[0] }); }));
    var notes = h('textarea', { class: 'txt', maxlength: 4000, placeholder: 'Notas internas…', 'aria-label': 'Notas internas', disabled: !canW, on: { change: async function (e) { try { await A.api('/feedback/' + fb.id, { method: 'PATCH', body: { internalNotes: e.target.value } }); A.toast('Nota guardada.'); } catch (er) { A.toast(A.errText(er), 'err'); } } } });
    notes.value = fb.internalNotes || '';
    var patch = function (body, msg) { return async function () { try { await A.api('/feedback/' + fb.id, { method: 'PATCH', body: body }); A.toast(msg); reload(); } catch (e) { A.toast(A.errText(e), 'err'); } }; };
    return h('div', { class: 'card' }, h('div', { class: 'card-h' }, A.chip(fb.category, 'accent'), A.chip(fb.plan || '—', fb.plan && fb.plan !== 'Explorer' ? 'ok' : ''), A.chip(fb.status, fb.status === 'new' ? 'warn' : fb.status === 'resolved' ? 'ok' : ''), slaChip(fb), h('span', { class: 'sp' }), h('span', { class: 'muted', text: f.dt(fb.createdAt) })),
      h('div', { class: 'card-b' }, h('p', { class: 'muted', text: (fb.name ? fb.name + ' · ' : '') + (fb.email || fb.uid) + (fb.page ? ' · ' + fb.page : '') }), h('p', { text: fb.message, class: 'msg' }),
        h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', { text: 'Prioridad' }), pri), h('span', { class: 'sp' }),
          fb.uid ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Ver cliente', on: { click: function () { A.go('#/clients/' + fb.uid); } } }) : null,
          canW && fb.status === 'new' ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Marcar leído', on: { click: patch({ status: 'read' }, 'Marcado como leído.') } }) : null,
          canW ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Responder', on: { click: function () { reply(fb, reload); } } }) : null,
          canW && fb.status !== 'resolved' ? h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Resolver', on: { click: patch({ status: 'resolved' }, 'Resuelto.') } }) : null),
        h('label', { class: 'field' }, h('span', { text: 'Notas internas' }), notes)));
  }
  async function reply(fb, reload) {
    var r = await A.dialog(function (box, done) {
      var m = h('textarea', { class: 'txt', maxlength: 2000, 'aria-label': 'Respuesta' }), ch = h('select', { class: 'sel', 'aria-label': 'Canal' }, [['both', 'Correo y aviso en la app'], ['email', 'Solo correo'], ['inapp', 'Solo aviso en la app']].map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
      box.appendChild(h('h2', { text: 'Responder a ' + (fb.name || 'la persona') }));
      box.appendChild(h('form', { class: 'form', on: { submit: function (e) { e.preventDefault(); if (m.value.trim().length >= 2) done({ message: m.value, channel: ch.value }); } } },
        h('label', { class: 'field' }, h('span', { text: 'Mensaje' }), m), h('label', { class: 'field' }, h('span', { text: 'Canal' }), ch),
        h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancelar', on: { click: function () { done(null); } } }), h('button', { class: 'btn btn-primary', type: 'submit', text: 'Enviar' }))));
    });
    if (!r) return;
    try { var x = await A.api('/feedback/' + fb.id + '/reply', { method: 'POST', body: r }); A.toast(r.channel === 'inapp' ? 'Aviso enviado.' : (x.emailSent ? 'Respuesta enviada.' : 'Aviso enviado; el correo no salió (revisa SMTP).')); reload(); } catch (e) { A.toast(A.errText(e), 'err'); }
  }

  A.register('support', {
    title: 'Soporte & feedback',
    async render(ctx) {
      var box = h('div', { class: 'grid' }), sla = h('div', { class: 'row' });
      var go = async function () {
        A.mount(box, A.skeleton(2));
        try {
          var r = await A.api('/feedback' + (sFilter ? '?status=' + sFilter : ''));
          A.mount(sla, A.chip(r.sla.open + ' abiertos'), r.sla.breached ? A.chip(r.sla.breached + ' fuera de SLA', 'bad') : A.chip('SLA al día', 'ok'), A.chip(r.newCount + ' nuevos', r.newCount ? 'warn' : ''), h('span', { class: 'muted', text: 'SLA: clientes de pago 24 h · Explorer 72 h' }));
          A.mount(box, r.feedback.length ? r.feedback.map(function (fb) { return fbCard(fb, go); }) : A.empty('Bandeja vacía', 'Aquí aparecerán los mensajes de «Comentarios» de la app.'));
        } catch (e) { A.mount(box, A.errBox(e, go)); }
      };
      var nav = h('div', { class: 'filters', role: 'group', 'aria-label': 'Estado' }, [['open', 'Abiertos'], ['new', 'Nuevos'], ['read', 'Leídos'], ['resolved', 'Resueltos'], ['', 'Todos']].map(function (t) {
        return h('button', { type: 'button', text: t[1], aria: { pressed: String(sFilter === t[0]) }, on: { click: function (e) { sFilter = t[0]; A.$$('button', nav).forEach(function (b) { b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); go(); } } });
      }));
      A.mount(ctx.view, nav, sla, box); await go();
    }
  });

  /* ───────────── Sistema ───────────── */
  var aPage = 1, aAction = '';
  async function auditLog(box) {
    var r = await A.api('/audit-log?page=' + aPage + (aAction ? '&action=' + encodeURIComponent(aAction) : '')), pages = Math.max(1, Math.ceil(r.total / r.pageSize));
    var q = h('input', { class: 'inp', value: aAction, placeholder: 'Filtrar por acción: client., billing., export…', 'aria-label': 'Filtrar acción', on: { change: function (e) { aAction = e.target.value.trim(); aPage = 1; auditLog(box).catch(function (er) { A.mount(box, A.errBox(er)); }); } } });
    A.mount(box, q, r.entries.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Fecha', 'Actor', 'Acción', 'Objetivo', 'Motivo / cambio', 'Verificación']), h('tbody', null, r.entries.map(function (e) {
      var change = e.before || e.after ? Object.keys(e.after || {}).slice(0, 3).map(function (k) { return k + ': ' + JSON.stringify((e.before || {})[k] != null ? (e.before || {})[k] : '∅') + ' → ' + JSON.stringify(e.after[k]); }).join(' · ') : '';
      return h('tr', null, td(f.dt(e.createdAt), 'nw'), td(h('span', null, A.chip(e.actorRole || '—', 'accent'), ' ', h('span', { class: 'mono xs', text: (e.actorUid || '').slice(0, 8) }))), td(h('span', { class: 'mono', text: e.action }), 'nw'),
        td(e.targetType ? e.targetType + (e.targetId ? ' · ' + e.targetId.slice(0, 24) : '') : '—'), td(h('span', { class: 'xs', text: [e.reason, change].filter(Boolean).join(' — ') || '—' })), td(e.stepUp ? A.chip('Step-Up', 'ok') : A.chip('Sesión')));
    })))) : A.empty('Sin registros'), h('div', { class: 'pager' }, h('span', { text: f.n(r.total) + ' registros · página ' + r.page + ' de ' + pages }),
      h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Anterior', disabled: r.page <= 1, on: { click: function () { aPage--; auditLog(box); } } }), h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Siguiente', disabled: r.page >= pages, on: { click: function () { aPage++; auditLog(box); } } })));
  }

  A.register('system', {
    title: 'Sistema, seguridad & bitácora',
    async render(ctx) {
      var d = await A.api('/system/health'), db = d.database, bk = d.backup, tf = d.twofa, ig = d.integrations;
      var okchip = function (on, yes, no) { return A.chip(on ? yes : no, on ? 'ok' : 'warn'); };
      var out = [];
      if (tf.adminsWithoutTwofa) out.push(h('div', { class: 'err-box', role: 'alert' }, h('b', { text: 'Atención: ' + tf.adminsWithoutTwofa + ' administrador(es) sin 2FA.' }), h('span', { text: 'No podrán entrar al panel hasta activarlo.' })));
      out.push(h('div', { class: 'grid g4' },
        kpi('Base de datos', db.dialect === 'postgresql' ? 'PostgreSQL' : db.dialect, db.pool ? db.pool.checkedOut + ' de ' + db.pool.size + ' conexiones en uso' : 'sin pool'),
        kpi('Memoria', d.memoryMb != null ? f.n(d.memoryMb) + ' MB' : '—', 'Activo hace ' + d.uptimeHours + ' h'),
        kpi('Último respaldo', bk.lastBackupAt ? f.ago(bk.lastBackupAt) : (bk.destination === 'none' ? 'Sin respaldo' : '—'), bk.destination === 'volume' ? bk.count + ' en el volumen' : bk.destination === 'firebase' ? 'En Firebase Storage' : 'Configura BACKUP_DIR', bk.destination === 'none' ? 'warn' : ''),
        kpi('Adopción de 2FA', f.pct(tf.adoptionPct), tf.users + ' de ' + tf.total + ' cuentas')),
      h('div', { class: 'grid g2' },
        h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Procesos y servicios' })), h('div', { class: 'card-b' }, h('div', { class: 'row' }, Object.keys(d.schedulers).map(function (k) { return okchip(d.schedulers[k], k, k + ' · apagado'); })),
          h('div', { class: 'row' }, okchip(ig.stripe, 'Stripe', 'Stripe sin clave'), okchip(ig.webhookSecret, 'Webhook firmado', 'Sin secreto de webhook'), okchip(ig.smtp, 'Correo (SMTP)', 'Sin SMTP'), okchip(ig.openrouter, 'IA (OpenRouter)', 'Sin IA'), okchip(ig.sentry, 'Sentry', 'Sin Sentry'), A.chip(ig.betaClosed ? 'Beta cerrada' : 'Beta abierta', ig.betaClosed ? 'warn' : 'ok')))),
        h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Webhooks de Stripe (24 h)' })), h('div', { class: 'card-b' }, h('div', { class: 'row' }, Object.keys(d.webhooks.last24h).length ? Object.keys(d.webhooks.last24h).map(function (k) { return A.chip(k + ' · ' + d.webhooks.last24h[k], { processed: 'ok', stale: 'info', orphan: 'warn', error: 'bad' }[k]); }) : [A.chip('Sin eventos')]),
          h('p', { class: 'muted', text: 'Último evento: ' + (d.webhooks.lastEventAt ? f.ago(d.webhooks.lastEventAt) + ' (' + f.dt(d.webhooks.lastEventAt) + ')' : 'ninguno') }),
          h('p', { class: 'muted', text: 'Eventos que debe enviar Stripe: ' + d.stripeEventsRequired.join(', ') + '.' })))));
      if (A.can('exports.read')) {
        var ds = [['clients', 'Clientes'], ['invoices', 'Facturas'], ['subscriptions', 'Suscripciones'], ['ai-usage', 'Uso de IA']].concat(A.can('audit.read') ? [['audit-log', 'Bitácora']] : []);
        out.push(h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Exportes CSV auditados' })), h('div', { class: 'card-b' }, h('p', { class: 'muted', text: 'Piden tu código 2FA y quedan en la bitácora. Contienen datos personales: trátalos con cuidado.' }),
          h('div', { class: 'acts' }, ds.map(function (x) { return h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: x[1], on: { click: function () { A.download('/exports/' + x[0] + '.csv', 'portify-' + x[0] + '.csv'); } } }, A.icon('down')); })))));
      }
      if (A.can('audit.read')) {
        var box = h('div', { class: 'card-b' });
        out.push(h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Bitácora inmutable' }), h('span', { class: 'sp' }), A.chip('Solo se agrega: no se edita ni se borra', 'info')), box));
        A.mount(ctx.view, out); await auditLog(box).catch(function (e) { A.mount(box, A.errBox(e)); });
      } else A.mount(ctx.view, out);
    }
  });
})();
