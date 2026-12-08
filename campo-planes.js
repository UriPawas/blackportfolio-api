/* Portify · Campo · planes (planes.html). Un solo IIFE. Mismos datos que la landing (campo-landing-data.js: precios y límites reales)
   y mismo cascarón: barra fija, escalera de planes, pie, tema. campo-motion.js y campo-shaders.js se montan solos sobre
   #ladder, #billing, .hero, #plans y #siteFoot. Aquí solo: ciclo de cobro, cuadro comparativo (encabezado vivo, un plan a la
   vez en pantallas angostas, marcas que se dibujan), preguntas y los comportamientos de página (barra, pie, tema). */
(function () {
  'use strict';
  var CL = window.CAMPO_LANDING; if (!CL) return;
  var plans = CL.plans;
  var root = document.documentElement, doc = document;
  var $ = function (s, r) { return (r || doc).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || doc).querySelectorAll(s)); };
  var rmq = matchMedia('(prefers-reduced-motion: reduce)');
  var reduce = function () { return rmq.matches; };
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }

  /* Stripe devuelve aquí con ?checkout=cancelled cuando cierras el pago: se dice que no hubo cobro (antes caías en la página sin explicación) */
  (function cancelNotice() {
    if (new URLSearchParams(location.search).get('checkout') !== 'cancelled') return;
    var m = $('#contenido'); if (!m) return;
    var p = doc.createElement('p'); p.className = 'pl-notice'; p.setAttribute('role', 'status');
    p.textContent = 'Cancelaste el pago y no se te cobró nada. Cuando quieras, elige un plan para continuar.';
    m.insertBefore(p, m.firstChild);
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* sin historial */ }
  })();

  /* ================= barra fija y menú de secciones (≤860 px) ================= */
  (function nav() {
    var bar = $('.nav'), btn = $('#navMenu'), links = $('#navLinks'); if (!bar) return;
    /* --vw: ancho útil sin la barra de desplazamiento (los fondos a sangre de los shaders lo usan) */
    function vw() { root.style.setProperty('--vw', root.clientWidth + 'px'); }
    vw(); if ('ResizeObserver' in window) new ResizeObserver(vw).observe(root); else addEventListener('resize', vw);
    var sent = doc.createElement('i'); sent.setAttribute('aria-hidden', 'true'); sent.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:1px;pointer-events:none';
    doc.body.prepend(sent);
    if ('IntersectionObserver' in window) new IntersectionObserver(function (es) { bar.classList.toggle('is-stuck', !es[es.length - 1].isIntersecting); }).observe(sent);
    else bar.classList.add('is-stuck');
    if (!btn || !links) return;
    var narrow = matchMedia('(max-width: 860px)');
    function setOpen(open, focusBtn) {
      bar.classList.toggle('is-open', open); btn.setAttribute('aria-expanded', String(open));
      btn.setAttribute('aria-label', open ? 'Cerrar menú de secciones' : 'Abrir menú de secciones');
      if (open) { var f = $('a', links); if (f) f.focus({ preventScroll: true }); } else if (focusBtn) btn.focus({ preventScroll: true });
    }
    btn.addEventListener('click', function () { setOpen(!bar.classList.contains('is-open')); });
    links.addEventListener('click', function (e) { if (e.target.closest('a') && narrow.matches) setOpen(false); });
    doc.addEventListener('keydown', function (e) { if (e.key === 'Escape' && bar.classList.contains('is-open')) { e.preventDefault(); setOpen(false, true); } });
    doc.addEventListener('pointerdown', function (e) { if (bar.classList.contains('is-open') && !bar.contains(e.target)) setOpen(false); });
    bar.addEventListener('focusout', function (e) { if (bar.classList.contains('is-open') && e.relatedTarget && !bar.contains(e.relatedTarget)) setOpen(false); });
    narrow.addEventListener('change', function () { if (!narrow.matches) setOpen(false); });
  })();

  /* ================= curvas e interpolación ================= */
  function bez(x1, y1, x2, y2) {
    return function (t) {
      if (t <= 0) return 0; if (t >= 1) return 1;
      var lo = 0, hi = 1, u = t;
      for (var i = 0; i < 24; i++) {
        var x = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
        if (Math.abs(x - t) < 1e-4) break;
        if (x < t) lo = u; else hi = u; u = (lo + hi) / 2;
      }
      return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
    };
  }
  var easeOut = bez(0.23, 1, 0.32, 1);
  function tween(dur, ease, fn, done) {
    var t0 = performance.now(), alive = true;
    (function step(now) {
      if (!alive) return;
      var p = Math.min(1, (now - t0) / dur); fn(ease(p), p);
      if (p >= 1) { alive = false; if (done) done(); return; }
      requestAnimationFrame(step);
    })(t0);
    return function () { alive = false; };
  }

  /* ================= segmentado con pastilla ================= */
  function seg(el, items, active, onChange) {
    var pill = el.querySelector('.seg-pill') || el.appendChild(Object.assign(doc.createElement('i'), { className: 'seg-pill' }));
    if (items) { $$('button', el).forEach(function (b) { b.remove(); }); items.forEach(function (it) { var b = doc.createElement('button'); b.type = 'button'; b.dataset.v = it.v; b.textContent = it.l; el.insertBefore(b, pill); }); }
    var btns = $$('button', el); el.style.setProperty('--n', btns.length);
    function set(v, silent) {
      btns.forEach(function (b, i) { var on = b.dataset.v === v; b.setAttribute('aria-pressed', on); if (on) el.style.setProperty('--i', i); });
      if (!silent && onChange) onChange(v);
    }
    btns.forEach(function (b) { b.addEventListener('click', function () { set(b.dataset.v); }); });
    set(active, true);
    return { set: set };
  }

  /* ================= tema (clave bp-theme: 'light' | 'dark'; sin clave = sistema) ================= */
  var lightMq = matchMedia('(prefers-color-scheme: light)');
  function storedTheme() { try { var t = localStorage.getItem('bp-theme'); return t === 'light' || t === 'dark' ? t : null; } catch (e) { return null; } }
  function sysTheme() { return lightMq.matches ? 'light' : 'dark'; }
  function applyTheme(t) { root.setAttribute('data-theme', t); }

  /* ================= escalera de planes (misma que la landing) ================= */
  var annual = false, planSel = 'Investor';
  var ladder = $('#ladder');
  function limLines(p) {
    var po = p.portfolios === 'Ilimitados' ? 'Portafolios ilimitados' : p.portfolios + (p.portfolios === '1' ? ' portafolio' : ' portafolios');
    var ps = p.positions === 'Ilimitadas' ? 'Posiciones ilimitadas' : p.positions + ' posiciones por portafolio';
    return '<span>' + po + '</span><span>' + ps + '</span><span>Datos de mercado: ' + p.data.toLowerCase() + '</span>';
  }
  plans.forEach(function (p) {
    var a = doc.createElement('article'); a.className = 'plan'; a.dataset.plan = p.name;
    var primary = p.name === 'Advisor Pro';
    a.innerHTML = '<div><span class="plan-tag">' + esc(p.tag) + '</span><h3>' + esc(p.name) + '</h3><div class="price"><b class="num" data-price>' + (p.usd ? 'USD ' + p.usd : 'Gratis') + '</b>' + (p.usd ? '<span>/ mes</span>' : '') + '</div><p class="p-sub" data-psub></p>' +
      '<div class="p-lim">' + limLines(p) + '</div></div>' +
      '<a class="btn ' + (primary ? 'btn-primary' : 'btn-secondary') + ' btn-block" href="' + esc(p.href) + '">' + esc(p.cta) + '</a>';
    a.addEventListener('pointermove', function (e) { var r = a.getBoundingClientRect(); a.style.setProperty('--lx', (e.clientX - r.left) + 'px'); a.style.setProperty('--ly', (e.clientY - r.top) + 'px'); });
    ladder.appendChild(a);
  });
  function countTo(el, to, fmt, instant) {
    var from = el._v == null ? to : el._v; el._v = to;
    if (el._stop) el._stop();
    /* con el odómetro de campo-motion.js este texto queda oculto (solo para lectores de pantalla): se escribe el valor final de una vez */
    var odo = el.parentNode && el.parentNode.classList && el.parentNode.classList.contains('mo-odo-on');
    if (instant || odo || reduce() || from === to) { el.textContent = fmt(to); return; }
    el._stop = tween(320, easeOut, function (e) { el.textContent = fmt(lerp(from, to, e)); }, function () { el.textContent = fmt(to); });
  }
  var thP = $$('#plTbl thead [data-plan]');

  /* El ciclo elegido viaja al registro (?cycle=yearly): registro.js lo manda a Stripe. Antes cobraba siempre mensual. */
  function cycleLinks() {
    Array.prototype.forEach.call(doc.querySelectorAll('#ladder a[href^="registro.html?plan="], #plTbl a[href^="registro.html?plan="]'), function (a) {
      var h = a.getAttribute('href').replace(/&cycle=[a-z]+$/, '');
      if (annual && h.indexOf('plan=Explorer') < 0) h += '&cycle=yearly';
      a.setAttribute('href', h);
    });
  }
  function paintPlans(instant) {
    plans.forEach(function (p) {
      var card = $('.plan[data-plan="' + p.name + '"]', ladder), pr = $('[data-price]', card), sub = $('[data-psub]', card);
      if (p.usd) countTo(pr, annual ? p.usdYear : p.usd, function (v) { return 'USD ' + Math.round(v); }, instant);
      sub.textContent = !p.usd ? p.mxn : annual ? p.mxnYear + ' al mes, cobrado una vez al año' : p.mxn + ' al mes';
    });
    /* encabezado del cuadro comparativo */
    thP.forEach(function (th) {
      var p = plans.filter(function (x) { return x.name === th.dataset.plan; })[0], el = $('[data-pp]', th); if (!p || !el) return;
      el.textContent = p.usd ? 'USD ' + (annual ? p.usdYear : p.usd) + ' / mes' : 'Gratis';
    });
    var note = $('#saveNote'); if (note) note.textContent = annual ? 'Anual: cobrado una vez al año.' : 'El ciclo anual cuesta ~20 % menos.';
    cycleLinks();
  }
  seg($('#billing'), null, 'm', function (v) { annual = v === 'a'; paintPlans(); });
  paintPlans(true);

  /* ================= cuadro comparativo ================= */
  (function matrix() {
    var panel = $('#cuadro'), tbl = $('#plTbl'); if (!panel || !tbl) return;
    /* un plan a la vez en pantallas angostas: el CSS oculta las otras columnas según data-sel (1-4) */
    function sel(name) { var i = plans.map(function (p) { return p.name; }).indexOf(name); tbl.setAttribute('data-sel', String(i + 1)); }
    sel(planSel);
    seg($('#planPick'), plans.map(function (p) { return { v: p.name, l: p.name }; }), planSel, function (v) { planSel = v; sel(v); });
    /* con tres columnas ocultas las filas de grupo no pueden seguir declarando cinco: la columna visible quedaba angosta */
    var narrowTbl = matchMedia('(max-width: 760px)');
    function spans() { $$('.pl-grp th', tbl).forEach(function (th) { th.colSpan = narrowTbl.matches ? 2 : 5; }); }
    spans(); narrowTbl.addEventListener('change', spans);

    /* marcas que se dibujan fila por fila al llegar al cuadro, una sola vez (el estado oculto solo existe si este script corre) */
    $$('tbody tr:not(.pl-grp)', tbl).forEach(function (tr, i) { tr.style.setProperty('--r', i); });
    panel.classList.add('pl-arm');
    if (reduce() || !('IntersectionObserver' in window)) { panel.classList.add('in'); return; }
    var io = new IntersectionObserver(function (es) {
      if (es.some(function (e) { return e.isIntersecting; })) { panel.classList.add('in'); io.disconnect(); }
    }, { rootMargin: '0px 0px -12% 0px' });
    io.observe(tbl);
  })();

  /* ================= entrada del titular, una sola vez ================= */
  (function heroIntro() {
    $$('.hero-copy > *').forEach(function (e, i) { e.style.setProperty('--k', i); });
    if (reduce()) return;
    doc.body.classList.add('intro');
    setTimeout(function () { doc.body.classList.remove('intro'); }, 1100);
  })();

  /* ================= pie ================= */
  (function footer() {
    var foot = $('#siteFoot'); if (!foot) return;
    foot.setAttribute('data-js', '');
    $$('.sf-brand, .sf-g', foot).forEach(function (el, i) { el.style.setProperty('--k', i); });
    function reveal() { foot.classList.add('in'); }
    if (reduce() || !('IntersectionObserver' in window)) reveal();
    else {
      /* umbral 0: con 0.12 un pie más alto que ~8 pantallas (o un salto directo al fondo en un visor bajo) nunca llegaba al 12 % y se quedaba sin revelar */
      var io = new IntersectionObserver(function (es) { if (es.some(function (e) { return e.isIntersecting; })) { reveal(); io.disconnect(); removeEventListener('scroll', atEnd); } }, { threshold: 0 });
      io.observe(foot);
      /* red de seguridad: si la página llegó al fondo, el pie se muestra pase lo que pase con el observador */
      var atEnd = function () { if (innerHeight + scrollY >= doc.documentElement.scrollHeight - 4) { reveal(); io.disconnect(); removeEventListener('scroll', atEnd); } };
      addEventListener('scroll', atEnd, { passive: true }); atEnd();
    }

    /* estado de la BMV (lun-vie 08:30-15:00 CDMX; horario regular, no considera días festivos) */
    var mkt = $('#sfMkt'), mktTxt = $('#sfMktTxt');
    var fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    var DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    var NAMES = ['el domingo', 'el lunes', 'el martes', 'el miércoles', 'el jueves', 'el viernes', 'el sábado'];
    var OPEN = 510, CLOSE = 900;
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    function dur(m) { var h = Math.floor(m / 60), r = m % 60; return (h ? h + ' h ' : '') + (r || !h ? r + ' min' : '').trim(); }
    function tick() {
      var p = {}; fmt.formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
      var d = DAYS[p.weekday], mins = (+p.hour) * 60 + (+p.minute), clk = pad(+p.hour) + ':' + pad(+p.minute) + ' CDMX';
      var wk = d >= 1 && d <= 5, open = wk && mins >= OPEN && mins < CLOSE, txt;
      if (open) txt = 'BMV abierta · cierra en ' + dur(CLOSE - mins) + ' · ' + clk;
      else {
        var when = 'hoy';
        if (!(wk && mins < OPEN)) { var n = 1; while (!(((d + n) % 7) >= 1 && ((d + n) % 7) <= 5)) n++; when = n === 1 ? 'mañana' : NAMES[(d + n) % 7]; }
        txt = 'BMV cerrada · abre ' + when + ' a las 8:30 · ' + clk;
      }
      mkt.dataset.open = open; mktTxt.textContent = txt;
    }
    tick(); setInterval(function () { if (!doc.hidden) tick(); }, 30000);
    doc.addEventListener('visibilitychange', function () { if (!doc.hidden) tick(); });

    /* tema: Claro / Oscuro / Sistema (Sistema = sin clave bp-theme) */
    var sg = $('#sfSeg'), btns = $$('button', sg), sys = !storedTheme();
    sg.style.setProperty('--n', btns.length);
    function paint() {
      var v = sys ? 'system' : root.getAttribute('data-theme');
      btns.forEach(function (b, i) { var on = b.dataset.v === v; b.setAttribute('aria-pressed', on); if (on) sg.style.setProperty('--i', i); });
    }
    btns.forEach(function (b) {
      b.addEventListener('click', function () {
        var v = b.dataset.v; sys = v === 'system';
        try { if (sys) localStorage.removeItem('bp-theme'); else localStorage.setItem('bp-theme', v); } catch (e) { }
        applyTheme(sys ? sysTheme() : v); paint();
      });
    });
    lightMq.addEventListener('change', function () { if (sys) { applyTheme(sysTheme()); paint(); } });
    paint();

    /* volver arriba con anillo de progreso */
    var up = $('#sfTop'), ring = $('#sfRing'), r2 = 0;
    function onScroll() {
      r2 = 0;
      var max = root.scrollHeight - innerHeight, y = scrollY, pr = max > 0 ? clamp(y / max, 0, 1) : 0;
      ring.style.strokeDashoffset = (100 - pr * 100).toFixed(2);
      var show = y > innerHeight; up.classList.toggle('on', show); up.tabIndex = show ? 0 : -1;
    }
    addEventListener('scroll', function () { if (!r2) r2 = requestAnimationFrame(onScroll); }, { passive: true });
    addEventListener('resize', function () { if (!r2) r2 = requestAnimationFrame(onScroll); }, { passive: true });
    up.addEventListener('click', function () {
      scrollTo({ top: 0, behavior: reduce() ? 'auto' : 'smooth' });
      var m = $('#contenido'); if (m) m.focus({ preventScroll: true });
    });
    onScroll();

    /* preguntas frecuentes (<details> nativos): aria-expanded explícito y sincronizado */
    $$('.pl-faq details').forEach(function (d) {
      var s = $('summary', d); if (!s) return;
      var sync = function () { s.setAttribute('aria-expanded', String(d.open)); };
      sync(); d.addEventListener('toggle', sync);
    });

    /* acordeones: abiertos a >= 600 px, cerrados por defecto en móvil */
    var gs = $$('.sf-g', foot), wide = matchMedia('(min-width: 600px)');
    function syncG() { gs.forEach(function (g) { g.open = wide.matches; }); }
    syncG(); wide.addEventListener('change', syncG);
    gs.forEach(function (g) { $('summary', g).addEventListener('click', function (e) { if (wide.matches) e.preventDefault(); }); });
    /* aria-expanded explícito en cada <summary> y sincronizado con el estado real (en >= 600 px quedan siempre abiertos): lo exponen
       los lectores de pantalla y las auditorías que no leen el estado implícito de <details> */
    function syncExp(g) { var s = $('summary', g); if (s) s.setAttribute('aria-expanded', String(g.open)); }
    gs.forEach(function (g) { syncExp(g); g.addEventListener('toggle', function () { syncExp(g); }); });
    wide.addEventListener('change', function () { gs.forEach(syncExp); });
    if (!(window.CSS && CSS.supports && CSS.supports('interpolate-size', 'allow-keywords')) && Element.prototype.animate) {
      gs.forEach(function (g) {
        var body = $('.sf-gb', g);
        g.addEventListener('toggle', function () {
          if (wide.matches || !g.open || reduce() || !body) return;
          body.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(0.23,1,0.32,1)' });
        });
      });
    }
  })();

  /* ================= logo del pie: el pictograma se inclina hacia el puntero (solo puntero fino y sin movimiento reducido) ================= */
  (function logoLean() {
    var fine = matchMedia('(hover: hover) and (pointer: fine)');
    if (!fine.matches || reduce()) return;
    $$('.brand-live').forEach(function (a) {
      var svg = $('.logo', a), big = $('.lg-big', a), dot = $('.lg-dot', a); if (!svg || !big || !dot) return;
      var target = { x: 0, y: 0 }, cur = { bx: 0, by: 0, dx: 0, dy: 0 }, r = 0;
      function frame() {
        r = 0;
        var tbx = target.x * 0.8, tby = target.y * 0.8, tdx = target.x * 1.6, tdy = target.y * 1.6;
        cur.bx += (tbx - cur.bx) * 0.18; cur.by += (tby - cur.by) * 0.18; cur.dx += (tdx - cur.dx) * 0.18; cur.dy += (tdy - cur.dy) * 0.18;
        big.style.translate = cur.bx.toFixed(3) + 'px ' + cur.by.toFixed(3) + 'px'; dot.style.translate = cur.dx.toFixed(3) + 'px ' + cur.dy.toFixed(3) + 'px';
        if (!(Math.abs(tbx - cur.bx) < 0.01 && Math.abs(tby - cur.by) < 0.01 && Math.abs(tdx - cur.dx) < 0.01 && Math.abs(tdy - cur.dy) < 0.01)) r = requestAnimationFrame(frame);
      }
      function kick() { if (!r) r = requestAnimationFrame(frame); }
      a.addEventListener('pointermove', function (e) {
        var b = svg.getBoundingClientRect(), half = b.width / 2 || 1;
        target.x = clamp((e.clientX - (b.left + half)) / half, -1, 1); target.y = clamp((e.clientY - (b.top + half)) / half, -1, 1); kick();
      });
      a.addEventListener('pointerleave', function () { target.x = 0; target.y = 0; kick(); });
    });
  })();

  /* ================= enlaces de acceso/registro: <a href> reales; con CampoGate se reproduce la transición y luego navega ================= */
  doc.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    var h = a.getAttribute('href');
    if (!/^(login|registro)\.html(?:[?#]|$)/.test(h)) return;
    var G = window.CampoGate;
    if (G && typeof G.go === 'function') {
      e.preventDefault();
      try { G.go(a, h); } catch (err) { location.href = h; }
    }
  });
})();
