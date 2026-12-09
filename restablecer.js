/* Crear la contraseña nueva a partir del enlace del correo.
   El código del enlace (oobCode de Firebase) llega en el fragmento: #codigo=…  Se lee, se guarda solo en memoria y se quita de la barra
   de direcciones. Con él, Firebase confirma a qué cuenta pertenece (verifyPasswordResetCode) y cambia la contraseña (confirmPasswordReset);
   el enlace sirve una sola vez. */
(function () {
  'use strict';
  var A = window.BlackPortfolioAuth;
  var fb = A && A.firebaseAuth;
  function $(id) { return document.getElementById(id); }

  var VIEWS = ['Loading', 'Form', 'Done', 'Bad'];
  function show(name) {
    VIEWS.forEach(function (n) { $('view' + n).hidden = n !== name; });
    var h = document.querySelector('#view' + name + ' h1');
    if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
  }
  function bad(text) { $('rBadMsg').textContent = text; show('Bad'); }

  function maskEmail(e) {
    var i = String(e || '').indexOf('@');
    return i < 1 ? String(e || '') : e.charAt(0) + '***' + e.slice(i);
  }

  var ERRORES = {
    'auth/expired-action-code': 'El enlace caducó. Pide uno nuevo desde «¿Olvidaste tu contraseña?».',
    'auth/invalid-action-code': 'El enlace no es válido o ya se usó. Cada enlace sirve una sola vez.',
    'auth/user-disabled': 'Esta cuenta está deshabilitada. Escríbenos si crees que es un error.',
    'auth/user-not-found': 'No encontramos la cuenta de este enlace.',
  };

  if (!fb) { bad('No se pudo cargar la página. Recárgala e inténtalo de nuevo.'); return; }

  // ── 1) El código del enlace ────────────────────────────────────────────────
  var m = /(?:^|[#&])codigo=([A-Za-z0-9_-]{20,400})/.exec(location.hash || '');
  var code = m ? m[1] : '';
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* sin historial: no importa */ }
  if (!code) { bad('Falta el código del enlace. Abre el enlace completo del correo o pide uno nuevo.'); return; }

  fb.verifyPasswordResetCode(code).then(function (email) {
    $('rWho').textContent = maskEmail(email);
    show('Form');
    $('rPw').focus({ preventScroll: true });
  }).catch(function (err) {
    bad(ERRORES[err && err.code] || 'No pudimos verificar el enlace. Revisa tu conexión e inténtalo de nuevo.');
  });

  // ── 2) Mostrar/ocultar y fuerza ────────────────────────────────────────────
  var pw = $('rPw'), pw2 = $('rPw2'), msg = $('rMsg'), submit = $('rSubmit');
  var RULES = [/.{8,}/, /[0-9]/, /[a-z]/, /[A-Z]/, /[!-\/:-@[-`{-~]/];
  var LABELS = ['—', 'Débil', 'Media', 'Suficiente', 'Fuerte', 'Muy fuerte'];
  var bars = document.querySelectorAll('#rBars .pw-bar');

  $('rToggle').addEventListener('click', function () {
    var show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    $('rEye').classList.toggle('hidden', show);
    $('rEyeOff').classList.toggle('hidden', !show);
    this.setAttribute('aria-pressed', String(show));
  });

  function setMsg(text, kind) { msg.textContent = text; msg.className = 'form-message' + (kind ? ' ' + kind : ''); }

  pw.addEventListener('input', function () {
    var score = RULES.reduce(function (n, r) { return n + (r.test(pw.value) ? 1 : 0); }, 0);
    bars.forEach(function (b, i) { b.className = 'pw-bar' + (i < score ? ' active-' + score : ''); });
    $('rStrength').textContent = pw.value ? LABELS[score] : '—';
    setMsg('', '');
  });
  pw2.addEventListener('input', function () { setMsg('', ''); });

  // ── 3) Guardar ─────────────────────────────────────────────────────────────
  var busy = false;
  $('rForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (busy) return;
    if (pw.value.length < 8) { setMsg('La contraseña debe tener al menos 8 caracteres.', 'error'); pw.focus(); return; }
    if (pw.value !== pw2.value) { setMsg('Las contraseñas no coinciden.', 'error'); pw2.focus(); return; }
    busy = true; submit.disabled = true; submit.textContent = 'Guardando…'; setMsg('', '');
    fb.confirmPasswordReset(code, pw.value).then(function () {
      pw.value = ''; pw2.value = '';
      // Cambiar la contraseña invalida la confianza en este navegador: cerrar sesión (a propósito) la conserva 7 días para no pedir el
      // código en cada entrada, así que se borra AQUÍ, de forma explícita. Si no, quien restablece la contraseña con el correo
      // entraba sin el segundo factor en un navegador que ya había sido verificado antes del cambio.
      try {
        ['bp-2fa-token', 'bp-2fa-owner'].forEach(function (k) { localStorage.removeItem(k); });
        Object.keys(localStorage).filter(function (k) { return k.indexOf('totp_trusted_') === 0; })
          .forEach(function (k) { localStorage.removeItem(k); });
      } catch (e1) { /* almacenamiento bloqueado: no hay nada guardado que quitar */ }
      // una sesión anterior de este navegador (con la contraseña vieja) ya no vale: que el siguiente inicio sea limpio
      // clearSession también borra el token 2FA y los datos locales de la cuenta anterior de este navegador; signOut solo cerraba Firebase
      try { if (A.clearSession) A.clearSession(); else fb.signOut(); } catch (e2) { /* nada que cerrar */ }
      show('Done');
    }).catch(function (err) {
      var c = err && err.code;
      if (c === 'auth/weak-password') { setMsg('Elige una contraseña más larga: mínimo 8 caracteres.', 'error'); }
      else if (c === 'auth/expired-action-code' || c === 'auth/invalid-action-code') { bad(ERRORES[c]); return; }
      else { setMsg(ERRORES[c] || 'No se pudo guardar la contraseña. Revisa tu conexión e inténtalo de nuevo.', 'error'); }
      busy = false; submit.disabled = false; submit.textContent = 'Guardar contraseña';
    });
  });
})();
