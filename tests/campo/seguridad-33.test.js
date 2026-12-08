/* Lista 3.3 en el cliente: Sentry no sale con credenciales/DOM/correos, y las hojas CSV no inyectan fórmulas.
   Correr: node --test tests/campo/seguridad-33.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

function sentryCfg() {
  let script = null, cfg = null;
  const win = { Sentry: { init: c => { cfg = c; } }, location: { hostname: 'portify.lat', pathname: '/main' } };
  const doc = { createElement: () => (script = { }), head: { appendChild() { } } };
  const ctx = vm.createContext({ window: win, document: doc, location: win.location, console, fetch: () => Promise.resolve() });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../monitoring.js'), 'utf8'), ctx);
  script.onload();
  return cfg;
}

test('Sentry del navegador: la URL pierde la query y el fragmento, y los mensajes pierden correos y tokens', () => {
  const c = sentryCfg();
  assert.equal(typeof c.beforeSend, 'function'); assert.equal(typeof c.beforeBreadcrumb, 'function');
  const ev = c.beforeSend({ request: { url: 'https://portify.lat/p.html?t=abcdefghijklmnopqrstuv#x', query_string: 't=abc', cookies: 'a=1', headers: { Referer: 'https://x/?session_id=cs_live_abcdefghij12' } },
    exception: { values: [{ value: 'falló para ana.perez@example.com con cs_live_abcdefghij12345 y ?next=success.html' }] }, user: { email: 'a@b.com', id: 'u1' } });
  assert.equal(ev.request.url, 'https://portify.lat/p.html');
  assert.ok(!ev.request.query_string && !ev.request.cookies && !(ev.request.headers || {}).Referer);
  const v = ev.exception.values[0].value;
  assert.ok(!/ana\.perez|cs_live_abcdefghij12345/.test(v), v);
  assert.equal(ev.user.email, undefined); assert.equal(ev.user.id, 'u1');
});

test('Sentry del navegador: los clics no suben el texto del DOM y las navegaciones van sin query', () => {
  const c = sentryCfg();
  const b = c.beforeBreadcrumb({ category: 'ui.click', message: 'div.pf-card > span "Familia Pérez $1,200,000"' });
  assert.equal(b.message, '[dom]');
  const n = c.beforeBreadcrumb({ category: 'navigation', data: { from: '/main?c=USD', to: '/success?session_id=cs_live_abcdefghij12345' } });
  assert.equal(n.data.from, '/main'); assert.equal(n.data.to, '/success');
});

test('Hoja fiscal: una emisora que empieza con = no se vuelve fórmula en Excel, y los números siguen siendo números', () => {
  const T = { dates: ['2024-01-02', '2026-12-05'], base: 'MXN' };
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoModel: { ledger: () => ({ events: [], rows: [] }), dividends: () => ({ received: [] }) }, CampoTracker: T, CampoPfResumen: { calc: { clsOf: () => '' } } };
  const ctx = vm.createContext({ window: win, document: { getElementById: () => null, createElement: () => ({}) }, console, Math, Intl, Date, Promise });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../campo/pf-fiscal.js'), 'utf8'), ctx);
  const F = { year: '2026', inpc: null, sales: [{ date: '2026-03-01', tk: '=HYPERLINK("http://x","clic")', qty: 1, proceeds: 100, cost: 50, costHist: 50, factor: 1, gain: -50, reg: 'bolsa', incomplete: false }],
    tot: { net: -50, tax: 0, carry: 0 }, divs: { mx: 0, ext: 0, fibra: 0, wh: 0 } };
  const out = win.CampoPfFiscal.calc.csv(F, '+cmd|calc');
  assert.ok(out.includes("'=HYPERLINK"), 'la fórmula debe ir escapada con apóstrofo');
  assert.ok(out.includes(',-50.00,'), 'los números negativos se quedan numéricos');
});
