/* success.html (campo-exito.js): reintenta solo mientras Stripe liquida, no reintenta lo que debe hacer la persona (2FA, correo),
   muestra "Iniciar sesión" con 2fa_required, conserva el session_id al ir al login y lee el token 2FA también de sessionStorage.
   Correr: node --test tests/campo/exito-reintento.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

function el() { const e = { hidden: false, textContent: '', className: '', attrs: {}, children: [], classList: { toggle() { }, add() { } }, href: '', style: {},
  setAttribute(k, v) { e.attrs[k] = v; }, getAttribute(k) { return e.attrs[k]; }, appendChild(c) { e.children.push(c); }, focus() { }, addEventListener() { } }; return e; }
function pagina(respuestas, sesion) {
  const ids = {}; const doc = { getElementById: id => ids[id] || (ids[id] = el()), createElement: () => el(), createTextNode: t => ({ t }) };
  const llamadas = []; let n = 0;
  const win = { document: doc, CAMPO_LANDING: { plans: [] }, location: { hostname: 'x.test', search: '?session_id=' + sesion },
    BlackPortfolioAuth: { firebaseAuth: { onAuthStateChanged: cb => cb({ uid: 'u', getIdToken: async () => 't' }) }, syncFromFirestore: async () => true, getSession: () => ({}), setPlan() { }, markCheckoutReady() { } } };
  const ctx = vm.createContext({ window: win, document: doc, location: win.location, URLSearchParams, console, Promise, Date,
    localStorage: { getItem: () => null }, sessionStorage: { getItem: k => k === 'bp-2fa-token' ? 'TOKEN-S' : null },
    setTimeout: fn => { fn(); return 0; }, clearTimeout() { },
    fetch: async (url, init) => { llamadas.push(init); const r = respuestas[Math.min(n++, respuestas.length - 1)]; return { ok: r.ok, json: async () => r.body }; } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../campo-exito.js'), 'utf8'), ctx);
  return { ids, llamadas, estado: () => ids.exCard.attrs['data-state'] };
}
const SID = 'cs_test_abcdefghij123456';
const tick = () => new Promise(r => setImmediate(r));

test('Stripe tarda en liquidar: se reintenta solo y termina confirmado (antes caía en "pendiente" al primer fallo)', async () => {
  const p = pagina([{ ok: false, body: { detail: 'Sesión de pago no encontrada' } }, { ok: false, body: { detail: 'unpaid' } }, { ok: true, body: { plan: 'Investor' } }], SID);
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(p.llamadas.length, 3);
  assert.equal(p.estado(), 'confirmed');
});

test('2fa_required: no se reintenta, queda pendiente y SÍ muestra "Iniciar sesión"; el token 2FA se lee de sessionStorage', async () => {
  const p = pagina([{ ok: false, body: { detail: '2fa_required' } }], SID);
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(p.llamadas.length, 1);
  assert.equal(p.estado(), 'pending');
  assert.equal(p.ids.exLogin.hidden, false);
  assert.equal(p.llamadas[0].headers['X-2FA-Token'], 'TOKEN-S');
});

test('sin sesión el enlace de iniciar sesión conserva el session_id', async () => {
  const p = pagina([{ ok: true, body: { plan: 'Investor' } }], SID);
  assert.equal(p.ids.exLogin.href, 'login.html?next=' + encodeURIComponent('success.html?session_id=' + SID));
});
