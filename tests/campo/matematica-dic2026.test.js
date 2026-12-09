/* Correcciones matemáticas de dic-2026 en campo/*.js: vista relativa de Black-Litterman contra el tipo de cambio, TIR real del
   Monte Carlo con "valor de hoy" apagado, arrastre de pérdidas de bolsa (art. 129 LISR) y dividendos por moneda local, y el formato
   de los informes en la moneda del informe.
   Correr: node --test tests/campo/matematica-dic2026.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const { cargar } = require('./pf-harness.js');

const anual = (P, i, sigma) => Math.exp(P.muShow[i] * 12 + sigma * sigma / 2) - 1;
function cargarArchivo(nombre, win, extra) {
  const ctx = vm.createContext(Object.assign({ window: win, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, removeEventListener() { } }, console, Math, Intl, Date, Promise, CustomEvent: function () { } }, extra || {}));
  const file = path.join(__dirname, '../../campo', nombre);
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win;
}

test('vista relativa con el tipo de cambio COMO OBJETIVO en base USD: "el dólar le gana a VOO" baja a VOO, no lo sube', () => {
  const { M, inp } = cargar({ base: 'USD', assets: [{ ticker: 'VOO', ck: 'eq-us', ccy: 'USD', sigma: 0.17, rho: 0, w: 0.5 }, { ticker: 'WALMEX.MX', ck: 'eq-mx', ccy: 'MXN', sigma: 0.22, rho: 0, w: 0.5 }] });
  const o = { dist: 'normal', years: 5, n: 2000, drift: 'prior', paramUnc: false, mode: 'accumulate' };
  const antes = M.mcBundle(inp, o);
  const con = M.mcBundle(inp, Object.assign({ views: [{ target: 'factor:USDMXN', kind: 'relative', benchmark: 'asset:VOO', delta: 0.05, confidence: 0.8 }] }, o));
  const s = inp.assets.map(a => a.sigma);
  /* base USD: que el dólar suba resta a lo que está en pesos y le gana a VOO → VOO baja (antes subía) y lo de pesos también */
  assert.ok(anual(con, 0, s[0]) < anual(antes, 0, s[0]) - 1e-4, 'VOO baja: ' + anual(antes, 0, s[0]) + ' → ' + anual(con, 0, s[0]));
  assert.ok(anual(con, 1, s[1]) < anual(antes, 1, s[1]) - 1e-4, 'lo que está en pesos baja: ' + anual(antes, 1, s[1]) + ' → ' + anual(con, 1, s[1]));
});

test('TIR real del Monte Carlo: con "valor de hoy" apagado también se descuenta la inflación', () => {
  const { M, inp } = cargar({ assets: [{ ticker: 'AAA', ck: 'eq-us', ccy: 'MXN', sigma: 0.2, rho: 0, w: 1 }] });
  const o = { dist: 'normal', years: 5, n: 1500, drift: 'prior', paramUnc: false, mode: 'accumulate', monthly: 1000, infl: 0.04 };
  const apagado = M.mc(inp, Object.assign({ real: false }, o)).stats.cagr.p50, prendido = M.mc(inp, Object.assign({ real: true }, o)).stats.cagr.p50;
  assert.ok(apagado.nominal > 0.05, 'nominal ' + apagado.nominal);
  assert.ok(Math.abs((1 + apagado.nominal) / 1.04 - 1 - apagado.real) < 1e-9, 'real = (1+nominal)/(1+inflación) − 1: ' + apagado.real);
  assert.ok(apagado.real < apagado.nominal - 0.03, 'antes real == nominal: ' + apagado.real + ' vs ' + apagado.nominal);
  assert.ok(Math.abs(apagado.real - prendido.real) < 1e-6 && Math.abs(apagado.nominal - prendido.nominal) < 1e-6, 'la vista no cambia la TIR');
});

/* ───────── Fiscal: arrastre de pérdidas y dividendos por moneda local ───────── */
function fiscal(eventos, recibidos, clsOf) {
  const T = { dates: ['2024-01-02', '2025-12-31', '2026-12-05'], base: 'MXN' };
  const R = { calc: { clsOf: clsOf || (tk => /WALMEX/.test(tk) ? 'Acciones México' : /SAP/.test(tk) ? 'Acciones Europa' : 'Acciones EE. UU.') } };
  const M = { ledger: () => ({ events: eventos, rows: [] }), dividends: () => ({ received: recibidos || [] }) };
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoModel: M, CampoTracker: T, CampoPfResumen: R,
    CAMPO_REAL: { api: () => Promise.resolve({ freq: 'M', label: 'INPC', points: [['2025-11-15', 99], ['2025-12-15', 100], ['2026-11-15', 107], ['2026-12-15', 104]] }) } };
  cargarArchivo('pf-fiscal.js', win);
  return win.CampoPfFiscal.calc;
}
const ev = (t, tk, date, qty, mxn) => ({ t, tk, date, qty, mxn, seq: 0 });
const PERDIDA_2025_GANANCIA_2026 = [ev('buy', 'AAA', '2024-03-01', 100, 100000), ev('sell', 'AAA', '2025-06-01', 100, 50000),
  ev('buy', 'AAA', '2026-01-10', 100, 100000), ev('sell', 'AAA', '2026-09-01', 100, 160000)];

test('fiscal: la pérdida de bolsa de 2025 se resta de la ganancia de 2026 (antes ISR $6,000 sobre los $60,000 completos)', () => {
  const c = fiscal(PERDIDA_2025_GANANCIA_2026);
  const sin = c.compute('pf', '2026');                  /* sin INPC cargado: factor 1 → (60,000 − 50,000) × 10 % */
  assert.equal(Math.round(sin.tot.net), 60000);
  assert.equal(Math.round(sin.tot.carry), 50000);
  assert.equal(Math.round(sin.tot.tax), 1000);
  assert.equal(Math.round(c.compute('pf', '2025').tot.tax), 0);   /* la pérdida del año no paga impuesto */
});

test('fiscal: la pérdida se actualiza con el INPC (≈ $800 de ISR, no $6,000)', async () => {
  const c = fiscal(PERDIDA_2025_GANANCIA_2026);
  await c.loadInpc();
  const f = c.compute('pf', '2026');
  assert.ok(Math.abs(f.tot.carry - 52000) < 1, 'carry ' + f.tot.carry);          /* 50,000 × 104/100 */
  assert.ok(Math.abs(f.tot.tax - 800) < 0.5, 'ISR ' + f.tot.tax);
  assert.ok(Math.abs(f.tot.carryLeft) < 1e-6);
});

test('fiscal: una pérdida de hace más de 10 años ya no se arrastra', () => {
  const c = fiscal([ev('buy', 'AAA', '2012-03-01', 100, 100000), ev('sell', 'AAA', '2013-06-01', 100, 50000),
    ev('buy', 'AAA', '2026-01-10', 100, 100000), ev('sell', 'AAA', '2026-09-01', 100, 160000)]);
  const f = c.compute('pf', '2026');
  assert.equal(Math.round(f.tot.carry), 0);
  assert.equal(Math.round(f.tot.tax), 6000);
});

test('fiscal: un dividendo alemán que llega en pesos NO es "Dividendos México" (cuenta la moneda local, no la de pago)', () => {
  const c = fiscal([], [
    { date: '2026-05-10', ticker: 'SAP.DE', ccy: 'MXN', lc: 'EUR', gross: 1000, withholding: 0 },
    { date: '2026-05-11', ticker: 'WALMEX.MX', ccy: 'MXN', lc: 'MXN', gross: 500, withholding: 0 }]);
  const d = c.compute('pf', '2026').divs;
  assert.equal(d.mx, 500);
  assert.equal(d.ext, 1000);
});

/* ───────── Informes: formato en la moneda del informe ───────── */
test('informes: un informe en dólares se imprime en dólares aunque la base viva de la app sea pesos', () => {
  const T = { dates: new Array(252).fill('2026-01-01'), base: 'MXN', fx: { series: new Float64Array(252) } };
  const D = { fmt: { sym: c => ({ MXN: '$', USD: 'US$' }[c || T.base || 'MXN']) }, markets: [] };
  const win = { PORTIFY_DEMO: D, CampoTracker: T, CampoPfResumen: { calc: {} }, CampoModel: {}, CampoPfDesempeno: {} };
  cargarArchivo('report-model.js', win);
  const R = win.CampoReport;
  assert.equal(R.fmt.money(50000), '$50,000');                          /* base viva: pesos */
  assert.equal(R.fmtFor('USD').money(50000), 'US$50,000');             /* informe en dólares */
  assert.equal(R.fmtFor('USD').smoney(-1200), '−US$1,200');
});

/* ───────── Análisis: backtest con deuda y costo del efectivo ───────── */
function analisis(extra) {
  const meses = []; for (let y = 2021; y <= 2024; y++) for (let m = 1; m <= 12; m++) meses.push(y + '-' + String(m).padStart(2, '0'));
  const serie = f => meses.map((k, i) => [k, f(i)]);
  const H = { '^GSPC': { points: serie(i => 100 * Math.pow(1.01, i)) }, 'MXN=X': { points: serie(() => 18) }, CETES28: { points: serie(() => 8) },
    VOO: { ccy: 'USD', points: serie(i => 100 * Math.pow(1.01, i)) }, 'CETES 28': { points: [] } };
  const dates = ['2026-01-01', '2026-01-02', '2026-01-03'];
  const T = Object.assign({ base: 'MXN', dates, rates: c => ({ rf: c === 'MXN' ? 0.07 : 0.04, rfAt: () => (c === 'MXN' ? 0.07 : 0.04), rfName: c === 'MXN' ? 'Cetes 28' : 'T-Bill' }) }, extra || {});
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoTracker: T, CampoPfResumen: { calc: {} }, CAMPO_REAL: { historyMonthly: syms => Promise.resolve(H) } };
  cargarArchivo('analisis.js', win);
  return win.CampoAnalisis;
}

test('backtest de la mezcla: la deuda sin historia en Yahoo se compone con Cetes en vez de omitirse (60 % VOO / 40 % Cetes ≠ 100 % VOO)', async () => {
  const A = analisis();
  const L = { rows: [{ ticker: 'VOO', mv: 600, ccy: 'USD', lc: 'USD', cls: 'ETF' }, { ticker: 'CETES 28', mv: 400, ccy: 'MXN', lc: 'MXN', cls: 'Deuda' }] };
  const h = await A.mixHistory(L);
  const cetesMes = Math.pow(1.08, 1 / 12) - 1, esperado = 0.6 * 0.01 + 0.4 * cetesMes;
  assert.ok(h.ret.every(x => Math.abs(x - esperado) < 1e-9), 'ret ' + h.ret[0] + ' vs ' + esperado);   /* antes: 0.01 (todo VOO) */
  const cet = h.assets.find(a => a.ticker === 'CETES 28');
  assert.ok(cet.proxy && cet.first === null);
});

test('backtest de la mezcla: lo que no es deuda y no tiene historia sigue fuera, pero se informa', async () => {
  const A = analisis();
  const L = { rows: [{ ticker: 'VOO', mv: 600, ccy: 'USD', lc: 'USD', cls: 'ETF' }, { ticker: 'RARA', mv: 400, ccy: 'MXN', lc: 'MXN', cls: 'Acciones' }] };
  const h = await A.mixHistory(L);
  assert.ok(h.ret.every(x => Math.abs(x - 0.01) < 1e-9));
  const r = h.assets.find(a => a.ticker === 'RARA');
  assert.ok(!r.proxy && r.first === null);
});

test('costo del efectivo: la proyección usa la tasa de la moneda del portafolio, no la de la base de la vista', () => {
  const A = analisis();
  const cash = [0, 1000, 1000], L = { cashAt: cash, V: [5000, 5000, 5000], parts: [{ pfCcy: 'USD', cashAt: cash }] };
  const d = A.cashDrag(L, 0, 2);
  assert.equal(d.rfNow, 0.04);              /* T-Bill de un portafolio en dólares; antes 0.07 (Cetes) por ser la base MXN */
  assert.equal(d.yearNow, 1000 * 0.04);
});

/* ───────── Informes: presentación y atribución del tipo de cambio (auditoría 9-dic-2026) ───────── */
test('presentación: money/smoney no guardan F.money al cargar (F cambia con la moneda de cada informe)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../campo/report-deck.js'), 'utf8');
  assert.ok(!/money:\s*F\.money|smoney:\s*F\.smoney/.test(src), 'FM.money/smoney deben ser funciones que lean F en cada llamada');
  assert.ok(/_html:\s*function \(report\) \{ setCur\(report\)/.test(src), '_html fija la moneda del informe como render');
});

test('informes: el efecto cambiario sale de CAMPO_REAL.attribute (como Resumen), no de la fórmula día a día', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../campo/report-model.js'), 'utf8');
  assert.ok(/C\.attrOf \? C\.attrOf\(L, s, e\)/.test(src), 'fxEffects consulta attrOf');
  assert.ok(!/\bfxs\[/.test(src), 'la serie del tipo de cambio se lee con fxs(), no con una copia tomada al cargar');
  assert.ok(/y >= 0\.95 && r > -1/.test(src), 'annualOf con guarda r > −1');
});

test('metas: una cartera sin posiciones (solo efectivo) muestra el estado vacío en vez de simular $0', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../campo/pf-metas.js'), 'utf8');
  assert.ok(/if \(!inp \|\| !inp\.assets \|\| !inp\.assets\.length\)/.test(src), 'Metas valida inp.assets como Monte Carlo');
});

test('fiscal: la pérdida se actualiza de DICIEMBRE a DICIEMBRE (antes noviembre a noviembre)', async () => {
  const c = fiscal(PERDIDA_2025_GANANCIA_2026);
  await c.loadInpc();
  const f = c.compute('pf', '2026');
  assert.ok(Math.abs(f.tot.carry - 52000) < 1, 'dic 100 → dic 104 = 1.04; con noviembre (99 → 107) saldría 54,040: ' + f.tot.carry);
});

test('fiscal: una pérdida del año 10 ya vencida no se reporta «por amortizar» (< 10, no <= 10)', () => {
  const perdida = a => [ev('buy', 'AAA', a + '-01-05', 100, 100000), ev('sell', 'AAA', a + '-06-01', 100, 50000)];
  const vencida = fiscal(perdida('2016')).compute('pf', '2026');
  assert.equal(Math.round(vencida.tot.carryLeft), 0);              /* se pudo usar hasta 2026; para 2027 ya no existe */
  const viva = fiscal(perdida('2017')).compute('pf', '2026');
  assert.equal(Math.round(viva.tot.carryLeft), 50000);             /* todavía sirve en 2027 */
});

test('fiscal: una cripto vendida hace más de un año (fuera del catálogo) NO baja el ISR de las acciones', () => {
  const otros = tk => (/BTC/.test(tk) ? 'Otros' : 'Acciones EE. UU.');      /* el catálogo ya no conoce a BTC-USD */
  const btc = { ...ev('buy', 'BTC-USD', '2024-03-01', 1, 100000), cls: 'Cripto' };
  const btcVenta = { ...ev('sell', 'BTC-USD', '2025-02-01', 1, 40000), cls: 'Cripto' };      /* pérdida de 60,000 en cripto */
  const c = fiscal([btc, btcVenta, ev('buy', 'AAA', '2026-01-10', 100, 100000), ev('sell', 'AAA', '2026-09-01', 100, 160000)], [], otros);
  const f = c.compute('pf', '2026');
  assert.equal(Math.round(f.tot.carry), 0);                        /* antes: −60,000 de «bolsa» se restaban de la ganancia de AAA */
  assert.equal(Math.round(f.tot.tax), 6000);
});

test('dividendos: SAP en EUR retiene como «otros países» y una FIBRA vendida hace años conserva su 30 % (clase y moneda viajan en el movimiento)', () => {
  const fechas = []; for (let i = 0; i < 252; i++) fechas.push(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const T = { base: 'MXN', dates: fechas, fx: { usdmxn: 18, series: new Array(252).fill(18) }, rate: () => 1, rates: () => ({ rf: 0.07, infl: 0.04 }), get: () => ({ id: 'pf' }) };
  const clsOf = tk => (/WALMEX/.test(tk) ? 'Acción MX' : 'Otros');            /* SAP y la FIBRA vendida ya no están en el catálogo */
  const events = [
    { t: 'div', tk: 'SAP.DE', date: '2026-05-10', mxn: 1000, ccy: 'MXN', lc: 'EUR', cls: 'Acción EE. UU.', qty: 1, px: 1000, fx: 1 },
    { t: 'div', tk: 'FUNO11.MX', date: '2024-05-10', mxn: 1000, ccy: 'MXN', lc: 'MXN', cls: 'FIBRA', qty: 1, px: 1000, fx: 1 },
    { t: 'div', tk: 'WALMEX.MX', date: '2026-05-11', mxn: 1000, ccy: 'MXN', lc: 'MXN', cls: 'Acción MX', qty: 1, px: 1000, fx: 1 }];
  const win = { PORTIFY_DEMO: { fmt: {} }, CampoTracker: T, CampoPfResumen: { calc: { clsOf, buildLedger: () => ({ events, rows: [], value: 0 }) } }, CampoQuant: {}, addEventListener() { }, CAMPO_REAL: { demo: true } };
  try { cargarArchivo('pf-model.js', win); } catch (e) { assert.fail('no cargó pf-model.js: ' + e.message); }
  const r = win.CampoModel.dividends('pf').received, por = tk => r.find(x => x.ticker === tk);
  assert.equal(Math.round(por('SAP.DE').withholding), 200);      /* intl 20 %: antes 20 % «EE. UU.» abierta / 10 % «México» vendida */
  assert.equal(Math.round(por('FUNO11.MX').withholding), 300);   /* FIBRA 30 % aunque ya no esté en el catálogo */
  assert.equal(Math.round(por('WALMEX.MX').withholding), 100);
});

/* ───────── Auditoría dic-2026, commit 3: regresiones de los commits 1 y 2 ───────── */
const RAIZ = path.join(__dirname, '../..');
const fuente = rel => fs.readFileSync(path.join(RAIZ, rel), 'utf8');
/* saca una función del archivo REAL (texto entre su firma y la siguiente declaración del mismo nivel) para ejecutarla con dobles */
function extraer(rel, inicio, fin) {
  const s = fuente(rel), i = s.indexOf(inicio); assert.ok(i >= 0, 'no está ' + inicio + ' en ' + rel);
  const j = s.indexOf(fin, i + inicio.length); assert.ok(j > i, 'no está el cierre de ' + inicio);
  return s.slice(i, j);
}

function importarCSV(existentes, filas) {
  const cuerpo = extraer('campo/datos.js', 'importTx: async function (id, rows) {', '\n    getTx:').replace(/^importTx: /, '').replace(/,\s*$/, '');
  const aplicadas = [], P = { transactions: existentes };
  const ctx = vm.createContext({ ensure: async () => { }, commit: f => f([P]), pfById: a => a[0], localDate: d => String(d).slice(0, 10),
    up: s => String(s || '').toUpperCase(), r2: x => Math.round(x * 100) / 100, num: Number, qtyHeldOn: () => 10,
    txIntent: (id, u) => () => { aplicadas.push(u.t + ' ' + u.date + ' ' + (u.qty || u.amount || '')); return { ok: true }; } });
  const fn = vm.runInContext('(' + cuerpo + ')', ctx);
  return fn('pf', filas).then(r => ({ r: JSON.parse(JSON.stringify(r)), aplicadas }));
}

test('CSV: dos ejecuciones parciales idénticas del mismo día se importan las dos; reimportar el archivo no duplica', async () => {
  const filas = [{ t: 'buy', date: '2026-03-02', tk: 'AAA', qty: 10, px: 100, i: 0, line: 2 }, { t: 'buy', date: '2026-03-02', tk: 'AAA', qty: 10, px: 100, i: 1, line: 3 }];
  const nuevo = await importarCSV([], filas);
  assert.deepEqual(nuevo.r, { ok: true, imported: 2, skipped: 0 });            /* antes: imported 1, la 2.ª se tomaba por duplicado */
  const yaUna = await importarCSV([{ type: 'COMPRA', date: '2026-03-02T12:00:00Z', ticker: 'AAA', quantity: 10, price: 100 }], filas);
  assert.deepEqual(yaUna.r, { ok: true, imported: 1, skipped: 1 });            /* una ya estaba: entra solo la que falta */
  const ambas = await importarCSV([1, 2].map(() => ({ type: 'COMPRA', date: '2026-03-02T12:00:00Z', ticker: 'AAA', quantity: 10, price: 100 })), filas);
  assert.equal(ambas.r.error, 'Todos los movimientos de este archivo ya estaban en el portafolio.');
});

test('CSV de lo más nuevo a lo más viejo: el mismo día se aplica aportación → compra → venta → retiro', async () => {
  const filas = [
    { t: 'wd', date: '2026-04-01', amount: 50, i: 0 }, { t: 'sell', date: '2026-04-01', tk: 'AAA', qty: 5, px: 110, i: 1 },
    { t: 'buy', date: '2026-04-01', tk: 'AAA', qty: 5, px: 100, i: 2 }, { t: 'dep', date: '2026-04-01', amount: 1000, i: 3 },
    { t: 'buy', date: '2026-03-01', tk: 'AAA', qty: 1, px: 90, i: 4 }];
  const { r, aplicadas } = await importarCSV([], filas);
  assert.equal(r.imported, 5);
  assert.deepEqual(aplicadas, ['buy 2026-03-01 1', 'dep 2026-04-01 1000', 'buy 2026-04-01 5', 'sell 2026-04-01 5', 'wd 2026-04-01 50']);
});

function abrirImportar({ readonly, limite, real }) {
  const f = extraer('campo/tracker-list.js', 'function openImport() {', "var sh = openSheet('Importar CSV'");
  const hechos = [];
  const ctx = vm.createContext({ T: { readonly }, atLimit: () => limite, limitHTML: () => '', wirePlan: () => { },
    openSheet: t => { hechos.push('sheet:' + t); return {}; }, toast: m => hechos.push('toast'), openImportReal: () => hechos.push('real'),
    window: real ? { CAMPO_REAL: { write: { importTx: () => { } } }, CampoImport: {} } : {} });
  vm.runInContext(f + ' return; }\nopenImport();', ctx);
  return hechos;
}

test('Importar CSV con Explorer en su límite de 1 portafolio: abre la importación a un portafolio existente (no el aviso de límite)', () => {
  assert.deepEqual(abrirImportar({ readonly: false, limite: true, real: true }), ['real']);        /* antes: ['sheet:Límite de portafolios'] */
  assert.deepEqual(abrirImportar({ readonly: true, limite: true, real: true }), ['toast']);         /* la demo se avisa primero */
  assert.deepEqual(abrirImportar({ readonly: false, limite: true, real: false }), ['sheet:Límite de portafolios']);   /* el alta demostrativa sí topa */
});

test('Monte Carlo: una FIBRA no paga ISR por ganancia de capital (con impuestos = sin impuestos); una acción de la BMV sí', () => {
  const corre = (ck, tax) => {
    const { M, inp } = cargar({ assets: [{ ticker: 'X', ck, ccy: 'MXN', sigma: 0.2, rho: 0, w: 1 }] });
    inp.assets[0].basis = 3e5;                                                         /* ganancia latente grande */
    return M.mc(inp, { dist: 'normal', years: 8, n: 800, drift: 'prior', paramUnc: false, mode: 'retire', withdraw: 9000, tax, seed: 7 }).stats.mean;   /* patrimonio final medio */
  };
  const fConImp = corre('fibra', true), fSin = corre('fibra', false);
  assert.ok(Math.abs(fConImp - fSin) < 1e-12, 'FIBRA: ' + fConImp + ' vs ' + fSin);    /* antes la FIBRA pagaba el 10 % */
  const aConImp = corre('eq-mx', true), aSin = corre('eq-mx', false);
  assert.ok(aConImp < aSin * 0.999, 'acción BMV: con ISR ' + aConImp + ' < sin ISR ' + aSin);
});

test('estrés condicional: contagion con el S&P en −100 % no produce NaN ni infinitos', async () => {
  const { M, inp } = cargar();
  await M.quantLoad(inp);
  const c = M.contagion({ spx: -100, ndx: 0, ipc: 0, btc: 0, fx: 0 }, { spx: true });
  assert.ok(c && isFinite(c.d) && isFinite(c.pOut), JSON.stringify(c && { d: c.d, pOut: c.pOut }));
  Object.keys(c.values).forEach(k => assert.ok(isFinite(c.values[k]), k + ' = ' + c.values[k]));
});

test('telemetría: route_view se emite al navegar con history.pushState (evento campo:section), una vez por sección', () => {
  const bloque = extraer('campo/shell.js', 'var bt = function', '  doc.addEventListener(\'click\'');
  const oyentes = {}, enviados = [], loc = { hash: '#inicio' };
  const win = { addEventListener: (t, f) => { (oyentes[t] = oyentes[t] || []).push(f); }, bpTrack: (n, p) => enviados.push(n + ':' + (p.route || p.app)) };
  vm.runInContext(bloque, vm.createContext({ window: win, location: loc }));
  loc.hash = '#tracker/pf1/desempeno';                    /* pushState: cambia la URL sin hashchange */
  oyentes['campo:section'].forEach(f => f({ detail: { sec: 'tracker' } }));
  oyentes['campo:section'].forEach(f => f({ detail: { sec: 'tracker' } }));       /* misma sección: no se repite */
  loc.hash = '#mercados';
  oyentes['campo:section'].forEach(f => f({ detail: { sec: 'mercados' } }));
  assert.deepEqual(enviados, ['app_open:campo', 'route_view:inicio', 'route_view:tracker', 'route_view:mercados']);
});
