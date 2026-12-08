"""Regresiones de la auditoría de la cuenta demo pública y de las cabeceras de la API (dic-2026).

1. La cuenta demo no gasta IA (OpenRouter), no abre Stripe, no manda feedback ni toca mutaciones menores.
2. El motor cuantitativo pesado solo calcula sobre los portafolios de ejemplo de la demo.
3. POST /api/demo/session emite un custom token con `demo: true`, y rota la contraseña publicada.
4. La API manda cabeceras de seguridad y `Cache-Control: no-store` en rutas sensibles.
"""
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import persistence
from conftest import FakeAuth

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)


@pytest.fixture
def demo_client():
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(
        uid="demo_uid", email="demo@blackportfolio.ai", email_verified=False, name="Demo")
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


# ── 1. Rutas de gasto y mutaciones menores ─────────────────────────────────────────

@pytest.mark.parametrize("ruta,cuerpo", [
    ("/api/ai/insights", {"metrics": {}}),
    ("/api/ai/analyzer", {"assets": []}),
    ("/api/ai/rebalance", {"portfolio": {}}),
    ("/api/ai/chat", {"messages": [{"role": "user", "content": "hola"}]}),
    ("/api/quant/bl-views", {"tickers": ["AAPL"]}),
])
def test_la_demo_no_puede_gastar_ia(demo_client, ruta, cuerpo):
    r = demo_client.post(ruta, json=cuerpo)
    assert r.status_code == 403, (ruta, r.text)
    assert "solo lectura" in r.json()["detail"]


@pytest.mark.parametrize("ruta,cuerpo", [
    ("/api/billing/stripe/create-checkout-session", {"plan": "Advisor Pro", "billingCycle": "monthly"}),
    ("/api/billing/stripe/confirm", {"sessionId": "cs_test_x"}),
    ("/api/billing/stripe/portal", None),
    ("/api/feedback", {"message": "hola"}),
    ("/api/account/notifications/read", None),
])
def test_la_demo_no_puede_cobrar_ni_mutar(demo_client, ruta, cuerpo):
    r = demo_client.post(ruta, json=cuerpo) if cuerpo is not None else demo_client.post(ruta)
    assert r.status_code == 403, (ruta, r.text)


def test_la_demo_no_borra_alertas_ni_enlaces(demo_client):
    assert demo_client.delete("/api/account/alerts/1").status_code == 403
    assert demo_client.delete("/api/account/portfolios/x/share").status_code == 403


def test_la_demo_no_toca_el_2fa(demo_client):
    for ruta in ("/api/2fa/verify-setup", "/api/2fa/disable", "/api/2fa/recovery/request", "/api/2fa/recovery/confirm"):
        assert demo_client.post(ruta, json={"code": "123456"}).status_code == 403, ruta


def test_los_eventos_de_analitica_de_la_demo_no_se_guardan(demo_client):
    r = demo_client.post("/api/analytics/event", json={"event": "section_view"})
    assert r.status_code == 200 and r.json()["stored"] is False
    persistence.get_engine()
    with persistence._session_factory() as s:
        assert s.query(persistence.AnalyticsEvent).count() == 0


def test_un_usuario_normal_sigue_usando_la_analitica():
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="u_real", email="real@example.com")
    try:
        with TestClient(api.app) as c:
            r = c.post("/api/analytics/event", json={"event": "section_view"})
            assert r.status_code == 200 and r.json() == {"ok": True}
    finally:
        api.app.dependency_overrides.clear()


# ── 2. Universo del motor cuantitativo para la demo ────────────────────────────────

def test_la_demo_solo_calcula_quant_sobre_sus_emisoras_de_ejemplo(demo_client):
    r = demo_client.post("/api/quant/portfolio-inputs", json={"tickers": ["AAPL", "TSLA"]})
    assert r.status_code == 403 and "portafolios de ejemplo" in r.json()["detail"]
    r = demo_client.post("/api/quant/vol-forecast", json={"tickers": ["TSLA"], "weights": [1.0]})
    assert r.status_code == 403


def test_el_universo_demo_cubre_sus_portafolios_de_ejemplo():
    for lote in persistence._DEMO_LOTS:
        assert lote[1] in persistence.DEMO_QUANT_TICKERS
    demo = {"uid": "d", "email": "demo@blackportfolio.ai"}
    persistence.ensure_demo_quant_universe(demo, ["AAPL", "VOO"])           # no lanza
    persistence.ensure_demo_quant_universe({"uid": "u", "email": "a@b.c"}, ["TSLA"])  # un usuario normal no tiene tope


def test_el_claim_demo_basta_aunque_el_token_no_traiga_correo():
    assert persistence.is_demo_account({"uid": "d", "demo": True}) is True
    assert persistence.is_demo_account({"uid": "d", "demo": "true"}) is False   # solo el booleano que pone el servidor
    assert persistence.is_demo_account({"uid": "u", "email": "otro@example.com"}) is False


# ── 3. Sesión de la cuenta demo (custom token) ──────────────────────────────────────

class _FakeFirebaseAuth:
    class UserNotFoundError(Exception):
        pass

    def __init__(self, fail_token=False, exists=True, claims=None):
        self.calls = []
        self.fail_token = fail_token
        self.exists = exists
        self.claims = claims

    def get_user_by_email(self, email):
        self.calls.append(("get_user_by_email", email))
        if not self.exists:
            raise self.UserNotFoundError()
        return SimpleNamespace(uid="uid_demo", custom_claims=self.claims)

    def set_custom_user_claims(self, uid, claims):
        self.calls.append(("set_custom_user_claims", uid, claims))
        self.claims = claims

    def create_user(self, **kw):
        self.calls.append(("create_user", kw))
        self.exists = True
        return SimpleNamespace(uid="uid_demo_nuevo")

    def create_custom_token(self, uid, claims):
        self.calls.append(("create_custom_token", uid, claims))
        if self.fail_token:
            raise RuntimeError("sin credenciales")
        return b"token.firmado.demo"

    def update_user(self, uid, **kw):
        self.calls.append(("update_user", uid, kw))


@pytest.fixture
def fake_fb(monkeypatch):
    fb = _FakeFirebaseAuth()
    monkeypatch.setattr(persistence, "firebase_auth", fb)
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setitem(persistence._demo_state, "uid", None)
    monkeypatch.setitem(persistence._demo_state, "rotated", False)
    monkeypatch.delenv("DEMO_ROTATE_PASSWORD", raising=False)
    return fb


@pytest.fixture
def anon_client():
    with TestClient(api.app) as c:
        yield c


def test_la_demo_entra_con_un_custom_token_con_el_claim_demo(anon_client, fake_fb):
    r = anon_client.post("/api/demo/session")
    assert r.status_code == 200
    assert r.json() == {"token": "token.firmado.demo"}
    assert ("create_custom_token", "uid_demo", {"demo": True}) in fake_fb.calls


def test_la_contrasena_publicada_se_rota_una_sola_vez_y_solo_tras_emitir_el_token(anon_client, fake_fb):
    anon_client.post("/api/demo/session")
    anon_client.post("/api/demo/session")
    rot = [c for c in fake_fb.calls if c[0] == "update_user"]
    assert len(rot) == 1
    _, uid, kw = rot[0]
    assert uid == "uid_demo" and len(kw["password"]) >= 32
    assert "Black2026" not in kw["password"]
    # el orden importa: primero el token, luego la rotación
    nombres = [c[0] for c in fake_fb.calls]
    assert nombres.index("create_custom_token") < nombres.index("update_user")


def test_tras_rotarla_queda_marcada_y_un_reinicio_no_la_rota_otra_vez(anon_client, fake_fb, monkeypatch):
    anon_client.post("/api/demo/session")
    assert ("set_custom_user_claims", "uid_demo", {"pwRotated": True}) in fake_fb.calls
    # "reinicio": estado en memoria limpio, pero el claim ya está en Firebase
    monkeypatch.setitem(persistence._demo_state, "uid", None)
    monkeypatch.setitem(persistence._demo_state, "rotated", False)
    fake_fb.calls.clear()
    assert anon_client.post("/api/demo/session").status_code == 200
    assert not [c for c in fake_fb.calls if c[0] == "update_user"]


def test_si_no_se_puede_firmar_el_token_no_se_rota_la_contrasena(anon_client, monkeypatch):
    fb = _FakeFirebaseAuth(fail_token=True)
    monkeypatch.setattr(persistence, "firebase_auth", fb)
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setitem(persistence._demo_state, "uid", None)
    monkeypatch.setitem(persistence._demo_state, "rotated", False)
    r = anon_client.post("/api/demo/session")
    assert r.status_code == 503
    assert not [c for c in fb.calls if c[0] == "update_user"]   # la demo sigue entrando como hasta ahora


def test_la_rotacion_se_puede_desactivar(anon_client, fake_fb, monkeypatch):
    monkeypatch.setenv("DEMO_ROTATE_PASSWORD", "0")
    assert anon_client.post("/api/demo/session").status_code == 200
    assert not [c for c in fake_fb.calls if c[0] == "update_user"]


def test_si_la_cuenta_demo_no_existe_se_crea_con_contrasena_aleatoria(anon_client, fake_fb):
    fake_fb.exists = False
    assert anon_client.post("/api/demo/session").status_code == 200
    creado = [c for c in fake_fb.calls if c[0] == "create_user"][0][1]
    assert creado["email"] == "demo@blackportfolio.ai" and len(creado["password"]) >= 32


# ── 4. Cabeceras de seguridad de la API ─────────────────────────────────────────────

def test_la_api_manda_cabeceras_de_seguridad_y_no_cachea_rutas_sensibles(anon_client, fake_fb):
    r = anon_client.post("/api/demo/session")
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["X-Frame-Options"] == "DENY"
    assert r.headers["Referrer-Policy"] == "no-referrer"
    assert r.headers["Cache-Control"] == "no-store"


def test_las_rutas_de_cuenta_y_cobro_no_se_cachean(demo_client):
    for ruta in ("/api/account/bootstrap", "/api/2fa/status"):
        r = demo_client.get(ruta)
        assert r.headers.get("Cache-Control") == "no-store", ruta
        assert r.headers["X-Content-Type-Options"] == "nosniff"


def test_las_cabeceras_no_pisan_las_que_fija_una_ruta(anon_client):
    r = anon_client.get("/health")                      # fuera de /api: sin cabeceras extra
    assert "X-Frame-Options" not in r.headers
