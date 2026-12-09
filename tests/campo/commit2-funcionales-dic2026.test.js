/* Commit 2 de la auditoría de dic-2026: bugs funcionales, matemáticos y de telemetría de Campo y del panel de administración.
   Lo que se puede ejercitar sin navegador se prueba por comportamiento (pf-model.js en vm); lo que vive dentro de módulos que
   necesitan DOM, Firebase y red (datos.js, tracker-list.js, admin-core.js…) se fija con aserciones sobre el código fuente.
   Correr: node --test tests/campo/commit2-funcionales-dic2026.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const { cargar } = require('./pf-harness.js');

const ROOT = path.join(__dirname, '../..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
function cargarArchivo(nombre, win) {
  const ctx = vm.createContext({ window: win, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, removeEventListener() { } }, console, Math, Intl, Date, Promise, CustomEvent: function () { } });
  const file = path.join(ROOT, 'campo', nombre);
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win;
}

/* ───────── pf-model.js: comportamiento ───────── */

test('contagio: un choque de −100 % se recorta a −99 % y no deja −∞/NaN en la distancia ni en los valores', async () => {
  const { M, inp } = cargar();
  await M.quantLoad(inp);
  const c = M.contagion({ spx: -100, ndx: 0, ipc: 0, btc: 0, fx: 0 }, { spx: true });
  assert.ok(c, 'devuelve resultado');
  assert.ok(isFinite(c.d), 'd finita: ' + c.d);
  Object.keys(c.values || {}).forEach(k => assert.ok(isFinite(c.values[k]), k + ' = ' + c.values[k]));
  const peor = M.contagion({ spx: -250, ndx: 0, ipc: 0, btc: 0, fx: 0 }, { spx: true });
  assert.equal(peor.d, c.d, 'todo lo que pasa de −99 % es el mismo choque');
});

test('dividendos proyectados: dividendo por acción en la moneda local × TC de HOY (no el dps ya convertido al TC del cobro)', () => {
  const fechas = []; for (let i = 0; i < 252; i++) fechas.push(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const asOf = fechas[251];
  /* SAP en EUR guardado en una posición en pesos (ex): se cobró 1 EUR/acción con el euro a 20 → px = 20 MXN; hoy el euro está a 22 */
  const T = { base: 'MXN', dates: fechas, fx: { usdmxn: 18, series: new Array(252).fill(18) }, rate: c => c === 'EUR' ? 22 : 1, rates: () => ({ rf: 0.07, infl: 0.04 }), get: () => ({ id: 'pf' }) };
  const cobro = new Date(Date.parse(asOf + 'T12:00:00Z') - 200 * 864e5).toISOString().slice(0, 10);
  const events = [{ t: 'div', tk: 'SAP.DE', date: cobro, mxn: 200, ccy: 'MXN', lc: 'EUR', cls: 'Otros', qty: 10, px: 20, lpx: 1, fx: 1 }];
  const rows = [{ ticker: 'SAP.DE', name: 'SAP', qty: 10, ccy: 'MXN', lc: 'EUR', mv: 2200, cost: 2000, cls: 'Otros' }];
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoTracker: T, CampoPfResumen: { calc: { clsOf: () => 'Otros', buildLedger: () => ({ events, rows, value: 2200 }) } }, CampoQuant: {}, addEventListener() { }, CAMPO_REAL: { demo: true } };
  cargarArchivo('pf-model.js', win);
  const p = win.CampoModel.dividends('pf').projected;
  assert.equal(p.length, 1, 'un pago proyectado');
  assert.equal(Math.round(p[0].gross), 220, '10 × 1 EUR × 22 (antes 10 × 20 × 1 = 200, el TC viejo)');
});

test('dividendos proyectados sin lpx (movimientos viejos): se conserva la fórmula anterior', () => {
  const fechas = []; for (let i = 0; i < 252; i++) fechas.push(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const cobro = new Date(Date.parse(fechas[251] + 'T12:00:00Z') - 200 * 864e5).toISOString().slice(0, 10);
  const T = { base: 'MXN', dates: fechas, fx: { usdmxn: 18, series: new Array(252).fill(18) }, rate: c => c === 'USD' ? 18 : 1, rates: () => ({ rf: 0.07, infl: 0.04 }), get: () => ({ id: 'pf' }) };
  const events = [{ t: 'div', tk: 'VOO', date: cobro, mxn: 180, ccy: 'USD', lc: 'USD', cls: 'Otros', qty: 10, px: 1, fx: 18 }];
  const rows = [{ ticker: 'VOO', name: 'VOO', qty: 10, ccy: 'USD', lc: 'USD', mv: 1000, cost: 900, cls: 'Otros' }];
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoTracker: T, CampoPfResumen: { calc: { clsOf: () => 'Otros', buildLedger: () => ({ events, rows, value: 1000 }) } }, CampoQuant: {}, addEventListener() { }, CAMPO_REAL: { demo: true } };
  cargarArchivo('pf-model.js', win);
  assert.equal(Math.round(win.CampoModel.dividends('pf').projected[0].gross), 180);
});

test('FIBRA: la ganancia de capital del Monte Carlo usa la clase exenta (−1), igual que la deuda', () => {
  const s = src('campo/pf-model.js');
  assert.match(s, /tcl\[i\] = inp\.assets\[i\]\.ck === 'crypto' \? 1 : inp\.assets\[i\]\.ck === 'debt' \|\| inp\.assets\[i\]\.ck === 'fibra' \? -1 : 0/);
});

/* ───────── datos.js: importador, splits, telemetría ───────── */

test('importador CSV: multiconjunto de existentes; las filas nuevas idénticas del mismo día se importan todas', () => {
  const s = src('campo/datos.js');
  assert.match(s, /have\[hk\] = \(have\[hk\] \|\| 0\) \+ 1/, 'cuenta cuántas veces existe cada movimiento');
  assert.match(s, /if \(have\[kk\] > 0\) \{ have\[kk\]--; skipped\+\+; continue; \}/, 'cada existente absorbe UNA fila');
  assert.doesNotMatch(s, /have\[kk\] = 1; done\+\+/, 'las importadas ya no entran al conjunto');
});

test('importador CSV: mismo día en orden causal dep → div → buy → sell → wd (un CSV de lo nuevo a lo viejo ya no se rechaza)', () => {
  const s = src('campo/datos.js');
  const m = /var PRIO = (\{[^}]+\})/.exec(s); assert.ok(m, 'tabla de prioridad');
  const PRIO = vm.runInNewContext('(' + m[1] + ')');
  const filas = [{ t: 'sell', date: '2026-03-01', i: 0 }, { t: 'buy', date: '2026-03-01', i: 1 }, { t: 'dep', date: '2026-03-01', i: 2 }, { t: 'wd', date: '2026-03-01', i: 3 }, { t: 'div', date: '2026-03-01', i: 4 }, { t: 'buy', date: '2026-02-01', i: 5 }];
  const cmp = (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : ((PRIO[a.t] != null ? PRIO[a.t] : 9) - (PRIO[b.t] != null ? PRIO[b.t] : 9)) || (a.i || 0) - (b.i || 0);
  assert.deepEqual(filas.slice().sort(cmp).map(r => r.t), ['buy', 'dep', 'div', 'buy', 'sell', 'wd']);
  assert.ok(s.includes('((PRIO[a.t] != null ? PRIO[a.t] : 9) - (PRIO[b.t] != null ? PRIO[b.t] : 9)) || (a.i || 0) - (b.i || 0)'), 'el comparador probado es el del código');
});

test('convFor: el fxRate guardado manda aun cuando la moneda del movimiento es la del portafolio', () => {
  const s = src('campo/datos.js'), i = s.indexOf('function convFor(');
  const cuerpo = s.slice(i, s.indexOf('function idealCash', i));
  assert.ok(cuerpo.indexOf('if (fin(t.fxRate) && t.fxRate > 0) return t.fxRate;') < cuerpo.indexOf('if (c === pc) return 1;'));
});

test('FIBRA en la venta: tasa 0 % como la deuda', () => {
  assert.match(src('campo/datos.js'), /\/Deuda\|FIBRA\/i\.test\(cls\) \? 0 : 0\.10/);
});

test('dividendo en el libro: guarda lpx (precio por acción en la moneda local) para la proyección', () => {
  assert.match(src('campo/datos.js'), /add\(\{ t: 'div',[^\n]*lpx: px,/);
});

test('telemetría: la cuenta demo no envía eventos', () => {
  assert.match(src('campo/datos.js'), /if \(!u \|\| isDemoUser\(u\)\) return;/);
});

test('telemetría: route_view también en navegación por history.pushState (campo:section)', () => {
  assert.match(src('campo/shell.js'), /window\.addEventListener\('campo:section', trackRoute\)/);
});

test('telemetría: report_generated se emite al CREAR el informe (no al abrirlo) y el periodo se serializa por su id', () => {
  const s = src('campo/informes.js'), crear = s.slice(s.indexOf('function createReport('), s.indexOf('function navigate('));
  assert.ok(crear.includes("bpTrack('report_generated'"), 'en createReport');
  assert.ok(crear.includes("String((it.per && it.per.id) || it.per || '').slice(0, 12)"), 'per.id, no "[object Object]"');
  const visor = s.slice(s.indexOf('function renderViewer('), s.indexOf('function focusH1('));
  assert.ok(!visor.includes('report_generated'), 'el visor ya no cuenta aperturas como informes nuevos');
});

/* ───────── vistas ───────── */

test('Importar CSV: demo primero; importar a un portafolio existente no topa con el límite de portafolios', () => {
  const s = src('campo/tracker-list.js'), f = s.slice(s.indexOf('function openImport()'), s.indexOf("var sh = openSheet('Importar CSV'"));
  const ro = f.indexOf('T.readonly'), real = f.indexOf('openImportReal()'), lim = f.indexOf('atLimit()');
  assert.ok(ro >= 0 && real > ro && lim > real, 'orden: readonly → importación real → límite (solo para el alta demostrativa)');
});

test('Resumen: posiciones en la base suman r.mv (con base EUR/GBP r.local de un activo en pesos no está en la base)', () => {
  const s = src('campo/pf-resumen.js');
  assert.ok(s.includes('else mxnLoc += r.mv;') && !s.includes('else mxnLoc += r.local;'));
});

test('Resumen: aviso de splits posteriores a la primera compra vía /api/splits (no ajusta nada solo)', () => {
  const s = src('campo/pf-resumen.js');
  assert.ok(s.includes("window.CAMPO_REAL.api('/splits/' + encodeURIComponent(tk))"));
  assert.ok(s.includes('s.date > first[tk]'), 'solo los splits después de la primera compra');
  assert.ok(/splitNotice\(L, function \(html\)/.test(s), 'se monta en la vista');
});

test('informes: el efectivo en moneda de fuera cuenta como exposición aunque no haya posiciones guardadas (sin «if (hasHeld)»)', () => {
  const s = src('campo/report-model.js');
  assert.ok(!s.includes('if (hasHeld) parts.forEach('));
  assert.match(s, /if \(Math\.abs\(fx\.effect\) > 0\.002 \* Math\.abs\(K\.vEnd\)\) h\.push/);
  const d = src('campo/report-doc.js');
  assert.ok(!d.includes('R.composition.end.usdShare > 0.05') && !d.includes('cE.usdShare > 0.1 && Math.abs(R.fx.effect) > 0.5'), 'el comentario FX ya no depende del peso al cierre');
  assert.equal((d.match(/0\.002 \* Math\.abs\(/g) || []).length, 2);
});

test('Metas y Monte Carlo: montos de ejemplo y umbrales escalados a la moneda base (mxs)', () => {
  const mc = src('campo/pf-mc.js');
  assert.ok(mc.includes(`step="' + mxs(10000) + '"`) && mc.includes(`placeholder="Ej. ' + mxs(2000000)`) && !mc.includes('placeholder="Ej. 2,000,000"'));
  const mt = src('campo/pf-metas.js');
  assert.match(mt, /Math\.max\(need, g\.monthly, mxs\(1000\)\) \* 1\.5, stp = mx <= mxs\(20000\) \? mxs\(100\) : mx <= mxs\(100000\) \? mxs\(500\) : mxs\(1000\)/);
  assert.ok(mt.includes('fM(mxs(1000000))'));
});

test('w1: al cambiar los portafolios se vacía la caché de series antes de rearmar el universo', () => {
  assert.match(src('campo/w1.js'), /seriesCache = \{\};[^\n]*UNIVERSE = buildUniverse\(\);/);
});

/* ───────── panel de administración ───────── */

test('admin: Conciliación y «Simular» solo para billing.write', () => {
  const s = src('admin/admin-billing.js');
  assert.ok(s.includes("concat(A.can('billing.write') ? [['sync', 'Conciliación']] : [])"));
  assert.ok(s.includes("A.can('billing.write') ? h('button', { class: 'btn btn-secondary', type: 'button', text: 'Simular'"));
});

test('admin: el token 2FA solo se envía si bp-2fa-owner es el usuario actual, y cerrar sesión usa clearSession', () => {
  const s = src('admin/admin-core.js');
  const t = s.slice(s.indexOf('function tok2fa()'), s.indexOf('function ApiError'));
  assert.ok(t.includes("localStorage.getItem('bp-2fa-owner')") && t.includes('owner !== u.uid'));
  const o = s.slice(s.indexOf('function signOut()'), s.indexOf('function guard('));
  assert.ok(o.includes('Auth().clearSession'));
});

test('admin: tok2fa por comportamiento (dueño distinto → null; mismo dueño → token)', () => {
  const s = src('admin/admin-core.js'), f = s.slice(s.indexOf('function tok2fa()'), s.indexOf('function ApiError'));
  const run = (uid, owner) => {
    const store = { 'bp-2fa-token': 'TOK', 'bp-2fa-owner': owner };
    const ls = { getItem: k => (k in store ? store[k] : null) };
    return vm.runInNewContext(f + '; tok2fa()', { localStorage: ls, sessionStorage: { getItem: () => null }, Auth: () => ({ firebaseAuth: { currentUser: uid ? { uid } : null } }) });
  };
  assert.equal(run('a', 'a'), 'TOK');
  assert.equal(run('a', 'b'), null);
  assert.equal(run(null, 'a'), null);
});
