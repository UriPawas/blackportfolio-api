/* assets/qrcode.min.js es qrcode-generator (expone la función global `qrcode`), no la librería `qrcode` de npm. Login, registro y
   Ajustes llaman QRCode.toDataURL(texto, { width, margin }, callback): sin este puente `QRCode` no existía y el código QR del
   alta de 2FA nunca se pintaba (solo quedaba la clave escrita a mano). */
(function () {
  if (window.QRCode || typeof window.qrcode !== 'function') return;
  window.QRCode = {
    toDataURL: function (text, opts, cb) {
      try {
        var q = window.qrcode(0, 'M'); q.addData(String(text)); q.make();
        var n = q.getModuleCount(), m = (opts && opts.margin != null) ? opts.margin : 2, w = (opts && opts.width) || 200;
        var cell = Math.max(2, Math.floor(w / (n + 2 * m)));
        cb(null, q.createDataURL(cell, m * cell));
      } catch (e) { cb(e); }
    }
  };
})();
