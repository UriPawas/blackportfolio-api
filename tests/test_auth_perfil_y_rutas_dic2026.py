"""Regresiones de la auditoría de bypass de 2FA / correo verificado / beta cerrada (dic-2026).

1. GET/PATCH /api/account/profile exigen el segundo factor (y la beta), como el resto de los datos de la cuenta.
2. Las rutas de mercado (_REQUIRE_LOGIN), varias con cuota de proveedores de pago, exigen correo verificado y beta
   abierta, pero NO el segundo factor (Campo las llama solo con el Bearer de Firebase).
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
def auth():
    return FakeAuth(uid="user_aut", email="aut@example.com")


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def _activar_2fa(uid):
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.TotpCredential(
            firebase_uid=uid, secret="JBSWY3DPEHPK3PXP", pending_secret=None, enabled=True,
            created_at=persistence.utc_now(), updated_at=persistence.utc_now()))
        s.commit()


# ── 1. Perfil ────────────────────────────────────────────────────────────────────

def test_el_perfil_de_una_cuenta_con_2fa_exige_el_token_del_segundo_factor(client):
    """Quien solo tuviera la contraseña leía y sobrescribía el perfil sin superar el TOTP."""
    assert client.patch("/api/account/profile", json={"fullName": "Ana"}).status_code == 200   # crea la cuenta
    _activar_2fa("user_aut")

    r = client.get("/api/account/profile")
    assert r.status_code == 403 and r.json()["detail"] == "2fa_required"
    r = client.patch("/api/account/profile", json={"fullName": "Intruso"})
    assert r.status_code == 403 and r.json()["detail"] == "2fa_required"

    h = {"X-2FA-Token": persistence.issue_2fa_token("user_aut")}
    assert client.get("/api/account/profile", headers=h).json()["fullName"] == "Ana"            # no se pisó
    assert client.patch("/api/account/profile", json={"fullName": "Ana B"}, headers=h).status_code == 200
    assert client.get("/api/account/profile", headers=h).json()["fullName"] == "Ana B"


def test_el_alta_sin_2fa_sigue_pudiendo_escribir_su_perfil(client):
    """El alta escribe el perfil antes de activar el 2FA y antes de verificar el correo: no se rompe."""
    client.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(
        uid="user_nuevo", email="nuevo@example.com", email_verified=False)
    assert client.patch("/api/account/profile", json={"fullName": "Nuevo"}).status_code == 200
    assert client.get("/api/account/profile").json()["fullName"] == "Nuevo"


def test_el_perfil_respeta_la_beta_cerrada(client, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    for r in (client.get("/api/account/profile"), client.patch("/api/account/profile", json={"fullName": "X"})):
        assert r.status_code == 403 and r.json()["detail"] == "beta_closed"


def test_la_cuenta_demo_sigue_siendo_de_solo_lectura_en_el_perfil():
    demo = FakeAuth(uid="user_demo", email="demo@blackportfolio.ai")
    api.app.dependency_overrides[persistence.verify_firebase_user] = demo
    try:
        with TestClient(api.app) as c:
            assert c.patch("/api/account/profile", json={"fullName": "Demo"}).status_code == 403
            assert c.get("/api/account/profile").status_code == 200
    finally:
        api.app.dependency_overrides.clear()


# ── 2. Rutas de mercado ───────────────────────────────────────────────────────────

@pytest.fixture
def sin_red(monkeypatch):
    """Ninguna prueba sale a Yahoo: la llamada saliente devuelve una respuesta vacía válida."""
    llamadas = []

    def get(*a, **k):
        llamadas.append(a)
        return SimpleNamespace(status_code=200, json=lambda: {"quotes": []}, text="{}")
    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    return llamadas


def test_las_rutas_de_mercado_exigen_correo_verificado(client, auth, sin_red):
    """Cuentas desechables sin verificar el correo agotaban las cuotas de RapidAPI, Pexels y Banxico."""
    auth.token["email_verified"] = False
    for ruta in ("/api/search?q=aapl", "/api/news/AAPL", "/api/ticker-logo/AAPL", "/api/report/imagery",
                 "/api/risk-free-rate", "/api/inflation", "/api/bond/MX0MGO0000H9", "/api/intraday/AAPL"):
        r = client.get(ruta)
        assert r.status_code == 403 and r.json()["detail"] == "email_verification_required", f"{ruta} -> {r.status_code}"
    assert sin_red == [], "no debe llegar a ningún proveedor"


def test_las_rutas_de_mercado_con_correo_verificado_pasan_el_guardia(client, auth, sin_red):
    r = client.get("/api/search?q=aapl")
    assert r.status_code == 200, r.text


def test_la_cuenta_exenta_de_verificacion_pasa_el_guardia(client, auth, sin_red):
    """La demo (y soporte) están exentas, igual que en el resto de la API."""
    auth.token.update(email="demo@blackportfolio.ai", email_verified=False)
    assert client.get("/api/search?q=aapl").status_code == 200


def test_las_rutas_de_mercado_respetan_la_beta_cerrada(client, auth, sin_red, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    r = client.get("/api/search?q=aapl")
    assert r.status_code == 403 and r.json()["detail"] == "beta_closed"
    assert sin_red == []

    persistence.get_engine()
    with persistence._session_factory() as s:       # en la lista de invitados, pasa
        s.add(persistence.BetaAllowlist(email="aut@example.com", added_by="t", note="", created_at=persistence.utc_now()))
        s.commit()
    assert client.get("/api/search?q=aapl").status_code == 200


def test_las_rutas_de_mercado_no_exigen_el_segundo_factor(client, auth, sin_red):
    """Campo las llama solo con el Bearer de Firebase: exigir X-2FA-Token las apagaría para todo usuario con 2FA."""
    client.patch("/api/account/profile", json={"fullName": "Ana"})
    _activar_2fa("user_aut")
    assert client.get("/api/search?q=aapl").status_code == 200


def test_las_rutas_publicas_siguen_publicas():
    """index.html y p.html no tienen sesión: /health, /api/prices, /api/chart, /api/logo y el enlace público."""
    from test_seguridad_llaves_logs_bd import PUBLICOS, _exige_sesion
    rutas = {r.path: r for r in api.app.routes if getattr(r, "dependant", None) is not None and "GET" in r.methods}
    for ruta in PUBLICOS & set(rutas):
        assert not _exige_sesion(rutas[ruta]), ruta
