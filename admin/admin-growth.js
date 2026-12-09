/* Portify · Centro de Control · 5. Crecimiento, beta y cupones: allowlist, lista de espera, códigos beta y cupones de Stripe con ROI. */
(function () {
  'use strict';
  var A = window.Admin, h = A.h, f = A.fmt, sub = 'allow';
  var PLANS = ['Explorer', 'Investor', 'Advisor Pro', 'Wealth Desk'];

  function th(cols) { return h('thead', null, h('tr', null, cols.map(function (c) { var r = c.charAt(0) === '>'; return h('th', { class: r ? 'r' : '', scope: 'col', text: r ? c.slice(1) : c }); }))); }
  function td(t, cls) { return h('td', { class: cls || '' }, t); }
  function fld(label, el) { return h('label', { class: 'field' }, h('span', { text: label }), el); }
  function num(v, min, max, label) { return h('input', { class: 'inp', type: 'number', min: min, max: max, value: v, 'aria-label': label }); }

  var VIEWS = {
    async allow(box) {
      var r = await A.api('/beta-allowlist'), ta = h('textarea', { class: 'txt', placeholder: 'ana@correo.com\nbeto@correo.com, carla@correo.com', 'aria-label': 'Correos a invitar' }), note = h('input', { class: 'inp', maxlength: 200, placeholder: 'Nota (opcional): lote, origen…', 'aria-label': 'Nota' });
      var add = A.can('beta.write') ? h('div', { class: 'form' }, fld('Alta masiva (hasta 200 correos, separados por coma, espacio o renglón)', ta), fld('Nota', note),
        h('div', null, h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Agregar a la allowlist', on: { click: async function () {
          var emails = ta.value.split(/[\s,;]+/).filter(Boolean); if (!emails.length) return;
          try { var x = await A.api('/beta-allowlist', { method: 'POST', body: { emails: emails, note: note.value } }); A.toast(x.added.length + ' agregados' + (x.skipped.length ? ', ' + x.skipped.length + ' ya estaban' : '') + (x.invalid.length ? ', ' + x.invalid.length + ' no válidos' : '') + '.'); VIEWS.allow(box); } catch (e) { A.toast(A.errText(e), 'err'); }
        } } }))) : null;
      A.mount(box, h('div', { class: 'row' }, A.chip(r.betaClosed ? 'Beta cerrada' : 'Beta abierta', r.betaClosed ? 'warn' : 'ok'), A.chip(r.total + ' invitados'), A.chip(r.registered + ' registrados', 'info'), A.chip(r.active + ' activos (14 d)', 'ok')), add,
        r.emails.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Correo', 'Estado', 'Plan', 'Último acceso', 'Nota', '']),
          h('tbody', null, r.emails.map(function (e) {
            return h('tr', null, td(e.email), td(h('span', { class: 'row' }, e.registered ? A.chip('Registrado', 'info') : A.chip('Pendiente'), e.active ? A.chip('Activo', 'ok') : null)), td(e.plan || '—'), td(e.lastSeenAt ? f.ago(e.lastSeenAt) : '—'), td(e.note || e.addedBy || '—'),
              td(A.can('beta.write') ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Quitar', on: { click: async function () {
                var c = await A.confirm({ title: 'Quitar de la allowlist', body: 'Con la beta cerrada, esa persona perderá el acceso (sus datos no se tocan).', label: 'Quitar', danger: true }); if (!c) return;
                try { await A.api('/beta-allowlist/remove', { method: 'POST', body: { email: e.email } }); A.toast('Quitado.'); VIEWS.allow(box); } catch (er) { A.toast(A.errText(er), 'err'); } } } }) : null));
          })))) : A.empty('La allowlist está vacía'));
    },
    async wait(box) {
      var r = await A.api('/beta-waitlist');
      A.mount(box, h('p', { class: 'muted', text: 'Cuentas que ya existen y todavía no están invitadas ni pagan. Con la beta cerrada, entran a la lista de espera.' }),
        r.waitlist.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Correo', 'Verificado', 'Alta', 'Último acceso', '']), h('tbody', null, r.waitlist.map(function (w) {
          return h('tr', null, td(w.email), td(w.verified ? A.chip('Sí', 'ok') : A.chip('No', 'warn')), td(f.date(w.createdAt)), td(f.ago(w.lastSeenAt)), td(A.can('beta.write') ? h('button', { class: 'btn btn-secondary btn-sm', type: 'button', text: 'Invitar', on: { click: async function () {
            try { await A.api('/beta-allowlist', { method: 'POST', body: { email: w.email, note: 'desde la lista de espera' } }); A.toast('Invitado.'); VIEWS.wait(box); } catch (e) { A.toast(A.errText(e), 'err'); } } } }) : null));
        })))) : A.empty('Nadie en la lista de espera'));
    },
    async codes(box) {
      var r = await A.api('/beta-codes'), code = h('input', { class: 'inp mono', maxlength: 40, placeholder: 'Se genera solo (BETA-XXXXXXXX)', 'aria-label': 'Código' }), plan = h('select', { class: 'sel', 'aria-label': 'Plan' }, PLANS.slice(1).map(function (p) { return h('option', { value: p, text: p, selected: p === 'Advisor Pro' }); }));
      var days = num(30, 1, 365, 'Días'), max = num(1, 1, 10000, 'Usos'), note = h('input', { class: 'inp', maxlength: 200, 'aria-label': 'Nota' });
      var form = A.can('beta.write') ? h('div', { class: 'form' }, h('div', { class: 'cols' }, fld('Código (A-Z, 0-9, - _)', code), fld('Plan que otorga', plan), fld('Días de acceso', days), fld('Usos máximos', max)), fld('Nota', note),
        h('div', null, h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Crear código', on: { click: async function () {
          try { var x = await A.api('/beta-codes', { method: 'POST', body: { code: code.value, plan: plan.value, durationDays: +days.value, maxRedemptions: +max.value, note: note.value } }); A.toast('Código ' + x.code + ' creado.'); VIEWS.codes(box); } catch (e) { A.toast(A.errText(e), 'err'); }
        } } }))) : null;
      A.mount(box, form, r.codes.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Código', 'Plan', '>Usos', '>Activos 14 d', '>Pagan', '>Conversión', '>MRR', '']),
        h('tbody', null, r.codes.map(function (c) {
          return h('tr', null, td(h('span', { class: 'mono', text: c.code }), 'nw'), td(c.plan + ' · ' + c.durationDays + ' d'), td(c.trackedRedemptions + '/' + c.maxRedemptions + (c.redemptions !== c.trackedRedemptions ? ' (' + c.redemptions + ')' : ''), 'r num nw'), td(String(c.activeRedeemers14d), 'r num'), td(String(c.convertedToPaid), 'r num'),
            td(c.conversionPct == null ? '—' : f.pct(c.conversionPct), 'r num'), td(f.usd(c.convertedMrrCents), 'r num'),
            td(c.active ? (A.can('beta.write') ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Desactivar', on: { click: async function () {
              try { await A.api('/beta-codes/' + encodeURIComponent(c.code) + '/deactivate', { method: 'POST', stepUp: true }); A.toast('Código desactivado.'); VIEWS.codes(box); } catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); } } } }) : A.chip('Activo', 'ok')) : A.chip('Inactivo')));
        })))) : A.empty('Aún no hay códigos de beta'), h('p', { class: 'muted', text: '«Usos» entre paréntesis = canjes anteriores al registro por persona. Conversión = canjeadores que hoy pagan con Stripe.' }));
    },
    async promo(box) {
      if (!A.can('growth.read')) return A.mount(box, A.empty('Sin permiso'));
      var r = await A.api('/promo-codes'), code = h('input', { class: 'inp mono', maxlength: 40, placeholder: 'Se genera solo (PORTIFY-XXXXXXXX)', 'aria-label': 'Código' }), type = h('select', { class: 'sel', 'aria-label': 'Tipo' }, [['percent', 'Porcentaje'], ['amount', 'Monto fijo (USD)']].map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
      var val = num(100, 1, 100000, 'Valor'), months = num(0, 0, 36, 'Meses (0 = siempre)'), max = num(1, 1, 100000, 'Usos');
      type.addEventListener('change', function () { val.value = type.value === 'percent' ? 100 : 10; val.max = type.value === 'percent' ? 100 : 100000; });
      var form = A.can('promo.write') ? h('div', { class: 'form' }, h('div', { class: 'cols' }, fld('Código', code), fld('Tipo', type), fld('Valor (% o USD)', val), fld('Meses (0 = siempre)', months), fld('Usos máximos', max)),
        h('div', null, h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Crear cupón en Stripe', on: { click: async function () {
          var body = { code: code.value, discountType: type.value, durationMonths: +months.value, maxRedemptions: +max.value }; if (type.value === 'percent') body.percentOff = +val.value; else body.amountOff = +val.value;
          try { var x = await A.api('/promo-codes', { method: 'POST', body: body }); A.toast('Cupón ' + x.code + ' creado.'); VIEWS.promo(box); } catch (e) { A.toast(A.errText(e), 'err'); }
        } } }))) : null;
      A.mount(box, form, r.codes.length ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, th(['Código', 'Descuento', '>Canjes', '>Suscripciones', '>Pagan hoy', '>MRR neto', '>Descuento dado', '']),
        h('tbody', null, r.codes.map(function (c) {
          var off = c.percentOff != null ? c.percentOff + ' %' : (c.amountOff != null ? f.usd(c.amountOff) : '—'), roi = c.roi || {};
          return h('tr', null, td(h('span', { class: 'mono', text: c.code }), 'nw'), td(off + (c.duration === 'forever' ? ' · siempre' : c.durationInMonths ? ' · ' + c.durationInMonths + ' m' : ' · 1 vez'), 'nw'), td(c.timesRedeemed + (c.maxRedemptions ? '/' + c.maxRedemptions : ''), 'r num'),
            td(String(roi.subscriptions || 0), 'r num'), td(String(roi.payingNow || 0), 'r num'), td(f.usd(roi.netMrrCents || 0), 'r num'), td(f.usd(roi.discountGivenCents || 0), 'r num'),
            td(c.active ? (A.can('promo.write') ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Desactivar', on: { click: async function () {
              try { await A.api('/promo-codes/' + encodeURIComponent(c.id) + '/deactivate', { method: 'POST', stepUp: true }); A.toast('Cupón desactivado.'); VIEWS.promo(box); } catch (e) { if (e.message !== 'cancelled') A.toast(A.errText(e), 'err'); } } } }) : A.chip('Activo', 'ok')) : A.chip('Inactivo')));
        })))) : A.empty('Sin cupones en Stripe'), h('p', { class: 'muted', text: 'Se listan TODOS los códigos de promoción de tu cuenta de Stripe (se actualiza cada 60 s). El ROI cruza cada código con las suscripciones del libro.' }));
    }
  };

  A.register('growth', {
    title: 'Crecimiento, beta y cupones',
    async render(ctx) {
      var box = h('div', { class: 'card-b' }), tabs = [['allow', 'Allowlist'], ['wait', 'Lista de espera'], ['codes', 'Códigos de beta'], ['promo', 'Cupones de Stripe']];
      var nav = h('div', { class: 'filters', role: 'group', 'aria-label': 'Sección' }, tabs.map(function (t) { return h('button', { type: 'button', text: t[1], aria: { pressed: String(sub === t[0]) }, on: { click: function (e) { sub = t[0]; A.$$('button', nav).forEach(function (b) { b.setAttribute('aria-pressed', String(b === e.currentTarget)); }); go(); } } }); }));
      var go = function () { A.mount(box, A.skeleton(2)); VIEWS[sub](box).catch(function (e) { A.mount(box, A.errBox(e, go)); }); };
      A.mount(ctx.view, h('div', { class: 'card' }, h('div', { class: 'card-h' }, nav), box)); go();
    }
  });
})();
