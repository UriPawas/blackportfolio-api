/* ==========================================================================
   BlackPortfolio — registro (producción)
   Alta real: Firebase Authentication vía window.BlackPortfolioAuth, canje de
   código de beta, checkout de Stripe para planes de pago y activación
   obligatoria de 2FA. Mismo contrato de datos que el app.js histórico
   (createUser, setupTwoFactor, verifyTwoFactorSetup), montado sobre el
   marcado de registro-v4.
   ========================================================================== */

const root = document.documentElement;
const themeBtn = document.getElementById('themeToggle');
const themeSeg = document.getElementById('segTema');
const signupForm = document.getElementById('signupForm');
const selectedPlanInput = document.getElementById('selectedPlan');
const formMessage = document.getElementById('formMessage');
const acceptTerms = document.getElementById('acceptTerms');
const acceptComms = document.getElementById('acceptComms');
const consentPrivacy = document.getElementById('consentPrivacy');

function stateAttr(seg) {
  return seg.getAttribute('role') === 'tablist' ? 'aria-selected' : 'aria-pressed';
}

function moveThumb(seg, instant) {
  const thumb = seg.querySelector('.seg__thumb');
  const active = seg.querySelector(`button[${stateAttr(seg)}="true"]`);
  if (!thumb || !active) return;
  if (instant) thumb.style.transition = 'none';
  thumb.style.transform = `translateX(${active.offsetLeft - 2}px) scaleX(${active.offsetWidth})`;
  if (instant) {
    void thumb.offsetWidth;
    thumb.style.transition = '';
  }
}

function applyTheme(theme, animate) {
  if (animate) {
    root.classList.add('is-theming');
    window.setTimeout(() => root.classList.remove('is-theming'), 340);
  }
  root.setAttribute('data-theme', theme);
  try { localStorage.setItem('bp-theme', theme); } catch (e) { /* sin almacenamiento */ }

  const dark = theme === 'dark';
  if (themeBtn) {
    // interruptor: aria-pressed = tema oscuro; etiqueta fija (con aria-pressed la etiqueta no debe cambiar de sentido)
    themeBtn.setAttribute('aria-pressed', String(dark));
    themeBtn.setAttribute('aria-label', 'Tema oscuro');
  }
  if (themeSeg) {
    themeSeg.querySelectorAll('button').forEach((b) => {
      const on = b.dataset.themeSet === theme;
      b.setAttribute('aria-pressed', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    moveThumb(themeSeg, !animate);
  }
}

if (themeBtn) themeBtn.addEventListener('click', () => {
  applyTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
});
if (themeSeg) themeSeg.querySelectorAll('button').forEach((b) => {
  b.addEventListener('click', () => applyTheme(b.dataset.themeSet, true));
});
window.addEventListener('resize', () => {
  document.querySelectorAll('.seg').forEach((s) => moveThumb(s, true));
});

// ── Fuerza de contraseña ───────────────────────────────────────────────────
const pwInput = document.getElementById('password');
const pwToggle = document.getElementById('pwToggle');
const eyeIcon = document.getElementById('eyeIcon');
const eyeOffIcon = document.getElementById('eyeOffIcon');
const bars = document.querySelectorAll('.pw-bar');
const strengthText = document.getElementById('pwStrengthText');
const reqsList = document.getElementById('pwReqs');

const RULES = [
  { key: 'length',  regex: /.{8,}/ },
  { key: 'number',  regex: /[0-9]/ },
  { key: 'lower',   regex: /[a-z]/ },
  { key: 'upper',   regex: /[A-Z]/ },
  { key: 'special', regex: /[!-\/:-@[-`{-~]/ }
];
const LABELS = ['—', 'Débil', 'Media', 'Suficiente', 'Fuerte', 'Muy fuerte'];

if (pwToggle && pwInput) {
  pwToggle.addEventListener('click', () => {
    const show = pwInput.type === 'password';
    pwInput.type = show ? 'text' : 'password';
    eyeIcon.classList.toggle('hidden', show);
    eyeOffIcon.classList.toggle('hidden', !show);
    pwToggle.setAttribute('aria-pressed', String(show));
    pwToggle.setAttribute('aria-label', 'Mostrar contraseña');
  });
}

if (reqsList && pwInput) {
  reqsList.hidden = true;
  pwInput.addEventListener('focus', () => { reqsList.hidden = false; });
  pwInput.addEventListener('blur', () => {
    const allMet = RULES.every(r => r.regex.test(pwInput.value));
    if (!pwInput.value || allMet) reqsList.hidden = true;
  });
}

function scorePassword() {
  const val = pwInput.value;
  let score = 0;
  RULES.forEach((rule) => {
    const met = rule.regex.test(val);
    if (met) score++;
    const li = reqsList && reqsList.querySelector(`li[data-req="${rule.key}"]`);
    if (li) li.classList.toggle('met', met);
  });
  bars.forEach((bar, i) => {
    bar.className = 'pw-bar';
    if (i < score) bar.classList.add(`active-${score}`);
  });
  strengthText.textContent = val.length ? LABELS[score] : '—';
  if (val.length) strengthText.dataset.level = String(score);
  else delete strengthText.dataset.level;
  return score;
}

if (pwInput) pwInput.addEventListener('input', scorePassword);

// ── Plan ─────────────────────────────────────────────────────────────────
document.querySelectorAll('#planPicker input[name="plan"]').forEach((r) => {
  r.addEventListener('change', () => { if (r.checked) selectedPlanInput.value = r.value; });
});

const PAID_PLANS = new Set(['Investor', 'Advisor Pro', 'Wealth Desk']);
function isPaidPlan(plan) { return PAID_PLANS.has(plan); }

// ── Código de invitación: toggle + prellenado por URL (?code=/?plan=) ─────
const betaToggle = document.getElementById('signupBetaToggle');
const betaRow = document.getElementById('betaCodeRow');
const betaInput = document.getElementById('betaCode');
const betaHint = document.getElementById('betaCodeHint');

if (betaToggle && betaRow) {
  betaToggle.addEventListener('click', () => {
    const open = betaRow.classList.toggle('hidden') === false;
    betaToggle.textContent = open ? 'No usar código de invitación' : '¿Tienes un código de invitación?';
    betaToggle.setAttribute('aria-expanded', String(open));
    if (open && betaInput) betaInput.focus();
  });
}

if (betaInput) {
  betaInput.addEventListener('input', () => {
    betaInput.value = betaInput.value.toUpperCase().replace(/\s+/g, '');
  });
}

let _billingCycle = 'monthly';

// Precio mensual equivalente del ciclo anual (api.py PLAN_PRICES: 18000 / 56400 / 123600 centavos al año ÷ 12).
// Quien llega desde /planes con "Anual" tiene que ver en las tarjetas lo que va a pagar, no el precio mensual.
const YEARLY_MONTHLY_USD = { 'Investor': 15, 'Advisor Pro': 47, 'Wealth Desk': 103 };
function showYearlyPrices() {
  document.querySelectorAll('#planPicker .plan').forEach((label) => {
    const usd = YEARLY_MONTHLY_USD[label.querySelector('input')?.value];
    const price = label.querySelector('.plan__price');
    if (usd && price) price.innerHTML = `$${usd} <small>USD/mes · facturado anual</small>`;
  });
  const foot = document.querySelector('#planPicker .plans__foot');
  if (foot) foot.textContent = 'Ciclo anual: se cobra una sola vez al año (≈ 20 % menos que pagar mes a mes). Puedes cambiar o cancelar el plan después desde el portal de facturación.';
}

(function prefillFromUrl() {
  const params = new URLSearchParams(window.location.search);
  // Ciclo elegido en /planes (?cycle=yearly). Cualquier otro valor se cobra mensual.
  _billingCycle = params.get('cycle') === 'yearly' ? 'yearly' : 'monthly';
  if (_billingCycle === 'yearly') showYearlyPrices();
  const plan = params.get('plan');
  if (plan) {
    const radio = document.querySelector(`#planPicker input[name="plan"][value="${CSS.escape(plan)}"]`);
    if (radio) { radio.checked = true; selectedPlanInput.value = plan; }
  }
  const code = (params.get('code') || params.get('beta') || params.get('codigo') || '').trim().toUpperCase();
  if (code && betaInput) {
    betaInput.value = code;
    betaRow.classList.remove('hidden');
    betaToggle.textContent = 'No usar código de invitación';
    betaToggle.setAttribute('aria-expanded', 'true');
    if (betaHint) betaHint.textContent = '✓ Código de invitación detectado: se aplicará automáticamente al crear tu cuenta.';
  }
})();

// ── Mensajes ────────────────────────────────────────────────────────────
function showFormMessage(text, type) {
  formMessage.textContent = text;
  formMessage.className = `form-message ${type}`;
}

// ── Canje de código de beta ─────────────────────────────────────────────
let _betaAccessGranted = false;

async function redeemBetaCodeIfPresent() {
  const code = (betaInput?.value || '').trim().toUpperCase();
  if (!code) return false;
  try { localStorage.setItem('bp-pending-beta-code', code); } catch {}
  const RAILWAY_API = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? 'http://127.0.0.1:8000'
    : 'https://blackportfolio-api-production.up.railway.app';
  const firebaseUser = window.BlackPortfolioAuth.firebaseAuth.currentUser;
  if (!firebaseUser) return false;
  try {
    const idToken = await firebaseUser.getIdToken();
    const res = await fetch(`${RAILWAY_API}/api/beta/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ code })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      try { localStorage.removeItem('bp-pending-beta-code'); } catch {}
      if (res.status === 409) { _betaAccessGranted = true; return true; }
      showFormMessage(data.detail || 'No se pudo canjear el código de beta.', 'error');
      return false;
    }
    try { localStorage.removeItem('bp-pending-beta-code'); } catch {}
    _betaAccessGranted = true;
    showFormMessage(`✓ Código de beta canjeado: plan ${data.plan} hasta ${new Date(data.expiresAt).toLocaleDateString()}.`, 'success');
    return true;
  } catch {
    showFormMessage('No se pudo canjear el código de beta. Verifica tu conexión.', 'error');
    return false;
  }
}

// ── Stripe checkout ──────────────────────────────────────────────────────
function twoFaHeader() {
  let t = null;
  try { t = localStorage.getItem('bp-2fa-token') || sessionStorage.getItem('bp-2fa-token'); } catch {}
  return t ? { 'X-2FA-Token': t } : {};
}

async function startStripeCheckout({ plan, billingCycle }) {
  const RAILWAY_API = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? 'http://127.0.0.1:8000'
    : 'https://blackportfolio-api-production.up.railway.app';
  const firebaseUser = window.BlackPortfolioAuth.firebaseAuth.currentUser;
  if (!firebaseUser) throw new Error('Tu sesion expiro. Inicia sesion nuevamente.');
  const idToken = await firebaseUser.getIdToken();
  const res = await fetch(`${RAILWAY_API}/api/billing/stripe/create-checkout-session`, {
    method: 'POST',
    // X-2FA-Token: el cobro exige el segundo factor. Quien acaba de activar 2FA en el alta
    // tiene el token en localStorage (lo guarda auth.js al verificar el primer código); sin
    // mandarlo, todo usuario nuevo con plan de pago recibía 403 "2fa_required".
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}`, ...twoFaHeader() },
    body: JSON.stringify({ plan, billingCycle })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Error al iniciar el pago');
  }
  const data = await res.json();
  // Solo se navega a Stripe: la URL llega por red y un host ajeno (o `javascript:`) sería una redirección abierta.
  const stripeUrl = (() => { try { const u = new URL(String(data.url || '')); return u.protocol === 'https:' && (u.hostname === 'checkout.stripe.com' || u.hostname === 'billing.stripe.com') ? u.href : ''; } catch { return ''; } })();
  if (!stripeUrl) throw new Error('No se pudo abrir la pasarela de pago. Intenta de nuevo.');
  window.location.href = stripeUrl;
}

async function proceedAfterAuth() {
  if (_betaAccessGranted) { window.location.href = 'main.html'; return; }
  const plan = selectedPlanInput.value;
  if (!isPaidPlan(plan)) { window.location.href = 'main.html'; return; }
  try {
    showFormMessage('Plan de pago seleccionado. Redirigiendo al pago seguro…', 'success');
    await startStripeCheckout({ plan, billingCycle: _billingCycle });
  } catch (err) {
    showFormMessage((err.message || 'No se pudo iniciar el pago.') + ' Vuelve a elegir tu plan para reintentar.', 'error');
  }
}

// ── Diálogo 2FA: foco atrapado y escuchas que se limpian al reabrir ─────
// Cada apertura aborta las escuchas de la anterior (antes se acumulaban y el código se verificaba dos veces).
let _totpCtl = null;
function trapFocus(overlay, signal) {
  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = Array.from(overlay.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
      .filter(el => !el.disabled && el.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !overlay.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }, { signal });
}

// ── Alta de 2FA obligatoria tras crear cuenta ───────────────────────────
// `onDone`: qué hacer al activarse el 2FA (por omisión, seguir al pago o al dashboard). El alta con Google pasa su propia continuación
// (canje de beta y selección de plan) para no perderla.
function openTotpSetupModal(uid, onDone) {
  if (_totpCtl) _totpCtl.abort();
  _totpCtl = new AbortController();
  const signal = _totpCtl.signal;
  const modal      = document.getElementById('totpSetupModal');
  const loading    = document.getElementById('totpSetupLoading');
  const content    = document.getElementById('totpSetupContent');
  const qrImg      = document.getElementById('totpQrImg');
  const manualKey  = document.getElementById('totpManualKey');
  const grid       = document.getElementById('totpSetupOtpGrid');
  const verifyBtn  = document.getElementById('totpSetupVerifyBtn');
  const msg        = document.getElementById('totpSetupMsg');
  const spinner    = document.getElementById('totpSetupSpinner');
  const loadingMsg = document.getElementById('totpSetupLoadingMsg');
  const retryWrap  = document.getElementById('totpSetupRetry');
  const retryBtn   = document.getElementById('totpSetupRetryBtn');
  const logoutBtn  = document.getElementById('totpSetupLogoutBtn');
  const boxes      = Array.from(grid.querySelectorAll('.otp-box'));

  modal.classList.remove('hidden');
  trapFocus(modal, signal);

  // El 2FA es obligatorio: si el QR no se genera (red, servidor) la persona no puede quedarse en un diálogo sin salida. Se le da
  // «Reintentar» y «Cerrar sesión» (al volver a entrar, el login le vuelve a pedir configurarlo).
  function showSetupError(text) {
    loading.classList.remove('hidden');
    content.classList.add('hidden');
    spinner.classList.add('hidden');
    loadingMsg.textContent = text;
    retryWrap.classList.remove('hidden');
    retryBtn.focus({ preventScroll: true });
  }

  function runSetup() {
    loading.classList.remove('hidden');
    content.classList.add('hidden');
    spinner.classList.remove('hidden');
    loadingMsg.textContent = 'Generando código QR…';
    retryWrap.classList.add('hidden');

    window.BlackPortfolioAuth.setupTwoFactor().then(result => {
      if (!result.ok) {
        showSetupError(result.error || 'No se pudo generar el código QR. Revisa tu conexión y reintenta.');
        return;
      }
      loading.classList.add('hidden');
      if (typeof QRCode !== 'undefined') {
        QRCode.toDataURL(result.otpauthUri, { width: 200, margin: 2 }, function (err, url) {
          if (err) qrImg.removeAttribute('src'); else qrImg.src = url;   // nunca src="" (pediría la propia página)
        });
      } else {
        qrImg.style.display = 'none';
      }
      manualKey.textContent = result.manualKey;
      content.classList.remove('hidden');
      boxes[0].focus({ preventScroll: true });
    }).catch(() => {
      showSetupError('No se pudo generar el código QR. Revisa tu conexión y reintenta.');
    });
  }

  retryBtn.addEventListener('click', runSetup, { signal });
  logoutBtn.addEventListener('click', async () => {
    logoutBtn.disabled = true;
    try { await window.BlackPortfolioAuth.clearSession(); } catch {}
    window.location.href = 'login.html';
  }, { signal });
  runSetup();

  function getCode() { return boxes.map(b => b.value).join(''); }
  function syncBtn() { verifyBtn.disabled = !boxes.every(b => b.value !== ''); }
  function clearError() {
    msg.textContent = '';
    msg.className = 'totp-setup-msg';
    boxes.forEach(b => b.classList.remove('otp-box--error'));
  }
  function maybeAutoVerify() {
    if (boxes.every(b => b.value !== '') && !verifyBtn.disabled) verifyBtn.click();
  }

  boxes.forEach((box, i) => {
    box.addEventListener('input', () => {
      box.value = box.value.replace(/\D/g, '').slice(-1);
      clearError();
      if (box.value && i < 5) boxes[i + 1].focus();
      syncBtn();
      maybeAutoVerify();
    }, { signal });
    box.addEventListener('keydown', e => {
      if (e.key === 'Backspace' && !box.value && i > 0) boxes[i - 1].focus();
      else if (e.key === 'ArrowLeft' && i > 0) boxes[i - 1].focus();
      else if (e.key === 'ArrowRight' && i < 5) boxes[i + 1].focus();
    }, { signal });
    box.addEventListener('paste', e => {
      e.preventDefault();
      const digits = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
      digits.split('').forEach((d, j) => { if (boxes[j]) boxes[j].value = d; });
      clearError();
      syncBtn();
      const next = boxes.findIndex(b => !b.value);
      (next === -1 ? boxes[5] : boxes[next]).focus();
      maybeAutoVerify();
    }, { signal });
  });

  verifyBtn.addEventListener('click', async () => {
    const code = getCode();
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Verificando…';
    clearError();

    const result = await window.BlackPortfolioAuth.verifyTwoFactorSetup(code);

    if (result.ok) {
      sessionStorage.setItem('totp_verified', uid);
      try { localStorage.setItem('totp_trusted_' + uid, String(Date.now())); } catch {}
      msg.textContent = '✓ 2FA activado. Continuando…';
      msg.className = 'totp-setup-msg form-message success';
      setTimeout(() => { (onDone || proceedAfterAuth)(); }, 1200);
      return;
    }

    msg.textContent = result.error || 'Código incorrecto. Intenta de nuevo.';
    msg.className = 'totp-setup-msg form-message error';
    boxes.forEach(b => { b.value = ''; b.classList.add('otp-box--error'); });
    verifyBtn.textContent = 'Activar 2FA y acceder al dashboard';
    verifyBtn.disabled = true;
    boxes[0].focus();
  }, { signal });

}

// ── Envío del formulario ─────────────────────────────────────────────────
signupForm.addEventListener('submit', async (event) => {
  event.preventDefault();

  if (!acceptTerms.checked) {
    consentPrivacy.classList.add('is-missing');
    showFormMessage('Necesitamos tu consentimiento expreso para tratar datos patrimoniales. Sin eso no podemos abrir la cuenta.', 'error');
    acceptTerms.focus();
    return;
  }
  consentPrivacy.classList.remove('is-missing');

  const formData = new FormData(signupForm);
  const payload = Object.fromEntries(formData.entries());
  payload.commsOptIn = !!(acceptComms && acceptComms.checked);   // #acceptComms no tiene name: no entra en FormData
  const requestedPlan = payload.selectedPlan;

  try {
    const newUser = await window.BlackPortfolioAuth.createUser(payload);
    const betaCodeValue = (payload.betaCode || '').trim();
    signupForm.reset();
    selectedPlanInput.value = requestedPlan;
    if (betaCodeValue) {
      if (betaInput) betaInput.value = betaCodeValue;
      if (newUser.beta && newUser.beta.ok) {
        // createUser ya lo canjeó (antes de escribir el perfil): no se repite
        _betaAccessGranted = true;
        try { localStorage.removeItem('bp-pending-beta-code'); } catch {}
        const hasta = newUser.beta.expiresAt ? ` hasta ${new Date(newUser.beta.expiresAt).toLocaleDateString()}` : '';
        showFormMessage(`✓ Código de beta canjeado: plan ${newUser.beta.plan}${hasta}.`, 'success');
      } else {
        await redeemBetaCodeIfPresent();
      }
    } else {
      showFormMessage(`Cuenta creada con éxito para ${newUser.fullName}. Configura tu autenticador para mayor seguridad.`, 'success');
    }
    openTotpSetupModal(newUser.id);
  } catch (error) {
    showFormMessage(error.message, 'error');
  }
});

// ── Registro con Google ──────────────────────────────────────────────────
const googleSignupBtn = document.getElementById('googleSignupBtn');
if (googleSignupBtn) {
  googleSignupBtn.addEventListener('click', async () => {
    // El alta con Google también trata datos patrimoniales: mismo consentimiento expreso que con correo (antes se saltaba)
    if (!acceptTerms.checked) {
      consentPrivacy.classList.add('is-missing');
      showFormMessage('Necesitamos tu consentimiento expreso para tratar datos patrimoniales. Sin eso no podemos abrir la cuenta.', 'error');
      acceptTerms.focus();
      return;
    }
    consentPrivacy.classList.remove('is-missing');
    const span = googleSignupBtn.querySelector('span');
    const original = span.textContent;
    googleSignupBtn.classList.add('is-loading');
    googleSignupBtn.disabled = true;
    span.textContent = 'Abriendo Google…';

    // deferProfile: la cuenta NUEVA no escribe su perfil en el servidor todavía; se escribe abajo, ya con el consentimiento
    const result = await window.BlackPortfolioAuth.authenticateWithGoogle({ deferProfile: true });

    googleSignupBtn.classList.remove('is-loading');
    googleSignupBtn.disabled = false;
    span.textContent = original;

    if (!result.ok) {
      showFormMessage(result.error, 'error');
      return;
    }
    showFormMessage(
      result.isNew
        ? `Cuenta creada con Google para ${result.user.fullName}.`
        : `Bienvenido de vuelta, ${result.user.fullName}.`,
      'success'
    );
    // Primero el canje de beta (con la beta cerrada es lo que mete el correo en la allowlist) y después el perfil y el consentimiento.
    const redeemed = await redeemBetaCodeIfPresent();
    // El consentimiento se ESPERA antes de cualquier redirección: antes se mandaba sin await y el salto a main.html o a Stripe
    // cancelaba la petición en vuelo, así que la prueba del consentimiento (LFPDPPP) se perdía en silencio.
    const consent = { terms: true, comms: !!(acceptComms && acceptComms.checked) };
    // Se COMPRUEBA que el servidor lo guardó (antes un 503 o una red caída se ignoraban). Solo bloquea a una cuenta NUEVA: una que ya existía
    // pudo tener 2FA activo y aquí aún no tiene su código, así que su consentimiento (dado al registrarse) se sigue guardando sin frenarla.
    let consentSaved = false;
    try {
      if (result.isNew) await window.BlackPortfolioAuth.completeGoogleSignup(consent);   // perfil diferido + consentimiento
      for (let intento = 1; intento <= 3 && !consentSaved; intento++) {
        const r = await window.BlackPortfolioAuth.saveConsent(consent);                  // y por la ruta que no depende de la allowlist
        if (r && r.ok) { consentSaved = true; break; }
        if (!result.isNew) break;
        if (intento < 3) { showFormMessage('No pudimos guardar tu consentimiento. Reintentando…', 'info'); await new Promise((res) => setTimeout(res, 800 * intento)); }
      }
    } catch {}
    if (result.isNew && !consentSaved) {
      // Sin la prueba del consentimiento no se deja abierta la cuenta nueva: se descarta para que volver a pulsar el botón sea un alta limpia.
      try { await window.BlackPortfolioAuth.discardUnconsentedAccount(); } catch {}
      try { await window.BlackPortfolioAuth.clearSession(); } catch {}
      showFormMessage('No pudimos guardar tu consentimiento (conexión o servidor). No se creó la cuenta: vuelve a pulsar «Registrarse con Google» para reintentar.', 'error');
      return;
    }

    const finish = async () => {
      if (redeemed) { window.location.href = 'main.html'; return; }
      const needsPlanSelection = result.isNew || (
        result.profileSynced !== false &&
        !result.user.planSelectionCompleted &&
        result.user.selectedPlan === 'Explorer' &&
        result.user.billingStatus !== 'active'
      );
      if (!needsPlanSelection) { window.location.href = 'main.html'; return; }
      if (isPaidPlan(selectedPlanInput.value)) { proceedAfterAuth(); return; }
      if (window.BlackPortfolioPlanPicker) {
        const choice = await window.BlackPortfolioPlanPicker.run({ defaultCycle: _billingCycle });
        if (choice && !choice.paid) window.location.href = 'main.html';
      } else {
        showFormMessage('No se pudo cargar la selección de plan. Recarga la página e intenta de nuevo.', 'error');
      }
    };
    // El 2FA es obligatorio también con Google (con correo ya se exigía): sin autenticador activo no se entra a main.html ni a Stripe.
    // Al activarlo, el diálogo sigue con el mismo camino de arriba.
    if (!(await window.BlackPortfolioAuth.isTwoFactorEnabled(result.user.id))) {
      openTotpSetupModal(result.user.id, finish);
      return;
    }
    window.setTimeout(finish, 1200);
  });
}

// ── Validación en línea ──────────────────────────────────────────────────
(function initInlineValidation() {
  const FIELD_MESSAGES = {
    fullName: 'Por favor ingresa tu nombre completo.',
    email:    'Ingresa un correo electrónico válido.',
    password: 'La contraseña debe tener al menos 8 caracteres.'
  };

  Object.entries(FIELD_MESSAGES).forEach(([id, msg]) => {
    const input = document.getElementById(id);
    if (!input) return;
    const row = input.closest('.form-row');
    if (!row) return;

    function showError() {
      if (input.validity.valid) return;
      row.classList.add('has-error');
      if (!row.querySelector('.field-error-msg')) {
        const p = document.createElement('p');
        p.className = 'field-error-msg';
        p.textContent = msg;
        row.appendChild(p);
      }
    }
    function clearError() {
      row.classList.remove('has-error');
      row.querySelector('.field-error-msg')?.remove();
    }

    input.addEventListener('blur', showError);
    input.addEventListener('input', clearError);
  });
})();

// ── Arranque ─────────────────────────────────────────────────────────────
window.BlackPortfolioAuth.ensureDemoUser();
applyTheme(root.getAttribute('data-theme') || 'light', false);

if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => {
    document.querySelectorAll('.seg').forEach((s) => moveThumb(s, true));
  });
}
