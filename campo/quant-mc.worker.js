/* Campo · Worker del Monte Carlo. Recibe { id, P, nUse } (el paquete que arma CampoModel.mcBundle) y responde { id, r } con el
   resumen de campo/quant-core.js — el mismo código que corre en la página, así que el resultado es idéntico al síncrono.
   Los arreglos del resumen se TRANSFIEREN (sin copia). Si algo falla responde { id, error } y la página lo corre ella. */
'use strict';
var V = (self.location && self.location.search.match(/[?&]v=([^&]*)/) || [])[1] || '';
importScripts('quant-core.js' + (V ? '?v=' + V : ''));
self.onmessage = function (e) {
  var d = e.data || {};
  try {
    var r = self.CampoQuant.run(d.P, d.nUse || 0), tr = [];
    function add(a) { if (a && a.buffer && tr.indexOf(a.buffer) < 0) tr.push(a.buffer); }
    Object.keys(r.pct).forEach(function (k) { add(r.pct[k]); });
    add(r.invested); add(r.terminal); add(r.above); add(r.stressShare); add(r.A); add(r.B); add(r.T);
    if (r.dens) add(r.dens.data); r.samples.forEach(add);
    self.postMessage({ id: d.id, r: r }, tr);
  } catch (err) { self.postMessage({ id: d.id, error: String(err && err.message || err) }); }
};
