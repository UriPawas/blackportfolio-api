/* Auditoría 9-dic-2026, commit 1 (frontend): consentimiento y 2FA del alta/entrada con Google y del restablecimiento de contraseña.
   · restablecer.js borra token 2FA, dueño y TODA la confianza (totp_trusted_*) tras confirmPasswordReset.
   · auth.js: saveConsent espera POST /account/consent; authenticateWithGoogle no escribe lastSeen de una cuenta nueva con perfil
     diferido ni de quien aún no consintió, y detecta el consentimiento faltante por GET /account/consent (beta cerrada).
   · registro.js: el alta con Google exige 2FA antes de main.html/Stripe, espera el consentimiento y el diálogo ofrece Reintentar / Cerrar sesión.
   Correr: node --test tests/campo/auth-consentimiento-2fa.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

const leer = (f) => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const esperar = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

// localStorage de navegador: las llaves son propiedades propias enumerables (Object.keys funciona) y los métodos no.
function almacen(inicial) {
  const s = {};
  Object.defineProperty(s, 'getItem', { value: (k) => (Object.prototype.hasOwnProperty.call(s, k) ? s[k] : null) });
  Object.defineProperty(s, 'setItem', { value: (k, v) => { s[k] = String(v); } });
  Object.defineProperty(s, 'removeItem', { value: (k) => { delete s[k]; } });
  Object.assign(s, inicial || {});
  return s;
}

// Elemento genérico: lo que el script toca existe y registra sus escuchas.
function el(id) {
  const e = {
    id, hidden: false, value: '', textContent: '', className: '', checked: false, disabled: false, style: {}, dataset: {},
    attrs: {}, handlers: {}, clases: new Set(), children: [],
    classList: {
      add: (...c) => c.forEach((x) => e.clases.add(x)), remove: (...c) => c.forEach((x) => e.clases.delete(x)),
      toggle: (c, f) => { const on = f === undefined ? !e.clases.has(c) : !!f; on ? e.clases.add(c) : e.clases.delete(c); return on; },
      contains: (c) => e.clases.has(c),
    },
    setAttribute(k, v) { e.attrs[k] = v; }, getAttribute(k) { return e.attrs[k]; }, removeAttribute(k) { delete e.attrs[k]; },
    addEventListener(t, fn) { (e.handlers[t] = e.handlers[t] || []).push(fn); },
    removeEventListener() { }, focus() { }, click() { (e.handlers.click || []).forEach((f) => f({ preventDefault() { } })); },
    querySelector: () => null, querySelectorAll: () => [], appendChild(c) { e.children.push(c); },
    closest: () => null, validity: { valid: true }, remove() { },
  };
  return e;
}

// ═════════════════════════════════════════════════════════════════════════════
// restablecer.js
// ═════════════════════════════════════════════════════════════════════════════
test('restablecer: tras cambiar la contraseña se borra la confianza 2FA del navegador (no solo la sesión)', async () => {
  const ids = {};
  const doc = { getElementById: (id) => ids[id] || (ids[id] = el(id)), querySelector: () => null, querySelectorAll: () => [] };
  const ls = almacen({
    'bp-2fa-token': 'tok', 'bp-2fa-owner': 'u1', 'totp_trusted_u1': '1', 'totp_trusted_u2': '2',
    'bp-theme': 'dark', 'campo-theme-pref': 'x',
  });
  const llamadas = [];
  const fb = {
    verifyPasswordResetCode: async () => 'ana@example.com',
    confirmPasswordReset: async () => { llamadas.push('confirm'); },
    signOut: () => llamadas.push('signOut'),
  };
  const A = { firebaseAuth: fb, clearSession: () => { llamadas.push('clearSession'); } };
  const win = { BlackPortfolioAuth: A };
  const ctx = vm.createContext({
    window: win, document: doc, localStorage: ls, sessionStorage: almacen(), console,
    location: { hash: '#codigo=' + 'A'.repeat(32), pathname: '/restablecer', search: '' }, history: { replaceState() { } },
  });
  vm.runInContext(leer('restablecer.js'), ctx);
  await esperar();
  ids.rPw.value = 'Abcdef1!xyz'; ids.rPw2.value = 'Abcdef1!xyz';
  ids.rForm.handlers.submit[0]({ preventDefault() { } });
  await esperar();
  assert.deepEqual(llamadas, ['confirm', 'clearSession']);
  assert.equal(ls.getItem('bp-2fa-token'), null);
  assert.equal(ls.getItem('bp-2fa-owner'), null);
  assert.deepEqual(Object.keys(ls).filter((k) => k.startsWith('totp_trusted_')), []);
  // lo que no es de seguridad (preferencias del dispositivo) se conserva
  assert.equal(ls.getItem('bp-theme'), 'dark');
  assert.equal(ls.getItem('campo-theme-pref'), 'x');
  assert.equal(ids.viewDone.hidden, false);
});

test('restablecer: aunque clearSession falle, la confianza ya se había borrado', async () => {
  const ids = {};
  const doc = { getElementById: (id) => ids[id] || (ids[id] = el(id)), querySelector: () => null, querySelectorAll: () => [] };
  const ls = almacen({ 'bp-2fa-token': 'tok', 'totp_trusted_u1': '1' });
  const A = { firebaseAuth: { verifyPasswordResetCode: async () => 'a@b.c', confirmPasswordReset: async () => { } },
    clearSession: () => { throw new Error('boom'); } };
  const ctx = vm.createContext({ window: { BlackPortfolioAuth: A }, document: doc, localStorage: ls, sessionStorage: almacen(), console,
    location: { hash: '#codigo=' + 'B'.repeat(32), pathname: '/restablecer', search: '' }, history: { replaceState() { } } });
  vm.runInContext(leer('restablecer.js'), ctx);
  await esperar();
  ids.rPw.value = 'Abcdef1!xyz'; ids.rPw2.value = 'Abcdef1!xyz';
  ids.rForm.handlers.submit[0]({ preventDefault() { } });
  await esperar();
  assert.equal(ls.getItem('bp-2fa-token'), null);
  assert.equal(Object.keys(ls).length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// auth.js
// ═════════════════════════════════════════════════════════════════════════════
function cargarAuth({ nuevo, rutas, hostname = '127.0.0.1', errorPopup = null, colgar = false, appCheck = null }) {
  const llamadas = [];
  const ls = almacen();
  const usuario = { uid: 'u1', email: 'ana@example.com', displayName: 'Ana', providerData: [{ providerId: 'google.com' }],
    getIdToken: async () => 'ID-TOKEN' };
  const auth = { currentUser: null, signInWithPopup: async () => {
    if (errorPopup) throw Object.assign(new Error(errorPopup), { code: errorPopup });
    auth.currentUser = usuario; return { user: usuario, additionalUserInfo: { isNewUser: nuevo } };
  } };
  const config = {};
  const firebase = { apps: [], initializeApp(c) { Object.assign(config, c); firebase.apps.push({}); },
    auth: Object.assign(() => auth, { GoogleAuthProvider: function () { } }), firestore: undefined };
  if (appCheck) firebase.appCheck = Object.assign(() => appCheck, { ReCaptchaEnterpriseProvider: function (k) { this.k = k; } });
  const win = { addEventListener() { }, removeEventListener() { } };
  const ctx = vm.createContext({
    firebase, window: win, location: { hostname }, localStorage: ls, sessionStorage: almacen(), console: { ...console, warn() { }, info() { } },
    // los topes de tiempo (API 25 s, App Check 8 s) se vencen de inmediato; lo demás corre normal
    setTimeout: (fn, ms, ...a) => (ms >= 5000 ? setImmediate(fn) : setTimeout(fn, ms, ...a)), clearTimeout, AbortController,
    Date, JSON, Promise, document: { createElement: () => el('x'), body: el('body') },
    fetch: async (url, init) => {
      if (colgar) {   // una llamada que nunca responde: solo termina si se aborta
        return new Promise((_, rechazar) => init.signal.addEventListener('abort', () => rechazar(Object.assign(new Error('abortado'), { name: 'AbortError' }))));
      }
      const metodo = (init && init.method) || 'GET';
      const ruta = url.replace('http://127.0.0.1:8000/api', '');
      llamadas.push({ metodo, ruta, cuerpo: init && init.body ? JSON.parse(init.body) : null });
      const r = rutas[`${metodo} ${ruta}`] || { status: 404, body: {} };
      return { status: r.status, ok: r.status < 400, json: async () => r.body };
    },
  });
  vm.runInContext(leer('auth.js'), ctx);
  return { A: win.BlackPortfolioAuth, llamadas, ls, auth, config };
}

test('una llamada a la API que nunca responde ya no cuelga el acceso: vence a los 25 s y devuelve «timeout»', async () => {
  const t = cargarAuth({ nuevo: false, rutas: {}, colgar: true });
  t.auth.currentUser = { uid: 'u1', email: 'a@b.c', getIdToken: async () => 'T', providerData: [] };
  const r = await t.A.saveConsent({ terms: true });
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'timeout');
});

test('Google: cada paso se anuncia con onStatus (la pantalla dice dónde va; antes no decía nada tras cerrarse el popup)', async () => {
  const t = cargarAuth({ nuevo: false, rutas: {
    'GET /account/profile': { status: 200, body: { createdAt: '2026-12-01', plan: 'Explorer' } },
    'PATCH /account/profile': { status: 200, body: { ok: true } },
  } });
  const avisos = [];
  const r = await t.A.authenticateWithGoogle({ deferProfile: true, onStatus: (x) => avisos.push(x) });
  assert.equal(r.ok, true);
  assert.deepEqual([...avisos], ['Google confirmó tu cuenta. Cargando tu perfil…']);
  // un onStatus que falla no rompe el acceso
  const t2 = cargarAuth({ nuevo: true, rutas: {} });
  assert.equal((await t2.A.authenticateWithGoogle({ deferProfile: true, onStatus: () => { throw new Error('x'); } })).ok, true);
});

test('authDomain: siempre el de Firebase (el propio dio redirect_uri_mismatch mientras Google propagaba la URI nueva)', () => {
  for (const hostname of ['portify.lat', 'www.portify.lat', '127.0.0.1', 'portify-6467f--v4-preview-4xu4351n.web.app']) {
    assert.equal(cargarAuth({ nuevo: false, rutas: {}, hostname }).config.authDomain, 'portify-6467f.firebaseapp.com', hostname);
  }
});

function appCheckFalso(token) {
  const ac = { activaciones: 0, activate() { ac.activaciones += 1; }, getToken: () => (token === null ? new Promise(() => { }) : Promise.resolve({ token })) };
  return ac;
}

test('App Check NO se activa al cargar la página (si reCAPTCHA se frena, el acceso con Google se quedaba esperando para siempre)', async () => {
  const ac = appCheckFalso('TOKEN-AC');
  const t = cargarAuth({ nuevo: false, rutas: { 'GET /account/profile': { status: 200, body: { createdAt: 'x', plan: 'Explorer' } } },
    hostname: 'portify.lat', appCheck: ac });
  assert.equal(ac.activaciones, 0);                                   // cargar la página no lo toca
  assert.equal((await t.A.authenticateWithGoogle({ deferProfile: true })).ok, true);
  assert.equal(ac.activaciones, 0);                                   // ni iniciar sesión con Google
  const h = await t.A.appCheckHeaders();                              // solo cuando hace falta (la sesión demo)
  assert.equal(ac.activaciones, 1);
  assert.equal(h['X-Firebase-AppCheck'], 'TOKEN-AC');
  await t.A.appCheckHeaders();
  assert.equal(ac.activaciones, 1);                                   // una sola vez
});

test('App Check colgado: la cabecera se rinde a los 8 s en vez de bloquear', async () => {
  const t = cargarAuth({ nuevo: false, rutas: {}, hostname: 'portify.lat', appCheck: appCheckFalso(null) });
  assert.equal(JSON.stringify(await t.A.appCheckHeaders()), '{}');
  // y en localhost no se activa (haría falta un token de depuración)
  const ac = appCheckFalso('T');
  const local = cargarAuth({ nuevo: false, rutas: {}, hostname: '127.0.0.1', appCheck: ac });
  assert.equal(JSON.stringify(await local.A.appCheckHeaders()), '{}');
  assert.equal(ac.activaciones, 0);
});

test('Google: el cierre del popup sin resultado ya no se lee como «cancelado»: dice qué hacer; los demás errores traen su código', async () => {
  const msg = async (code) => (await cargarAuth({ nuevo: false, rutas: {}, errorPopup: code }).A.authenticateWithGoogle()).error;
  assert.equal(await msg('auth/cancelled-popup-request'), 'Inicio de sesión cancelado.');
  assert.match(await msg('auth/popup-closed-by-user'), /Shields/);
  assert.match(await msg('auth/popup-blocked'), /ventanas emergentes/);
  assert.match(await msg('auth/web-storage-unsupported'), /almacenamiento/);
  assert.match(await msg('auth/network-request-failed'), /conexión/);
  assert.equal(await msg('auth/internal-error'), 'Error al iniciar sesión con Google (auth/internal-error).');
});
const escritosDePerfil = (llamadas) => llamadas.filter((c) => c.metodo === 'PATCH' && c.ruta === '/account/profile');

test('auth.saveConsent: hace POST /account/consent y devuelve ok solo con 200 (se puede esperar antes de redirigir)', async () => {
  const t = cargarAuth({ nuevo: false, rutas: { 'POST /account/consent': { status: 200, body: { ok: true } } } });
  t.auth.currentUser = { uid: 'u1', email: 'a@b.c', getIdToken: async () => 'T', providerData: [] };
  const r = await t.A.saveConsent({ terms: true, comms: false });
  assert.equal(r.ok, true);
  assert.deepEqual(t.llamadas.map((c) => [c.metodo, c.ruta]), [['POST', '/account/consent']]);
  assert.deepEqual(t.llamadas[0].cuerpo, { consent: { terms: true, comms: false } });
  const rf = cargarAuth({ nuevo: false, rutas: { 'POST /account/consent': { status: 403, body: { detail: '2fa_required' } } } });
  rf.auth.currentUser = { uid: 'u1', email: 'a@b.c', getIdToken: async () => 'T', providerData: [] };
  assert.equal((await rf.A.saveConsent({ terms: true })).ok, false);
});

test('auth.saveConsent sin sesión no sale a la red', async () => {
  const t = cargarAuth({ nuevo: false, rutas: {} });
  const r = await t.A.saveConsent({ terms: true });
  assert.equal(r.ok, false);
  assert.equal(t.llamadas.length, 0);
});

test('Google, cuenta NUEVA con perfil diferido: no se escribe nada en el servidor (ni perfil ni lastSeen)', async () => {
  const t = cargarAuth({ nuevo: true, rutas: {} });
  const r = await t.A.authenticateWithGoogle({ deferProfile: true });
  await esperar();
  assert.equal(r.ok, true);
  assert.equal(r.isNew, true);
  assert.deepEqual(t.llamadas, []);
});

test('Google, cuenta nueva SIN diferir: se escribe el perfil como siempre (app.js)', async () => {
  const t = cargarAuth({ nuevo: true, rutas: { 'PATCH /account/profile': { status: 200, body: { ok: true } } } });
  await t.A.authenticateWithGoogle();
  await esperar();
  assert.ok(escritosDePerfil(t.llamadas).length >= 1);
});

test('Google, cuenta EXISTENTE sin consentimiento registrado: entra directo, sin casilla ni consulta de consentimiento', async () => {
  for (const perfil of [{ status: 200, body: { createdAt: '2026-12-01', plan: 'Explorer' } },   // sin consentAcceptedAt
    { status: 403, body: { detail: 'beta_closed' } }, { status: 403, body: { detail: '2fa_required' } }]) {
    const t = cargarAuth({ nuevo: false, rutas: { 'GET /account/profile': perfil, 'PATCH /account/profile': { status: 200, body: { ok: true } } } });
    const r = await t.A.authenticateWithGoogle({ deferProfile: true });
    await esperar();
    assert.equal(r.ok, true);
    assert.equal(r.consentMissing, false);                                         // login.js no abre «Antes de continuar»
    assert.equal(t.llamadas.some((c) => c.ruta === '/account/consent'), false);    // ni consulta el consentimiento
    assert.equal(escritosDePerfil(t.llamadas).length, 1);                          // lastSeen como siempre
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// registro.js — alta con Google
// ═════════════════════════════════════════════════════════════════════════════
function cargarRegistro({ nuevo = true, dosFa = false, setup = { ok: true, otpauthUri: 'otpauth://x', manualKey: 'ABCD' }, plan = 'Explorer' } = {}) {
  const ids = {};
  const getEl = (id) => ids[id] || (ids[id] = el(id));
  const cajas = Array.from({ length: 6 }, (_, i) => el('box' + i));
  getEl('totpSetupOtpGrid').querySelectorAll = () => cajas;
  getEl('googleSignupBtn').querySelector = () => el('span');
  getEl('selectedPlan').value = plan;
  getEl('acceptTerms').checked = true;
  getEl('acceptComms').checked = true;
  const doc = { documentElement: el('html'), getElementById: getEl, querySelector: () => null, querySelectorAll: () => [], fonts: null };
  const orden = [];
  const pendientes = [];
  const loc = { href: '', search: '', hostname: 'x.test' };
  const A = {
    ensureDemoUser() { },
    firebaseAuth: { currentUser: null },
    authenticateWithGoogle: async (opts) => {
      orden.push(['authenticateWithGoogle', opts]);
      return { ok: true, isNew: nuevo, profileSynced: true, user: { id: 'u1', fullName: 'Ana', planSelectionCompleted: false, selectedPlan: 'Explorer', billingStatus: null } };
    },
    completeGoogleSignup: async (c) => { orden.push(['completeGoogleSignup', c]); return { _status: 200 }; },
    saveConsent: async (c) => { await tick(); orden.push(['saveConsent', c]); return { ok: true }; },
    isTwoFactorEnabled: async () => { orden.push(['isTwoFactorEnabled']); return dosFa; },
    setupTwoFactor: async () => { orden.push(['setupTwoFactor']); return typeof setup === 'function' ? setup() : setup; },
    verifyTwoFactorSetup: async () => ({ ok: true }),
    clearSession: async () => { orden.push(['clearSession']); },
  };
  const win = { BlackPortfolioAuth: A, location: loc, addEventListener() { }, setTimeout: (fn) => { pendientes.push(fn); return 0; },
    BlackPortfolioPlanPicker: { run: async () => ({ paid: false }) } };
  const ctx = vm.createContext({
    window: win, document: doc, location: loc, localStorage: almacen(), sessionStorage: almacen(), console, URLSearchParams,
    CSS: { escape: (s) => s }, QRCode: undefined, fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout: (fn) => { pendientes.push(fn); return 0; }, Promise, Date, String, Set, Array, Object, AbortController,
  });
  vm.runInContext(leer('registro.js'), ctx);
  const correrTimers = async () => { while (pendientes.length) { await pendientes.shift()(); await esperar(); } };
  return { ids, orden, loc, cajas, correrTimers, win };
}
const nombres = (orden) => orden.map((o) => o[0]);

test('registro con Google: sin 2FA se abre el diálogo y NO se entra a main.html; el consentimiento ya se esperó', async () => {
  const t = cargarRegistro({ nuevo: true, dosFa: false });
  t.ids.googleSignupBtn.handlers.click[0]();
  await esperar(30);
  // (JSON: los objetos nacen dentro del contexto de vm y deepStrictEqual los vería de otro «reino»)
  assert.equal(JSON.stringify(t.orden[0]), JSON.stringify(['authenticateWithGoogle', { deferProfile: true }]));   // perfil diferido
  const n = nombres(t.orden);
  assert.ok(n.indexOf('saveConsent') > -1 && n.indexOf('saveConsent') < n.indexOf('isTwoFactorEnabled'));   // se esperó ANTES
  assert.ok(n.indexOf('completeGoogleSignup') < n.indexOf('saveConsent'));
  assert.equal(JSON.stringify(t.orden.find((o) => o[0] === 'saveConsent')[1]), JSON.stringify({ terms: true, comms: true }));
  assert.ok(n.includes('setupTwoFactor'));
  assert.equal(t.ids.totpSetupModal.clases.has('hidden'), false);                          // el diálogo está visible
  await t.correrTimers();
  assert.equal(t.loc.href, '');                                                            // nada de main.html ni de Stripe
});

test('registro con Google: al activar el 2FA continúa con la selección de plan (no se pierde el resto del alta)', async () => {
  const t = cargarRegistro({ nuevo: true, dosFa: false });
  t.ids.googleSignupBtn.handlers.click[0]();
  await esperar(30);
  t.cajas.forEach((c, i) => { c.value = String(i + 1); });
  t.ids.totpSetupVerifyBtn.disabled = false;
  t.ids.totpSetupVerifyBtn.handlers.click[0]();
  await esperar(30);
  await t.correrTimers();
  assert.equal(t.loc.href, 'main.html');         // plan gratuito elegido en el selector → al dashboard, ya con 2FA
});

test('registro con Google: con 2FA ya activo sigue directo (sin diálogo)', async () => {
  const t = cargarRegistro({ nuevo: false, dosFa: true });
  t.ids.googleSignupBtn.handlers.click[0]();
  await esperar(30);
  assert.equal(nombres(t.orden).includes('setupTwoFactor'), false);
  await t.correrTimers();
  assert.equal(t.loc.href, 'main.html');
});

test('diálogo de 2FA: si el QR falla hay Reintentar y Cerrar sesión (antes quedaba sin salida)', async () => {
  let falla = true;
  const t = cargarRegistro({ nuevo: true, dosFa: false, setup: () => (falla ? { ok: false, error: 'sin red' } : { ok: true, otpauthUri: 'x', manualKey: 'K' }) });
  t.ids.googleSignupBtn.handlers.click[0]();
  await esperar(30);
  assert.equal(t.ids.totpSetupRetry.clases.has('hidden'), false);          // visibles los botones
  assert.equal(t.ids.totpSetupLoadingMsg.textContent, 'sin red');
  assert.equal(t.ids.totpSetupContent.clases.has('hidden'), true);
  falla = false;
  t.ids.totpSetupRetryBtn.handlers.click[0]();
  await esperar(20);
  assert.equal(nombres(t.orden).filter((n) => n === 'setupTwoFactor').length, 2);
  assert.equal(t.ids.totpSetupContent.clases.has('hidden'), false);
  assert.equal(t.ids.totpSetupRetry.clases.has('hidden'), true);
  assert.equal(t.ids.totpManualKey.textContent, 'K');
});

test('diálogo de 2FA: «Cerrar sesión» cierra la sesión y manda al login (que vuelve a pedir el 2FA)', async () => {
  const t = cargarRegistro({ nuevo: true, dosFa: false, setup: { ok: false, error: 'x' } });
  t.ids.googleSignupBtn.handlers.click[0]();
  await esperar(30);
  t.ids.totpSetupLogoutBtn.handlers.click[0]();
  await esperar(20);
  assert.ok(nombres(t.orden).includes('clearSession'));
  assert.equal(t.loc.href, 'login.html');
});

// ═════════════════════════════════════════════════════════════════════════════
// Estructura (lo que no cabe en un arnés de DOM)
// ═════════════════════════════════════════════════════════════════════════════
test('registro.html trae los botones del diálogo y login.js espera el consentimiento', () => {
  const html = leer('registro.html');
  for (const id of ['totpSetupRetry', 'totpSetupRetryBtn', 'totpSetupLogoutBtn', 'totpSetupLoadingMsg', 'totpSetupSpinner']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /Reintentar<\/button>/);
  assert.match(html, /Cerrar sesión<\/button>/);
  const login = leer('login.js');
  assert.match(login, /await window\.BlackPortfolioAuth\.saveConsent\(consent\)/);
  assert.doesNotMatch(login, /setExtra\(result\.user\.id, \{ consent \}\)/);
  // el acceso con Google anuncia cada paso en pantalla y el de 2FA también
  assert.match(login, /authenticateWithGoogle\(\{\s*deferProfile: true,\s*onStatus: \(text\) => showLoginMessage\(text, "info"\)/);
  assert.match(login, /Completa el acceso en la ventana de Google/);
  // y una excepción en cualquier paso ya no deja la pantalla muda: el manejador del botón la captura y la muestra
  assert.match(login, /try \{\s*await runGoogleLogin\(span, original\);\s*\} catch \(e\) \{[\s\S]*?No pudimos completar el acceso/);
  assert.match(login, /Necesitamos tu consentimiento para continuar/);
  // la casilla de consentimiento SOLO para una cuenta que se crea en este momento; una existente entra directo
  assert.match(login, /let consent = null;\s*if \(result\.isNew\) \{/);
  assert.doesNotMatch(login, /result\.consentMissing/);
  assert.match(login, /Comprobando tu verificación en dos pasos/);
});
