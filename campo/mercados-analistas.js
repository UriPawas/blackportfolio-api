/* Campo · Mercados · recomendaciones de analistas.
   Escucha 'campo:mk-symbol' (mercados.js) y pinta en #mkAna, para el símbolo elegido (/api/analysts):
   - Precio objetivo de consenso (promedio, mediana, alto y bajo) contra el precio actual, con su rango.
   - Cuántos analistas recomiendan comprar, mantener o vender.
   Si el activo no tiene analistas que lo sigan (ETF, cripto, índices, divisas, acciones sin cobertura), la tarjeta no aparece. */
(function () {
  'use strict';
  var D = window.PORTIFY_DEMO, RL = window.CAMPO_REAL, doc = document;
  if (!D || !RL || !RL.api) return;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(id) { return doc.getElementById(id); }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function px(v) { return D.fmt.num(v, 2); }
  function noCov(sym) { return /^\^|=X$|=F$|-USD$|-USDT$/.test(sym); }
  var cur = '', cache = {};
  var AGO = { '-1m': '1 mes', '-2m': '2 meses', '-3m': '3 meses' };

  /* media ponderada 1 (compra fuerte) … 5 (venta fuerte), con los mismos conteos que se ven en la tarjeta */
  function verdict(r) {
    var m = (r.strongBuy + 2 * r.buy + 3 * r.hold + 4 * r.sell + 5 * r.strongSell) / r.total;
    return m < 1.5 ? 'Compra fuerte' : m < 2.5 ? 'Compra' : m < 3.5 ? 'Mantener' : m < 4.5 ? 'Venta' : 'Venta fuerte';
  }

  function targetHTML(j) {
    var t = j.target, p = num(j.price), ccy = j.currency ? ' <small class="u">' + esc(j.currency) + '</small>' : '';
    if (!t || !(t.mean > 0)) return '';
    var up = p > 0 ? t.mean / p - 1 : null;
    var h = '<div class="mka-col"><h3>Precio objetivo</h3><p class="mka-big num">' + esc(px(t.mean)) + ccy + '</p>';
    if (up != null) h += '<p class="mka-up num ' + (up >= 0 ? 'gain' : 'loss') + '">' + esc(D.fmt.pct(up * 100, 1)) + ' <span>frente al precio actual (' + esc(px(p)) + ')</span></p>';
    if (t.high > t.low && t.low > 0) {
      var lo = Math.min(t.low, p > 0 ? p : t.low), hi = Math.max(t.high, p > 0 ? p : t.high), at = function (v) { return ((v - lo) / (hi - lo) * 100).toFixed(1); };
      h += '<div class="mka-rb"><span class="num">' + esc(px(t.low)) + '</span><div class="mka-track" role="img" aria-label="Objetivos de los analistas de ' + esc(px(t.low)) + ' a ' + esc(px(t.high)) + (p > 0 ? '; precio actual ' + esc(px(p)) : '') + '; objetivo promedio ' + esc(px(t.mean)) + '">' +
        '<i class="mka-span" style="--a:' + at(t.low) + '%;--b:' + at(t.high) + '%"></i>' +
        (p > 0 ? '<i class="mka-mk mka-now" style="--p:' + at(p) + '%"></i>' : '') + '<i class="mka-mk mka-avg" style="--p:' + at(t.mean) + '%"></i></div><span class="num">' + esc(px(t.high)) + '</span></div>' +
        '<p class="mka-key"><span><i class="mka-now" aria-hidden="true"></i>Precio actual</span><span><i class="mka-avg" aria-hidden="true"></i>Objetivo promedio</span></p>';
    }
    var cells = [['Bajo', t.low], ['Mediana', t.median], ['Promedio', t.mean], ['Alto', t.high]].filter(function (c) { return c[1] > 0; });
    h += '<dl class="mka-nums">' + cells.map(function (c) { return '<div><dt>' + c[0] + '</dt><dd class="num">' + esc(px(c[1])) + '</dd></div>'; }).join('') + '</dl>';
    return h + '</div>';
  }

  function ratingsHTML(j) {
    var r = j.ratings; if (!r || !(r.total > 0)) return '';
    var buy = r.strongBuy + r.buy, sell = r.sell + r.strongSell, pc = function (n) { return Math.round(n / r.total * 100); };
    var seg = [['b', 'Compra', buy, r.strongBuy ? 'incluye ' + r.strongBuy + ' de compra fuerte' : ''], ['h', 'Mantener', r.hold, ''], ['s', 'Venta', sell, r.strongSell ? 'incluye ' + r.strongSell + ' de venta fuerte' : '']];
    var h = '<div class="mka-col"><h3>Recomendación</h3><p class="mka-big">' + esc(verdict(r)) + '</p>' +
      '<p class="mka-up"><span>' + buy + ' de ' + r.total + ' analistas (' + pc(buy) + ' %) recomiendan comprar</span></p>' +
      '<div class="mka-bar" role="img" aria-label="' + seg.map(function (s) { return s[2] + ' ' + s[1].toLowerCase(); }).join(', ') + '">' +
      seg.filter(function (s) { return s[2] > 0; }).map(function (s) { return '<i class="' + s[0] + '" style="--n:' + s[2] + '"></i>'; }).join('') + '</div>' +
      '<dl class="mka-cnt">' + seg.map(function (s) {
        return '<div class="' + s[0] + '"><dt><i aria-hidden="true"></i>' + s[1] + '</dt><dd class="num">' + s[2] + ' <small>' + pc(s[2]) + ' %</small></dd>' + (s[3] ? '<dd class="mka-sub">' + s[3] + '</dd>' : '') + '</div>';
      }).join('') + '</dl>';
    /* el periodo más viejo que traiga Yahoo (hasta hace 3 meses), para ver si el ánimo de los analistas mejora o empeora */
    var old = (j.trend || []).filter(function (x) { return AGO[x.period]; }).pop(), tot = old ? old.strongBuy + old.buy + old.hold + old.sell + old.strongSell : 0;
    if (tot > 0) {
      var before = Math.round((old.strongBuy + old.buy) / tot * 100), now = pc(buy);
      h += '<p class="mka-hist">' + (before === now ? 'Sin cambios desde hace ' + AGO[old.period] + ': ' + now + ' % recomienda comprar.' : 'Hace ' + AGO[old.period] + ' recomendaba comprar el ' + before + ' %; hoy, el ' + now + ' %.') + '</p>';
    }
    return h + '</div>';
  }

  function html(sym, j) {
    if (!j || !j.available) return '';
    var t = targetHTML(j), r = ratingsHTML(j); if (!t && !r) return '';
    var n = j.ratings && j.ratings.total || j.target && j.target.n;
    return '<div class="panel-head"><h2>Recomendaciones de analistas</h2><span class="muted">' + esc(sym) + (n ? ' · ' + n + ' analistas' : '') + '</span></div>' +
      '<div class="mka">' + t + r + '</div>' +
      '<p class="an-note">Opiniones de analistas externos, tomadas de Yahoo Finance. Son estimaciones y pueden fallar: no son una recomendación personalizada ni asesoría de inversión.</p>';
  }

  function onSymbol(sym) {
    cur = sym; var el = $('mkAna'); if (!el) return;
    el.hidden = true; if (noCov(sym)) return;
    var p = cache[sym] || (cache[sym] = RL.api('/analysts/' + encodeURIComponent(sym)));
    p.then(function (j) {
      if (!j || j.unavailable) delete cache[sym]; /* fallo del proveedor: que el siguiente intento vuelva a pedirlo */
      if (cur !== sym) return;
      var h = html(sym, j); el.innerHTML = h; el.hidden = !h;
    }, function () { delete cache[sym]; });
  }
  doc.addEventListener('campo:mk-symbol', function (e) { var s = e && e.detail && e.detail.sym; if (s) onSymbol(s); });
})();
