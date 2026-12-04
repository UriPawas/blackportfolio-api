"""Endurecimiento: cero secretos en logs, Sentry y respuestas HTTP; estáticos
locales; rate limit que no se evade rotando X-Forwarded-For.

Ninguna prueba sale a la red ni toca credenciales reales: los "secretos" son
cadenas inventadas con la forma de cada proveedor.
"""
import logging
from types import SimpleNamespace

import pytest
import stripe
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIMiddleware

import api
import persistence
import secret_redaction as sr
from conftest import FakeAuth

# Con la forma exacta de cada proveedor, pero inventadas.
FIREBASE_KEY = "AIza" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r"          # AIza + 35
STRIPE_LIVE = "sk_live_" + "51NabcdEFGHijklMNOPqrst0123456789"
STRIPE_RESTRICTED = "rk_test_" + "abcdefghijklmnop1234567890"
WEBHOOK = "whsec_" + "abcdefghijklmnopqrstuvwxyz012345"
OPENROUTER = "sk-or-v1-" + "0123456789abcdef0123456789abcdef"
ANTHROPIC = "sk-ant-" + "api03-AbCdEf_GhIjKl-1234567890"
DB_URL = "postgresql+psycopg://usuario_x:Cl4ve-Super-Secreta@db.railway.internal:5432/railway"


# ── 1. redact_secrets ────────────────────────────────────────────────────────
@pytest.mark.parametrize("secreto", [
    FIREBASE_KEY, STRIPE_LIVE, STRIPE_RESTRICTED, WEBHOOK, OPENROUTER, ANTHROPIC,
])
def test_redacta_cada_forma_de_credencial(secreto):
    out = sr.redact_secrets(f"fallo llamando al proveedor con {secreto} y reintento")
    assert secreto not in out and sr.MASK in out


def test_redacta_bearer_jwt_y_credenciales_de_la_base():
    jwt = "eyJhbGciOiJSUzI1NiJ9.eyJ1aWQiOiJhYmMxMjMifQ.firma_Larga_1234567890"
    out = sr.redact_secrets(f"Authorization: Bearer {jwt} | {DB_URL}")
    assert jwt not in out
    assert "Cl4ve-Super-Secreta" not in out and "usuario_x" not in out
    assert "db.railway.internal" in out          # el host no es secreto: ayuda a diagnosticar
    assert "Bearer" in out


def test_redacta_la_clave_de_stripe_enmascarada_y_el_query_string():
    out = sr.redact_secrets("Invalid API Key provided: sk_live_****************abcd")
    assert "abcd" not in out
    out = sr.redact_secrets("GET https://x.test/v1/q?symbol=AAPL&apikey=ABCDEF123456&lang=es")
    assert "ABCDEF123456" not in out and "symbol=AAPL" in out and "lang=es" in out


def test_redacta_clave_pem_completa():
    pem = "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkq\\nabc\\n-----END PRIVATE KEY-----\\n"
    assert "MIIEvQ" not in sr.redact_secrets(f'{{"private_key": "{pem}"}}')


@pytest.mark.parametrize("nombre", [
    "OPENROUTER_API_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "RAPIDAPI_KEY",
    "BANXICO_TOKEN", "PEXELS_API_KEY", "TOTP_ENCRYPTION_KEY", "TWOFA_SECRET",
    "BACKUP_ENCRYPTION_KEY", "SMTP_PASS", "DATABASE_URL",
])
def test_redacta_el_valor_literal_de_cada_variable_secreta(monkeypatch, nombre):
    # Un valor SIN forma reconocible: solo el valor literal del entorno lo delata.
    valor = "valor-opaco-" + nombre.lower() + "-9z8y7x"
    monkeypatch.setenv(nombre, valor)
    assert valor not in sr.redact_secrets(f"excepcion rara: {valor} en el cuerpo")


def test_no_redacta_valores_cortos_de_variables_secretas(monkeypatch):
    monkeypatch.setenv("SMTP_PASS", "abc")          # < 12: redactarlo mutilaría cualquier texto
    assert sr.redact_secrets("abc abc") == "abc abc"


def test_mask_email_y_exc_label():
    assert sr.mask_email("ana.perez@gmail.com") == "a***@g***.com"
    assert sr.mask_email("sin-arroba") == "***"
    e = ConnectionError(f"timeout contra https://x/?token=SECRETO123456 con {FIREBASE_KEY}")
    assert sr.exc_label(e) == "ConnectionError"
    assert FIREBASE_KEY not in sr.exc_label(e, with_message=True)
    assert "SECRETO123456" not in sr.exc_label(e, with_message=True)


# ── 1b. logging ──────────────────────────────────────────────────────────────
def test_el_logging_redacta_mensaje_argumentos_y_traza(caplog):
    sr.install_log_redaction()
    log = logging.getLogger("blackportfolio.prueba")
    with caplog.at_level(logging.INFO, logger="blackportfolio.prueba"):
        log.warning("clave %s en mensaje", STRIPE_LIVE)
        try:
            raise RuntimeError(f"boom {OPENROUTER}")
        except RuntimeError:
            log.exception("fallo")
    texto = caplog.text
    assert STRIPE_LIVE not in texto and OPENROUTER not in texto
    assert sr.MASK in texto


def test_el_filtro_funciona_tambien_como_logging_filter_suelto():
    rec = logging.LogRecord("x", logging.ERROR, __file__, 1, "token %s", (WEBHOOK,), None)
    assert sr.SecretRedactionFilter().filter(rec) is True
    assert WEBHOOK not in rec.getMessage()


# ── 1c. Sentry ───────────────────────────────────────────────────────────────
def test_sentry_before_send_quita_cabeceras_cuerpo_y_secretos():
    evento = {
        "message": f"fallo con {STRIPE_LIVE}",
        "request": {
            "url": "https://api.test/api/ai/chat?api_key=ABCDEF123456",
            "headers": {
                "Authorization": "Bearer abc.def.ghi", "X-2FA-Token": "t0ken-2fa", "Cookie": "s=1",
                "Bmx-Token": "bmx", "x-rapidapi-key": "rk", "User-Agent": "pytest",
            },
            "cookies": {"s": "1"},
            "data": {"code": "123456", "secret": "JBSWY3DPEHPK3PXP"},
        },
        "exception": {"values": [{"type": "RuntimeError", "value": f"db {DB_URL}"}]},
        "breadcrumbs": {"values": [{"message": f"POST https://openrouter.ai?key={OPENROUTER}"}]},
    }
    out = sr.sentry_before_send(evento)
    headers = {k.lower() for k in out["request"]["headers"]}
    assert headers == {"user-agent"}
    assert "data" not in out["request"] and "cookies" not in out["request"]
    volcado = repr(out)
    for secreto in (STRIPE_LIVE, "Cl4ve-Super-Secreta", OPENROUTER, "ABCDEF123456"):
        assert secreto not in volcado


# ── 1d. Respuestas HTTP ──────────────────────────────────────────────────────
@pytest.fixture
def client(logged_in):
    with TestClient(api.app) as c:
        yield c


@pytest.fixture
def ia(monkeypatch):
    api.app.dependency_overrides[api.current_ai_user] = lambda: {"uid": "u1", "plan": "Wealth Desk"}
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "clave-de-prueba-123456")
    monkeypatch.setattr(api, "consume_ai_quota", lambda *a, **k: None)
    monkeypatch.setattr(api, "ai_cache_get", lambda *a, **k: None)
    monkeypatch.setattr(api, "ai_cache_put", lambda *a, **k: None)
    yield
    api.app.dependency_overrides.pop(api.current_ai_user, None)


_AI_REQUESTS = [
    ("/api/ai/insights", {"metrics": {"a": 1}}),
    ("/api/ai/analyzer", {"assets": [{"symbol": "AAPL"}]}),
    ("/api/ai/rebalance", {"metrics": {"a": 1}}),
    ("/api/ai/chat", {"context": {"a": 1}, "messages": [{"role": "user", "content": "hola"}]}),
    ("/api/quant/bl-views", {"prompt": "creo que el peso mexicano se debilita",
                             "universe": [{"id": "asset:AAPL", "label": "Apple"}], "base": "MXN"}),
]


@pytest.mark.parametrize("ruta,cuerpo", _AI_REQUESTS)
def test_ia_sin_clave_no_nombra_la_variable_de_entorno(client, ia, monkeypatch, ruta, cuerpo):
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "")
    r = client.post(ruta, json=cuerpo)
    assert r.status_code == 503
    assert "OPENROUTER" not in r.text and "API_KEY" not in r.text
    assert r.json()["detail"] == "Servicio de IA no disponible temporalmente."


@pytest.mark.parametrize("ruta,cuerpo", _AI_REQUESTS)
def test_ia_que_falla_no_devuelve_el_detalle_del_proveedor(client, ia, monkeypatch, caplog, ruta, cuerpo):
    detalle = f"modelo/x: HTTP 401 {{\"error\": \"bad key {OPENROUTER}\"}}"
    monkeypatch.setattr(api, "_openrouter_chat", lambda *a, **k: (None, detalle))
    with caplog.at_level(logging.WARNING):
        r = client.post(ruta, json=cuerpo)
    assert r.status_code == 502
    assert r.json()["detail"] == "La IA no respondió; inténtalo de nuevo en un momento."
    assert "modelo/x" not in r.text and "OpenRouter" not in r.text and OPENROUTER not in r.text
    assert OPENROUTER not in caplog.text            # el log tampoco lo lleva en claro


def test_openrouter_chat_no_arrastra_url_ni_cuerpo_crudo(monkeypatch):
    def post(*a, **k):
        raise api.requests.ConnectionError(f"HTTPSConnectionPool: {OPENROUTER}")

    monkeypatch.setattr(api._HTTP_SESSION, "post", post)
    texto, info = api._openrouter_chat(["m/1"], [{"role": "user", "content": "x"}])
    assert texto is None and OPENROUTER not in info and "ConnectionError" in info


def test_errores_de_stripe_no_filtran_la_clave_del_servidor():
    e = stripe.AuthenticationError("Invalid API Key provided: sk_live_****************abcd")
    exc = api._stripe_public_error(e)
    assert exc.status_code == 400
    assert exc.detail == "No se pudo completar la operación con el proveedor de pagos."
    # Un error que SÍ es del usuario conserva su mensaje (códigos de promoción duplicados, etc.).
    util = api._stripe_public_error(stripe.InvalidRequestError("Ese código ya existe.", param="code"))
    assert util.detail == "Ese código ya existe."
    # Y sin mensaje: nunca `str(e)`.
    vacio = api._stripe_public_error(stripe.StripeError())
    assert vacio.detail == "No se pudo completar la operación con el proveedor de pagos."


def test_confirm_con_stripe_caido_devuelve_mensaje_generico(client, monkeypatch):
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")

    def retrieve(*a, **k):
        raise stripe.AuthenticationError("Invalid API Key provided: sk_live_****************abcd")

    monkeypatch.setattr(api.stripe.checkout.Session, "retrieve", staticmethod(retrieve))
    assert client.get("/api/account/bootstrap").status_code == 200
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_test_1"})
    assert r.status_code == 400
    assert "abcd" not in r.text and "sk_" not in r.text and "API Key" not in r.text


def test_intraday_no_nombra_al_proveedor(client, monkeypatch):
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: SimpleNamespace(
        fast_info=SimpleNamespace(exchange="NMS"))))
    respuesta = {"status": 403, "json": {}}

    def get(*a, **k):
        return SimpleNamespace(status_code=respuesta["status"], json=lambda: respuesta["json"])

    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    r = client.get("/api/intraday/AAPL")
    assert r.status_code == 403 and "RapidAPI" not in r.text and "rapidapi" not in r.text.lower()
    respuesta.update(status=200, json={"data": {"time_series": []}})
    r = client.get("/api/intraday/AAPL")
    assert r.status_code == 404 and "RapidAPI" not in r.text


def test_regimen_cuantitativo_no_devuelve_el_error_crudo(client, monkeypatch):
    monkeypatch.setitem(api._QUANT_STATE, "regime", None)
    monkeypatch.setitem(api._QUANT_STATE, "busy", True)           # que no lance el hilo de calibración
    monkeypatch.setitem(api._QUANT_STATE, "err", f"HTTPError https://x/?token={FIREBASE_KEY}")
    r = client.get("/api/quant/regime")
    assert r.status_code == 200
    assert r.json() == {"ready": False, "error": "Datos de régimen en preparación."}


# ── 2. Estáticos locales ─────────────────────────────────────────────────────
@pytest.mark.parametrize("ruta", [
    ".git/config", ".git/HEAD", ".env", ".env.local", ".claude/settings.json", ".firebase/hosting.json",
    "api.py", "persistence.py", "__pycache__/api.cpython-311.pyc", "api_log.txt", "CLAUDE.md",
    "railway.toml", "nixpacks.toml", "requirements.txt", "Procfile", "procfile", "firebase.json",
    "x.bpbackup", "backups/a.bpbackup", "cert.pem", "id.key", "llave.p12", "datos.db", "datos.sqlite3",
    "volcado.sql", "files.zip", "portify-6467f-firebase-adminsdk-fbsvc-abc.json", "serviceAccountKey.json",
    "portfolio-previo-uid123.json", "scripts/recover_portfolio.py", "tests/conftest.py", "tmp/reports/a.html",
    "mobile/App.tsx", "deployment_monitor/monitor.py", "docs/quant-backtest.html",
    "campo/../.git/config", "campo\\..\\.git\\config", "api.py::$DATA", "api.py.", "API~1.PY",
    "/.git/config", "scripts\\recover_portfolio.py",
])
def test_estaticos_bloquea_lo_sensible(ruta):
    assert api._static_path_blocked(ruta) is True


@pytest.mark.parametrize("ruta", [
    "", "index.html", "main.html", "main.js", "campo/app.js", "campo/datos.js", "assets/pdf-report.js",
    "assets/gallery/photo-1.jpg", "tickers.json", "styles.css", "favicon.svg", "p.html", "404.html",
    "_dev_app.html",
])
def test_estaticos_deja_pasar_lo_publico(ruta):
    assert api._static_path_blocked(ruta) is False


def test_el_servidor_local_responde_404_a_lo_sensible_y_sirve_lo_publico():
    guarded = FastAPI()
    guarded.mount("/", api._GuardedStaticFiles(directory=api.static_dir, html=True))
    with TestClient(guarded) as c:
        for ruta in ("/api.py", "/persistence.py", "/.git/config", "/.git/HEAD", "/Procfile",
                     "/scripts/recover_portfolio.py", "/tests/conftest.py", "/CLAUDE.md",
                     "/%2e%2e/api.py", "/%2egit/config", "/..%5cpersistence.py"):
            assert c.get(ruta).status_code in (404, 400), ruta
        assert c.get("/index.html").status_code == 200
        assert c.get("/main.js").status_code == 200


# ── 3. IP del cliente tras el proxy de Railway ───────────────────────────────
def _req(xff, peer="203.0.113.9"):
    return SimpleNamespace(client=SimpleNamespace(host=peer), headers={"x-forwarded-for": xff} if xff else {})


@pytest.fixture
def sin_saltos(monkeypatch):
    monkeypatch.delenv("TRUSTED_PROXY_HOPS", raising=False)


def _con_saltos(monkeypatch, n):
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", str(n))


def test_ip_por_defecto_es_la_que_resuelve_uvicorn(sin_saltos):
    """Sin TRUSTED_PROXY_HOPS NO se toca la IP: la de uvicorn (primera entrada del header).
    Una versión anterior tomaba 'la entrada más a la derecha que no sea privada' y en
    producción eso eran las IPs públicas de los proxies de Railway: un puñado de cubos
    compartidos por todos los usuarios. Lo que NO puede pasar es que la clave sea un proxy."""
    assert persistence._client_ip(_req("9.9.9.9, 34.120.1.5, 34.120.9.9", peer="9.9.9.9")) == "9.9.9.9"
    assert persistence._client_ip(_req("", peer="203.0.113.9")) == "203.0.113.9"


def test_ip_con_saltos_configurados_toma_la_entrada_antes_de_los_proxies(monkeypatch):
    # [lo que escribió el atacante, IP que vio el edge, proxies de Railway…]
    _con_saltos(monkeypatch, 1)
    assert persistence._client_ip(_req("1.2.3.4, 93.184.216.34, 34.120.1.5")) == "93.184.216.34"
    assert persistence._client_ip(_req("93.184.216.34, 34.120.1.5")) == "93.184.216.34"
    assert persistence._client_ip(_req("2001:4860:4860::8888, 34.120.1.5")) == "2001:4860:4860::8888"
    assert persistence._client_ip(_req("52.1.2.3:51234, 34.120.1.5")) == "52.1.2.3"
    _con_saltos(monkeypatch, 2)
    assert persistence._client_ip(_req("1.2.3.4, 93.184.216.34, 34.120.1.5, 34.120.9.9")) == "93.184.216.34"


def test_ip_con_cadena_mas_corta_que_los_saltos_cae_a_uvicorn(monkeypatch):
    _con_saltos(monkeypatch, 2)
    assert persistence._client_ip(_req("34.120.1.5", peer="7.7.7.7")) == "7.7.7.7"
    assert persistence._client_ip(_req("", peer="7.7.7.7")) == "7.7.7.7"
    _con_saltos(monkeypatch, 1)
    assert persistence._client_ip(_req("basura, otra", peer="7.7.7.7")) == "7.7.7.7"    # entrada que no es una IP


@pytest.mark.parametrize("valor", ["", "0", "-3", "dos", " "])
def test_saltos_invalidos_equivalen_a_sin_configurar(monkeypatch, valor):
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", valor)
    assert persistence._trusted_proxy_hops() == 0


def test_sin_configurar_en_produccion_deja_en_el_log_la_forma_de_la_cadena(monkeypatch, caplog, sin_saltos):
    """Para elegir N hace falta ver la cadena real; se registra enmascarada y solo 5 veces."""
    monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
    monkeypatch.setattr(persistence, "_XFF_LOGGED", 0)
    with caplog.at_level(logging.WARNING, logger="blackportfolio.persistence"):
        for _ in range(8):
            persistence._client_ip(_req("93.184.216.34, 34.120.1.5, 2001:4860:4860::8888"))
    lineas = [r.getMessage() for r in caplog.records if "TRUSTED_PROXY_HOPS" in r.getMessage()]
    assert len(lineas) == 5
    assert "3 entrada(s)" in lineas[0] and "93.184.216.x | 34.120.1.x | 2001:4860:4860::x" in lineas[0]
    assert "93.184.216.34" not in lineas[0] and "34.120.1.5" not in lineas[0]


def _app_con_limite():
    """App mínima con un limitador NUEVO (conftest apaga el global) y la misma clave de producción."""
    lim = Limiter(key_func=persistence._client_ip)
    app_ = FastAPI()
    app_.state.limiter = lim
    app_.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
    app_.add_middleware(SlowAPIMiddleware)

    @app_.get("/x")
    @lim.limit("3/minute")
    def x(request: Request):
        return {"ok": True}

    return app_


def test_rotar_x_forwarded_for_no_reinicia_la_cuota_con_los_saltos_configurados(monkeypatch):
    """El ataque: el cliente inventa la PRIMERA entrada en cada petición. Railway agrega después la
    IP real y su(s) proxy(s), que además cambian entre peticiones."""
    _con_saltos(monkeypatch, 1)
    with TestClient(_app_con_limite()) as c:
        codigos = []
        for i in range(8):
            xff = f"{11 + i}.{22 + i}.{33 + i}.{44 + i}, 93.184.216.34, 34.120.{i}.{i + 1}"
            codigos.append(c.get("/x", headers={"X-Forwarded-For": xff}).status_code)
    assert codigos[:3] == [200, 200, 200]
    assert codigos[3:] == [429] * 5


def test_clientes_distintos_tienen_cuotas_distintas_aunque_compartan_proxy(monkeypatch):
    """La regresión real: dos clientes detrás del MISMO proxy no pueden compartir cubo."""
    _con_saltos(monkeypatch, 1)
    with TestClient(_app_con_limite()) as c:
        for _ in range(3):
            assert c.get("/x", headers={"X-Forwarded-For": "93.184.216.34, 34.120.0.1"}).status_code == 200
        assert c.get("/x", headers={"X-Forwarded-For": "93.184.216.34, 34.120.0.1"}).status_code == 429
        assert c.get("/x", headers={"X-Forwarded-For": "52.9.9.9, 34.120.0.1"}).status_code == 200


def test_por_defecto_la_clave_nunca_es_el_proxy(sin_saltos):
    """Con el proxy 'rotando' entre dos IPs y el cliente fijo (lo que vimos en producción), la clave
    por defecto sigue siendo la del cliente: uvicorn la resolvió a request.client.host."""
    claves = {persistence._client_ip(_req(f"93.184.216.34, 34.120.{i % 2}.1", peer="93.184.216.34"))
              for i in range(20)}
    assert claves == {"93.184.216.34"}


# ── 3b. Quién necesita sesión ────────────────────────────────────────────────
PUBLICOS = {"/health", "/api/prices", "/api/chart/{symbol}", "/api/logo/{symbol}",
            "/api/public/portfolio/{token}"}
CON_SESION = {
    "/api/banxico/bond/{isin}", "/api/bond/{isin}", "/api/ticker-logo/{symbol}", "/api/intraday/{symbol}",
    "/api/news/{symbol}", "/api/report/imagery", "/api/report/photo/{photo_id}", "/api/risk-free-rate",
    "/api/inflation", "/api/price-index", "/api/analysts/{symbol}", "/api/fundamentals",
    "/api/financials/{symbol}", "/api/holdings/{symbol}", "/api/calendar", "/api/seasonality/{symbol}",
    "/api/splits/{symbol}", "/api/history-monthly", "/api/stress-replay",
    "/api/search", "/api/info/{symbol}", "/api/price/{symbol}", "/api/dividends/{symbol}",
}


def _exige_sesion(route) -> bool:
    return any(d.call is persistence.verify_firebase_user or
               getattr(d.call, "__name__", "") in ("require_2fa", "require_admin", "current_ai_user")
               for d in route.dependant.dependencies)


def test_los_endpoints_de_pago_y_del_dashboard_exigen_sesion():
    rutas = {r.path: r for r in api.app.routes if getattr(r, "dependant", None) is not None and "GET" in r.methods}
    for ruta in sorted(CON_SESION):
        assert ruta in rutas, f"{ruta} ya no existe"
        assert _exige_sesion(rutas[ruta]), f"{ruta} quedó público"


def test_los_publicos_siguen_publicos():
    rutas = {r.path: r for r in api.app.routes if getattr(r, "dependant", None) is not None and "GET" in r.methods}
    for ruta in sorted(PUBLICOS & set(rutas)):
        assert not _exige_sesion(rutas[ruta]), f"{ruta} debe seguir público (lo usan index.html / p.html)"
    assert {"/health", "/api/prices", "/api/chart/{symbol}", "/api/logo/{symbol}"} <= set(rutas)


def test_ninguna_ruta_get_nueva_nace_publica_sin_decidirlo():
    """Si alguien agrega un endpoint público, este test le obliga a decidirlo a propósito."""
    publicas = {r.path for r in api.app.routes
                if getattr(r, "dependant", None) is not None and "GET" in r.methods
                and r.path.startswith(("/api/", "/health")) and not _exige_sesion(r)}
    assert publicas <= PUBLICOS, f"endpoints públicos no previstos: {sorted(publicas - PUBLICOS)}"


@pytest.mark.parametrize("ruta", sorted(CON_SESION))
def test_sin_token_responde_401(ruta):
    url = (ruta.replace("{symbol}", "AAPL").replace("{isin}", "MX0MGO0000H9").replace("{photo_id}", "1"))
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    with TestClient(api.app) as c:
        r = c.get(url)
    assert r.status_code == 401, (url, r.status_code)


def test_gallery_ya_no_existe():
    assert not any(getattr(r, "path", "") == "/api/gallery" for r in api.app.routes)
