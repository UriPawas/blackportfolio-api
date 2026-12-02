/* Clustering de la pestaña Correlación (campo/pf-correl.js → calc.tree / calc.groupsOf). Carga el archivo REAL con un window simulado.
   Correr: node --test tests/campo/pf-correl-grupos.test.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

const TOT = 252;
function rngMk(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function gauss(r) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
function cargar() {
  const win = { PORTIFY_DEMO: {}, CampoPfResumen: { calc: {} } };
  const ctx = vm.createContext({ window: win, console, Math, Float64Array, Array, Object, JSON, Intl, String, Date, Promise, isFinite, parseFloat });
  const file = path.join(__dirname, '../../campo/pf-correl.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return win.CampoPfCorrel.calc;
}
const C = cargar(), BASE = [0, 1, 2, 3, 4, 5];

/* 6 posiciones: {0,1,2} siguen a un factor, {3,4} a otro, 5 va sola. Pesos y volatilidades distintos para que capital ≠ riesgo */
function mundo(o) {
  o = o || {}; const r = rngMk(o.seed || 9), F1 = [], F2 = [];
  for (let t = 0; t < TOT; t++) { F1.push(gauss(r)); F2.push(gauss(r)); }
  const b = 1.6, spec = [[F1, b], [F1, b], [F1, b * 0.8], [F2, b], [F2, b], [null, 0]];
  const w = [0.30, 0.20, 0.10, 0.15, 0.15, 0.10], sig = [0.010, 0.012, 0.011, 0.014, 0.013, 0.009];
  const ret = spec.map(([F, bb], i) => { const a = new Float64Array(TOT); a[0] = NaN; for (let t = 1; t < TOT; t++) a[t] = sig[i] * ((F ? bb * F[t] : 0) + gauss(r)) / Math.sqrt(1 + bb * bb); return a; });
  const A = { n: 6, tk: ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'], w, ret, bench: { name: 'idx', r: ret[0] } };
  return { A, S: C.stats(A, 0) };
}

/* copia literal del orden anterior de "Agrupado" (antes de separar el árbol): el orden de hojas no debe cambiar */
function ordenAnterior(S, base) {
  function d(i, j) { const r = S.M[i][j].r; return 1 - (r == null ? 0 : r); }
  const cl = base.map(i => [i]);
  function avg(a, b) { let t = 0; a.forEach(x => b.forEach(y => { t += d(x, y); })); return t / (a.length * b.length); }
  while (cl.length > 1) {
    let bp = 0, bq = 1, bd = Infinity;
    for (let p = 0; p < cl.length; p++) for (let q = p + 1; q < cl.length; q++) { const v = avg(cl[p], cl[q]); if (v < bd - 1e-12) { bd = v; bp = p; bq = q; } }
    const a = cl[bp], b = cl[bq]; let best = null, bc = Infinity;
    [[a, b], [a.slice().reverse(), b], [a, b.slice().reverse()], [a.slice().reverse(), b.slice().reverse()]].forEach(c => { const cost = d(c[0][c[0].length - 1], c[1][0]); if (cost < bc - 1e-12) { bc = cost; best = c[0].concat(c[1]); } });
    cl.splice(bq, 1); cl[bp] = best;
  }
  return cl[0];
}
const contiguo = (T, ids) => { const pos = {}; T.order.forEach((a, q) => { pos[a] = q; }); const p = ids.map(a => pos[a]).sort((x, y) => x - y); return p[p.length - 1] - p[0] === p.length - 1; };

test('el orden de hojas es el de siempre en "Agrupado" (cluster() = árbol.order)', () => {
  for (const seed of [1, 2, 3, 4, 5]) { const { S } = mundo({ seed }); assert.deepEqual(Array.from(C.cluster(S, BASE)), ordenAnterior(S, BASE), 'semilla ' + seed); }
});

test('árbol: n−1 uniones con alturas que no decrecen, y cada altura es 1 − ρ̄ entre las dos ramas', () => {
  const { S } = mundo(), T = C.tree(S, BASE), mem = {}; for (let i = 0; i < 6; i++) mem[i] = [i];
  assert.equal(T.merges.length, 5); assert.deepEqual(Array.from(T.order).sort(), [0, 1, 2, 3, 4, 5]);
  T.merges.forEach((g, q) => {
    assert.equal(g.id, 6 + q); if (q) assert.ok(g.h >= T.merges[q - 1].h - 1e-12, 'alturas no decrecientes');
    let t = 0, c = 0; mem[g.a].forEach(x => mem[g.b].forEach(y => { t += S.M[x][y].r; c++; }));
    assert.ok(Math.abs(g.h - (1 - t / c)) < 1e-12, 'h = 1 − ρ̄ cruzada: ' + g.h + ' vs ' + (1 - t / c));
    mem[g.id] = mem[g.a].concat(mem[g.b]); assert.equal(g.size, mem[g.id].length);
  });
  for (const id of Object.keys(mem)) assert.ok(contiguo(T, mem[id]), 'la rama ' + id + ' es contigua en el orden (sin cruces)');
});

test('grupos al umbral 0.40: recupera los dos bloques y deja a C1 independiente; las cifras suman', () => {
  const { S } = mundo(), T = C.tree(S, BASE), G = C.groupsOf(S, T, 0.4);
  const sets = Array.from(G.groups.map(g => g.members.slice().sort().join())).sort();
  assert.deepEqual(sets, ['0,1,2', '3,4'], 'bloques: ' + sets.join(' | '));
  assert.deepEqual(Array.from(G.singles.members), [5]);
  let wt = 0, rk = 0; G.groups.concat([G.singles]).forEach(g => { wt += g.weight; rk += g.risk; });
  assert.ok(Math.abs(wt - 100) < 1e-9, 'capital ' + wt); assert.ok(Math.abs(rk - 100) < 1e-6, 'riesgo ' + rk);
  G.groups.forEach(g => assert.ok(Math.abs(g.weight - g.members.reduce((s, i) => s + 100 * S.w[i], 0)) < 1e-9));
  assert.ok(G.within > G.between + 0.3, 'dentro ' + G.within + ' entre ' + G.between);
  G.groups.forEach(g => assert.ok(g.rin > g.rout + 0.2, g.letter + ': ' + g.rin + ' vs ' + g.rout));
  assert.equal(G.groups[0].letter, 'A'); assert.ok(G.groups[0].risk >= G.groups[1].risk, 'A es el de más riesgo');
  assert.equal(G.letterOf[5], null); assert.equal(G.letterOf[0], G.letterOf[1]);
  assert.equal(G.nIn, 4, '3 pares del bloque A + 1 del B'); assert.equal(G.nOut, 11, '15 pares − 4');
  G.groups.forEach(g => assert.ok(contiguo(T, g.members), 'grupo ' + g.letter + ' contiguo'));
});

test('umbrales extremos: todo independiente (0.99) o todo en un grupo (−1), sin NaN', () => {
  const { S } = mundo(), T = C.tree(S, BASE);
  const alto = C.groupsOf(S, T, 0.99);
  assert.equal(alto.groups.length, 0); assert.equal(alto.singles.members.length, 6); assert.equal(alto.within, null); assert.ok(isFinite(alto.between));
  assert.ok(Math.abs(alto.singles.weight - 100) < 1e-9 && Math.abs(alto.singles.risk - 100) < 1e-6);
  const bajo = C.groupsOf(S, T, -1);
  assert.equal(bajo.groups.length, 1); assert.equal(bajo.singles, null); assert.equal(bajo.between, null); assert.equal(bajo.groups[0].rout, null);
  assert.equal(bajo.groups[0].members.length, 6); assert.ok(Math.abs(bajo.groups[0].risk - 100) < 1e-6 && isFinite(bajo.groups[0].rin));
});

test('una posición sin datos cuenta como ρ = 0 al agrupar (queda independiente) y no ensucia los promedios', () => {
  const { A } = mundo(); A.ret[5] = new Float64Array(TOT).fill(NaN);
  const S = C.stats(A, 0), G = C.groupsOf(S, C.tree(S, BASE), 0.4);
  assert.ok(G.singles.members.indexOf(5) >= 0, 'sin dato → independiente');
  assert.ok(isFinite(G.within) && isFinite(G.between), 'dentro ' + G.within + ' entre ' + G.between);
});
