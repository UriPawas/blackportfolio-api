/* Campo · importador de CSV de brókers — window.CampoImport. Todo en el navegador: el archivo no sale de tu equipo; solo se guardan
   los movimientos que confirmas, con la escritura normal (CAMPO_REAL.write.importTx: un solo guardado, validado fila por fila).
   Formatos:
   - Interactive Brokers: estado de actividad (CSV por secciones: Trades, Dividends, Deposits & Withdrawals).
   - Charles Schwab: historial de transacciones (Date, Action, Symbol, Quantity, Price, Fees & Comm, Amount).
   - GBM+, Actinver/Bursanet, Bitso y cualquier otro: lector por nombre de columna en español o inglés (fecha, tipo u operación,
     emisora, títulos, precio, comisión, IVA, importe, moneda), con la asignación de columnas visible y editable.
   Salida normalizada: { t: buy|sell|div|dep|wd, date: AAAA-MM-DD, tk, qty, px, fee, amount, ccy, line } */
(function () {
  'use strict';
  function low(s) { return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }
  /* número en formato de EE. UU. o mexicano/europeo: "$1,234.50", "-1.234,50", "(12.00)" */
  function num(s) {
    if (s == null) return NaN; var t = String(s).trim(); if (!t) return NaN;
    var neg = /^\(.*\)$/.test(t) || /^-|−/.test(t); t = t.replace(/[()$€£\s+−-]/g, '').replace(/[A-Za-z]/g, '');
    if (/,\d{1,2}$/.test(t) && t.indexOf('.') >= 0 && t.lastIndexOf('.') < t.lastIndexOf(',')) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
    else t = t.replace(/,/g, '');
    var v = parseFloat(t); return isFinite(v) ? (neg ? -Math.abs(v) : v) : NaN;
  }
  /* fecha → AAAA-MM-DD: ISO, "2024-01-10, 10:30:00", "01/31/2024" (EE. UU.), "31/01/2024" (México), "31-ene-2024" */
  var MES = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12, jan: 1, apr: 4, aug: 8, dec: 12 };
  function date(s, us) {
    var t = String(s || '').trim().replace(/\s+as of.*$/i, ''); if (!t) return null; var m, p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t))) return m[1] + '-' + p2(+m[2]) + '-' + p2(+m[3]);
    if ((m = /^(\d{4})(\d{2})(\d{2})(?:[;,\s]|$)/.exec(t))) return m[1] + '-' + m[2] + '-' + m[3];
    if ((m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/.exec(t))) { var a = +m[1], b = +m[2], y = +m[3]; if (y < 100) y += 2000; var mo = us ? a : b, d = us ? b : a; if (mo > 12) { var x = mo; mo = d; d = x; } return y + '-' + p2(mo) + '-' + p2(d); }
    if ((m = /^(\d{1,2})[\s\/.-]([a-zA-Z]{3})[a-zA-Z.]*[\s\/.-](\d{2,4})/.exec(t))) { var mm = MES[low(m[2]).slice(0, 3)]; var yy = +m[3]; if (yy < 100) yy += 2000; return mm ? yy + '-' + p2(mm) + '-' + p2(+m[1]) : null; }
    return null;
  }
  /* CSV con comillas; separador detectado (coma, punto y coma o tabulador) */
  function parseCSV(text) {
    text = String(text || '').replace(/^﻿/, '');
    var head = text.split(/\r?\n/).slice(0, 5).join('\n'), cnt = function (c) { return head.split(c).length; }, sep = cnt('\t') > cnt(',') && cnt('\t') > cnt(';') ? '\t' : cnt(';') > cnt(',') ? ';' : ',';
    var rows = [], row = [], cell = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"') q = true; else if (ch === sep) { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; } else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (c) { return String(c).trim(); }); });
  }

  /* ---------- Interactive Brokers (estado de actividad) ---------- */
  function ibkr(rows) {
    var out = [], hdr = {};
    rows.forEach(function (r, li) {
      var sec = r[0], kind = r[1]; if (kind === 'Header') { hdr[sec] = r.slice(2).map(low); return; } if (kind !== 'Data') return;
      var H = hdr[sec]; if (!H) return; var g = function (name) { var i = H.indexOf(name); return i >= 0 ? r[i + 2] : ''; };
      if (sec === 'Trades') {
        if (low(g('datadiscriminator')) && !/order|trade/.test(low(g('datadiscriminator')))) return;
        if (/forex|total/i.test(g('asset category')) || /total/i.test(r[2])) return;
        var q = num(g('quantity')), px = num(g('t. price')), fee = Math.abs(num(g('comm/fee')) || 0), d = date(g('date/time'));
        if (!d || !(Math.abs(q) > 0) || !(px > 0)) return;
        out.push({ t: q > 0 ? 'buy' : 'sell', date: d, tk: g('symbol'), qty: Math.abs(q), px: px, fee: fee, ccy: g('currency'), line: li + 1 });
      } else if (sec === 'Dividends') {
        var desc = g('description'), amt = num(g('amount')), dd = date(g('date')); if (!dd || !(amt > 0) || /total/i.test(g('currency'))) return;
        var tk = (/^([A-Z0-9.\-]+)\s*\(/.exec(desc) || [])[1]; if (!tk) return;
        out.push({ t: 'div', date: dd, tk: tk, amount: amt, ccy: g('currency'), line: li + 1 });
      } else if (sec === 'Deposits & Withdrawals') {
        var a2 = num(g('amount')), d2 = date(g('settle date')); if (!d2 || !a2 || /total/i.test(g('currency'))) return;
        out.push({ t: a2 > 0 ? 'dep' : 'wd', date: d2, amount: Math.abs(a2), ccy: g('currency'), line: li + 1 });
      }
    });
    return out;
  }
  /* ---------- Charles Schwab (historial de transacciones) ---------- */
  function schwab(rows, hi) {
    var H = rows[hi].map(low), col = function (n) { return H.indexOf(n); }, out = [];
    rows.slice(hi + 1).forEach(function (r, k) {
      var a = low(r[col('action')]), d = date(r[col('date')], true), sym = String(r[col('symbol')] || '').trim(), q = Math.abs(num(r[col('quantity')])), px = num(r[col('price')]), fee = Math.abs(num(r[col('fees & comm')]) || 0), amt = num(r[col('amount')]);
      if (!d) return; var line = hi + k + 2;
      if (/^(buy|reinvest shares)/.test(a) && sym && q > 0 && px > 0) out.push({ t: 'buy', date: d, tk: sym, qty: q, px: px, fee: fee, ccy: 'USD', line: line });
      else if (/^sell/.test(a) && sym && q > 0 && px > 0) out.push({ t: 'sell', date: d, tk: sym, qty: q, px: px, fee: fee, ccy: 'USD', line: line });
      else if (/dividend|cap gain/.test(a) && !/reinvest shares/.test(a) && sym && amt > 0) out.push({ t: 'div', date: d, tk: sym, amount: amt, ccy: 'USD', line: line });
      else if (!sym && /moneylink|wire|funds|journal|deposit|transfer/.test(a) && amt) out.push({ t: amt > 0 ? 'dep' : 'wd', date: d, amount: Math.abs(amt), ccy: 'USD', line: line });
    });
    return out;
  }
  /* ---------- lector genérico por nombre de columna ---------- */
  var SYN = {
    date: ['fecha de operacion', 'fecha operacion', 'fecha de concertacion', 'fecha concertacion', 'fecha', 'fecha de liquidacion', 'trade date', 'date', 'fecha y hora', 'datetime', 'created at', 'time'],
    type: ['tipo de operacion', 'operacion', 'tipo de movimiento', 'movimiento', 'tipo', 'concepto', 'descripcion', 'action', 'side', 'type', 'transaction type'],
    tk: ['emisora', 'ticker', 'simbolo', 'symbol', 'instrumento', 'activo', 'clave de pizarra', 'pizarra', 'major', 'currency pair', 'libro', 'book', 'asset'],
    serie: ['serie'],
    qty: ['titulos', 'titulos operados', 'cantidad', 'acciones', 'quantity', 'shares', 'qty', 'volumen', 'amount major', 'major amount', 'unidades'],
    px: ['precio', 'precio unitario', 'precio promedio', 'price', 'rate', 'tasa', 'precio de ejecucion'],
    fee: ['comision', 'comisiones', 'fee', 'fees', 'commission', 'fees & comm', 'comm/fee'],
    iva: ['iva', 'iva comision', 'tax on fee'],
    amount: ['importe', 'importe neto', 'monto', 'total', 'neto', 'amount', 'net amount', 'value', 'valor'],
    ccy: ['moneda', 'divisa', 'currency', 'minor', 'moneda de liquidacion']
  };
  function guess(H) {
    var map = {}; Object.keys(SYN).forEach(function (f) { for (var i = 0; i < SYN[f].length && map[f] == null; i++) { var j = H.indexOf(SYN[f][i]); if (j >= 0 && Object.keys(map).every(function (g) { return map[g] !== j; })) map[f] = j; } });
    if (map.tk == null) H.forEach(function (h, j) { if (map.tk == null && /emisora|simbolo|symbol|ticker/.test(h)) map.tk = j; });
    return map;
  }
  function typeOf(s, q) {
    var a = low(s);
    if (/compra|buy|bought|adquisi/.test(a)) return 'buy';
    if (/venta|sell|sold|enajena/.test(a)) return 'sell';
    if (/dividend|cupon|derecho patrimonial|distribuci/.test(a)) return 'div';
    if (/deposit|aportaci|abono|fondeo|funding|entrada|ingreso de efectivo|transferencia recibida/.test(a)) return 'dep';
    if (/retiro|withdraw|cargo|salida|transferencia enviada/.test(a)) return 'wd';
    if (!a && q) return q > 0 ? 'buy' : 'sell';
    return null;
  }
  function generic(rows, hi, map, broker) {
    var out = [], us = broker === 'schwab';
    rows.slice(hi + 1).forEach(function (r, k) {
      var g = function (f) { return map[f] != null ? r[map[f]] : ''; }, d = date(g('date'), us); if (!d) return;
      var q = num(g('qty')), px = num(g('px')), fee = Math.abs(num(g('fee')) || 0) + Math.abs(num(g('iva')) || 0), amt = num(g('amount')), t = typeOf(g('type'), q);
      var tk = String(g('tk') || '').trim(), se = String(g('serie') || '').trim(); if (se && tk && se !== '*' && !/\s/.test(tk)) tk = tk + (se === '*' ? '' : se);
      var ccy = String(g('ccy') || '').trim().toUpperCase().slice(0, 3), line = hi + k + 2;
      if (!t) return;
      if ((t === 'buy' || t === 'sell') && tk && Math.abs(q) > 0) {
        if (!(px > 0) && amt) px = Math.abs(amt) / Math.abs(q);
        if (px > 0) out.push({ t: t, date: d, tk: tk, qty: Math.abs(q), px: px, fee: fee, ccy: ccy, line: line });
      } else if (t === 'div' && tk && Math.abs(amt) > 0) out.push({ t: 'div', date: d, tk: tk, amount: Math.abs(amt), ccy: ccy, line: line });
      else if ((t === 'dep' || t === 'wd') && Math.abs(amt || q) > 0) out.push({ t: t, date: d, amount: Math.abs(amt || q), ccy: ccy, line: line });
    });
    return out;
  }
  /* detecta el formato y lee; broker: 'auto' | 'ibkr' | 'schwab' | 'gbm' | 'actinver' | 'bitso' | 'generic'; map: asignación manual */
  function read(text, broker, map) {
    var rows = parseCSV(text); if (!rows.length) return { error: 'El archivo está vacío.' };
    var isIb = rows.some(function (r) { return (r[0] === 'Trades' || r[0] === 'Statement') && r[1] === 'Header'; });
    if (broker === 'ibkr' || (broker === 'auto' && isIb)) return { broker: 'ibkr', rows: ibkr(rows), fixed: true };
    /* fila de encabezados: la primera, de las 15 primeras, con más nombres de columna conocidos */
    var hi = 0, best = -1; rows.slice(0, 15).forEach(function (r, i) { var H = r.map(low), sc = 0; Object.keys(SYN).forEach(function (f) { if (SYN[f].some(function (s) { return H.indexOf(s) >= 0; })) sc++; }); if (sc > best) { best = sc; hi = i; } });
    var H = rows[hi].map(low), isSw = H.indexOf('action') >= 0 && H.indexOf('fees & comm') >= 0;
    if (broker === 'schwab' || (broker === 'auto' && isSw)) return { broker: 'schwab', rows: schwab(rows, hi), fixed: true };
    var m = map || guess(H), b = broker === 'auto' ? 'generic' : broker;
    return { broker: b, rows: generic(rows, hi, m, b), header: rows[hi], map: m, fixed: false, sample: rows.slice(hi + 1, hi + 4) };
  }
  /* emisora del archivo → símbolo de Yahoo. Brókers mexicanos: "WALMEX *" o "WALMEX" + serie → WALMEX.MX; las del SIC (AAPL *)
     cotizan en pesos como AAPL.MX. Cripto (BTC, ETH… de Bitso) → BTC-USD. Se confirma con la cotización de ahora (/api/prices). */
  var CRYPTO = /^(BTC|ETH|XRP|LTC|BCH|USDT|USDC|DAI|SOL|ADA|DOGE|DOT|MATIC|LINK|AVAX|TRX|XLM|MANA|BAT|SHIB|UNI|AAVE)$/;
  function candidates(raw, broker, ccy) {
    var t = String(raw || '').toUpperCase().replace(/\s*\*$/, '').replace(/\s+/g, ' ').trim(), base = t.replace(/\s.*$/, '');
    if (/^[A-Z0-9.^=-]+\.[A-Z]{1,3}$/.test(t) || /-USD$|=X$/.test(t)) return [t];
    if (CRYPTO.test(base) || broker === 'bitso') return [base + '-USD', base];
    var mx = broker === 'gbm' || broker === 'actinver' || ccy === 'MXN';
    var clean = t.replace(/\s+/g, '');
    return mx ? [clean + '.MX', base + '.MX', clean, base] : [clean, clean + '.MX'];
  }
  function resolve(rows, broker) {
    var RL = window.CAMPO_REAL, uniq = {}; rows.forEach(function (r) { if (r.tk) uniq[r.tk] = candidates(r.tk, broker, r.ccy); });
    var all = {}; Object.keys(uniq).forEach(function (k) { uniq[k].forEach(function (c) { all[c] = 1; }); });
    var syms = Object.keys(all); if (!syms.length || !RL || !RL.api) return Promise.resolve(Object.keys(uniq).reduce(function (o, k) { o[k] = { sym: uniq[k][0], ok: false }; return o; }, {}));
    var chunks = []; for (var i = 0; i < syms.length; i += 50) chunks.push(syms.slice(i, i + 50));
    return Promise.all(chunks.map(function (ch) { return RL.api('/prices?symbols=' + ch.map(encodeURIComponent).join(',')).then(function (j) { return j || {}; }, function () { return {}; }); })).then(function (parts) {
      var live = {}; parts.forEach(function (p) { Object.keys(p).forEach(function (s) { if (p[s] && p[s].price > 0) live[s.toUpperCase()] = p[s].price; }); });
      var out = {}; Object.keys(uniq).forEach(function (k) { var c = uniq[k].filter(function (s) { return live[s]; })[0]; out[k] = { sym: c || uniq[k][0], ok: !!c, price: c ? live[c] : null }; });
      return out;
    });
  }
  window.CampoImport = { parseCSV: parseCSV, read: read, resolve: resolve, candidates: candidates, num: num, date: date, FIELDS: Object.keys(SYN) };
})();
