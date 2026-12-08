/* Campo · Ajustes · cuenta (producción). Se carga después de settings.js y llena sus huecos [data-acct]:
   - Cuenta:    nombre (Firebase + perfil del servidor) y comentarios (POST /api/feedback).
   - Seguridad: contraseña (reautentica con la actual) y verificación en dos pasos: activar con QR, desactivar y
                el dispositivo de confianza de este navegador.
   - Datos:     descargar todo en JSON (GET /api/account/export) y eliminar la cuenta (DELETE /api/account), con el correo escrito y
                un botón que se mantiene presionado.
   Todo el trabajo de red ya existía (auth.js: changePassword, setupTwoFactor…; la API); aquí solo interfaz. La cuenta demo es de solo
   lectura: ve cada tarjeta con su explicación y sin acciones. */
(function () {
  'use strict';
  var K = window.__settingsKit, AU = window.BlackPortfolioAuth;
  if (!K || !AU) return;
  var doc = document, set = K.set, esc = K.esc, card = K.card, row = K.row, cbtn = K.cbtn, A = K.A;
  function demo() { var R = window.CAMPO_REAL; return !!(R && R.demo); }
  function user() { return AU.firebaseAuth && AU.firebaseAuth.currentUser; }
  function hasPassword(u) { return !!u && (u.providerData || []).some(function (p) { return p.providerId === 'password'; }); }
  function send(path, method, body) { var R = window.CAMPO_REAL; return R && R.send ? R.send(path, method, body) : Promise.resolve({ status: 0, json: {} }); }
  /* el mensaje que ve la persona para una respuesta del servidor */
  function why(r, fallback) {
    var d = r.json && r.json.detail;
    if (r.status === 0) return 'Sin conexión. Inténtalo de nuevo.';
    if (r.status === 403 && d === '2fa_required') return 'Falta tu segundo factor: cierra sesión, entra de nuevo e inténtalo otra vez.';
    if (r.status === 403 && d === 'email_verification_required') return 'Verifica tu correo para poder hacerlo.';
    if (r.status === 429) return 'Demasiados intentos. Espera un momento.';
    return typeof d === 'string' && d && r.status !== 500 ? d : fallback;
  }
  function host(name) { return set.querySelector('[data-acct="' + name + '"]'); }
  function field(id, label, attrs) { return '<div class="field"><label for="' + id + '">' + label + '</label><input id="' + id + '" ' + attrs + '></div>'; }
  var DEMO_NOTE = '<p class="st-note">La cuenta demo es de solo lectura: aquí no se cambia nada. Crea tu propia cuenta para usar esta opción.</p>';
  function setErr(box, msg) { var e = box.querySelector('[data-err]'); if (e) { e.textContent = msg || ''; } }
  function wait(btn, on) { K.busy(btn, on); }
  function stamp() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

  /* ================= Cuenta · nombre ================= */
  /* avisos por correo (resumen semanal con el valor del portafolio): OPT-IN, apagados hasta que la persona los active */
  function extraKey() { var u = user(); return u ? 'bp-extra-' + u.uid : ''; }
  function commsOn() { try { return JSON.parse(localStorage.getItem(extraKey()) || '{}').commsOptIn === true; } catch (e) { return false; } }
  function paintProfile() {
    var h = host('profile'); if (!h) return;
    var on = commsOn();
    h.innerHTML = card('stH-nombre', 'Nombre', 'Así te llamamos dentro de Portify.',
      demo() ? DEMO_NOTE : row('Nombre para mostrar', 'Se guarda en tu cuenta y se ve en los informes.', cbtn('nameEdit', 'Cambiar nombre', 'btn-secondary btn-sm'))) +
      (demo() ? '' : card('stH-avisos', 'Avisos por correo', 'Solo los recibes si los activas. Puedes cambiarlo cuando quieras.',
        row('Resumen semanal y novedades', 'Un correo a la semana con el valor de tu portafolio y avisos de producto de la beta.',
          '<span class="st-chip" data-k="' + (on ? 'ok' : 'warn') + '">' + (on ? 'Activados' : 'Apagados') + '</span>' + cbtn('commsToggle', on ? 'Apagar' : 'Activar', 'btn-secondary btn-sm'))));
  }
  A.commsToggle = function (btn) {
    var next = !commsOn(); wait(btn, true);
    send('/account/profile', 'PATCH', { consent: { comms: next } }).then(function (r) {
      wait(btn, false);
      if (r.status !== 200) { K.toast(why(r, 'No se pudo guardar (' + r.status + ').')); return; }
      try { var o = JSON.parse(localStorage.getItem(extraKey()) || '{}'); o.commsOptIn = next; localStorage.setItem(extraKey(), JSON.stringify(o)); } catch (e) { }
      paintProfile(); K.toast(next ? 'Avisos por correo activados.' : 'Avisos por correo apagados.'); K.live(next ? 'Avisos por correo activados' : 'Avisos por correo apagados');
    });
  };
  A.nameEdit = function (btn) {
    var u = user(); if (!u) return;
    var m = K.openModal({ title: 'Cambiar nombre', focus: '#stNm', html: '<form data-f novalidate>' + field('stNm', 'Nombre', 'type="text" maxlength="80" autocomplete="name" value="' + esc(K.S.name || u.displayName || '') + '"') +
      '<p class="err" data-err role="alert"></p><div class="st-mact"><button type="button" class="btn btn-ghost" data-mclose>Cancelar</button>' + cbtn('go', 'Guardar', 'btn-primary', ' type="submit"') + '</div></form>' });
    var form = m.body.querySelector('[data-f]'), inp = form.querySelector('#stNm');
    form.addEventListener('submit', async function (e) {
      e.preventDefault(); var v = inp.value.replace(/\s+/g, ' ').trim(), go = form.querySelector('[data-act="go"]');
      if (v.length < 2) { setErr(form, 'Escribe tu nombre (al menos 2 letras).'); return; }
      wait(go, true); setErr(form, '');
      try {
        await u.updateProfile({ displayName: v });
        AU.setExtra(u.uid, { fullName: v });   /* caché local y réplica en el servidor */
        K.S.name = v; var nm = doc.getElementById('stName'); if (nm) nm.textContent = v;
        var ini = set.querySelector('[data-b="ini"]'); if (ini) ini.textContent = v.split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '?';
        if (window.PORTIFY_DEMO && window.PORTIFY_DEMO.user) window.PORTIFY_DEMO.user.name = v;
        m.close(); K.toast('Nombre actualizado.'); K.live('Nombre actualizado.');
      } catch (err) { wait(go, false); setErr(form, 'No se pudo guardar. Inténtalo de nuevo.'); }
    });
  };

  /* ================= Cuenta · comentarios ================= */
  function paintFeedback() {
    var h = host('feedback'); if (!h) return;
    h.innerHTML = card('stH-fb', 'Comentarios', 'Cuéntanos qué falló o qué te gustaría ver. Lo lee el equipo.',
      demo() ? DEMO_NOTE : '<form data-fb novalidate>' +
      '<div class="field"><label for="stFbCat">Tipo</label><select id="stFbCat"><option value="bug">Reportar un error</option><option value="idea">Sugerencia o idea</option><option value="question">Pregunta</option><option value="general" selected>Comentario general</option></select></div>' +
      '<div class="field"><label for="stFbMsg">Mensaje</label><textarea id="stFbMsg" rows="4" maxlength="4000" placeholder="Qué pasó, en qué pantalla y qué esperabas"></textarea></div>' +
      '<p class="err" data-err role="alert"></p><div class="st-mact">' + cbtn('go', 'Enviar', 'btn-primary btn-sm', ' type="submit"') + '</div></form>');
    var f = h.querySelector('[data-fb]'); if (!f) return;
    f.addEventListener('submit', function (e) {
      e.preventDefault(); var msg = f.querySelector('#stFbMsg').value.trim(), go = f.querySelector('[data-act="go"]');
      if (!msg) { setErr(f, 'Escribe tu mensaje.'); return; }
      wait(go, true); setErr(f, '');
      send('/feedback', 'POST', { category: f.querySelector('#stFbCat').value, message: msg, page: 'ajustes · ' + (location.hash || '').slice(0, 120), userAgent: navigator.userAgent, appVersion: 'campo' }).then(function (r) {
        wait(go, false);
        if (r.status === 200) { f.reset(); K.toast('¡Gracias! Tu mensaje se envió.'); K.live('Mensaje enviado.'); return; }
        setErr(f, why(r, 'No se pudo enviar (' + r.status + '). Inténtalo de nuevo.'));
      });
    });
  }

  /* ================= Seguridad · contraseña ================= */
  function paintPassword() {
    var h = host('password'); if (!h) return;
    var u = user(), body;
    if (demo()) body = DEMO_NOTE;
    else if (!hasPassword(u)) body = '<p class="st-note">Entras con Google: la contraseña se administra en tu cuenta de Google, no aquí.</p>';
    else body = row('Contraseña', 'Para cambiarla te pedimos la actual. Usa al menos 8 caracteres.', cbtn('pwChange', 'Cambiar contraseña', 'btn-secondary btn-sm'));
    h.innerHTML = card('stH-pw', 'Contraseña', null, body);
  }
  A.pwChange = function () {
    var u = user(); if (!u) return;
    var m = K.openModal({ title: 'Cambiar contraseña', focus: '#stPw0', html: '<form data-f novalidate>' +
      field('stPw0', 'Contraseña actual', 'type="password" autocomplete="current-password"') + field('stPw1', 'Contraseña nueva', 'type="password" autocomplete="new-password" minlength="8"') + field('stPw2', 'Repite la nueva', 'type="password" autocomplete="new-password"') +
      '<p class="err" data-err role="alert"></p><div class="st-mact"><button type="button" class="btn btn-ghost" data-mclose>Cancelar</button>' + cbtn('go', 'Cambiar contraseña', 'btn-primary', ' type="submit"') + '</div></form>' });
    var form = m.body.querySelector('[data-f]');
    form.addEventListener('submit', async function (e) {
      e.preventDefault(); var a = form.querySelector('#stPw0').value, b = form.querySelector('#stPw1').value, c = form.querySelector('#stPw2').value, go = form.querySelector('[data-act="go"]');
      if (!a) { setErr(form, 'Escribe tu contraseña actual.'); return; }
      if (b.length < 8) { setErr(form, 'La nueva contraseña debe tener al menos 8 caracteres.'); return; }
      if (b !== c) { setErr(form, 'Las contraseñas nuevas no coinciden.'); return; }
      if (b === a) { setErr(form, 'La nueva contraseña debe ser distinta de la actual.'); return; }
      wait(go, true); setErr(form, '');
      var r = await AU.changePassword(u.email, a, b);
      if (r.ok) { m.close(); K.toast('Contraseña actualizada.'); K.live('Contraseña actualizada.'); return; }
      wait(go, false); setErr(form, r.error || 'No se pudo cambiar la contraseña.');
    });
  };

  /* ================= Seguridad · verificación en dos pasos ================= */
  function trustKey() { var u = user(); return u ? 'totp_trusted_' + u.uid : ''; }
  function trustUntil() {
    try { var ts = parseInt(localStorage.getItem(trustKey()) || '', 10), end = ts + 7 * 24 * 3600 * 1000; return isFinite(ts) && end > Date.now() ? end : 0; } catch (e) { return 0; }
  }
  function paint2fa() {
    var h = host('2fa'); if (!h) return;
    var title = 'Verificación en dos pasos', desc = 'Un código de tu app autenticadora al iniciar sesión, además de tu contraseña.';
    if (demo()) { h.innerHTML = card('stH-2fa', title, null, DEMO_NOTE); return; }
    h.innerHTML = card('stH-2fa', title, desc, '<p class="st-note" aria-live="polite">Consultando el estado…</p>');
    AU.getTwoFactorStatus().then(function (st) {
      var on = st && st.enabled, body;
      if (!on) body = row('Estado', 'Sin esta protección, quien tenga tu contraseña entra a tu cuenta.', '<span class="st-chip" data-k="warn">Inactiva</span>' + cbtn('tfOn', 'Activar', 'btn-primary btn-sm'));
      else {
        var until = trustUntil();
        body = row('Estado', 'Protegida con tu app autenticadora. Si algún día la pierdes, en la pantalla de acceso elige «Perdí mi autenticador» y te mandamos un enlace por correo.', '<span class="st-chip" data-k="ok">' + K.ic('check') + 'Activa</span>') +
          row('Este navegador', until ? 'No te pedirá el código hasta el ' + K.fTrust.format(new Date(until)).replace(/\.+$/, '') + '.' : 'Te pide el código cada vez que entras.', until ? cbtn('trustOff', 'Olvidar este navegador', 'btn-secondary btn-sm') : '') +
          row('Desactivar', 'Portify exige verificación en dos pasos: si la desactivas, tendrás que activarla de nuevo al volver a entrar.', cbtn('tfOff', 'Desactivar', 'btn-secondary btn-sm'));
      }
      h.innerHTML = card('stH-2fa', title, desc, body);
    });
  }
  /* un solo campo de código: los 6 dígitos del autenticador */
  function codeField(label, hint) { return '<div class="field"><label for="stCode">' + label + '</label><input id="stCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" spellcheck="false" autocapitalize="off"></div>' + (hint ? '<p class="muted">' + hint + '</p>' : ''); }
  A.tfOn = function (btn) {
    wait(btn, true);
    AU.setupTwoFactor().then(function (r) {
      wait(btn, false);
      if (!r.ok) { K.toast(r.error || 'No se pudo iniciar la activación.'); return; }
      var m = K.openModal({ title: 'Activar la verificación en dos pasos', focus: '#stCode', noRestore: false, onClose: paint2fa, html: '<form data-f novalidate>' +
        '<p>1. Abre tu app autenticadora (Google Authenticator, Authy, 1Password…) y escanea el código, o escribe la clave a mano.</p>' +
        '<div class="st-qr" data-qr></div><p class="muted">Clave: <code>' + esc(r.manualKey || '') + '</code></p>' +
        '<p>2. Escribe el código de 6 dígitos que muestra la app.</p>' + codeField('Código de 6 dígitos') +
        '<p class="err" data-err role="alert"></p><div class="st-mact"><button type="button" class="btn btn-ghost" data-mclose>Cancelar</button>' + cbtn('go', 'Activar', 'btn-primary', ' type="submit"') + '</div></form>' });
      var form = m.body.querySelector('[data-f]'), qr = form.querySelector('[data-qr]'), inp = form.querySelector('#stCode');
      /* la imagen solo existe cuando ya hay QR; sin la librería queda la clave escrita */
      if (window.QRCode && window.QRCode.toDataURL) window.QRCode.toDataURL(r.otpauthUri, { width: 200, margin: 2 }, function (err, url) {
        if (err || !url) return; var img = doc.createElement('img'); img.alt = 'Código QR para tu app autenticadora'; img.width = 200; img.height = 200; img.src = url; qr.appendChild(img);
      });
      var busyNow = false;
      async function verify() {
        if (busyNow) return; var code = inp.value.replace(/\D/g, '');
        if (code.length !== 6) { setErr(form, 'El código tiene 6 dígitos.'); return; }
        busyNow = true; var go = form.querySelector('[data-act="go"]'); wait(go, true); setErr(form, '');
        var v = await AU.verifyTwoFactorSetup(code); busyNow = false;
        if (v.ok) { try { localStorage.setItem(trustKey(), String(Date.now())); } catch (e) { } m.close(); K.toast('Verificación en dos pasos activada.'); K.live('Verificación en dos pasos activada.'); return; }
        wait(go, false); setErr(form, v.error || 'Código incorrecto. Inténtalo de nuevo.'); inp.select();
      }
      form.addEventListener('submit', function (e) { e.preventDefault(); verify(); });
      inp.addEventListener('input', function () { if (inp.value.replace(/\D/g, '').length === 6) verify(); });
    });
  };
  A.tfOff = function () {
    var m = K.openModal({ title: 'Desactivar la verificación en dos pasos', focus: '#stCode', onClose: paint2fa, html: '<form data-f novalidate><p>Tu cuenta quedará protegida solo por la contraseña, y Portify te pedirá activarla de nuevo al volver a entrar. Escribe un código de tu autenticador para confirmar.</p>' + codeField('Código') +
      '<p class="err" data-err role="alert"></p><div class="st-mact"><button type="button" class="btn btn-ghost" data-mclose>Conservarla</button>' + cbtn('go', 'Desactivar', 'btn-primary', ' type="submit"') + '</div></form>' });
    var form = m.body.querySelector('[data-f]');
    form.addEventListener('submit', async function (e) {
      e.preventDefault(); var code = form.querySelector('#stCode').value.trim(), go = form.querySelector('[data-act="go"]');
      if (!code) { setErr(form, 'Escribe un código.'); return; }
      wait(go, true); setErr(form, '');
      var r = await AU.disableTwoFactor(code);
      if (r.ok) { try { localStorage.removeItem(trustKey()); } catch (er) { } m.close(); K.toast('Verificación en dos pasos desactivada.'); K.live('Verificación en dos pasos desactivada.'); return; }
      wait(go, false); setErr(form, r.error || 'Código incorrecto. Inténtalo de nuevo.');
    });
  };
  /* olvidar la confianza del navegador: la próxima vez que entres te pide el código. La sesión de ahora sigue (no se toca bp-2fa-token). */
  A.trustOff = function () { try { localStorage.removeItem(trustKey()); } catch (e) { } paint2fa(); K.toast('Este navegador volverá a pedirte el código.'); };

  /* ================= Datos · descargar y eliminar ================= */
  function paintData() {
    var h = host('data'); if (!h) return;
    if (demo()) { h.innerHTML = card('stH-mis', 'Tus datos', null, DEMO_NOTE); return; }
    h.innerHTML = card('stH-mis', 'Tus datos', 'Una copia completa de lo que Portify guarda de ti.',
      row('Descargar mis datos', 'Un archivo JSON con tu cuenta, tus portafolios, tu actividad de seguridad y tus comentarios. No incluye secretos.', cbtn('dataExport', 'Descargar JSON', 'btn-secondary btn-sm'))) +
      card('stH-del', 'Eliminar cuenta', 'Se borran tu cuenta y todos tus datos, y se cancela tu suscripción de pago. No se puede deshacer.',
        row('Eliminar para siempre', 'Descarga antes tus datos si los quieres conservar.', cbtn('delAcct', 'Eliminar mi cuenta…', 'btn-secondary btn-sm')), 'st-zone');
  }
  A.dataExport = function (btn) {
    wait(btn, true);
    send('/account/export', 'GET').then(function (r) {
      wait(btn, false);
      if (r.status === 200 && r.json && r.json.account) { K.download('portify-mis-datos-' + stamp() + '.json', JSON.stringify(r.json, null, 2), 'application/json'); K.toast('Descarga lista.'); K.live('Descarga lista.'); return; }
      K.toast(why(r, 'No se pudo preparar la descarga (' + r.status + ').'));
    });
  };
  A.delAcct = function () {
    var email = (user() && user().email) || K.email || '';
    var m = K.openModal({ title: 'Eliminar tu cuenta', focus: '#stDelMail', html: '<form data-f novalidate>' +
      '<p>Se borrarán de forma permanente tu cuenta, tus portafolios, tus movimientos y tus alertas, y se cancelará tu suscripción de pago. Esto no se puede deshacer.</p>' +
      field('stDelMail', 'Para confirmar, escribe tu correo (<b>' + esc(email) + '</b>)', 'type="email" autocomplete="off" spellcheck="false" autocapitalize="off"') +
      '<button type="button" class="st-hold" data-hold disabled aria-disabled="true"><span>Mantén presionado para eliminar</span><span class="st-hold-f" aria-hidden="true">Eliminando…</span></button>' +
      '<p class="muted">Con el teclado, mantén Intro o Espacio.</p><p class="err" data-err role="alert"></p>' +
      '<div class="st-mact"><button type="button" class="btn btn-ghost" data-mclose>Cancelar</button></div></form>' });
    var form = m.body.querySelector('[data-f]'), mail = form.querySelector('#stDelMail'), hold = form.querySelector('[data-hold]'), t = 0, working = false;
    function ok() { return mail.value.trim().toLowerCase() === email.toLowerCase() && !!email; }
    mail.addEventListener('input', function () { var on = ok(); hold.disabled = !on; hold.setAttribute('aria-disabled', String(!on)); });
    form.addEventListener('submit', function (e) { e.preventDefault(); });
    function start() { if (!ok() || working || t) return; hold.setAttribute('data-holding', ''); t = setTimeout(function () { t = 0; run(); }, 1600); }
    function stop() { clearTimeout(t); t = 0; if (!working) hold.removeAttribute('data-holding'); }
    hold.addEventListener('pointerdown', function (e) { if (e.button === 0 || e.pointerType !== 'mouse') start(); });
    ['pointerup', 'pointerleave', 'pointercancel', 'blur'].forEach(function (ev) { hold.addEventListener(ev, stop); });
    hold.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); start(); } });
    hold.addEventListener('keyup', function (e) { if (e.key === 'Enter' || e.key === ' ') stop(); });
    /* el servidor exige un inicio de sesión de hace menos de 10 min para borrar: se confirma con la contraseña (o con Google) y se reintenta */
    function askPassword() {
      return new Promise(function (resolve) {
        var box = form.querySelector('[data-reauth]');
        if (!box) {
          box = doc.createElement('div'); box.setAttribute('data-reauth', '');
          box.innerHTML = field('stDelPw', 'Por seguridad, escribe tu contraseña', 'type="password" autocomplete="current-password"') + '<div class="st-mact"><button type="button" class="btn btn-primary" data-rok>Confirmar y eliminar</button></div>';
          form.insertBefore(box, form.querySelector('[data-err]'));
        }
        var inp = box.querySelector('input'), okb = box.querySelector('[data-rok]'); inp.value = ''; inp.focus();
        okb.onclick = function () { if (!inp.value) { setErr(form, 'Escribe tu contraseña.'); return; } var v = inp.value; box.remove(); resolve(v); };
      });
    }
    async function reauth() {
      var u = user(); if (!u) return false;
      try {
        if (hasPassword(u)) { var pw = await askPassword(); await u.reauthenticateWithCredential(window.firebase.auth.EmailAuthProvider.credential(u.email, pw)); }
        else await u.reauthenticateWithPopup(new window.firebase.auth.GoogleAuthProvider());
        await u.getIdToken(true);
        return true;
      } catch (e) { setErr(form, 'No pudimos confirmar tu identidad. Revisa tu contraseña e inténtalo de nuevo.'); return false; }
    }
    function wipeLocal() {
      /* nada de esta cuenta debe quedar en el navegador (claves campo.*, bp-* y la pestaña); solo se conservan las preferencias de tema */
      try { Object.keys(localStorage).forEach(function (k) { if (/^(campo[.-]|bp-)/.test(k) && !/theme|tint/.test(k)) localStorage.removeItem(k); }); sessionStorage.clear(); } catch (e) { }
    }
    async function run() {
      working = true; hold.querySelector('span').textContent = 'Eliminando…'; setErr(form, '');
      /* el documento heredado de Firestore (users/{uid}) lo borra el cliente antes de perder la sesión; sin reglas o sin documento, se sigue */
      try { if (AU.db && user()) await AU.db.collection('users').doc(user().uid).delete(); } catch (e) { }
      var r = await send('/account', 'DELETE');
      if (r.status === 403 && r.json && r.json.detail === 'reauth_required') {
        if (await reauth()) r = await send('/account', 'DELETE');
      }
      if (r.status === 200) {
        /* los datos y la identidad ya no existen: se cierra la sesión local, se limpia el navegador y se vuelve al inicio */
        try { await AU.clearSession(); } catch (e) { }
        wipeLocal();
        location.replace('index.html'); return;
      }
      working = false; hold.removeAttribute('data-holding'); hold.querySelector('span').textContent = 'Mantén presionado para eliminar';
      if (r.status === 403 && r.json && r.json.detail === 'reauth_required') { setErr(form, 'Para eliminar la cuenta hace falta que inicies sesión de nuevo: cierra sesión, entra otra vez e inténtalo.'); return; }
      setErr(form, why(r, 'No se pudo eliminar la cuenta (' + r.status + '). Tus datos siguen intactos.'));
    }
  };

  paintProfile(); paintFeedback(); paintPassword(); paint2fa(); paintData();
  /* QR de la activación: la librería ya la usan login y registro */
  window.__settingsAccount = { paint2fa: paint2fa };
})();
