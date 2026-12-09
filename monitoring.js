// ── Monitoreo de errores frontend (Sentry) ───────────────────────────────────
// Carga el SDK de Sentry desde el CDN e inicializa la captura de errores y
// promesas no manejadas. Es un NO-OP hasta que configures un DSN: el DSN público
// de Sentry está pensado para vivir en el cliente, así que puedes pegarlo abajo
// (o definir window.SENTRY_DSN antes de cargar este script).
//
// Para activarlo:
//   1. Crea un proyecto en https://sentry.io (plataforma: JavaScript / Browser).
//   2. Copia el DSN público del proyecto y pégalo en SENTRY_DSN.
//   3. Despliega. Los errores empezarán a llegar al panel de Sentry.
(function initFrontendMonitoring() {
  var SENTRY_DSN = window.SENTRY_DSN || "https://5ff9adfb1dc1cac1a41689acce6c6308@o4511600070557696.ingest.us.sentry.io/4511600082026496";
  if (!SENTRY_DSN) return; // sin DSN: no se carga nada (dev/local intactos)

  var SENTRY_VERSION = "8.26.0";
  var script = document.createElement("script");
  script.src = "https://browser.sentry-cdn.com/" + SENTRY_VERSION + "/bundle.tracing.min.js";
  script.crossOrigin = "anonymous";
  // SRI: el SDK se fija a esta versión y a este hash; si el CDN sirviera otra cosa, el navegador no la ejecuta (Sentry queda en no-op).
  script.integrity = "sha384-9ZvWTEhN6x0lFpGknfCt1VPoFP5Hi9jSgUeMyZZ5Is/TK6Wgw+QTeBtoeMQENXQW";
  // Lo que NUNCA debe llegar a Sentry: las URL de esta app llevan credenciales en la query (p.html?t=<enlace público>,
  // success?session_id=cs_…, login?next=…), los mensajes de error pueden traer correos o tokens, y el SDK registra por omisión el
  // texto del DOM donde se hizo clic (nombres de portafolios, importes). Se recorta todo antes de salir del navegador.
  var TOKEN_RES = [
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}/g, "[correo]"],
    [/eyJ[0-9A-Za-z_-]{8,}[.][0-9A-Za-z_-]{8,}[.][0-9A-Za-z_-]{8,}/g, "[token]"],
    [/cs_(?:live|test)_[0-9A-Za-z]{10,}/g, "[sesion-de-pago]"],
    [/([?&](?:t|session_id|next|token|code|oobCode|apiKey)=)[^&#\s"']+/g, "$1[x]"],
    [/otpauth:[/][/][^\s"']+/g, "otpauth://[x]"],
    // enlaces de correo: la contraseña nueva (#codigo=…) y la recuperación del 2FA (#recover=…) viajan en el fragmento
    [/([#?&](?:codigo|recover)=)[^&#\s"']+/g, "$1[x]"]
  ];
  function scrubText(t) {
    if (typeof t !== "string") return t;
    for (var i = 0; i < TOKEN_RES.length; i++) t = t.replace(TOKEN_RES[i][0], TOKEN_RES[i][1]);
    return t;
  }
  function scrubUrl(u) {
    if (typeof u !== "string") return u;
    return scrubText(u.split("#")[0].split("?")[0]);   // sin query ni fragmento
  }
  function scrubBreadcrumb(b) {
    if (!b) return b;
    if (b.category === "ui.click" || b.category === "ui.input") { b.message = "[dom]"; }   // texto y selectores del DOM
    if (b.message) b.message = scrubText(b.message);
    if (b.data) {
      ["url", "from", "to"].forEach(function (k) { if (b.data[k]) b.data[k] = scrubUrl(b.data[k]); });
      if (b.data.value != null) delete b.data.value;
    }
    return b;
  }
  function scrubEvent(ev) {
    try {
      if (ev.request) {
        if (ev.request.url) ev.request.url = scrubUrl(ev.request.url);
        delete ev.request.query_string; delete ev.request.cookies; delete ev.request.data;
        if (ev.request.headers) { delete ev.request.headers.Referer; delete ev.request.headers.referer; }
      }
      if (ev.message) ev.message = scrubText(ev.message);
      if (ev.exception && ev.exception.values) ev.exception.values.forEach(function (v) { if (v.value) v.value = scrubText(v.value); });
      if (ev.breadcrumbs) ev.breadcrumbs = (ev.breadcrumbs.values || ev.breadcrumbs);
      if (Array.isArray(ev.breadcrumbs)) ev.breadcrumbs = ev.breadcrumbs.map(scrubBreadcrumb);
      if (ev.user) { delete ev.user.email; delete ev.user.ip_address; delete ev.user.username; }
    } catch (e) { return null; }   // ante la duda, se pierde el evento antes que filtrar un dato
    return ev;
  }
  script.onload = function () {
    if (!window.Sentry) return;
    try {
      window.Sentry.init({
        dsn: SENTRY_DSN,
        environment: location.hostname === "127.0.0.1" || location.hostname === "localhost"
          ? "development" : "production",
        tracesSampleRate: 0.1,
        // No enviar datos personales por defecto (PII).
        sendDefaultPii: false,
        beforeSend: scrubEvent,
        beforeSendTransaction: scrubEvent,
        beforeBreadcrumb: scrubBreadcrumb,
      });
    } catch (e) {
      console.warn("Sentry no se inicializó:", e);
    }
  };
  script.onerror = function () { console.warn("No se pudo cargar el SDK de Sentry."); };
  document.head.appendChild(script);
})();

// ── Analítica de producto first-party (#1) ────────────────────────────────────
// Tracker propio: manda eventos de uso al backend (Railway/Postgres). Sin SDKs ni
// servicios externos. Es fire-and-forget: nunca bloquea ni rompe la UI si falla.
// Uso:  window.bpTrack("section_view", { section: "tracker" });
(function initProductAnalytics() {
  var IS_LOCAL = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  var API_BASE = (IS_LOCAL
    ? "http://127.0.0.1:8000"
    : "https://blackportfolio-api-production.up.railway.app") + "/api";

  window.bpTrack = function bpTrack(event, props) {
    try {
      var auth = window.BlackPortfolioAuth && window.BlackPortfolioAuth.firebaseAuth;
      var user = auth && auth.currentUser;
      if (!user) return; // solo eventos de usuarios autenticados (uso dentro de la app)
      user.getIdToken().then(function (idToken) {
        fetch(API_BASE + "/analytics/event", {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
          body: JSON.stringify({
            event: String(event || "").slice(0, 60),
            props: props && typeof props === "object" ? props : undefined,
            path: location.pathname.slice(0, 200),
          }),
        }).catch(function () {});
      }).catch(function () {});
    } catch (e) { /* nunca romper la UI por analítica */ }
  };
})();
