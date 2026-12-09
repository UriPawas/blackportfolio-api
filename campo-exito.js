/* Portify · Campo · lógica de success.html (suscripción activa).
   El plan que se muestra es SIEMPRE el que devuelve el servidor (POST /api/billing/stripe/confirm resuelve el plan
   de la suscripción que Stripe cobra ahora), nunca el del caché del navegador ni el de la URL. Con ese plan se
   pinta lo que incluye (campo-landing-data.js, la misma fuente que planes.html), el ciclo y la fecha de renovación
   (perfil del servidor). Todo texto de servidor entra con textContent. Estados: loading, confirmed, pending,
   current (sin session_id), signin. */
(function () {
  'use strict';
  var W = window, doc = document;
  function $(id) { return doc.getElementById(id); }

  var LOCAL = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  var API = (LOCAL ? 'http://127.0.0.1:8000' : 'https://blackportfolio-api-production.up.railway.app') + '/api';
  var PLANS = (W.CAMPO_LANDING && W.CAMPO_LANDING.plans) || [];

  var card = $('exCard'), els = {
    eyebrow: $('exEyebrow'), title: $('exTitle'), lede: $('exLede'), skel: $('exSkel'), plan: $('exPlan'),
    planName: $('exPlanName'), planTag: $('exPlanTag'), planPrice: $('exPlanPrice'), incl: $('exIncl'),
    renew: $('exRenew'), note: $('exNote'), live: $('exLive'), main: $('exMain'),
    go: $('exGo'), sub: $('exSub'), retry: $('exRetry'), login: $('exLogin'), plans: $('exPlans'), home: $('exHome')
  };
  if (!card) return;

  var ROWS = [['Portafolios', 'portfolios'], ['Posiciones', 'positions'], ['Datos de mercado', 'data'],
    ['Análisis de riesgo', 'risk'], ['Reportes PDF', 'pdf'], ['Soporte', 'support']];
  var DETAIL = {
    '2fa_required': 'Vuelve a iniciar sesión y verifica tu código de dos factores: así terminamos de activar tu plan.',
    'email_verification_required': 'Verifica tu correo desde el mensaje que te enviamos y vuelve a esta página.'
  };
  var DEFAULT_NOTE = 'Tu pago se registró. Si el plan no aparece en unos minutos, vuelve a entrar a la app o escríbenos.';

  var first = true;

  function show(el, on) { if (el) el.hidden = !on; }
  function setPrimary(el, on) { if (!el) return; el.classList.toggle('btn-primary', on); el.classList.toggle('btn-secondary', !on); }
  function planDef(name) {
    for (var i = 0; i < PLANS.length; i++) if (PLANS[i].name === name) return PLANS[i];
    return null;
  }

  /* pinta el bloque del plan: nombre, etiqueta, precio (solo si el ciclo es conocido) y lo que incluye */
  function paintPlan(name, sess) {
    var def = planDef(name), cycle = sess && sess.billingCycle === 'yearly' ? 'yearly' : (sess && sess.billingCycle === 'monthly' ? 'monthly' : null);
    els.planName.textContent = name;
    els.planTag.textContent = def ? def.tag : '';
    show(els.planTag, !!(def && def.tag));
    var price = '';
    if (def && def.usd > 0 && cycle === 'monthly') price = 'US$' + def.usd + ' al mes · facturación mensual';
    else if (def && def.usd > 0 && cycle === 'yearly') price = 'US$' + (def.usdYear * 12).toLocaleString('en-US') + ' al año (US$' + def.usdYear + ' al mes) · facturación anual';
    else if (def && def.usd === 0) price = 'Sin costo, no pide tarjeta';
    els.planPrice.textContent = price;
    show(els.planPrice, !!price);

    els.incl.textContent = '';
    if (def) {
      ROWS.forEach(function (r) {
        var v = def[r[1]]; if (!v) return;
        var row = doc.createElement('div'), dt = doc.createElement('dt'), dd = doc.createElement('dd');
        dt.textContent = r[0]; dd.textContent = v;
        if (/^no incluido$/i.test(v)) dd.className = 'is-off';
        row.appendChild(dt); row.appendChild(dd); els.incl.appendChild(row);
      });
    }
    show(els.incl, !!def);

    var end = sess ? Number(sess.billingCurrentPeriodEnd) : 0;
    if (end > 0 && isFinite(end) && def && def.usd > 0) {
      var fecha = new Date(end * 1000).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });
      els.renew.textContent = '';
      var b = doc.createElement('b'); b.textContent = fecha;
      els.renew.appendChild(doc.createTextNode('Tu próxima renovación es el ')); els.renew.appendChild(b); els.renew.appendChild(doc.createTextNode('.'));
      show(els.renew, true);
    } else show(els.renew, false);
    show(els.plan, true);
  }

  function setState(state, o) {
    o = o || {};
    card.setAttribute('data-state', state);
    els.main.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    var T = {
      loading:   ['Confirmando', 'Confirmando tu pago…', 'Estamos verificando el cobro con Stripe y activando tu plan. Toma unos segundos.'],
      confirmed: ['Pago confirmado', 'Tu suscripción está activa', 'Ya puedes usar todo lo que incluye tu plan.'],
      pending:   ['Pago registrado', 'Estamos activando tu plan', 'Tu pago se registró, pero todavía no pudimos confirmar el plan desde aquí.'],
      current:   ['Tu suscripción', 'Tu plan actual', 'Este es el plan que tiene activo tu cuenta.'],
      signin:    ['Sesión', 'Inicia sesión para ver tu suscripción', 'Si acabas de pagar, tu plan se activa en cuanto entres a tu cuenta.']
    }[state];
    els.eyebrow.textContent = o.eyebrow || T[0];
    els.title.textContent = o.title || T[1];
    els.lede.textContent = o.lede || T[2];

    show(els.skel, state === 'loading');
    show(els.plan, state === 'confirmed' || state === 'current');
    if (state !== 'confirmed' && state !== 'current') { show(els.incl, false); show(els.renew, false); }
    show(els.note, state === 'pending');
    if (state === 'pending') els.note.textContent = o.note || DEFAULT_NOTE;

    var free = state === 'current' && o.plan === 'Explorer';
    show(els.go, state === 'confirmed' || state === 'current' || state === 'pending');
    setPrimary(els.go, state === 'confirmed' || (state === 'current' && !free));
    show(els.sub, (state === 'confirmed' || state === 'current') && !free);
    var loginShown = state === 'signin' || (state === 'pending' && !!o.login);
    show(els.retry, state === 'pending' && !loginShown);   /* con «Iniciar sesión» a la vista, «Reintentar» sobra: sin sesión no puede confirmar */
    show(els.login, loginShown);
    show(els.plans, free);
    show(els.home, state !== 'loading');

    els.live.textContent = els.title.textContent + '. ' + els.lede.textContent;
    if (!first && state !== 'loading') { try { els.title.focus({ preventScroll: true }); } catch (e) { /* sin foco */ } }
    first = false;
  }

  function auth() { return W.BlackPortfolioAuth || null; }

  async function refreshFromServer(user) {
    var a = auth(); if (!a) return false;
    try { return !!(await a.syncFromFirestore(user.uid)); } catch (e) { return false; }
  }

  /* Stripe puede tardar 1–2 s en dejar la sesión como pagada: antes el primer intento fallido caía en "pendiente" y pedía un clic.
     Se reintenta solo (espera creciente) salvo cuando lo que falta lo tiene que hacer la persona (segundo factor, correo). */
  var RETRY_MS = [1500, 2500, 4000, 6000], NEEDS_USER = { '2fa_required': 1, 'email_verification_required': 1 };
  function sid() { return new URLSearchParams(location.search).get('session_id') || ''; }
  async function confirmPayment(user, sessionId, attempt) {
    attempt = attempt || 0;
    if (!attempt) setState('loading');
    var a = auth(), detail = '', plan = '';
    try {
      var idToken = await user.getIdToken();
      /* el backend exige el segundo factor en facturación: sin la cabecera, una cuenta con 2FA recibe 403 justo después de pagar */
      var twofa = ''; try { twofa = localStorage.getItem('bp-2fa-token') || sessionStorage.getItem('bp-2fa-token') || ''; } catch (e) { /* almacenamiento bloqueado */ }
      var headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken };
      if (twofa) headers['X-2FA-Token'] = twofa;
      var res = await fetch(API + '/billing/stripe/confirm', { method: 'POST', headers: headers, body: JSON.stringify({ sessionId: sessionId }) });
      if (res.ok) {
        var data = await res.json().catch(function () { return {}; });
        if (data && typeof data.plan === 'string' && data.plan) plan = data.plan;
      } else {
        var err = await res.json().catch(function () { return {}; });
        detail = typeof err.detail === 'string' ? err.detail : '';
      }
    } catch (e) { /* red caída: queda en "pendiente" */ }

    if (plan) {
      if (a) { try { a.setPlan && a.setPlan(plan); a.markCheckoutReady && a.markCheckoutReady(); } catch (e) { /* caché local */ } }
      await refreshFromServer(user);   /* trae ciclo y renovación del perfil del servidor */
      var sess = a && a.getSession ? a.getSession() : null;
      paintPlan(plan, sess);
      setState('confirmed', { plan: plan });
    } else if (!NEEDS_USER[detail] && attempt < RETRY_MS.length) {
      els.lede.textContent = 'Stripe todavía está liquidando el cobro. Seguimos intentando…'; els.live.textContent = els.lede.textContent;
      await new Promise(function (r) { setTimeout(r, RETRY_MS[attempt]); });
      return confirmPayment(user, sessionId, attempt + 1);
    } else {
      /* un cobro hecho que no se pudo confirmar no se queda mudo: el webhook de Stripe aplica el plan igual */
      setState('pending', { note: DETAIL[detail] || detail || DEFAULT_NOTE, login: detail === '2fa_required' });
    }
  }

  async function showCurrent(user) {
    await refreshFromServer(user);
    var a = auth(), sess = a && a.getSession ? a.getSession() : null;
    var plan = (sess && sess.selectedPlan) || 'Explorer';
    paintPlan(plan, sess);
    setState('current', { plan: plan, lede: plan === 'Explorer' ? 'Estás en el plan gratuito. Cuando quieras más análisis, compara los planes.' : undefined });
  }

  function start(user) {
    var sessionId = new URLSearchParams(location.search).get('session_id') || '';
    if (/^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId)) confirmPayment(user, sessionId);
    else showCurrent(user);
  }

  if (els.retry) els.retry.addEventListener('click', function () {
    var a = auth(), user = a && a.firebaseAuth && a.firebaseAuth.currentUser;
    var sessionId = new URLSearchParams(location.search).get('session_id') || '';
    if (user && /^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId)) confirmPayment(user, sessionId);
  });

  /* iniciar sesión sin perder el pago que se está confirmando: login.html?next=success.html?session_id=… vuelve aquí */
  if (els.login && /^cs_[A-Za-z0-9_]{10,200}$/.test(sid())) els.login.href = 'login.html?next=' + encodeURIComponent('success.html?session_id=' + sid());
  setState('loading');
  var a0 = auth();
  if (!a0 || !a0.firebaseAuth) {
    setState('pending', { note: 'No pudimos cargar tu sesión. Recarga la página; tu pago ya quedó registrado.' });
  } else {
    var done = false;
    a0.firebaseAuth.onAuthStateChanged(function (user) {
      if (done) return;
      done = true;
      if (user) start(user); else setState('signin');
    });
  }
})();
