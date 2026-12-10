const loginForm = document.getElementById("loginForm");
const loginMessage = document.getElementById("loginMessage");
const submitButton = loginForm.querySelector("button[type='submit']");
const googleLoginBtn = document.getElementById("googleLoginBtn");

let failedAttempts = 0;
/* A dónde va quien termina de iniciar sesión: la app, o —si venía de pagar— de vuelta a success.html con su session_id.
   Solo esa forma exacta: cualquier otro ?next= se ignora (sin redirecciones abiertas). */
function afterLoginUrl() {
  const n = new URLSearchParams(window.location.search).get("next") || "";
  return /^success(\.html)?\?session_id=cs_[A-Za-z0-9_]{10,200}$/.test(n) ? n : "main.html";
}
let _loginFlowActive = false; // prevents onAuthStateChanged from redirecting mid-flow

function showLoginMessage(text, type) {
  loginMessage.textContent = text;
  loginMessage.className = `form-message ${type}`;
}

// ── Código de invitación en el login ─────────────────────────────────────────
// Permite canjear un código beta/promocional al iniciar sesión: el endpoint de
// canje no exige estar en la allowlist (el canje mismo añade el correo), así
// que un usuario invitado nunca queda fuera aunque el registro no lo canjeara.
const PENDING_BETA_KEY = "bp-pending-beta-code";
const betaToggle = document.getElementById("loginBetaToggle");
const betaRow    = document.getElementById("loginBetaRow");
const betaInput  = document.getElementById("loginBetaCode");

function syncBetaToggle() {
  betaToggle?.setAttribute("aria-expanded", String(!!betaRow && !betaRow.classList.contains("hidden")));
}
betaToggle?.addEventListener("click", () => {
  betaRow.classList.toggle("hidden");
  syncBetaToggle();
  if (!betaRow.classList.contains("hidden")) betaInput.focus();
});
betaInput?.addEventListener("input", () => {
  betaInput.value = betaInput.value.toUpperCase().replace(/\s+/g, "");
});

// Prellena desde la URL (?code= / ?codigo= / ?beta= distinto de "closed") o desde
// un canje pendiente que quedó guardado de un registro interrumpido.
(function initLoginBetaCode() {
  const params = new URLSearchParams(window.location.search);
  const rawBeta = params.get("beta") || "";
  const urlCode = (params.get("code") || params.get("codigo") || (rawBeta !== "closed" ? rawBeta : "") || "").trim().toUpperCase();
  const pending = (localStorage.getItem(PENDING_BETA_KEY) || "").trim().toUpperCase();
  const code = urlCode || pending;
  if (code && betaInput) {
    betaInput.value = code;
    betaRow.classList.remove("hidden");
  }
  syncBetaToggle();
})();

// Canjea el código (del campo o pendiente) tras autenticarse. Devuelve sin
// bloquear el login: si el canje falla por código inválido se muestra el error,
// pero el flujo continúa (el correo puede ya estar en la allowlist).
async function redeemLoginBetaCode() {
  const code = (betaInput?.value || localStorage.getItem(PENDING_BETA_KEY) || "").trim().toUpperCase();
  if (!code) return false;
  const res = await window.BlackPortfolioAuth.redeemBetaCode(code);
  if (res.ok) {
    localStorage.removeItem(PENDING_BETA_KEY);
    showLoginMessage(`✓ Código canjeado: plan ${res.plan} activado.`, "success");
    return true;
  }
  // 409 = ya tiene beta activa: el acceso ya existe, no es un error para el login.
  if (res.status === 409) { localStorage.removeItem(PENDING_BETA_KEY); return true; }
  // Código inválido/agotado: descarta el pendiente para no reintentar por siempre.
  if (res.status && res.status !== 0) localStorage.removeItem(PENDING_BETA_KEY);
  showLoginMessage(res.error || "No se pudo canjear el código de invitación.", "error");
  return false;
}

// ── Beta cerrada: aviso al llegar redirigido desde la app ────────────────────
if (new URLSearchParams(window.location.search).get("beta") === "closed") {
  showLoginMessage(
    "Portify está en beta cerrada. Si tienes un código de invitación, ingrésalo abajo y vuelve a entrar; si no, escríbenos para solicitar uno.",
    "error"
  );
  betaRow?.classList.remove("hidden");
  syncBetaToggle();
}

// ── Diálogos 2FA: foco atrapado dentro y escuchas que se limpian al reabrir ───
// Cada apertura crea un AbortController y aborta el de la apertura anterior: antes cada
// intento de login volvía a añadir los listeners de las casillas y botones, y un código
// tecleado se verificaba dos o tres veces.
const _dialogCtl = {};
function dialogSignal(id) {
  if (_dialogCtl[id]) _dialogCtl[id].abort();
  _dialogCtl[id] = new AbortController();
  return _dialogCtl[id].signal;
}
function trapFocus(overlay, signal) {
  overlay.addEventListener("keydown", e => {
    if (e.key !== "Tab") return;
    const items = Array.from(overlay.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
      .filter(el => !el.disabled && el.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !overlay.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }, { signal });
}

// ── Trusted device: el código 2FA se pide una vez cada 7 días por dispositivo ──
// La ventana es FIJA (no se renueva al entrar): arranca al verificar el código y
// coincide con la vigencia del token del servidor (_TWOFA_TTL_SECONDS).
const TRUSTED_DEVICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function isDeviceTrusted(uid) {
  if (sessionStorage.getItem("totp_verified") === uid) return true;
  try {
    const ts = parseInt(localStorage.getItem("totp_trusted_" + uid) || "", 10);
    if (!Number.isFinite(ts)) return false;
    if (Date.now() - ts > TRUSTED_DEVICE_TTL_MS) {
      localStorage.removeItem("totp_trusted_" + uid);
      return false;
    }
    return true;
  } catch { return false; }
}

// El token de sesión 2FA vive en UNA clave global del navegador: solo vale si es de ESTA cuenta (bp-2fa-owner lo anota al guardarlo).
function hasOwnTwoFactorToken(uid) {
  try { return !!localStorage.getItem("bp-2fa-token") && localStorage.getItem("bp-2fa-owner") === uid; } catch { return false; }
}

function trustDevice(uid) {
  sessionStorage.setItem("totp_verified", uid);
  try { localStorage.setItem("totp_trusted_" + uid, String(Date.now())); } catch {}
}

function maybeShowForgotHint() {
  if (failedAttempts < 2) return;
  if (document.getElementById("forgotHint")) return;
  const hint = document.createElement("p");
  hint.id = "forgotHint";
  hint.style.cssText = "margin:8px 0 0;font-size:0.84rem;color:var(--muted,#8fa3b1);";
  hint.innerHTML = `¿Olvidaste tu contraseña? Usa el botón <span style="color:#6f86ff;font-weight:600">¿Olvidaste tu contraseña?</span> de arriba para recibir un correo de recuperación a tu email.`;
  loginMessage.insertAdjacentElement("afterend", hint);
}

// ── Recuperación del 2FA por correo: llegada desde el enlace (#recover=…) ─────
// El secreto viaja en el fragmento de la URL: se guarda en esta pestaña y se quita de la barra de direcciones. Para usarlo hay
// que iniciar sesión con la contraseña (o con Google): handlePostAuth lo confirma y abre el alta de un autenticador nuevo.
if (window.BlackPortfolioAuth.captureRecoveryToken()) {
  showLoginMessage("Inicia sesión con tu contraseña para restablecer tu verificación en dos pasos.", "info");
}

// ── Redirect if already authenticated (with 2FA gate) ───────────────────────
window.BlackPortfolioAuth.firebaseAuth.onAuthStateChanged(async user => {
  if (!user || _loginFlowActive) return;
  // Dispositivo de confianza CON un token de sesión 2FA vivo: salta directo a la
  // app. El backend exige ese token (X-2FA-Token); sin él, main.html rebotaría al
  // login en bucle, así que solo tomamos este atajo cuando el token existe.
  if (isDeviceTrusted(user.uid) && hasOwnTwoFactorToken(user.uid)) {
    sessionStorage.setItem("totp_verified", user.uid); // sin renovar la ventana de 7 días
    window.location.href = afterLoginUrl();
    return;
  }
  // Demo user bypasses 2FA
  const extra = JSON.parse(localStorage.getItem("bp-extra-" + user.uid) || "{}");
  if (extra.isDemo || window.BlackPortfolioAuth.isDemoEmail?.(user.email)) {
    sessionStorage.setItem("totp_verified", user.uid);
    window.location.href = afterLoginUrl();
    return;
  }
  // Stale persisted session (e.g. arriving at login fresh, or reopening the tab):
  // do NOT show the 2FA gate for whoever was logged in before — the code is
  // per-user. Sign out and require a fresh login first.
  try { await window.BlackPortfolioAuth.firebaseAuth.signOut(); } catch {}
});

window.BlackPortfolioAuth.ensureDemoUser();

// ── Post-auth 2FA gate ───────────────────────────────────────────────────────
async function handlePostAuth(session) {
  if (session.isDemo) {
    sessionStorage.setItem("totp_verified", session.id);
    showLoginMessage(`Bienvenido, ${session.fullName}. Redirigiendo...`, "success");
    setTimeout(() => { window.location.href = afterLoginUrl(); }, 800);
    return;
  }

  showLoginMessage("Comprobando tu verificación en dos pasos…", "info");
  const enabled = await window.BlackPortfolioAuth.isTwoFactorEnabled(session.id);

  // Vino del enlace de recuperación: la contraseña ya la dio (acaba de iniciar sesión) y el enlace prueba que tiene el correo.
  const recoveryToken = window.BlackPortfolioAuth.pendingRecoveryToken();
  if (recoveryToken) {
    if (enabled) {
      showLoginMessage("Restableciendo tu verificación en dos pasos…", "info");
      const rec = await window.BlackPortfolioAuth.confirmTwoFactorRecovery(recoveryToken);
      if (rec.ok) { showLoginMessage("", ""); showSetupOverlay(session.id); return; }
      window.BlackPortfolioAuth.clearRecoveryToken();
      showLoginMessage(rec.error, "error");   // si aún tiene su autenticador, sigue al código de siempre
    } else {
      window.BlackPortfolioAuth.clearRecoveryToken();   // sin 2FA no hay nada que restablecer
    }
  }

  if (!enabled) {
    showLoginMessage("", "");
    showSetupOverlay(session.id);
    return;
  }

  // Dispositivo de confianza dentro de la ventana de 7 días: salta el código SOLO si
  // todavía hay un token de sesión 2FA vivo. Sin él, el backend devuelve 403 y
  // main.html rebota al login en bucle, así que caemos al overlay OTP para emitir uno nuevo.
  if (isDeviceTrusted(session.id) && hasOwnTwoFactorToken(session.id)) {
    sessionStorage.setItem("totp_verified", session.id); // sin renovar la ventana de 7 días
    showLoginMessage(`Bienvenido, ${session.fullName}. Redirigiendo...`, "success");
    setTimeout(() => { window.location.href = afterLoginUrl(); }, 600);
    return;
  }

  showLoginMessage("", "");
  showOtpOverlay(session.id);
}

// ── Google login ─────────────────────────────────────────────────────────────
// Una cuenta NUEVA creada con Google no pasó por el formulario de registro (donde se acepta el aviso de privacidad): se pide aquí.
function askGoogleConsent() {
  return new Promise((resolve) => {
    const ov = document.getElementById("consentOverlay"), terms = document.getElementById("gConsentTerms"), comms = document.getElementById("gConsentComms");
    const msg = document.getElementById("gConsentMsg"), ok = document.getElementById("gConsentOk"), no = document.getElementById("gConsentNo");
    terms.checked = false; comms.checked = false; msg.textContent = ""; msg.className = "form-message";
    ov.classList.remove("hidden"); terms.focus();
    const done = (v) => { ov.classList.add("hidden"); ok.onclick = null; no.onclick = null; ov.onkeydown = null; resolve(v); };
    ok.onclick = () => {
      if (!terms.checked) { msg.textContent = "Necesitamos tu consentimiento expreso para abrir la cuenta."; msg.className = "form-message error"; terms.focus(); return; }
      done({ terms: true, comms: comms.checked });
    };
    no.onclick = () => done(null);
    ov.onkeydown = (e) => { if (e.key === "Escape") done(null); };
  });
}

googleLoginBtn.addEventListener("click", async () => {
  const span = googleLoginBtn.querySelector("span");
  const original = span.textContent;
  try {
    await runGoogleLogin(span, original);
  } catch (e) {
    // Una excepción en cualquier paso dejaba la pantalla con el último aviso y sin ningún error (promesa rechazada sin capturar).
    console.error("[login] Google:", e);
    _loginFlowActive = false;
    googleLoginBtn.classList.remove("is-loading");
    googleLoginBtn.disabled = false;
    span.textContent = original;
    const motivo = e && (e.code || e.message);
    showLoginMessage(`No pudimos completar el acceso${motivo ? ` (${motivo})` : ""}. Inténtalo de nuevo.`, "error");
  }
});

// El click llama a esta función en el mismo turno: la ventana de Google se abre dentro del gesto del usuario (sin awaits antes).
async function runGoogleLogin(span, original) {
  googleLoginBtn.classList.add("is-loading");
  googleLoginBtn.disabled = true;
  span.textContent = "Abriendo Google…";
  _loginFlowActive = true;
  showLoginMessage("Completa el acceso en la ventana de Google…", "info");

  // onStatus: cada paso se muestra en pantalla; si algo se queda esperando, se ve DÓNDE (antes: silencio total tras cerrarse el popup)
  const result = await window.BlackPortfolioAuth.authenticateWithGoogle({
    deferProfile: true,
    onStatus: (text) => showLoginMessage(text, "info"),
  });

  googleLoginBtn.classList.remove("is-loading");
  googleLoginBtn.disabled = false;
  span.textContent = original;

  if (!result.ok) {
    _loginFlowActive = false;
    showLoginMessage(result.error, "error");
    return;
  }

  // El consentimiento se pide SOLO a una cuenta que se crea en este momento con Google (no pasó por el formulario de registro).
  // A una cuenta que ya existe no se le pide nada: entra directo (antes la casilla bloqueaba el acceso a usuarios existentes).
  let consent = null;
  if (result.isNew) {
    showLoginMessage("Necesitamos tu consentimiento para continuar: revisa la ventana «Antes de continuar».", "info");
    consent = await askGoogleConsent();
    if (!consent) {
      _loginFlowActive = false;
      // Cuenta recién creada: se borra de Firebase para que el próximo intento vuelva a ser un alta y pida el consentimiento.
      // Una cuenta que ya existía no se toca: solo se cierra la sesión.
      if (result.isNew) { try { await window.BlackPortfolioAuth.discardUnconsentedAccount(); } catch {} }
      try { await window.BlackPortfolioAuth.clearSession(); } catch {}
      showLoginMessage("Sin tu consentimiento no podemos abrir la cuenta.", "error");
      return;
    }
  }

  // Canjea código de invitación si hay uno (campo o pendiente). Con canje
  // exitoso el plan ya quedó otorgado: se salta la selección de plan.
  // Va ANTES de escribir el perfil: con la beta cerrada, el canje es lo que mete el correo en la allowlist.
  const betaRedeemed = await redeemLoginBetaCode();
  if (consent) {
    showLoginMessage("Guardando tu consentimiento…", "info");
    let saved = false;
    try {
      // Cuenta nueva: su perfil diferido (nombre, plan pedido) se escribe junto con el consentimiento.
      if (result.isNew) await window.BlackPortfolioAuth.completeGoogleSignup(consent);
      // Y el consentimiento, SIEMPRE por la ruta dedicada y ESPERADO: el setExtra de antes lo mandaba sin await y la redirección
      // posterior (a Stripe o a main.html) cancelaba la petición en vuelo; sin allowlist, además, el PATCH del perfil daba 403.
      // Y se COMPRUEBA su resultado: un 503 o una red caída se ignoraban y la cuenta quedaba sin la prueba del consentimiento.
      saved = await saveConsentVerified(consent);
    } catch {}
    if (!saved) {
      _loginFlowActive = false;
      // Cuenta recién creada y sin su consentimiento guardado: se descarta como si lo hubiera rechazado, para que volver a
      // pulsar «Continuar con Google» sea un alta nueva y lo vuelva a pedir (si no, la siguiente entrada la tomaría por una cuenta existente).
      if (result.isNew) { try { await window.BlackPortfolioAuth.discardUnconsentedAccount(); } catch {} }
      try { await window.BlackPortfolioAuth.clearSession(); } catch {}
      showLoginMessage("No pudimos guardar tu consentimiento (conexión o servidor). No se creó la cuenta: vuelve a pulsar «Continuar con Google» para reintentar.", "error");
      return;
    }
  }
  if (betaRedeemed) { await handlePostAuth(result.user); return; }

  // Usuario NUEVO con Google: que elija plan. Si es de pago, el selector redirige
  // a Stripe (no regresa). Si es gratis, continúa al alta normal (gate 2FA).
  // profileSynced === false: el perfil no se pudo leer antes del código 2FA; NO se toma como "nunca eligió plan"
  const needsPlanSelection = result.isNew || (
    result.profileSynced !== false &&
    !result.user.planSelectionCompleted &&
    result.user.selectedPlan === "Explorer" &&
    result.user.billingStatus !== "active"
  );
  if (needsPlanSelection && !window.BlackPortfolioPlanPicker) {
    _loginFlowActive = false;
    showLoginMessage("No se pudo cargar la selección de plan. Recarga la página e intenta de nuevo.", "error");
    return;
  }
  if (needsPlanSelection) {
    const pickPlan = async () => {
      showLoginMessage("Elige tu plan para continuar…", "info");
      const choice = await window.BlackPortfolioPlanPicker.run();
      if (choice && choice.paid) return; // redirigiendo a Stripe
      await handlePostAuth(result.user);
    };
    // El 2FA es obligatorio ANTES de contratar (igual que en registro.js): sin autenticador activo no se llega a Stripe. Al activarlo,
    // el diálogo sigue con el selector de plan en lugar de saltar a la app.
    if (!(await window.BlackPortfolioAuth.isTwoFactorEnabled(result.user.id))) {
      showLoginMessage("", "");
      showSetupOverlay(result.user.id, pickPlan);
      return;
    }
    await pickPlan();
    return;
  }

  await handlePostAuth(result.user);
}

// Guarda el consentimiento y COMPRUEBA la respuesta del servidor. Un fallo transitorio (red, 503) se reintenta solo dos veces con espera
// creciente; si sigue fallando devuelve false y quien llama muestra el error. Antes el resultado se ignoraba por completo.
async function saveConsentVerified(consent) {
  for (let intento = 1; intento <= 3; intento++) {
    let r = null;
    try { r = await window.BlackPortfolioAuth.saveConsent(consent); } catch {}
    if (r && r.ok) return true;
    if (intento < 3) {
      showLoginMessage("No pudimos guardar tu consentimiento. Reintentando…", "info");
      await new Promise((res) => setTimeout(res, 800 * intento));
    }
  }
  return false;
}

// ── Probar la demo: la cuenta demo no usa contraseña (entra con un token del servidor), así que un clic basta ──
document.getElementById("demoBtn")?.addEventListener("click", () => {
  document.getElementById("loginEmail").value = "demo@blackportfolio.ai";
  loginForm.requestSubmit();
});

// ── Email/password login ─────────────────────────────────────────────────────
loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const _origBtnText = submitButton.textContent;
  submitButton.disabled = true;
  submitButton.classList.add("is-loading");
  submitButton.textContent = "Entrando…";
  _loginFlowActive = true;

  function resetSubmitButton() {
    submitButton.disabled = false;
    submitButton.classList.remove("is-loading");
    submitButton.textContent = _origBtnText;
  }

  const formData = new FormData(loginForm);
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  const result = await window.BlackPortfolioAuth.authenticate(email, password);

  if (!result.ok) {
    _loginFlowActive = false;
    failedAttempts++;
    showLoginMessage(result.error, "error");
    maybeShowForgotHint();
    resetSubmitButton();
    return;
  }

  failedAttempts = 0;
  document.getElementById("forgotHint")?.remove();
  try {
    await redeemLoginBetaCode();
    await handlePostAuth(result.user);
  } catch (err) {
    // Sign-in succeeded but a downstream step (beta redeem, 2FA, bootstrap)
    // threw. Never leave the button stuck on "Entrando…" with no feedback.
    _loginFlowActive = false;
    showLoginMessage(
      (err && err.message) || "No se pudo completar el inicio de sesión. Intenta de nuevo.",
      "error"
    );
  }
  resetSubmitButton();
});

// ── Contraseña olvidada: un correo con el enlace ─────────────────────────────
(function initForgotPassword() {
  const btn = document.getElementById("forgotPwBtn");
  const ov = document.getElementById("forgotOverlay");
  if (!btn || !ov) return;
  const form = document.getElementById("forgotForm");
  const emailInput = document.getElementById("forgotEmail");
  const send = document.getElementById("forgotSend");
  const msg = document.getElementById("forgotMsg");
  let opener = null;

  function setMsg(text, kind) { msg.textContent = text; msg.className = "form-message" + (kind ? " " + kind : ""); }
  function close() { ov.classList.add("hidden"); (opener || btn).focus(); }
  function open() {
    opener = document.activeElement;
    emailInput.value = (document.getElementById("loginEmail")?.value || "").trim();
    setMsg("", "");
    send.disabled = false;
    send.textContent = "Enviarme el enlace";
    ov.classList.remove("hidden");
    trapFocus(ov, dialogSignal("forgot"));
    emailInput.focus();
  }

  btn.addEventListener("click", open);
  document.getElementById("forgotCancel").addEventListener("click", close);
  ov.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

  form.addEventListener("submit", async e => {
    e.preventDefault();
    const email = emailInput.value.trim();
    if (!email || !emailInput.validity.valid) { setMsg("Escribe un correo electrónico válido.", "error"); emailInput.focus(); return; }
    send.disabled = true;
    send.textContent = "Enviando…";
    setMsg("", "");
    const r = await window.BlackPortfolioAuth.sendPasswordReset(email);
    if (!r.ok) {
      setMsg(r.error, "error");
      send.disabled = false;
      send.textContent = "Enviarme el enlace";
      return;
    }
    setMsg("Si hay una cuenta con ese correo, te enviamos un enlace para crear una contraseña nueva. Revisa tu bandeja y la carpeta de spam; el enlace es de un solo uso y caduca pronto.", "success");
    send.textContent = "Enviar de nuevo";
    setTimeout(() => { send.disabled = false; }, 30000);   // no es un botón para inundar un buzón ajeno
  });
})();

// ── Password show/hide toggle ────────────────────────────────────────────────
(function initLoginPwToggle() {
  const toggle = document.getElementById("loginPwToggle");
  const input  = document.getElementById("loginPassword");
  const eyeOn  = document.getElementById("loginEyeIcon");
  const eyeOff = document.getElementById("loginEyeOffIcon");
  if (!toggle || !input) return;

  // aria-pressed = contraseña visible; la etiqueta fija dice qué significa "pulsado"
  toggle.addEventListener("click", () => {
    const isPassword = input.type === "password";
    input.type = isPassword ? "text" : "password";
    eyeOn.classList.toggle("hidden",  isPassword);
    eyeOff.classList.toggle("hidden", !isPassword);
    toggle.setAttribute("aria-pressed", String(isPassword));
    toggle.setAttribute("aria-label", "Mostrar contraseña");
  });
})();

// ── Inline validation ────────────────────────────────────────────────────────
(function initLoginInlineValidation() {
  const FIELD_MESSAGES = {
    loginEmail:    "Ingresa un correo electrónico válido.",
    loginPassword: "Por favor ingresa tu contraseña."
  };

  Object.entries(FIELD_MESSAGES).forEach(([id, msg]) => {
    const input = document.getElementById(id);
    if (!input) return;
    const row = input.closest(".form-row");
    if (!row) return;

    const errId = id + "Err";
    function showError() {
      if (input.validity.valid) return;
      row.classList.add("has-error");
      input.setAttribute("aria-invalid", "true");
      if (!row.querySelector(".field-error-msg")) {
        const p = document.createElement("p");
        p.className = "field-error-msg";
        p.id = errId;
        p.setAttribute("aria-live", "polite");
        p.textContent = msg;
        row.appendChild(p);
      }
      input.setAttribute("aria-describedby", errId);
    }

    function clearError() {
      row.classList.remove("has-error");
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
      row.querySelector(".field-error-msg")?.remove();
    }

    input.addEventListener("blur", showError);
    input.addEventListener("input", clearError);
  });
})();

// ── OTP Overlay ──────────────────────────────────────────────────────────────
function showOtpOverlay(uid) {
  const overlay  = document.getElementById("otpOverlay");
  const grid     = document.getElementById("otpGrid");
  const statusMsg = document.getElementById("otpStatus");
  const errorMsg  = document.getElementById("otpError");
  const fallbackBtn = document.getElementById("otpEmailFallbackBtn");
  const fallbackMsg = document.getElementById("otpFallbackMsg");
  const boxes     = Array.from(grid.querySelectorAll(".otp-box"));
  const signal    = dialogSignal("otp");

  overlay.classList.remove("hidden");
  trapFocus(overlay, signal);
  boxes.forEach(b => { b.value = ""; b.disabled = false; b.classList.remove("otp-box--complete", "otp-box--error"); });
  boxes[0].focus();

  function getCode() { return boxes.map(b => b.value).join(""); }

  function setStatus(text) {
    statusMsg.textContent = text || "";
    statusMsg.classList.toggle("hidden", !text);
  }

  function clearError() {
    errorMsg.textContent = "";
    errorMsg.classList.add("hidden");
    boxes.forEach(b => b.classList.remove("otp-box--error"));
  }

  // Sin botones: al completar el 6º dígito se verifica solo; si falla, se
  // limpian las casillas para reintentar de inmediato.
  let _verifying = false;

  async function submitCode() {
    if (_verifying || !boxes.every(b => b.value !== "")) return;
    _verifying = true;
    boxes.forEach(b => { b.disabled = true; b.classList.add("otp-box--complete"); });
    clearError();
    setStatus("Verificando…");

    const result = await window.BlackPortfolioAuth.verifyTwoFactor(getCode());

    if (result.valid) {
      trustDevice(uid);
      setStatus("✓ Verificado. Entrando…");
      window.location.href = afterLoginUrl();
      return;
    }

    setStatus("");
    errorMsg.textContent = result.error || "Código incorrecto. Comprueba la app y vuelve a intentarlo.";
    errorMsg.classList.remove("hidden");
    boxes.forEach(b => {
      b.disabled = false;
      b.value = "";
      b.classList.remove("otp-box--complete");
      b.classList.add("otp-box--error");
    });
    boxes[0].focus();
    _verifying = false;
  }

  boxes.forEach((box, i) => {
    box.addEventListener("input", e => {
      // Accept only digit
      box.value = box.value.replace(/\D/g, "").slice(-1);
      clearError();
      if (box.value && i < 5) boxes[i + 1].focus();
      submitCode();
    }, { signal });

    box.addEventListener("keydown", e => {
      if (e.key === "Backspace" && !box.value && i > 0) boxes[i - 1].focus();
      else if (e.key === "ArrowLeft"  && i > 0) boxes[i - 1].focus();
      else if (e.key === "ArrowRight" && i < 5) boxes[i + 1].focus();
    }, { signal });

    box.addEventListener("paste", e => {
      e.preventDefault();
      const digits = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
      digits.split("").forEach((d, j) => { if (boxes[j]) boxes[j].value = d; });
      clearError();
      const nextEmpty = boxes.findIndex(b => !b.value);
      (nextEmpty === -1 ? boxes[5] : boxes[nextEmpty]).focus();
      submitCode();
    }, { signal });
  });

  // ── Perdí mi autenticador: el servidor manda un enlace al correo de la cuenta ──
  // Restablecerlo exige además iniciar sesión con la contraseña: ni el enlace ni la contraseña bastan solos.
  fallbackBtn.addEventListener("click", async () => {
    fallbackBtn.disabled = true;
    fallbackMsg.classList.remove("hidden");
    fallbackMsg.className = "otp-fallback-msg";
    fallbackMsg.textContent = "Enviando el enlace a tu correo…";
    clearError();

    const res = await window.BlackPortfolioAuth.requestTwoFactorRecovery();
    if (!res.ok) {
      fallbackMsg.classList.add("otp-fallback-msg--error");
      fallbackMsg.textContent = res.error || "No se pudo enviar el enlace.";
      fallbackBtn.disabled = false;
      return;
    }

    fallbackMsg.textContent = `Te enviamos un enlace a ${res.email || "tu correo"}. Ábrelo, inicia sesión con tu contraseña y configura un autenticador nuevo. Caduca en 30 minutos; revisa también el spam.`;
    setTimeout(() => { fallbackBtn.disabled = false; }, 60000);
  }, { signal });
}

// ── Mandatory 2FA Setup Overlay (when user has no 2FA yet) ────────────────────
// onDone (opcional): qué hacer al activarlo en lugar de entrar a la app (p. ej. seguir al selector de plan antes de ir a Stripe).
function showSetupOverlay(uid, onDone) {
  const overlay   = document.getElementById("totpSetupOverlay");
  const loading   = document.getElementById("totpSetupLoading");
  const content   = document.getElementById("totpSetupContent");
  const qrImg     = document.getElementById("totpSetupQrImg");
  const manualKey = document.getElementById("totpSetupManualKey");
  const grid      = document.getElementById("totpSetupOtpGrid");
  const verifyBtn = document.getElementById("totpSetupVerifyBtn");
  const logoutBtn = document.getElementById("totpSetupLogoutBtn");
  const msg       = document.getElementById("totpSetupMsg");
  const boxes     = Array.from(grid.querySelectorAll(".otp-box"));

  boxes.forEach(b => { b.value = ""; b.classList.remove("otp-box--complete", "otp-box--error"); });
  msg.textContent = "";
  msg.className = "totp-setup-msg";
  verifyBtn.disabled = true;
  verifyBtn.textContent = "Activar y continuar";
  overlay.classList.remove("hidden");
  const signal = dialogSignal("setup");
  trapFocus(overlay, signal);

  const spinner    = document.getElementById("totpSetupSpinner");
  const loadingMsg = document.getElementById("totpSetupLoadingMsg");
  const retryWrap  = document.getElementById("totpSetupRetry");
  const retryBtn   = document.getElementById("totpSetupRetryBtn");
  const manualCopy = document.getElementById("totpSetupManualCopy");

  function showSetupError(text) {
    loading.classList.remove("hidden");
    content.classList.add("hidden");
    spinner.classList.add("hidden");
    loadingMsg.textContent = text;
    loadingMsg.style.color = "#ff8f8f";
    retryWrap.classList.remove("hidden");
    retryBtn.focus({ preventScroll: true });
  }

  // Genera (o regenera) el secreto y el QR. Cualquier fallo — red caída o el
  // backend — deja un botón de reintento en vez de un spinner colgado.
  function runSetup() {
    loading.classList.remove("hidden");
    content.classList.add("hidden");
    spinner.classList.remove("hidden");
    loadingMsg.textContent = "Generando código QR…";
    loadingMsg.style.color = "var(--muted)";
    retryWrap.classList.add("hidden");

    window.BlackPortfolioAuth.setupTwoFactor().then(result => {
      if (!result.ok) {
        showSetupError(result.error || "No se pudo generar el código. Revisa tu conexión y reintenta.");
        return;
      }
      loading.classList.add("hidden");
      content.classList.remove("hidden");
      if (typeof QRCode !== "undefined") {
        QRCode.toDataURL(result.otpauthUri, { width: 200, margin: 2 }, function(err, url) {
          // sin src="" (pediría la propia página): sin QR se quita el atributo y se oculta
          if (err) qrImg.removeAttribute("src"); else qrImg.src = url;
          qrImg.style.display = err ? "none" : "";
        });
      } else {
        qrImg.style.display = "none";
      }
      manualKey.textContent = result.manualKey;
      boxes[0].focus({ preventScroll: true });   // el foco entra al diálogo (antes se quedaba en el formulario de atrás)
    }).catch(() => {
      showSetupError("No se pudo generar el código. Revisa tu conexión y reintenta.");
    });
  }

  retryBtn.onclick = runSetup;
  document.getElementById("totpSetupErrLogoutBtn").onclick = () => logoutBtn.onclick();

  if (manualCopy) manualCopy.onclick = async () => {
    const key = (manualKey.textContent || "").trim();
    if (!key || key === "—") return;
    try { await navigator.clipboard.writeText(key); manualCopy.textContent = "✓ Copiado"; }
    catch { manualCopy.textContent = "No se pudo"; }
    setTimeout(() => { manualCopy.textContent = "Copiar"; }, 1500);
  };

  runSetup();

  function clearError() { msg.textContent = ""; msg.className = "totp-setup-msg"; boxes.forEach(b => b.classList.remove("otp-box--error")); }
  function syncBtn() { verifyBtn.disabled = !boxes.every(b => b.value !== ""); }
  // Auto-verifica al completar el sexto dígito.
  function maybeAutoVerify() {
    if (boxes.every(b => b.value !== "") && !verifyBtn.disabled) verifyBtn.onclick();
  }

  boxes.forEach((box, i) => {
    box.addEventListener("input", () => {
      box.value = box.value.replace(/\D/g, "").slice(-1);
      clearError();
      if (box.value && i < 5) boxes[i + 1].focus();
      syncBtn();
      maybeAutoVerify();
    }, { signal });
    box.addEventListener("keydown", e => {
      if (e.key === "Backspace" && !box.value && i > 0) boxes[i - 1].focus();
      else if (e.key === "ArrowLeft"  && i > 0) boxes[i - 1].focus();
      else if (e.key === "ArrowRight" && i < 5) boxes[i + 1].focus();
    }, { signal });
    box.addEventListener("paste", e => {
      e.preventDefault();
      const digits = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
      digits.split("").forEach((d, j) => { if (boxes[j]) boxes[j].value = d; });
      clearError();
      syncBtn();
      const nextEmpty = boxes.findIndex(b => !b.value);
      (nextEmpty === -1 ? boxes[5] : boxes[nextEmpty]).focus();
      maybeAutoVerify();
    }, { signal });
  });

  verifyBtn.onclick = async () => {
    const code = boxes.map(b => b.value).join("");
    verifyBtn.disabled = true;
    verifyBtn.textContent = "Verificando…";

    const result = await window.BlackPortfolioAuth.verifyTwoFactorSetup(code);
    if (result.ok) {
      trustDevice(uid);
      msg.className = "totp-setup-msg form-message success";
      if (onDone) {
        msg.textContent = "✓ Verificación activada.";
        setTimeout(() => { overlay.classList.add("hidden"); if (_dialogCtl.setup) _dialogCtl.setup.abort(); Promise.resolve(onDone()).catch(() => { _loginFlowActive = false; showLoginMessage("No pudimos continuar con la selección de plan. Recarga la página e inténtalo de nuevo.", "error"); }); }, 700);
        return;
      }
      msg.textContent = "✓ Verificación activada. Entrando…";
      setTimeout(() => { window.location.href = afterLoginUrl(); }, 700);
      return;
    }

    msg.textContent = result.error || "Código incorrecto.";
    msg.className = "totp-setup-msg form-message error";
    boxes.forEach(b => { b.value = ""; b.classList.add("otp-box--error"); });
    verifyBtn.textContent = "Activar y continuar";
    verifyBtn.disabled = true;
    boxes[0].focus();
  };

  logoutBtn.onclick = async () => {
    try { await window.BlackPortfolioAuth.firebaseAuth.signOut(); } catch {}
    sessionStorage.removeItem("totp_verified");
    window.location.reload();
  };
}
