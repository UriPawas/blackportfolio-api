/* Mercados · capa de dibujo (spec 25 §3) → window.CampoMktDraw
   Sin DOM: todo se pinta en el lienzo del motor (CampoMktChart) a través de chart.attach(plugin). Los puntos son {t, p}
   (tiempo y precio) y se convierten a píxeles en cada cuadro con api.timeToX / api.priceToY, así que sobreviven al
   desplazamiento, al zoom, al cambio de temporalidad y a la carga de más historia.
   Persistencia: localStorage['campo.mkt.draw.v1']. ES5, sin librerías. */
(function () {
  'use strict';

  var KEY = 'campo.mkt.draw.v1', MAX_D = 60, MAX_SYM = 30, MAX_UNDO = 20, SAVE_MS = 250;
  var TOL_MOUSE = 6, TOL_TOUCH = 14, SNAP_PX = 40, DRAG_PX = 6;
  var NEED = { trend: 2, ray: 2, hline: 1, rect: 2, channel: 3, fib: 2, fibext: 3, measure: 2 };
  var FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618];
  var EXT = [0, 0.382, 0.5, 0.618, 1, 1.272, 1.618, 2, 2.618];
  var MINUS = '−';

  var TOOLS = [
    { key: 'cursor', label: 'Cursor', pts: 0, keys: 'Esc' },
    { key: 'trend', label: 'Línea de tendencia', pts: 2, keys: 'Alt+T' },
    { key: 'ray', label: 'Rayo', pts: 2 },
    { key: 'hline', label: 'Línea horizontal', pts: 1, keys: 'Alt+H' },
    { key: 'rect', label: 'Rectángulo', pts: 2 },
    { key: 'channel', label: 'Canal paralelo', pts: 3 },
    { key: 'fib', label: 'Retroceso de Fibonacci', pts: 2, keys: 'Alt+F' },
    { key: 'fibext', label: 'Extensión de Fibonacci', pts: 3 },
    { key: 'measure', label: 'Medir', pts: 2 }
  ];

  /* ================= íconos (24×24, trazo del sprite #i-* de main.html) ================= */
  function svg(inner) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
  }
  function dot(x, y) { return '<circle cx="' + x + '" cy="' + y + '" r="1.8" fill="currentColor" stroke="none"/>'; }
  var ICONS = {
    cursor: svg('<path d="M5.5 3.5 19 10l-6.2 2L10.5 18.5z"/>'),
    trend: svg('<path d="M5 19 19 5"/>' + dot(5, 19) + dot(19, 5)),
    ray: svg('<path d="M5 18 21 4"/>' + dot(5, 18) + dot(12, 12)),
    hline: svg('<path d="M3 12h18"/>' + dot(12, 12)),
    rect: svg('<rect x="4" y="6" width="16" height="12" rx="1.5"/>' + dot(4, 6) + dot(20, 18)),
    channel: svg('<path d="M4 14 17 5M7 20l13-9"/>' + dot(4, 14) + dot(17, 5) + dot(7, 20)),
    fib: svg('<path d="M3 5h18M3 9.7h18M3 14.3h18M3 19h18"/>' + dot(6, 19) + dot(18, 5)),
    fibext: svg('<path d="M4 19 9 7l4 7M13 14h8M13 9h8M13 4.5h8"/>' + dot(4, 19) + dot(9, 7) + dot(13, 14)),
    measure: svg('<path d="M12 4v16M8 8l4-4 4 4M8 16l4 4 4-4"/>'),
    magnet: svg('<path d="M6 3v8a6 6 0 0 0 12 0V3M6 8h4M14 8h4"/>'),
    eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: svg('<path d="M3 3l18 18M10.6 5.1A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.5 6.6C3.8 8.5 2 12 2 12s3.6 7 10 7c1.8 0 3.4-.5 4.8-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
    trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1.5 1.5 0 0 0 1.5 1.4h7A1.5 1.5 0 0 0 17 19l1-12M9 7V4h6v3"/>'),
    clear: svg('<path d="M4.5 15.5 14 6l5 5-9.5 9.5H7z"/><path d="M11 9l5 5M9.5 20.5H20"/>')
  };

  /* ================= puros ================= */
  function num(v) { return v && typeof v === 'object' ? +v.p : +v; }
  function fin(v) { return typeof v === 'number' && isFinite(v); }

  /* Retroceso (TradingView): precio(l) = p2 + (p1 − p2)·l. Trazado de mín a máx: 0 queda en el máximo y 1 en el mínimo */
  function fibLevels(p1, p2, levels) {
    var a = num(p1), b = num(p2), L = levels || FIB, out = [], i;
    for (i = 0; i < L.length; i++) out.push({ l: L[i], p: b + (a - b) * L[i] });
    return out;
  }
  /* Extensión: precio(l) = pC + (pB − pA)·l */
  function extLevels(pA, pB, pC, levels) {
    var a = num(pA), b = num(pB), c = num(pC), L = levels || EXT, out = [], i;
    for (i = 0; i < L.length; i++) out.push({ l: L[i], p: c + (b - a) * L[i] });
    return out;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  /* 45 min · 6 h 30 min · 12 días · 3 meses · 1 año 2 meses (días de calendario desde 1 día; mes = 30 d, año = 365 d) */
  function fmtSpan(ms) {
    ms = Math.abs(+ms) || 0;
    var m = Math.round(ms / 60000), days, y, rem, mo, dd, out;
    if (m < 1440) {
      if (m < 1) return '< 1 min';
      var h = Math.floor(m / 60), mm = m % 60;
      if (!h) return mm + ' min';
      return h + ' h' + (mm ? ' ' + mm + ' min' : '');
    }
    days = Math.round(ms / 86400000);
    if (days < 30) return plural(days, 'día', 'días');
    y = Math.floor(days / 365); rem = days - y * 365;
    mo = Math.floor(rem / 30); dd = rem - mo * 30;
    if (mo >= 12) { y += 1; mo = 0; dd = 0; }
    if (y > 0) {
      out = plural(y, 'año', 'años');
      if (mo) out += ' ' + plural(mo, 'mes', 'meses');
      return out;
    }
    out = plural(mo, 'mes', 'meses');
    if (dd) out += ' ' + plural(dd, 'día', 'días');
    return out;
  }

  /* distancia de un punto a un segmento (px) */
  function distToSegment(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy, t = 0, cx, cy;
    if (l2 > 1e-12) { t = ((px - x1) * dx + (py - y1) * dy) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t; }
    cx = x1 + t * dx; cy = y1 + t * dy;
    return Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
  }
  function hitSegment(px, py, x1, y1, x2, y2, tol) { return distToSegment(px, py, x1, y1, x2, y2) <= tol; }

  /* imán: O/H/L/C más cercano (en px) de la vela más cercana a x, si está a ≤ maxPx → {t, p} | null */
  function snap(api, x, y, maxPx) {
    var hit = api.barAtX(x), b, bx, vs, i, best = null, bd = Infinity, dx, dy, d;
    if (!hit || !hit.bar) return null;
    b = hit.bar; bx = api.indexToX(hit.i); vs = [b.o, b.h, b.l, b.c];
    for (i = 0; i < 4; i++) {
      if (!fin(vs[i])) continue;
      dx = bx - x; dy = api.priceToY(vs[i]) - y; d = Math.sqrt(dx * dx + dy * dy);
      if (d < bd) { bd = d; best = vs[i]; }
    }
    return best != null && bd <= (maxPx == null ? SNAP_PX : maxPx) ? { t: b.t, p: best } : null;
  }

  /* ---- almacenamiento: lectura tolerante a cualquier basura ---- */
  function cleanList(arr) {
    var out = [], ids = {}, i, j, d, ok, k, id;
    if (!Array.isArray(arr)) return out;
    for (i = 0; i < arr.length; i++) {
      d = arr[i];
      if (!d || typeof d !== 'object' || !NEED.hasOwnProperty(d.k) || d.k === 'measure') continue;
      if (!Array.isArray(d.p) || d.p.length !== NEED[d.k]) continue;
      ok = true;
      for (j = 0; j < d.p.length; j++) { if (!d.p[j] || !fin(d.p[j].t) || !fin(d.p[j].p)) { ok = false; break; } }
      if (!ok) continue;
      id = typeof d.id === 'string' && d.id && !ids[d.id] ? d.id : 'd' + i + '_' + Math.round(Math.random() * 1e9).toString(36);
      ids[id] = 1;
      k = []; for (j = 0; j < d.p.length; j++) k.push({ t: d.p[j].t, p: d.p[j].p });
      out.push({ id: id, k: d.k, p: k });
    }
    return out.length > MAX_D ? out.slice(out.length - MAX_D) : out;
  }
  function pruneStore(s) {
    var keys = [], k, out = {};
    if (!s || typeof s !== 'object') return { v: 1, magnet: false, hidden: false, sym: {} };
    if (!s.sym || typeof s.sym !== 'object') s.sym = {};
    for (k in s.sym) {
      if (!Object.prototype.hasOwnProperty.call(s.sym, k) || k === '__proto__') continue;
      var e = s.sym[k];
      if (!e || !Array.isArray(e.d) || !e.d.length) continue;
      if (e.d.length > MAX_D) e.d = e.d.slice(e.d.length - MAX_D);
      keys.push(k);
    }
    keys.sort(function (a, b) { return (fin(s.sym[b].at) ? s.sym[b].at : 0) - (fin(s.sym[a].at) ? s.sym[a].at : 0); });
    if (keys.length > MAX_SYM) keys.length = MAX_SYM;
    keys.forEach(function (n) { out[n] = s.sym[n]; });
    s.sym = out;
    return s;
  }
  function parseStore(raw) {
    var s = { v: 1, magnet: false, hidden: false, sym: {} }, o = raw, m, k, e;
    if (typeof raw === 'string') { try { o = JSON.parse(raw); } catch (err) { return s; } }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return s;
    if (o.v != null && o.v !== 1) return s;
    s.magnet = o.magnet === true; s.hidden = o.hidden === true;
    m = o.sym;
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      for (k in m) {
        if (!Object.prototype.hasOwnProperty.call(m, k) || k === '__proto__') continue;
        e = m[k];
        if (!e || typeof e !== 'object') continue;
        s.sym[k] = { at: fin(e.at) ? e.at : 0, d: cleanList(e.d) };
      }
    }
    return pruneStore(s);
  }

  /* ================= geometría en px ================= */
  /* lay = { px:[{x,y}], segs:[[x1,y1,x2,y2]] (para impacto), … } */
  function layout(d, a) {
    var R = a.rect(), pts = d.p, px = [], i, o, A, B, C, dx, dy, k, xe, off, slope, lv, x1, x2, y, w;
    for (i = 0; i < pts.length; i++) px.push({ x: a.timeToX(pts[i].t), y: a.priceToY(pts[i].p) });
    o = { px: px, segs: [] };
    A = px[0]; B = px[1]; C = px[2];
    switch (d.k) {
      case 'trend':
        if (B) o.segs.push([A.x, A.y, B.x, B.y]);
        break;
      case 'ray':
        if (B) {
          dx = B.x - A.x; dy = B.y - A.y;
          if (Math.abs(dx) < 1e-6) o.segs.push([A.x, A.y, B.x, B.y]);
          else { xe = dx > 0 ? R.x1 + 2 : R.x0 - 2; k = (xe - A.x) / dx; o.segs.push([A.x, A.y, xe, A.y + dy * k]); }
        }
        break;
      case 'hline':
        o.segs.push([R.x0, A.y, R.x1, A.y]);
        break;
      case 'rect':
        if (B) {
          o.segs.push([A.x, A.y, B.x, A.y], [B.x, A.y, B.x, B.y], [B.x, B.y, A.x, B.y], [A.x, B.y, A.x, A.y]);
        }
        break;
      case 'channel':
        if (B) {
          o.segs.push([A.x, A.y, B.x, B.y]);
          if (C) {
            dx = B.x - A.x; dy = B.y - A.y; slope = Math.abs(dx) > 1e-6 ? dy / dx : 0;
            off = C.y - (A.y + slope * (C.x - A.x));
            o.off = off;
            o.segs.push([A.x, A.y + off, B.x, B.y + off], [A.x, A.y + off / 2, B.x, B.y + off / 2]);
          }
        }
        break;
      case 'fib':
        if (B) {
          x1 = Math.min(A.x, B.x); x2 = Math.max(A.x, B.x); if (x2 - x1 < 24) x2 = x1 + 24;
          lv = fibLevels(pts[0].p, pts[1].p);
          o.lv = lv.map(function (e) { return { l: e.l, price: e.p, y: a.priceToY(e.p), x1: x1, x2: x2 }; });
          o.lv.forEach(function (e) { o.segs.push([x1, e.y, x2, e.y]); });
          o.segs.push([A.x, A.y, B.x, B.y]);
        }
        break;
      case 'fibext':
        if (B) {
          o.segs.push([A.x, A.y, B.x, B.y]);
          if (C) {
            w = Math.max(60, Math.abs(B.x - A.x)); x1 = C.x; x2 = C.x + w;
            lv = extLevels(pts[0].p, pts[1].p, pts[2].p);
            o.lv = lv.map(function (e) { return { l: e.l, price: e.p, y: a.priceToY(e.p), x1: x1, x2: x2 }; });
            o.lv.forEach(function (e) { o.segs.push([x1, e.y, x2, e.y]); });
            o.segs.push([B.x, B.y, C.x, C.y]);
          }
        }
        break;
      case 'measure':
        if (B) o.segs.push([A.x, A.y, B.x, A.y], [B.x, A.y, B.x, B.y], [B.x, B.y, A.x, B.y], [A.x, B.y, A.x, A.y]);
        break;
    }
    return o;
  }
  function allFinite(lay) {
    var i, p;
    for (i = 0; i < lay.px.length; i++) { p = lay.px[i]; if (!fin(p.x) || !fin(p.y)) return false; }
    return true;
  }
  /* posición de las anclas (hline: su ancla vive dentro del trazo aunque su tiempo salga de la vista) */
  function anchorsOf(d, a, lay) {
    var R = a.rect(), out = [], i, p;
    for (i = 0; i < lay.px.length; i++) {
      p = lay.px[i];
      if (d.k === 'hline') p = { x: Math.min(R.x1 - 10, Math.max(R.x0 + 10, p.x)), y: p.y };
      out.push(p);
    }
    return out;
  }
  function hitBody(d, a, x, y, tol) {
    var lay = layout(d, a), i, s;
    if (!allFinite(lay)) return false;
    for (i = 0; i < lay.segs.length; i++) {
      s = lay.segs[i];
      if (hitSegment(x, y, s[0], s[1], s[2], s[3], tol)) return true;
    }
    return false;
  }
  function hitAnchor(d, a, x, y, tol) {
    var lay = layout(d, a), an, i, best = -1, bd = Infinity, dd;
    if (!allFinite(lay)) return -1;
    an = anchorsOf(d, a, lay);
    for (i = 0; i < an.length; i++) {
      dd = Math.sqrt((an[i].x - x) * (an[i].x - x) + (an[i].y - y) * (an[i].y - y));
      if (dd < bd) { bd = dd; best = i; }
    }
    return bd <= Math.max(tol, 9) ? best : -1;
  }

  /* ================= pintura ================= */
  function lineSeg(ctx, s) { ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); ctx.stroke(); }
  function rrect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  var PRIO = { '0.618': 0, '0.5': 1, '0.382': 2, '1': 3, '0': 4 };
  function prio(l) { var k = String(l); return PRIO.hasOwnProperty(k) ? PRIO[k] : 5 + l; }

  function drawLevels(ctx, a, lay, al, hov, R) {
    var lv = lay.lv, i, e, prev, lo, golden, acc = [], cand, j, ok, wgt, txt, tx;
    if (!lv) return;
    /* franjas */
    for (i = 1; i < lv.length; i++) {
      prev = lv[i - 1]; e = lv[i];
      golden = (prev.l === 0.5 && e.l === 0.618) || (prev.l === 0.618 && e.l === 0.5);
      ctx.fillStyle = a.rgba('--accent', (golden ? 0.12 : 0.04) * al);
      lo = Math.min(prev.y, e.y);
      ctx.fillRect(e.x1, lo, e.x2 - e.x1, Math.abs(e.y - prev.y));
    }
    /* líneas de nivel */
    ctx.setLineDash([]);
    for (i = 0; i < lv.length; i++) {
      e = lv[i];
      if (e.l === 0 || e.l === 1) { ctx.strokeStyle = a.rgba('--line-strong', al); ctx.lineWidth = hov ? 1.5 : 1; }
      else if (e.l === 0.618) { ctx.strokeStyle = a.rgba('--accent-ink', al); ctx.lineWidth = hov ? 2 : 1.5; }
      else { ctx.strokeStyle = a.rgba('--accent-ink', 0.75 * al); ctx.lineWidth = hov ? 1.5 : 1; }
      lineSeg(ctx, [e.x1, e.y, e.x2, e.y]);
    }
    /* rótulos: se omite el de menor importancia si choca (< 12 px) */
    cand = lv.slice().sort(function (p, q) { return prio(p.l) - prio(q.l); });
    ctx.textAlign = 'left';
    for (i = 0; i < cand.length; i++) {
      e = cand[i]; ok = e.y >= R.y0 && e.y <= R.y1;
      for (j = 0; ok && j < acc.length; j++) if (Math.abs(acc[j] - e.y) < 12) ok = false;
      tx = Math.max(e.x1, R.x0) + 4;
      if (!ok || tx > e.x2 - 8 || tx > R.x1) continue;
      acc.push(e.y);
      wgt = e.l === 0.618 ? 600 : 400;
      ctx.font = a.font(11, wgt);
      ctx.fillStyle = a.rgba(e.l === 0.618 ? '--accent-ink' : '--text-2', al);
      txt = String(e.l) + ' · ' + a.fmtPrice(e.price);
      /* pegado al borde superior el rótulo se recortaba: va debajo de su línea */
      if (e.y - 14 < R.y0) { ctx.textBaseline = 'top'; ctx.fillText(txt, tx, e.y + 2); }
      else { ctx.textBaseline = 'bottom'; ctx.fillText(txt, tx, e.y - 2); }
    }
  }

  var NF = null;
  function pctTxt(v) {
    if (!NF) { try { NF = new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); } catch (e) { NF = { format: function (n) { return n.toFixed(2); } }; } }
    return NF.format(Math.abs(v));
  }
  function drawMeasure(ctx, a, d, lay, al, R) {
    var A = lay.px[0], B = lay.px[1], p1 = d.p[0].p, p2 = d.p[1].p, dp = p2 - p1, up = dp >= 0, tok = up ? '--gain' : '--loss';
    var pct = p1 ? dp / Math.abs(p1) * 100 : 0, x0 = Math.min(A.x, B.x), x1 = Math.max(A.x, B.x), y0 = Math.min(A.y, B.y), y1 = Math.max(A.y, B.y);
    var nb, t1, t2, w, h = 44, bx, by, cx = (x0 + x1) / 2, ah = 6, s;
    ctx.fillStyle = a.rgba(tok, 0.12 * al); ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeStyle = a.rgba(tok, 0.5 * al); ctx.lineWidth = 1; ctx.setLineDash([]); ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    /* flecha vertical P1 → P2 */
    ctx.strokeStyle = a.rgba(tok, al); ctx.lineWidth = 1.5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (Math.abs(B.y - A.y) > 2) {
      s = B.y < A.y ? 1 : -1;
      ctx.beginPath(); ctx.moveTo(cx, A.y); ctx.lineTo(cx, B.y);
      ctx.moveTo(cx - ah, B.y + s * ah); ctx.lineTo(cx, B.y); ctx.lineTo(cx + ah, B.y + s * ah); ctx.stroke();
    }
    nb = Math.abs(Math.round(a.timeToIndex(d.p[1].t)) - Math.round(a.timeToIndex(d.p[0].t)));
    t1 = (up ? '▲ +' : '▼ ' + MINUS) + a.fmtPrice(Math.abs(dp)) + ' (' + (up ? '+' : MINUS) + pctTxt(pct) + ' %)';
    t2 = plural(nb, 'vela', 'velas') + ' · ' + fmtSpan(Math.abs(d.p[1].t - d.p[0].t));
    ctx.font = a.font(12, 600); w = ctx.measureText(t1).width;
    ctx.font = a.font(12, 400); w = Math.max(w, ctx.measureText(t2).width) + 20;
    bx = Math.min(R.x1 - w - 4, Math.max(R.x0 + 4, cx - w / 2));
    by = y1 + 10; if (by + h > R.y1 - 4) by = y0 - h - 10;
    if (by < R.y0 + 4) by = R.y0 + 4;
    rrect(ctx, bx, by, w, h, 8);
    ctx.fillStyle = a.rgba('--s1', 0.96); ctx.fill();
    ctx.strokeStyle = a.rgba('--line-strong', 1); ctx.lineWidth = 1; ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = a.font(12, 600); ctx.fillStyle = a.rgba(tok, 1); ctx.fillText(t1, bx + w / 2, by + 14);
    ctx.font = a.font(12, 400); ctx.fillStyle = a.rgba('--text-2', 1); ctx.fillText(t2, bx + w / 2, by + 31);
  }

  function drawOne(ctx, a, d, o) {
    var lay = layout(d, a), px = lay.px, n = px.length, al = o.al, lw = o.hov ? 2 : 1.5, R = a.rect(), x, y, w, h, i, B;
    if (!n || !allFinite(lay)) return;
    ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.setLineDash([]); ctx.lineWidth = lw;
    switch (d.k) {
      case 'trend': case 'ray': case 'hline':
        if (!lay.segs.length) return;
        ctx.strokeStyle = a.rgba('--accent-ink', al); lineSeg(ctx, lay.segs[0]);
        break;
      case 'rect':
        if (n < 2) return;
        x = Math.min(px[0].x, px[1].x); y = Math.min(px[0].y, px[1].y); w = Math.abs(px[1].x - px[0].x); h = Math.abs(px[1].y - px[0].y);
        ctx.fillStyle = a.rgba('--accent', 0.10 * al); ctx.fillRect(x, y, w, h);
        ctx.lineWidth = o.hov ? 2 : 1.25; ctx.strokeStyle = a.rgba('--accent-ink', al); ctx.strokeRect(x, y, w, h);
        break;
      case 'channel':
        if (n < 2) return;
        B = px[1];
        if (n >= 3 && lay.off != null) {
          ctx.beginPath(); ctx.moveTo(px[0].x, px[0].y); ctx.lineTo(B.x, B.y); ctx.lineTo(B.x, B.y + lay.off); ctx.lineTo(px[0].x, px[0].y + lay.off); ctx.closePath();
          ctx.fillStyle = a.rgba('--accent', 0.07 * al); ctx.fill();
          ctx.setLineDash([4, 4]); ctx.lineWidth = 1; ctx.strokeStyle = a.rgba('--accent-ink', 0.6 * al); lineSeg(ctx, lay.segs[2]); ctx.setLineDash([]);
        }
        ctx.lineWidth = lw; ctx.strokeStyle = a.rgba('--accent-ink', al); lineSeg(ctx, lay.segs[0]);
        if (n >= 3 && lay.off != null) lineSeg(ctx, lay.segs[1]);
        break;
      case 'fib': case 'fibext':
        if (n < 2) return;
        drawLevels(ctx, a, lay, al, o.hov, R);
        ctx.setLineDash([3, 4]); ctx.lineWidth = 1; ctx.strokeStyle = a.rgba('--accent-ink', 0.55 * al);
        ctx.beginPath(); ctx.moveTo(px[0].x, px[0].y); for (i = 1; i < n; i++) ctx.lineTo(px[i].x, px[i].y); ctx.stroke(); ctx.setLineDash([]);
        break;
      case 'measure':
        if (n < 2) return;
        drawMeasure(ctx, a, d, lay, al, R);
        break;
    }
  }

  function drawAnchor(ctx, a, x, y, touch) {
    ctx.setLineDash([]); ctx.beginPath(); ctx.arc(x, y, touch ? 6 : 4.5, 0, 6.2832);
    ctx.fillStyle = a.rgba('--s1', 1); ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = a.rgba('--accent-ink', 1); ctx.stroke();
  }

  /* ================= instancia ================= */
  function create(chart, opts) {
    opts = opts || {};
    var store = readStore(), sym = '', drawings = [], undoMap = {};
    var tool = 'cursor', magnet = store.magnet, hidden = store.hidden, enabled = true;
    var selId = null, hoverId = null, draft = null, meas = null, gest = null, hoverPt = null, xPillT = null, lastTouch = false;
    var saveT = 0, lastKey = '', lastLock = null, dead = false, seq = 0, detach = null;

    function readStore() {
      var raw = null;
      try { raw = window.localStorage.getItem(KEY); } catch (e) { }
      return parseStore(raw);
    }
    function getApi() { var a = null; try { a = chart && chart.coords ? chart.coords() : null; } catch (e) { } return a || null; }
    function usable(a) {
      if (dead || !enabled || !a) return false;
      try { if (a.isPct && a.isPct()) return false; } catch (e) { }
      return true;
    }
    function redraw() { var a = getApi(); if (a && a.redraw) a.redraw(); }
    function newId() { seq++; return 'd' + Date.now().toString(36) + seq + Math.round(Math.random() * 1e6).toString(36); }
    function find(id) { var i; for (i = 0; i < drawings.length; i++) if (drawings[i].id === id) return drawings[i]; return null; }
    function getSel() { return selId ? find(selId) : null; }
    function clone(o) { return JSON.parse(JSON.stringify(o)); }

    /* ---- estado hacia el controlador ---- */
    function state() { return { tool: tool, selected: !!getSel(), count: drawings.length, hidden: hidden, magnet: magnet, enabled: enabled }; }
    function sync() {
      var on = enabled && (tool !== 'cursor' || !!selId || !!draft), a;
      if (on !== lastLock) { a = getApi(); if (a && a.lockTouch) { a.lockTouch(on); lastLock = on; } }
    }
    function notify() {
      var s = state(), k = JSON.stringify(s);
      sync();
      if (k === lastKey) return;
      lastKey = k;
      if (opts.onState) { try { opts.onState(s); } catch (e) { } }
    }

    /* ---- persistencia ---- */
    function flush() {
      if (saveT) { clearTimeout(saveT); saveT = 0; }
      store.magnet = magnet; store.hidden = hidden;
      if (sym) { if (drawings.length) store.sym[sym] = { at: Date.now(), d: clone(drawings) }; else delete store.sym[sym]; }
      pruneStore(store);
      try { window.localStorage.setItem(KEY, JSON.stringify({ v: 1, magnet: store.magnet, hidden: store.hidden, sym: store.sym })); } catch (e) { }
    }
    function scheduleSave() { if (saveT) clearTimeout(saveT); saveT = setTimeout(flush, SAVE_MS); }

    /* ---- deshacer: instantáneas por símbolo ---- */
    function pushUndo() {
      var st = undoMap[sym] || (undoMap[sym] = []);
      st.push(JSON.stringify(drawings));
      if (st.length > MAX_UNDO) st.shift();
    }

    function cancelDraft() { draft = null; gest = null; xPillT = null; }
    function select(id) { selId = id; }

    /* ---- puntos ---- */
    function pointFor(p, a) {
      var s;
      if (magnet !== !!p.ctrl) { s = snap(a, p.x, p.y, SNAP_PX); if (s) return s; }
      return { t: Math.round(a.xToTime(p.x)), p: a.yToPrice(p.y) };
    }
    function pxDist(a, p1, p2) {
      var dx = a.timeToX(p1.t) - a.timeToX(p2.t), dy = a.priceToY(p1.p) - a.priceToY(p2.p);
      return Math.sqrt(dx * dx + dy * dy);
    }

    /* ---- colocar ---- */
    function startDraft(kind, p, a, quick) {
      var pt = pointFor(p, a);
      if (hidden) { hidden = false; scheduleSave(); }
      meas = null; selId = null;
      draft = { k: kind, need: NEED[kind], pts: [pt], cur: pt, quick: !!quick };
      gest = { type: 'place', sx: p.x, sy: p.y, first: true, moved: false };
      xPillT = pt.t;
      notify(); redraw();
      return true;
    }
    function continueDraft(p, a) {
      var pt = pointFor(p, a);
      draft.pts.push(pt); draft.cur = pt;
      gest = { type: 'place', sx: p.x, sy: p.y, first: false, moved: false };
      xPillT = pt.t;
      redraw();
      return true;
    }
    function finishDraft() {
      var kind = draft.k, pts = draft.pts.slice(0, draft.need), d;
      cancelDraft(); tool = 'cursor';
      if (kind === 'measure') { meas = { k: 'measure', p: pts }; selId = null; }
      else {
        pushUndo();
        d = { id: newId(), k: kind, p: pts };
        drawings.push(d);
        if (drawings.length > MAX_D) drawings.splice(0, drawings.length - MAX_D);
        selId = d.id; scheduleSave();
      }
      notify(); redraw();
    }
    function draftPts() {
      var pts = draft.pts.slice();
      if (pts.length < draft.need && draft.cur) pts.push(draft.cur);
      return pts;
    }

    /* ---- impacto ---- */
    function hitAny(a, x, y, tol) {
      var order = [], i, sel = getSel();
      if (sel) order.push(sel);
      for (i = drawings.length - 1; i >= 0; i--) if (drawings[i] !== sel) order.push(drawings[i]);
      for (i = 0; i < order.length; i++) if (hitBody(order[i], a, x, y, tol)) return order[i].id;
      return null;
    }

    /* ---- acciones públicas ---- */
    function setTool(k) {
      var i, ok = false;
      for (i = 0; i < TOOLS.length; i++) if (TOOLS[i].key === k) ok = true;
      if (!ok) return;
      cancelDraft(); meas = null; hoverPt = null;
      tool = k;
      if (k !== 'cursor') { selId = null; hoverId = null; }
      notify(); redraw();
    }
    function deleteSelected() {
      var d = getSel(), i;
      if (!d) return false;
      pushUndo();
      i = drawings.indexOf(d); drawings.splice(i, 1);
      selId = null; hoverId = null; scheduleSave(); notify(); redraw();
      return true;
    }
    function clearAll() {
      var n = drawings.length;
      if (!n) return 0;
      pushUndo(); drawings = []; selId = null; hoverId = null;
      scheduleSave(); notify(); redraw();
      return n;
    }
    function undo() {
      var st = undoMap[sym];
      if (!st || !st.length) return false;
      drawings = JSON.parse(st.pop());
      cancelDraft(); gest = null;
      if (selId && !find(selId)) selId = null;
      hoverId = null; scheduleSave(); notify(); redraw();
      return true;
    }
    function setSymbol(s) {
      s = String(s == null ? '' : s);
      if (s === sym) return;
      flush();
      sym = s; drawings = store.sym[s] ? clone(store.sym[s].d) : [];
      cancelDraft(); selId = null; hoverId = null; meas = null; hoverPt = null;
      if (drawings.length) scheduleSave();
      notify(); redraw();
    }
    function setMagnet(b) { magnet = !!b; scheduleSave(); notify(); }
    function setHidden(b) {
      hidden = !!b;
      if (hidden) { cancelDraft(); selId = null; hoverId = null; }
      scheduleSave(); notify(); redraw();
    }
    function setEnabled(b) {
      enabled = !!b;
      if (!enabled) { cancelDraft(); selId = null; hoverId = null; meas = null; hoverPt = null; lastLock = null; }
      notify(); redraw();
    }

    /* ================= complemento del motor ================= */
    var plugin = {
      draw: function (ctx, a) {
        var R, sel, seen = {}, i, d, pts, an, lay, hasDraft = !!draft;
        if (!usable(a)) return;
        if (!drawings.length && !draft && !meas && !hoverPt) return;
        R = a.rect();
        ctx.save();
        ctx.beginPath(); ctx.rect(R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0); ctx.clip();
        if (!hidden) for (i = 0; i < drawings.length; i++) drawOne(ctx, a, drawings[i], { al: 1, hov: drawings[i].id === hoverId });
        if (hasDraft) drawOne(ctx, a, { k: draft.k, p: draftPts() }, { al: 0.7 });
        else if (hoverPt && tool === 'hline') drawOne(ctx, a, { k: 'hline', p: [hoverPt] }, { al: 0.5 });
        if (meas) drawOne(ctx, a, meas, { al: 1 });
        ctx.restore();

        /* anclas (sin recorte, solo dentro del trazo) */
        function anchorDot(x, y) { if (fin(x) && fin(y) && x >= R.x0 && x <= R.x1 && y >= R.y0 && y <= R.y1) drawAnchor(ctx, a, x, y, lastTouch); }
        sel = hidden ? null : getSel();
        if (sel) { lay = layout(sel, a); an = anchorsOf(sel, a, lay); for (i = 0; i < an.length; i++) anchorDot(an[i].x, an[i].y); }
        if (hasDraft) {
          for (i = 0; i < draft.pts.length; i++) anchorDot(a.timeToX(draft.pts[i].t), a.priceToY(draft.pts[i].p));
          if (draft.pts.length < draft.need && draft.cur && !lastTouch) anchorDot(a.timeToX(draft.cur.t), a.priceToY(draft.cur.p));
        } else if (hoverPt && tool !== 'cursor' && !lastTouch) anchorDot(a.timeToX(hoverPt.t), a.priceToY(hoverPt.p));

        /* píldoras de eje, fuera del recorte */
        function pillY(v) {
          var y = a.priceToY(v), k = Math.round(v * 1e6);
          if (!fin(y) || y < R.y0 || y > R.y1 || seen[k]) return;
          seen[k] = 1; a.axisPill('y', v, '--accent-ink');
        }
        if (!hidden) for (i = 0; i < drawings.length; i++) if (drawings[i].k === 'hline') pillY(drawings[i].p[0].p);
        if (sel) for (i = 0; i < sel.p.length; i++) pillY(sel.p[i].p);
        if (hasDraft) { pts = draftPts(); for (i = 0; i < pts.length; i++) pillY(pts[i].p); }
        if (xPillT != null && (hasDraft || gest)) {
          d = a.timeToX(xPillT);
          if (fin(d) && d >= R.x0 && d <= R.x1) a.axisPill('x', xPillT, '--accent-ink');
        }
      },

      pointerDown: function (p, e) {
        var a = getApi(), tol, sel, id, ai;
        if (!usable(a) || (p.zone && p.zone !== 'plot') || p.button) return false;
        lastTouch = !!p.touch;
        if (draft) return continueDraft(p, a);
        if (tool !== 'cursor') return startDraft(tool, p, a, false);
        if (p.shift && !p.touch) return startDraft('measure', p, a, true);
        /* modo cursor */
        if (meas) { meas = null; redraw(); }
        if (hidden) return false;
        tol = p.touch ? TOL_TOUCH : TOL_MOUSE;
        sel = getSel();
        if (sel) {
          ai = hitAnchor(sel, a, p.x, p.y, tol);
          if (ai >= 0) {
            gest = { type: 'anchor', id: sel.id, idx: ai, snap0: JSON.stringify(drawings), moved: false };
            xPillT = sel.p[ai].t; redraw();
            return true;
          }
        }
        id = hitAny(a, p.x, p.y, tol);
        if (id) {
          select(id); sel = find(id);
          gest = { type: 'move', id: id, sx: p.x, sy: p.y, orig: clone(sel.p), snap0: JSON.stringify(drawings), moved: false };
          notify(); redraw();
          return true;
        }
        if (selId) { selId = null; notify(); redraw(); }
        return false;
      },

      pointerMove: function (p, e) {
        var a = getApi(), d, dx, dy, pt;
        if (!usable(a) || !gest) return;
        if (gest.type === 'place' && draft) {
          pt = pointFor(p, a); draft.cur = pt; xPillT = pt.t;
          if (!gest.first) draft.pts[draft.pts.length - 1] = pt;
          if (Math.abs(p.x - gest.sx) + Math.abs(p.y - gest.sy) > DRAG_PX) gest.moved = true;
          redraw();
        } else if (gest.type === 'move') {
          d = find(gest.id); if (!d) return;
          dx = p.x - gest.sx; dy = p.y - gest.sy;
          if (!gest.moved && Math.abs(dx) + Math.abs(dy) < 2) return;
          gest.moved = true;
          d.p = gest.orig.map(function (q) { return { t: Math.round(a.xToTime(a.timeToX(q.t) + dx)), p: a.yToPrice(a.priceToY(q.p) + dy) }; });
          redraw();
        } else if (gest.type === 'anchor') {
          d = find(gest.id); if (!d) return;
          pt = pointFor(p, a); d.p[gest.idx] = pt; gest.moved = true; xPillT = pt.t;
          redraw();
        }
      },

      pointerUp: function (p, e) {
        var a = getApi(), g = gest, pt, mv, last;
        if (!g) return;
        if (!usable(a)) { gest = null; return; }
        if (g.type === 'place' && draft) {
          pt = pointFor(p, a);
          mv = g.moved || Math.abs(p.x - g.sx) + Math.abs(p.y - g.sy) > DRAG_PX;
          gest = null;
          if (g.first) {
            if (draft.quick && !mv) { cancelDraft(); notify(); redraw(); return; }
            if (draft.need === 1) { draft.pts[0] = pt; finishDraft(); return; }
            if (mv) { draft.pts.push(pt); draft.cur = pt; if (draft.pts.length >= draft.need) finishDraft(); else { xPillT = pt.t; redraw(); } return; }
            redraw(); return;
          }
          last = draft.pts.length - 1; draft.pts[last] = pt;
          if (draft.pts.length >= draft.need) {
            if (draft.need === 2 && pxDist(a, draft.pts[0], pt) < 2) { draft.pts.pop(); redraw(); return; }
            finishDraft(); return;
          }
          redraw(); return;
        }
        gest = null; xPillT = null;
        if (g.type === 'move' || g.type === 'anchor') {
          if (g.moved && JSON.stringify(drawings) !== g.snap0) {
            (undoMap[sym] || (undoMap[sym] = [])).push(g.snap0);
            if (undoMap[sym].length > MAX_UNDO) undoMap[sym].shift();
            scheduleSave();
          }
          notify(); redraw();
        }
      },

      hover: function (p) {
        var a = getApi(), tol, sel, id, was = hoverId, pt;
        if (!usable(a) || (p && p.zone && p.zone !== 'plot')) {
          if (hoverId || hoverPt) { hoverId = null; hoverPt = null; redraw(); }
          return null;
        }
        lastTouch = !!p.touch;
        if (draft) { draft.cur = pointFor(p, a); xPillT = draft.cur.t; redraw(); return 'crosshair'; }
        if (tool !== 'cursor') { hoverPt = pointFor(p, a); redraw(); return 'crosshair'; }
        hoverPt = null;
        if (hidden) return null;
        tol = TOL_MOUSE; sel = getSel();
        if (sel && hitAnchor(sel, a, p.x, p.y, tol) >= 0) { hoverId = sel.id; if (was !== hoverId) redraw(); return 'grab'; }
        id = hitAny(a, p.x, p.y, tol);
        hoverId = id;
        if (was !== id) redraw();
        if (!id) return null;
        return id === selId ? 'move' : 'pointer';
      },

      key: function (e) {
        var a = getApi(), k = String(e.key || ''), lk = k.toLowerCase(), alt = e.altKey && !e.ctrlKey && !e.metaKey, ctl = e.ctrlKey || e.metaKey;
        if (!usable(a)) return false;
        function eat() { if (e.preventDefault) e.preventDefault(); return true; }
        if (k === 'Escape' || k === 'Esc') {
          if (draft) { cancelDraft(); notify(); redraw(); return eat(); }
          if (meas) { meas = null; redraw(); return eat(); }
          if (selId) { selId = null; notify(); redraw(); return eat(); }
          if (tool !== 'cursor') { setTool('cursor'); return eat(); }
          return false;
        }
        if (k === 'Delete' || k === 'Backspace' || k === 'Supr') { return getSel() && deleteSelected() ? eat() : false; }
        if (ctl && !alt && !e.shiftKey && lk === 'z') { return undo() ? eat() : false; }
        if (alt) {
          if (e.code === 'KeyT' || lk === 't') { setTool('trend'); return eat(); }
          if (e.code === 'KeyH' || lk === 'h') { setTool('hline'); return eat(); }
          if (e.code === 'KeyF' || lk === 'f') { setTool('fib'); return eat(); }
        }
        return false;
      },

      dblclick: function (p) { return !!draft; }
    };

    /* arranque */
    lastKey = JSON.stringify(state());
    if (chart && chart.attach) detach = chart.attach(plugin);
    sync();

    return {
      setSymbol: setSymbol, setTool: setTool, setMagnet: setMagnet, setHidden: setHidden, setEnabled: setEnabled,
      deleteSelected: deleteSelected, clearAll: clearAll, undo: undo, state: state,
      destroy: function () {
        if (dead) return;
        flush(); dead = true;
        if (typeof detach === 'function') { try { detach(); } catch (e) { } }
        try { var a = getApi(); if (a && a.lockTouch) a.lockTouch(false); } catch (e) { }
      }
    };
  }

  window.CampoMktDraw = {
    TOOLS: TOOLS, ICONS: ICONS, create: create,
    _t: {
      fibLevels: fibLevels, extLevels: extLevels, fmtSpan: fmtSpan, hitSegment: hitSegment, distToSegment: distToSegment,
      snap: snap, parseStore: parseStore, pruneStore: pruneStore, layout: layout, KEY: KEY
    }
  };
})();
