(function attachBlackPortfolioAuth() {
  // authDomain de PRIMERA PARTE en portify.lat. Hosting ya sirve /__/auth/handler y /__/auth/iframe en el dominio propio. Con
  // portify-6467f.firebaseapp.com (otro sitio) los navegadores que aíslan el almacenamiento de terceros (Brave con Shields, Safari,
  // Firefox) dejan colgado el popup de Google: se elige la cuenta, la ventana se cierra y la página no avanza ni dice nada.
  // REQUIERE https://portify.lat/__/auth/handler como URI de redireccionamiento autorizado en el cliente OAuth web de Google Cloud
  // (APIs y servicios → Credenciales). En localhost y en los canales de vista previa se queda el dominio de Firebase.
  const AUTH_DOMAIN = /(^|\.)portify\.lat$/.test(location.hostname) ? "portify.lat" : "portify-6467f.firebaseapp.com";
  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyC4MLLdR6N_8Kt9kpKylpVhtACmCH7yqXw",
    authDomain: AUTH_DOMAIN,
    projectId: "portify-6467f",
    storageBucket: "portify-6467f.firebasestorage.app",
    messagingSenderId: "875656821131",
    appId: "1:875656821131:web:98b9c8d35b8cd46366978e"
  };

  if (!firebase.apps.length) {
    firebase.initializeApp(FIREBASE_CONFIG);
  }

  // ── Firebase App Check ─────────────────────────────────────────────────────
  // La API key de Firebase es pública por diseño: sin App Check cualquiera puede llamar directo a Identity
  // Toolkit (altas masivas) o a Firestore. App Check hace que Firebase pida a cada petición un token que solo
  // emite esta app. INERTE si APPCHECK_SITE_KEY está vacía. Registrada el 9-dic-2026 en la consola de Firebase con
  // Fraud Defense (reCAPTCHA Enterprise): la clave de sitio es PÚBLICA por diseño (dominios portify.lat y los de Firebase).
  // reCAPTCHA v3 clásico está obsoleto y pedía pegar una clave secreta. Pendiente, a propósito: "Aplicar" en
  // Authentication y Firestore (rompería la app móvil, que no está registrada) tras mirar las métricas de peticiones
  // verificadas. Debe activarse ANTES de usar firebase.auth()/firestore(). No se activa en localhost (haría falta un
  // token de depuración).
  const APPCHECK_SITE_KEY = "6LeoI0MuAAAAAOaDDPQ4YRROzWissWp_GV5-GwR6";
  let appCheck = null;
  if (APPCHECK_SITE_KEY && typeof firebase.appCheck === "function" && firebase.appCheck.ReCaptchaEnterpriseProvider
      && !/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) {
    try {
      appCheck = firebase.appCheck();
      appCheck.activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(APPCHECK_SITE_KEY), true);   // true = renovar el token solo
    } catch (err) {
      appCheck = null;
      console.warn("App Check no se pudo activar:", err);
    }
  }
  // Cabecera para NUESTRA API (el SDK ya adjunta el token a las peticiones de Firebase por su cuenta).
  async function appCheckHeaders() {
    if (!appCheck) return {};
    try {
      const r = await appCheck.getToken();
      return r && r.token ? { "X-Firebase-AppCheck": r.token } : {};
    } catch { return {}; }
  }

  const firebaseAuth = firebase.auth();
  const db = (typeof firebase !== "undefined" && firebase.firestore) ? firebase.firestore() : null;

  const EXTRA_KEY = "bp-extra-";
  const DEMO_ENSURED_KEY = "bp-demo-ok";
  // Marca de actividad fresca: tras un login/alta exitoso, evita que el chequeo
  // "reapertura tras inactividad" de startSessionTimeout cierre la sesión recién
  // iniciada por un timestamp viejo de una sesión anterior.
  const markFreshLogin = () => {
    try { localStorage.setItem("bp-last-activity", Date.now()); } catch {}
  };
  const PLAN_ALIASES = { Free: "Explorer", "Institutional Desk": "Wealth Desk" };
  const normalizePlan = (plan) => {
    const canonical = PLAN_ALIASES[plan] || plan;
    return ["Explorer", "Investor", "Advisor Pro", "Wealth Desk"].includes(canonical)
      ? canonical
      : "Explorer";
  };

  // ── Backend (Railway) — el 2FA se verifica server-side ──────────────────────
  const _IS_LOCAL = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  const API_BASE = (_IS_LOCAL
    ? "http://127.0.0.1:8000"
    : "https://blackportfolio-api-production.up.railway.app") + "/api";
  const TWOFA_TOKEN_KEY = "bp-2fa-token";

  // fetch con tope de tiempo: una llamada que nunca responde dejaba el acceso colgado EN SILENCIO (sin mensaje ni redirección).
  // Al vencer se aborta y _2faApi devuelve { _status: 0, detail: "timeout" }, que cada llamador ya trata como «sin respuesta».
  const API_TIMEOUT_MS = 25000;
  function _fetchTimed(url, init) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), API_TIMEOUT_MS);
    return fetch(url, { ...init, signal: ctl.signal }).finally(() => clearTimeout(timer));
  }

  // Llama al backend con el ID token de Firebase. Devuelve { _status, ...json }.
  async function _2faApi(path, method, body) {
    const user = firebaseAuth.currentUser;
    if (!user) return { _status: 0, detail: "no_auth" };
    /* la cuenta demo es de solo lectura en el servidor: no se intenta escribir su perfil (cada carga hacía PATCH → 403) */
    if (method !== "GET" && path === "/account/profile" && isDemoEmail(user.email)) return { _status: 204, detail: "demo_readonly" };
    let idToken;
    try { idToken = await user.getIdToken(); }
    catch { return { _status: 0, detail: "no_token" }; }
    try {
      // X-2FA-Token: el perfil (GET/PATCH /account/profile) exige el segundo factor cuando la cuenta lo tiene
      // activo. Los endpoints /2fa/* lo ignoran, así que mandarlo siempre es inofensivo.
      let t2 = null;
      try { t2 = localStorage.getItem(TWOFA_TOKEN_KEY) || sessionStorage.getItem(TWOFA_TOKEN_KEY); } catch {}
      const res = await _fetchTimed(API_BASE + path, {
        method,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}`, ...(t2 ? { "X-2FA-Token": t2 } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      // Beta cerrada: PATCH /account/profile responde 403 beta_closed a quien aún no está en la allowlist (nuevo cliente que va a
      // pagar a Stripe, Google con un código BETA-* sin canjear). El consentimiento y los datos del alta NO pueden perderse en
      // silencio: se reintentan por /account/consent, que no exige la allowlist y solo acepta esos campos.
      if (res.status === 403 && data.detail === "beta_closed" && method === "PATCH" && path === "/account/profile" && body
          && ["consent", "fullName", "requestedPlan", "planSelectionCompleted"].some(k => k in body)) {
        const r2 = await _fetchTimed(API_BASE + "/account/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}`, ...(t2 ? { "X-2FA-Token": t2 } : {}) },
          body: JSON.stringify(body),
        });
        const d2 = await r2.json().catch(() => ({}));
        return { _status: r2.status, ...d2 };
      }
      return { _status: res.status, ...data };
    } catch (e) {
      return { _status: 0, detail: e && e.name === "AbortError" ? "timeout" : "network" };
    }
  }

  // Canjea un código de beta/invitación. Funciona aunque el correo aún no esté
  // en la allowlist: el endpoint solo exige el ID token de Firebase y el propio
  // canje añade el correo a la allowlist.
  async function redeemBetaCode(code) {
    const clean = (code || "").trim().toUpperCase();
    if (!clean) return { ok: false, error: "Código requerido." };
    const r = await _2faApi("/beta/redeem", "POST", { code: clean });
    if (r._status === 200 && r.ok) {
      return { ok: true, plan: r.plan, expiresAt: r.expiresAt };
    }
    return { ok: false, status: r._status, error: r.detail || "No se pudo canjear el código." };
  }

  // Migra el secreto TOTP heredado (doc Firestore legible por el cliente) al backend.
  async function _migrateLegacyTotp(uid) {
    if (!db) return false;
    try {
      const doc = await db.collection("users").doc(uid).get();
      const d = doc.exists ? doc.data() : null;
      const secret = d && d.totpEnabled === true ? d.totpSecret : null;
      if (!secret) return false;
      const r = await _2faApi("/2fa/migrate", "POST", { secret });
      if (r._status === 200 && r.ok) {
        // Borra el secreto de Firestore: el backend es ahora la única fuente.
        db.collection("users").doc(uid)
          .set({ totpSecret: null, totpPendingSecret: null }, { merge: true })
          .catch(() => {});
        return true;
      }
      return false;
    } catch { return false; }
  }

  const paymentConfig = {
    stripe: { provider: "Stripe", endpoint: "/api/billing/stripe/create-checkout-session", mode: "subscription" },
    custom: { provider: "Transferencia / SPEI", endpoint: "/api/billing/spei/checkout", mode: "manual" }
  };

  // La cuenta demo YA NO tiene contraseña conocida: antes estaba aquí, en un JS público, y cualquiera podía
  // usarla contra Identity Toolkit para cambiarla, pedir un reset o borrar la cuenta y tumbar la demo para todos.
  // Ahora se entra con un custom token que emite el servidor (POST /api/demo/session); ver signInDemo().
  const demoCredentials = {
    fullName: "Demo Investor",
    email: "demo@blackportfolio.ai",
    selectedPlan: "Advisor Pro"
  };
  // La cuenta demo se reconoce por su correo (el servidor decide lo mismo: is_demo_account). Antes dependía de
  // bp-extra-<uid>.isDemo, que solo existía en el navegador que la creó: en cualquier otro, ensureDemoUser
  // recibía EMAIL_EXISTS, isDemo quedaba en false, el login abría el alta obligatoria de 2FA y el servidor la
  // rechazaba con 403 (la demo es de solo lectura): bucle sin salida.
  function isDemoEmail(email) { return String(email || "").trim().toLowerCase() === demoCredentials.email; }

  function getExtra(uid) {
    try { return JSON.parse(localStorage.getItem(EXTRA_KEY + uid)) ?? {}; }
    catch { return {}; }
  }

  // Escribe en el cache localStorage y replica el perfil al backend (Postgres
  // app_users.profile_data) en segundo plano. Solo replica para el usuario actual.
  function setExtra(uid, data) {
    try {
      const merged = { ...getExtra(uid), ...data };
      localStorage.setItem(EXTRA_KEY + uid, JSON.stringify(merged));
      const cur = firebaseAuth.currentUser;
      if (cur && cur.uid === uid) {
        _2faApi("/account/profile", "PATCH", data);
      }
    } catch {}
  }

  // Al iniciar sesión: trae el perfil del backend (Postgres) y lo sincroniza al
  // cache local. Si el servidor aún no tiene perfil (usuario previo a la migración),
  // sube el blob local — preservando los datos existentes.
  // Devuelve true si el perfil del servidor se pudo leer. Con 2FA activo y sin token vivo (dispositivo nuevo, antes
  // del código) el servidor responde 403: el llamador no debe tratar un perfil sin sincronizar como "vacío".
  async function syncFromFirestore(uid) {
    const cur = firebaseAuth.currentUser;
    if (!cur || cur.uid !== uid) return false;
    try {
      const r = await _2faApi("/account/profile", "GET");
      if (r._status !== 200) return false;
      const { _status, plan, selectedPlan, ...profile } = r;
      const serverPlan = normalizePlan(selectedPlan || plan);
      const local = getExtra(uid);
      const serverEmpty = !profile.createdAt;
      if (serverEmpty && Object.keys(local).length > 0) {
        const safeLocal = { ...local };
        ["plan", "selectedPlan", "checkoutReady", "stripeCustomerId",
          "stripeSubscriptionId", "billingStatus"].forEach(key => delete safeLocal[key]);
        await _2faApi("/account/profile", "PATCH", safeLocal);
      }
      localStorage.setItem(EXTRA_KEY + uid, JSON.stringify({
        ...local,
        ...profile,
        selectedPlan: serverPlan,
        checkoutReady: profile.billingStatus === "active"
      }));
      return true;
    } catch (_) { return false; }
  }

  function buildSession(user) {
    if (!user) return null;
    const extra = getExtra(user.uid);
    const isGoogle = (user.providerData || []).some(p => p.providerId === "google.com");
    return {
      id: user.uid,
      fullName: user.displayName || extra.fullName || "Usuario",
      email: user.email,
      selectedPlan: normalizePlan(extra.selectedPlan),
      planSelectionCompleted: extra.planSelectionCompleted === true,
      isDemo: extra.isDemo === true || isDemoEmail(user.email),
      checkoutReady: extra.checkoutReady || false,
      billingStatus: extra.billingStatus || null,
      billingCycle: extra.billingCycle || null,
      billingCurrentPeriodEnd: extra.billingCurrentPeriodEnd || null,
      cancelAtPeriodEnd: extra.cancelAtPeriodEnd === true,
      createdAt: extra.createdAt || new Date().toISOString(),
      isGoogle,
      photoURL: isGoogle ? user.photoURL : null,
      avatarId: extra.avatarId || "1"
    };
  }

  function setAvatar(avatarId) {
    const user = firebaseAuth.currentUser;
    if (user) setExtra(user.uid, { avatarId });
  }

  function getInvestorProfile() {
    const user = firebaseAuth.currentUser;
    return user ? getExtra(user.uid).investorProfile || null : null;
  }

  async function saveInvestorProfile(profile) {
    const user = firebaseAuth.currentUser;
    if (!user) throw new Error("No hay una sesión activa.");
    const data = { investorProfile: profile };
    const merged = { ...getExtra(user.uid), ...data };
    localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify(merged));
    await _2faApi("/account/profile", "PATCH", data);
    return profile;
  }

  function getSession() {
    return buildSession(firebaseAuth.currentUser);
  }

  // Cerrar sesión (manual o por inactividad) NO olvida el dispositivo: bp-2fa-token y
  // totp_trusted_<uid> se conservan en localStorage hasta que cumplen sus 7 días, para
  // que volver a entrar en el mismo navegador no pida el código (la contraseña sí se
  // pide siempre). Antes se borraban aquí (auditoría 2026-09-03) y el código salía en
  // cada inicio de sesión. Solo se descarta el estado de la pestaña actual.
  // El token 2FA vive en UNA clave global del navegador: si otra cuenta entra después, el de la anterior se quedaba y se mandaba
  // como si fuera suyo (403 «2fa_required» y rebote al código). Se anota de quién es y se descarta el que no es de quien entra.
  const TWOFA_OWNER_KEY = "bp-2fa-owner";
  function _saveTwoFactorToken(tok) {
    try {
      localStorage.setItem(TWOFA_TOKEN_KEY, tok);
      const u = firebaseAuth.currentUser;
      if (u) localStorage.setItem(TWOFA_OWNER_KEY, u.uid);
    } catch {}
  }
  function _dropForeignTwoFactorToken(uid) {
    try {
      const owner = localStorage.getItem(TWOFA_OWNER_KEY);
      if (owner && uid && owner !== uid) { localStorage.removeItem(TWOFA_TOKEN_KEY); localStorage.removeItem(TWOFA_OWNER_KEY); }
    } catch {}
  }
  function _clearTwoFactorSession() {
    try {
      sessionStorage.removeItem(TWOFA_TOKEN_KEY);
      sessionStorage.removeItem("totp_verified");
    } catch {}
  }

  // ── Datos locales de la app (Campo) POR CUENTA ─────────────────────────────────────
  // Las claves campo.* / campo-hub-v2 no llevan el uid: en un navegador compartido, quien entraba
  // después veía los informes, metas, watchlist, dibujos y widgets de la cuenta anterior (y el caché
  // de historia delataba qué emisoras tenía). Ahora cada cuenta tiene su propio juego: al cambiar de
  // cuenta (o al cerrar sesión) lo de la anterior se guarda aparte bajo su uid y se limpia; al volver,
  // se restaura. No se toca bp-2fa-token ni la confianza del dispositivo (decisión de producto: 1 vez
  // por semana por navegador) ni las preferencias de dispositivo (tema, color).
  const LOCAL_OWNER_KEY = "bp-local-owner";
  const LOCAL_STASH_PREFIX = "bp-stash:";
  const LOCAL_DEVICE_PREFS = { "campo-theme-pref": 1, "campo-tint": 1 };
  const LOCAL_USER_DATA = /^(campo\.(informes\.v1|metas\.|mkt\.v1|mkt\.draw\.v1|tracker\.v1|tx\.v1|brief\.|real\.v1|divwh\.v1|ccy|fi\.mode)|campo-hub-v2)/;

  function _campoKeys() {
    return Object.keys(localStorage).filter(k => /^campo[.-]/.test(k) && !LOCAL_DEVICE_PREFS[k]);
  }
  function _stashLocalOf(owner) {
    try {
      const keys = _campoKeys();
      const box = {};
      keys.forEach(k => { if (LOCAL_USER_DATA.test(k)) box[k] = localStorage.getItem(k); });
      try { localStorage.setItem(LOCAL_STASH_PREFIX + owner, JSON.stringify(box)); } catch {}
      // lo demás son cachés (historia de precios, repetición): se descartan, se vuelven a pedir
      keys.forEach(k => localStorage.removeItem(k));
    } catch {}
  }
  function _restoreLocalOf(uid) {
    try {
      const raw = localStorage.getItem(LOCAL_STASH_PREFIX + uid);
      if (!raw) return;
      const box = JSON.parse(raw) || {};
      Object.keys(box).forEach(k => { if (LOCAL_USER_DATA.test(k) && typeof box[k] === "string") localStorage.setItem(k, box[k]); });
      localStorage.removeItem(LOCAL_STASH_PREFIX + uid);
    } catch {}
  }
  // Se llama antes de que Campo lea sus claves (datos.js, al conocer al usuario).
  function isolateLocalData(uid) {
    if (!uid) return;
    _dropForeignTwoFactorToken(uid);
    try {
      const owner = localStorage.getItem(LOCAL_OWNER_KEY);
      if (owner === uid) return;
      if (owner) _stashLocalOf(owner);
      _restoreLocalOf(uid);
      localStorage.setItem(LOCAL_OWNER_KEY, uid);
    } catch {}
  }
  function stashLocalData() {
    try {
      const owner = localStorage.getItem(LOCAL_OWNER_KEY);
      if (!owner) return;
      _stashLocalOf(owner);
      localStorage.removeItem(LOCAL_OWNER_KEY);
    } catch {}
  }

  function clearSession() {
    _clearTwoFactorSession(firebaseAuth.currentUser && firebaseAuth.currentUser.uid);
    stashLocalData();
    return firebaseAuth.signOut();
  }

  // Se conserva por compatibilidad con las páginas que la llaman al cargar. Ya no da de alta nada en
  // Identity Toolkit: la cuenta demo la crea (si falta) y la firma el servidor.
  async function ensureDemoUser() {
    try { localStorage.removeItem(DEMO_ENSURED_KEY); } catch {}
  }

  // Entra a la cuenta demo con un custom token del servidor. Lanza un error con `code` al estilo de Firebase
  // para que authenticate() lo traduzca igual que cualquier otro fallo de acceso.
  async function signInDemo() {
    const fail = (code) => Object.assign(new Error(code), { code });
    let res, data = {};
    try {
      res = await fetch(API_BASE + "/demo/session", { method: "POST", headers: await appCheckHeaders() });
      data = await res.json().catch(() => ({}));
    } catch { throw fail("auth/network-request-failed"); }
    if (res.status === 429) throw fail("auth/too-many-requests");
    if (!res.ok || !data.token) throw fail("demo/unavailable");
    const result = await firebaseAuth.signInWithCustomToken(data.token);
    // Perfil local de la demo (nombre y plan que muestra la interfaz); el servidor no guarda el de esta cuenta.
    const uid = result.user.uid;
    if (!getExtra(uid).isDemo) {
      try {
        localStorage.setItem(EXTRA_KEY + uid, JSON.stringify({
          ...getExtra(uid),
          fullName: demoCredentials.fullName,
          selectedPlan: demoCredentials.selectedPlan,
          checkoutReady: true,
          isDemo: true,
          createdAt: "2026-04-11T00:00:00.000Z"
        }));
      } catch {}
    }
    return result;
  }

  async function writeLastSeen(uid) {
    const cur = firebaseAuth.currentUser;
    if (!cur || cur.uid !== uid) return;
    try { _2faApi("/account/profile", "PATCH", { lastSeen: new Date().toISOString() }); } catch {}
  }

  async function authenticate(email, password) {
    try {
      // La demo no se autentica con contraseña: quien escribe su correo entra con un token del servidor
      // (la cuenta es pública y de solo lectura, así que no hay nada que proteger con la contraseña).
      const result = isDemoEmail(email)
        ? await signInDemo()
        : await firebaseAuth.signInWithEmailAndPassword(email, password);
      markFreshLogin();
      _dropForeignTwoFactorToken(result.user.uid);
      await syncFromFirestore(result.user.uid);
      writeLastSeen(result.user.uid);
      return { ok: true, user: buildSession(result.user) };
    } catch (err) {
      const c = err.code;
      if (c === "auth/user-not-found" || c === "auth/wrong-password" || c === "auth/invalid-credential" || c === "auth/invalid-email") {
        return { ok: false, error: "Correo o contraseña incorrectos." };
      }
      if (c === "auth/too-many-requests") {
        return { ok: false, error: "Demasiados intentos. Intenta mas tarde.", locked: true, remainingMs: 15 * 60 * 1000 };
      }
      if (c === "auth/network-request-failed") {
        return { ok: false, error: "Sin conexión. Revisa tu internet e intenta de nuevo." };
      }
      if (c === "auth/user-disabled") {
        return { ok: false, error: "Esta cuenta está deshabilitada. Escríbenos para ayudarte." };
      }
      if (c === "demo/unavailable") {
        return { ok: false, error: "La demo no está disponible por ahora. Intenta de nuevo en un momento." };
      }
      return { ok: false, error: "No se pudo iniciar sesión. Intenta de nuevo." };
    }
  }

  async function createUser(payload) {
    try {
      const result = await firebaseAuth.createUserWithEmailAndPassword(payload.email, payload.password);
      markFreshLogin();
      const user = result.user;
      await user.updateProfile({ displayName: payload.fullName });
      // Envía el correo de verificación (best-effort: no bloquea el alta si falla).
      try { await user.sendEmailVerification(); } catch (e) { console.warn("No se pudo enviar verificación:", e); }
      const requestedPlan = normalizePlan(payload.selectedPlan);
      const userData = {
        fullName: payload.fullName,
        email: payload.email,
        selectedPlan: "Explorer",
        requestedPlan,
        checkoutReady: false,
        isDemo: false,
        createdAt: new Date().toISOString(),
        // consentimiento expreso (LFPDPPP art. 8): el servidor pone la fecha y la versión de los textos; los avisos por correo son opt-in
        consent: { terms: true, comms: payload.commsOptIn === true }
      };
      try { localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify(userData)); } catch {}
      // Con la beta cerrada, PATCH /account/profile exige estar en la allowlist (403 beta_closed) y el canje del código es lo que
      // te mete en ella: se canjea ANTES de escribir el perfil. Antes el perfil (nombre, plan pedido, alta) se perdía en silencio.
      const betaCode = (payload.betaCode || "").trim();
      const beta = betaCode ? await redeemBetaCode(betaCode) : null;
      await _2faApi("/account/profile", "PATCH", userData);
      const session = buildSession(user);
      if (beta) session.beta = beta;
      return session;
    } catch (err) {
      if (err.code === "auth/email-already-in-use") throw new Error("Ya existe una cuenta con ese correo.");
      if (err.code === "auth/weak-password") throw new Error("La contraseña debe tener al menos 6 caracteres.");
      throw new Error("Error al crear la cuenta. Intenta de nuevo.");
    }
  }

  async function resendEmailVerification() {
    const user = firebaseAuth.currentUser;
    if (!user) return { ok: false, error: "No autenticado." };
    if (user.emailVerified) return { ok: false, error: "Tu correo ya está verificado." };
    try {
      await user.sendEmailVerification();
      return { ok: true };
    } catch (err) {
      if (err.code === "auth/too-many-requests") {
        return { ok: false, error: "Demasiados intentos. Espera unos minutos." };
      }
      return { ok: false, error: "No se pudo enviar el correo. Intenta de nuevo." };
    }
  }

  // opts.deferProfile: no escribe el perfil de una cuenta NUEVA en el servidor todavía. El login pide primero el consentimiento y,
  // si la persona lo rechaza, no queda en Postgres una fila (nombre y correo) de alguien que no aceptó el aviso de privacidad.
  // opts.onStatus(texto): avisa en qué paso va (la pantalla lo muestra). Antes, tras cerrarse el popup de Google la página no decía nada
  // mientras seguía el resto del acceso, y un paso colgado se veía como «no pasa nada». También queda en la consola.
  async function authenticateWithGoogle(opts = {}) {
    const provider = new firebase.auth.GoogleAuthProvider();
    const say = (text) => { console.info("[auth] " + text); try { if (opts.onStatus) opts.onStatus(text); } catch { /* el aviso nunca rompe el acceso */ } };
    try {
      const result = await firebaseAuth.signInWithPopup(provider);
      say("Google confirmó tu cuenta. Cargando tu perfil…");
      markFreshLogin();
      const user = result.user;
      _dropForeignTwoFactorToken(user.uid);   // como el acceso con correo: el token 2FA de otra cuenta de este navegador no se manda como propio
      const isNew = result.additionalUserInfo?.isNewUser;
      let profileSynced = true;
      let consentMissing = false;
      if (isNew) {
        const googleUserData = {
          fullName: user.displayName,
          email: user.email,
          selectedPlan: "Explorer",
          planSelectionCompleted: false,
          checkoutReady: false,
          isDemo: false,
          createdAt: new Date().toISOString()
        };
        try { localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify(googleUserData)); } catch {}
        if (!opts.deferProfile) await _2faApi("/account/profile", "PATCH", googleUserData);
      } else {
        profileSynced = await syncFromFirestore(user.uid);
        // El servidor es quien dice si hay consentimiento registrado: `isNewUser` solo vale para el PRIMER intento. Si esa vez se
        // canceló el aviso y la cuenta de Firebase sobrevivió, el segundo ya no es «nuevo» y se saltaba el consentimiento para siempre.
        // GET /account/consent lo responde aunque la beta esté cerrada (el perfil, en cambio, da 403 beta_closed y `profileSynced` queda
        // en false: con solo el perfil, quien no había consentido y no estaba en la allowlist nunca volvía a ver el aviso).
        say("Comprobando tu consentimiento…");
        const c = await _2faApi("/account/consent", "GET");
        consentMissing = c._status === 200 && typeof c.accepted === "boolean"
          ? !c.accepted
          : profileSynced && !getExtra(user.uid).consentAcceptedAt;
      }
      // writeLastSeen es un PATCH del perfil: crea la fila del usuario en Postgres. Con una cuenta nueva de perfil diferido, o una
      // que aún no consintió, eso guardaba nombre y correo de alguien que todavía no aceptó el aviso de privacidad.
      if (!(isNew && opts.deferProfile) && !consentMissing) writeLastSeen(user.uid);
      return { ok: true, user: buildSession(user), isNew, profileSynced, consentMissing };
    } catch (err) {
      const c = err.code;
      console.warn("[auth] Google:", c || err);   // sin esto un fallo del popup no dejaba rastro en la consola
      if (c === "auth/cancelled-popup-request") return { ok: false, error: "Inicio de sesión cancelado." };
      // Si la ventana se cierra sin entregar el resultado, casi nunca es que la persona cancelara: es un navegador que aísla el
      // almacenamiento de terceros (Brave con Shields, modo estricto de Firefox o Safari). Se dice cómo salir del paso.
      if (c === "auth/popup-closed-by-user") {
        return { ok: false, error: "La ventana de Google se cerró antes de terminar. Si ya elegiste tu cuenta y no avanzó, tu navegador puede estar bloqueando el acceso: baja Shields (Brave) o el bloqueo de rastreo para este sitio, o prueba con otro navegador." };
      }
      if (c === "auth/popup-blocked") return { ok: false, error: "Tu navegador bloqueó la ventana de Google. Permite las ventanas emergentes para este sitio e inténtalo de nuevo." };
      if (c === "auth/web-storage-unsupported") return { ok: false, error: "Tu navegador bloquea el almacenamiento que necesita el acceso con Google. Baja Shields (Brave) o el bloqueo de rastreo para este sitio, o prueba con otro navegador." };
      if (c === "auth/network-request-failed") return { ok: false, error: "No pudimos conectar con Google. Revisa tu conexión e inténtalo de nuevo." };
      return { ok: false, error: `Error al iniciar sesión con Google${c ? ` (${c})` : ""}.` };
    }
  }

  // Alta con Google ya consentida: escribe el perfil que authenticateWithGoogle({deferProfile}) dejó en local, junto con el consentimiento.
  async function completeGoogleSignup(consent) {
    const user = firebaseAuth.currentUser;
    if (!user) return { _status: 0, detail: "no_auth" };
    const data = { ...getExtra(user.uid), consent };
    try { localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify(data)); } catch {}
    return _2faApi("/account/profile", "PATCH", data);
  }

  // Graba el consentimiento YA y lo ESPERA (POST /account/consent: exige 2FA pero no la allowlist, y solo acepta los campos del alta).
  // Antes se mandaba con setExtra → PATCH sin await, y el salto inmediato a main.html o a Stripe cancelaba la petición en vuelo:
  // la prueba del consentimiento (LFPDPPP art. 8) no llegaba a Postgres. Devuelve { ok, ... }.
  async function saveConsent(consent) {
    const user = firebaseAuth.currentUser;
    if (!user) return { ok: false, _status: 0, detail: "no_auth" };
    const r = await _2faApi("/account/consent", "POST", { consent });
    if (r._status === 200) {
      // La fecha y las versiones las pone el servidor; el caché local solo recuerda qué se aceptó.
      try { localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify({ ...getExtra(user.uid), consent })); } catch {}
    }
    return { ...r, ok: r._status === 200 };
  }

  // La persona rechazó el consentimiento de una cuenta recién creada: se borra la cuenta de Firebase (que solo existe desde hace
  // segundos) para que el siguiente intento vuelva a ser un alta y vuelva a pedirlo. Si Firebase no deja borrarla, se cierra
  // la sesión y el servidor (consentAcceptedAt vacío) se encarga de volver a preguntar.
  async function discardUnconsentedAccount() {
    const user = firebaseAuth.currentUser;
    if (!user) return false;
    const uid = user.uid;
    let deleted = false;
    try { await user.delete(); deleted = true; } catch (e) { console.warn("No se pudo borrar la cuenta sin consentimiento:", e); }
    try { localStorage.removeItem(EXTRA_KEY + uid); } catch {}
    if (!deleted) { try { await clearSession(); } catch {} }
    return deleted;
  }

  async function changePassword(email, currentPassword, newPassword) {
    const user = firebaseAuth.currentUser;
    if (!user) return { ok: false, error: "No autenticado." };
    if (newPassword.length < 8) return { ok: false, error: "La contraseña debe tener al menos 8 caracteres." };
    try {
      const cred = firebase.auth.EmailAuthProvider.credential(email, currentPassword);
      await user.reauthenticateWithCredential(cred);
      await user.updatePassword(newPassword);
      return { ok: true };
    } catch (err) {
      if (err.code === "auth/wrong-password" || err.code === "auth/invalid-credential") {
        return { ok: false, error: "La contraseña actual es incorrecta." };
      }
      return { ok: false, error: "Error al cambiar la contraseña." };
    }
  }

  async function completePlanSelection(plan = "Explorer") {
    const user = firebaseAuth.currentUser;
    if (!user) throw new Error("No hay una sesión activa.");
    const data = {
      planSelectionCompleted: true,
      requestedPlan: normalizePlan(plan)
    };
    const response = await _2faApi("/account/profile", "PATCH", data);
    if (response._status < 200 || response._status >= 300) {
      throw new Error("No se pudo guardar la selección de plan.");
    }
    localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify({ ...getExtra(user.uid), ...data }));
  }

  function markCheckoutReady() {
    const user = firebaseAuth.currentUser;
    if (user) setExtra(user.uid, { checkoutReady: true });
  }

  // Refleja en el cache local el plan confirmado server-side (Postgres es la fuente
  // de verdad). No escribe selectedPlan a Firestore: las reglas lo bloquean.
  function setPlan(plan) {
    const user = firebaseAuth.currentUser;
    if (!user || !plan) return;
    try {
      const merged = { ...getExtra(user.uid), selectedPlan: normalizePlan(plan), checkoutReady: true };
      localStorage.setItem(EXTRA_KEY + user.uid, JSON.stringify(merged));
    } catch {}
  }

  // ── Two-Factor Auth (TOTP / Google Authenticator) ────────────────────────
  // El secreto vive SOLO en el backend (PostgreSQL) y la verificación ocurre
  // server-side. El navegador nunca ve ni valida el secreto. Tras verificar, el
  // backend emite un token de sesión 2FA que se exige en los endpoints de datos.

  function _b32Encode(buf) {
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let out = "", bits = 0, val = 0;
    for (let i = 0; i < buf.length; i++) {
      val = (val << 8) | buf[i];
      bits += 8;
      while (bits >= 5) { out += alpha[(val >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += alpha[(val << (5 - bits)) & 31];
    return out;
  }

  function _b32Decode(s) {
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bytes = [];
    let bits = 0, val = 0;
    for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, "")) {
      val = (val << 5) | alpha.indexOf(c);
      bits += 5;
      if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; }
    }
    return new Uint8Array(bytes);
  }

  async function _computeTotp(secret, counter) {
    const key = await crypto.subtle.importKey(
      "raw", _b32Decode(secret).buffer,
      { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
    );
    const buf = new ArrayBuffer(8);
    new DataView(buf).setUint32(4, counter, false);
    const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
    const off = hmac[hmac.length - 1] & 0xf;
    const code = ((hmac[off] & 0x7f) << 24) | (hmac[off+1] << 16) | (hmac[off+2] << 8) | hmac[off+3];
    return String(code % 1_000_000).padStart(6, "0");
  }

  async function _checkTotp(secret, token) {
    const t = Math.floor(Date.now() / 30000);
    for (const d of [0, -1, 1]) {
      if (await _computeTotp(secret, t + d) === token) return true;
    }
    return false;
  }

  async function setupTwoFactor() {
    const r = await _2faApi("/2fa/setup", "POST");
    if (r._status === 200 && r.otpauthUri) {
      return { ok: true, otpauthUri: r.otpauthUri, manualKey: r.manualKey };
    }
    return { ok: false, error: r.detail || "No se pudo iniciar la configuración de 2FA." };
  }

  async function verifyTwoFactorSetup(token) {
    const r = await _2faApi("/2fa/verify-setup", "POST", { code: token });
    if (r._status === 200 && r.ok) {
      if (r.token) _saveTwoFactorToken(r.token);
      return { ok: true };
    }
    return { ok: false, error: r.detail || "Código incorrecto. Intenta de nuevo." };
  }

  async function verifyTwoFactor(token) {
    const r = await _2faApi("/2fa/verify", "POST", { code: token });
    if (r._status === 200 && r.valid) {
      if (r.token) _saveTwoFactorToken(r.token);
      // en un dispositivo nuevo el perfil no se pudo sincronizar antes del código (el servidor lo exige): ahora sí
      const cur = firebaseAuth.currentUser;
      if (cur) { try { await syncFromFirestore(cur.uid); } catch {} }
      return { valid: true };
    }
    return { valid: false, error: r.detail || "Código incorrecto. Comprueba la app e intenta de nuevo." };
  }

  async function getTwoFactorStatus() {
    const r = await _2faApi("/2fa/status", "GET");
    if (r._status === 200 && typeof r.enabled === "boolean") return { enabled: r.enabled };
    return { enabled: false };
  }

  async function disableTwoFactor(token) {
    const r = await _2faApi("/2fa/disable", "POST", { code: token });
    if (r._status === 200 && r.ok) {
      localStorage.removeItem(TWOFA_TOKEN_KEY); localStorage.removeItem(TWOFA_OWNER_KEY);
      sessionStorage.removeItem(TWOFA_TOKEN_KEY);
      return { ok: true };
    }
    return { ok: false, error: r.detail || "Código incorrecto. Intenta de nuevo." };
  }

  async function isTwoFactorEnabled(uid) {
    const r = await _2faApi("/2fa/status", "GET");
    if (r._status === 200 && typeof r.enabled === "boolean") {
      if (r.enabled) return true;
      // Sin credencial en el backend: intenta migrar un secreto heredado de Firestore.
      return await _migrateLegacyTotp(uid);
    }
    // Backend inalcanzable: cae al flag heredado para no bloquear el acceso.
    return getExtra(uid).totpEnabled === true;
  }

  // ── Contraseña olvidada: enlace por correo desde portify.lat ─────────────────
  // El servidor genera el enlace y lo manda con la firma del dominio (POST /api/auth/password-reset); responde IGUAL exista o no
  // la cuenta, así que este formulario no sirve para averiguar quién tiene cuenta. Si el servidor no responde (caído, sin red) se
  // cae al correo de Firebase: peor presentado, pero deja a la persona con una forma de recuperar su cuenta.
  async function sendPasswordReset(email) {
    const addr = String(email || "").trim();
    if (!addr) return { ok: false, error: "Escribe tu correo electrónico." };
    let res = null;
    try {
      res = await fetch(API_BASE + "/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: addr }),
      });
    } catch { res = null; }
    if (res && res.ok) return { ok: true };
    if (res && res.status === 400) return { ok: false, error: "Ese correo no parece válido." };
    if (res && res.status === 429) return { ok: false, error: "Demasiados intentos. Espera unos minutos y vuelve a intentarlo." };
    return _sendFirebasePasswordReset(addr);
  }

  // Respaldo: el correo estándar de Firebase.
  // Responde IGUAL exista o no la cuenta: si no, este formulario serviría para averiguar quién tiene cuenta.
  async function _sendFirebasePasswordReset(email) {
    const addr = String(email || "").trim();
    if (!addr) return { ok: false, error: "Escribe tu correo electrónico." };
    try {
      try {
        await firebaseAuth.sendPasswordResetEmail(addr, { url: window.location.origin + "/login", handleCodeInApp: false });
      } catch (err) {
        // si este dominio no está en «Dominios autorizados» de Firebase no hay enlace de regreso, pero el correo debe salir
        if (err && /continue-uri/.test(String(err.code))) await firebaseAuth.sendPasswordResetEmail(addr);
        else throw err;
      }
      return { ok: true };
    } catch (err) {
      const code = err && err.code;
      if (code === "auth/user-not-found") return { ok: true };
      if (code === "auth/invalid-email") return { ok: false, error: "Ese correo no parece válido." };
      if (code === "auth/too-many-requests") return { ok: false, error: "Demasiados intentos. Espera unos minutos y vuelve a intentarlo." };
      return { ok: false, error: "No se pudo enviar el correo. Revisa tu conexión e inténtalo de nuevo." };
    }
  }

  // ── Recuperación de la cuenta por correo ────────────────────────────────────
  // Quien perdió su autenticador pide un enlace a SU correo (lo manda el servidor), entra con su contraseña y lo confirma:
  // hacen falta la contraseña y el buzón. El secreto viaja en el fragmento (#recover=…) del enlace; mientras se inicia
  // sesión se guarda en sessionStorage (solo esta pestaña) y se borra al usarse.
  const RECOVER_KEY = "bp-2fa-recover";

  async function requestTwoFactorRecovery() {
    const r = await _2faApi("/2fa/recovery/request", "POST");
    if (r._status === 200 && r.ok) return { ok: true, email: r.email || "" };
    return { ok: false, error: r.detail || "No se pudo enviar el correo. Inténtalo de nuevo." };
  }

  async function confirmTwoFactorRecovery(token) {
    const r = await _2faApi("/2fa/recovery/confirm", "POST", { token });
    if (r._status === 200 && r.ok) { clearRecoveryToken(); return { ok: true }; }
    return { ok: false, error: r.detail || "El enlace no es válido o ya caducó. Pide uno nuevo." };
  }

  // Lee #recover=… de la URL, lo guarda y limpia la barra de direcciones (el secreto no se queda a la vista ni en el historial).
  function captureRecoveryToken() {
    try {
      const m = /(?:^|[#&])recover=([A-Za-z0-9_-]{20,200})/.exec(location.hash || "");
      if (!m) return null;
      sessionStorage.setItem(RECOVER_KEY, m[1]);
      history.replaceState(null, "", location.pathname + location.search);
      return m[1];
    } catch { return null; }
  }
  function pendingRecoveryToken() { try { return sessionStorage.getItem(RECOVER_KEY); } catch { return null; } }
  function clearRecoveryToken() { try { sessionStorage.removeItem(RECOVER_KEY); } catch {} }

  // ── Session Timeout por Inactividad ──────────────────────────────────────────
  const INACTIVITY_MS      = 15 * 60 * 1000; // 15 minutos
  const WARNING_MS         =  1 * 60 * 1000; // aviso 1 min antes
  const ACTIVITY_EVENTS    = ["mousemove", "keydown", "mousedown", "touchstart", "scroll", "click"];
  const LAST_ACTIVITY_KEY  = "bp-last-activity";

  let _inactivityTimer  = null;
  let _warningTimer     = null;
  let _warningToastEl   = null;

  function _dismissWarningToast() {
    if (_warningToastEl) {
      _warningToastEl.click();
      _warningToastEl = null;
    }
  }

  function _clearTimers() {
    clearTimeout(_inactivityTimer);
    clearTimeout(_warningTimer);
    _inactivityTimer = null;
    _warningTimer    = null;
  }

  function _doLogout() {
    _clearTimers();
    localStorage.removeItem(LAST_ACTIVITY_KEY);
    ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, _onActivity));
    _clearTwoFactorSession(firebaseAuth.currentUser && firebaseAuth.currentUser.uid);
    stashLocalData();   // como el cierre manual: lo de esta cuenta se guarda aparte y no queda a la vista (antes solo lo hacía clearSession)
    firebaseAuth.signOut().then(() => { window.location.href = "login.html"; });
  }

  function _onActivity() {
    localStorage.setItem(LAST_ACTIVITY_KEY, Date.now());
    _dismissWarningToast();
    _clearTimers();
    _warningTimer = setTimeout(() => {
      if (typeof window.showToast === "function") {
        // showToast devuelve el elemento toast — guardamos referencia para poder descartarlo
        const c = document.getElementById("toast-container");
        window.showToast("Tu sesión cerrará en 1 minuto por inactividad.", "info", WARNING_MS - 2000);
        if (c) _warningToastEl = c.lastElementChild;
      }
    }, INACTIVITY_MS - WARNING_MS);
    _inactivityTimer = setTimeout(_doLogout, INACTIVITY_MS);
  }

  function startSessionTimeout() {
    // Si el usuario reabre la página tras inactividad > 15 min, cerrar sesión inmediatamente
    const last = parseInt(localStorage.getItem(LAST_ACTIVITY_KEY) || "0", 10);
    if (last > 0 && Date.now() - last >= INACTIVITY_MS) {
      _doLogout();
      return;
    }
    _clearTimers();
    ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, _onActivity));
    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, _onActivity, { passive: true }));
    _onActivity(); // arranca el primer ciclo
  }

  function stopSessionTimeout() {
    _clearTimers();
    _dismissWarningToast();
    ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, _onActivity));
  }

  window.BlackPortfolioAuth = {
    firebaseAuth,
    db,
    appCheckHeaders,
    paymentConfig,
    buildSession,
    getSession,
    setSession: () => {},
    clearSession,
    isolateLocalData,
    ensureDemoUser,
    isDemoEmail,
    createUser,
    authenticate,
    authenticateWithGoogle,
    completeGoogleSignup,
    saveConsent,
    discardUnconsentedAccount,
    redeemBetaCode,
    completePlanSelection,
    syncFromFirestore,
    sanitizeSession: (u) => u,
    checkLockout: () => ({ locked: false, remainingMs: 0, attempts: 0 }),
    touchActivity: () => {},
    changePassword,
    resendEmailVerification,
    markCheckoutReady,
    setPlan,
    setExtra,
    setAvatar,
    getInvestorProfile,
    saveInvestorProfile,
    setupTwoFactor,
    verifyTwoFactorSetup,
    verifyTwoFactor,
    disableTwoFactor,
    getTwoFactorStatus,
    isTwoFactorEnabled,
    sendPasswordReset,
    requestTwoFactorRecovery,
    confirmTwoFactorRecovery,
    captureRecoveryToken,
    pendingRecoveryToken,
    clearRecoveryToken,
    startSessionTimeout,
    stopSessionTimeout,
    getUsers: () => [],
    setUsers: () => {}
  };
})();

// ── Toast Notification System ─────────────────────────────────────────────────
(function initToastSystem() {
  const ICONS = { success: "✓", error: "✕", info: "●" };
  let container = null;

  function getContainer() {
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.setAttribute("role", "status");
      container.setAttribute("aria-live", "polite");
      document.body.appendChild(container);
    }
    return container;
  }

  window.showToast = function showToast(message, type = "info", duration = 4000) {
    const c = getContainer();
    const toast = document.createElement("div");
    toast.className = `bp-toast toast-${type}`;
    const iconSpan = document.createElement("span");
    iconSpan.className = "bp-toast-icon";
    iconSpan.textContent = ICONS[type] ?? ICONS.info;
    const textSpan = document.createElement("span");
    textSpan.className = "bp-toast-text";
    textSpan.textContent = message;
    toast.appendChild(iconSpan);
    toast.appendChild(textSpan);
    c.appendChild(toast);

    function dismiss() {
      if (toast.classList.contains("toast-hiding")) return;
      toast.classList.add("toast-hiding");
      toast.addEventListener("transitionend", () => toast.remove(), { once: true });
      /* sin transición (movimiento reducido o una página sin estos estilos) transitionend no llega: el aviso se quedaba para siempre */
      setTimeout(() => toast.remove(), 400);
    }

    const timer = setTimeout(dismiss, duration);
    toast.addEventListener("click", () => { clearTimeout(timer); dismiss(); });
  };
})();
