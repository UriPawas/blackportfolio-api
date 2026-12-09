"""Auditoría dic-2026: administradores sin correo en el código, y App Check.

1. Ningún correo personal escrito en el código ni en las reglas; el administrador se reconoce por
   ADMIN_EMAILS (entorno, sin valor por defecto) o por el custom claim `admin: true`.
2. El actor de una acción administrativa ya no llega al usuario afectado por /api/account/export.
3. App Check: verificación opcional (off | monitor | enforce) en la ruta pública que emite sesiones demo.
"""
import pathlib

import re

import pytest
from fastapi.testclient import TestClient

import persistence
from conftest import FakeAuth

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)

from test_demo_y_cabeceras_dic2026 import _FakeFirebaseAuth  # noqa: E402

RAIZ = pathlib.Path(__file__).resolve().parent.parent


# ── 1. Sin correo en el código ──────────────────────────────────────────────────────

@pytest.mark.parametrize("archivo", ["persistence.py", "api.py", "firestore.rules", "auth.js"])
def test_ningun_correo_personal_escrito_en_el_codigo_ni_en_las_reglas(archivo):
    texto = (RAIZ / archivo).read_text(encoding="utf-8")
    assert "@gmail.com" not in texto, f"{archivo} lleva un correo personal escrito"


def test_sin_variable_de_entorno_no_hay_administradores_por_correo():
    assert persistence.ADMIN_EMAILS == set()
    assert persistence.is_admin_identity("cualquiera@example.com", True) is False


def test_is_admin_token():
    assert persistence.is_admin_token({"uid": "a", "admin": True}) is True
    assert persistence.is_admin_token({"uid": "a", "admin": "true"}) is False       # solo el booleano que pone el servidor
    assert persistence.is_admin_token({"uid": "a", "admin": 1}) is False
    assert persistence.is_admin_token({"uid": "a", "email": "x@example.com", "email_verified": True}) is False
    assert persistence.is_admin_token({"uid": "a"}) is False


def test_el_correo_de_la_lista_sigue_valiendo_si_esta_verificado(monkeypatch):
    monkeypatch.setattr(persistence, "ADMIN_EMAILS", {"jefe@example.com"})
    assert persistence.is_admin_token({"uid": "a", "email": "JEFE@example.com", "email_verified": True}) is True
    assert persistence.is_admin_token({"uid": "a", "email": "jefe@example.com", "email_verified": False}) is False


@pytest.fixture
def cliente_admin():
    auth = FakeAuth(uid="uid_admin", email="adm@example.com")
    auth.token["admin"] = True
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def test_el_claim_abre_el_panel_y_un_usuario_normal_no(cliente_admin):
    assert cliente_admin.get("/api/admin/users").status_code == 200
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="u_normal", email="n@example.com")
    assert cliente_admin.get("/api/admin/users").status_code == 403


def test_el_claim_deriva_el_rol_admin_en_la_base(cliente_admin):
    assert cliente_admin.get("/api/account/bootstrap").status_code == 200
    persistence.get_engine()
    with persistence._session_factory() as s:
        assert s.get(persistence.AppUser, "uid_admin").role == "admin"


def test_el_claim_nunca_queda_fuera_de_la_beta_cerrada(cliente_admin, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    assert cliente_admin.get("/api/account/bootstrap").status_code == 200
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="u_normal", email="n@example.com")
    r = cliente_admin.get("/api/account/bootstrap")
    assert r.status_code == 403 and r.json()["detail"] == "beta_closed"


# ── 2. El actor no llega al usuario afectado ────────────────────────────────────────

def test_cambiar_el_plan_no_escribe_el_correo_del_administrador(cliente_admin):
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.AppUser(
            firebase_uid="uid_cliente", email="cliente@example.com", email_verified=True, role="user",
            plan="Explorer", created_at=persistence.utc_now(), last_seen_at=persistence.utc_now()))
        s.commit()
    r = cliente_admin.put("/api/admin/users/uid_cliente/plan", json={"plan": "Investor"})
    assert r.status_code == 200, r.text
    with persistence._session_factory() as s:
        fila = s.query(persistence.SecurityActivity).filter_by(event="plan_changed_by_admin").one()
        assert fila.detail == "plan=Investor; by=admin" and "adm@example.com" not in fila.detail


def test_la_exportacion_no_muestra_el_actor_ni_en_filas_historicas():
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.AppUser(
            firebase_uid="uid_dueno", email="dueno@example.com", email_verified=True, role="user",
            plan="Explorer", created_at=persistence.utc_now(), last_seen_at=persistence.utc_now()))
        s.add(persistence.SecurityActivity(
            firebase_uid="uid_dueno", event="plan_changed_by_admin",
            detail="plan=Wealth Desk; by=alguien@example.com", created_at=persistence.utc_now()))
        s.add(persistence.SecurityActivity(
            firebase_uid="uid_dueno", event="2fa_enabled", detail="totp", created_at=persistence.utc_now()))
        s.commit()
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="uid_dueno", email="dueno@example.com")
    try:
        with TestClient(api.app) as c:
            r = c.get("/api/account/export")
        assert r.status_code == 200, r.text
        detalles = {a["event"]: a["detail"] for a in r.json()["securityActivity"]}
        assert detalles["plan_changed_by_admin"] == "plan=Wealth Desk"
        assert detalles["2fa_enabled"] == "totp"
        assert "alguien@example.com" not in r.text
    finally:
        api.app.dependency_overrides.clear()


def test_el_arranque_limpia_el_actor_de_las_filas_historicas_y_es_idempotente():
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.SecurityActivity(
            firebase_uid="u1", event="plan_changed_by_admin", detail="plan=Investor; by=x@example.com",
            created_at=persistence.utc_now()))
        s.add(persistence.SecurityActivity(
            firebase_uid="u2", event="portfolio_updated", detail="source=app; portfolios=1; checksum=abc",
            created_at=persistence.utc_now()))
        s.commit()
    persistence._scrub_actor_from_activity()
    persistence._scrub_actor_from_activity()
    with persistence._session_factory() as s:
        filas = {f.firebase_uid: f.detail for f in s.query(persistence.SecurityActivity).all()}
    assert filas["u1"] == "plan=Investor"
    assert filas["u2"] == "source=app; portfolios=1; checksum=abc"      # lo demás no se toca


def test_public_activity_detail():
    assert persistence._public_activity_detail("plan=X; by=a@b.c") == "plan=X"
    assert persistence._public_activity_detail("plan=X; by=a@b.c; session=cs_1") == "plan=X; session=cs_1"
    assert persistence._public_activity_detail(None) is None and persistence._public_activity_detail("") == ""


# ── 3. App Check ────────────────────────────────────────────────────────────────────

@pytest.fixture
def demo_ac(monkeypatch):
    fb = _FakeFirebaseAuth()
    monkeypatch.setattr(persistence, "firebase_auth", fb)
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setitem(persistence._demo_state, "uid", None)
    monkeypatch.setitem(persistence._demo_state, "rotated", True)
    verificados = []

    class _AC:
        @staticmethod
        def verify_token(token):
            verificados.append(token)
            if token != "token-bueno":
                raise ValueError("token no válido")
            return {"app_id": "x"}

    monkeypatch.setattr(persistence, "firebase_app_check", _AC)
    monkeypatch.setitem(persistence._appcheck_misses, "n", 0)
    with TestClient(api.app) as c:
        yield c, verificados


def test_app_check_apagado_no_pide_nada(demo_ac, monkeypatch):
    c, verificados = demo_ac
    monkeypatch.setattr(persistence, "APPCHECK_MODE", "off")
    assert c.post("/api/demo/session").status_code == 200
    assert verificados == []


def test_app_check_en_monitor_deja_pasar_pero_cuenta_los_fallos(demo_ac, monkeypatch):
    c, _ = demo_ac
    monkeypatch.setattr(persistence, "APPCHECK_MODE", "monitor")
    assert c.post("/api/demo/session").status_code == 200
    assert c.post("/api/demo/session", headers={"X-Firebase-AppCheck": "falso"}).status_code == 200
    assert persistence._appcheck_misses["n"] == 2


def test_app_check_en_enforce_rechaza_sin_token_o_con_uno_falso(demo_ac, monkeypatch):
    c, _ = demo_ac
    monkeypatch.setattr(persistence, "APPCHECK_MODE", "enforce")
    r = c.post("/api/demo/session")
    assert r.status_code == 401 and r.json()["detail"] == "app_check_required"
    assert c.post("/api/demo/session", headers={"X-Firebase-AppCheck": "falso"}).status_code == 401


def test_app_check_en_enforce_acepta_un_token_valido(demo_ac, monkeypatch):
    c, verificados = demo_ac
    monkeypatch.setattr(persistence, "APPCHECK_MODE", "enforce")
    r = c.post("/api/demo/session", headers={"X-Firebase-AppCheck": "token-bueno"})
    assert r.status_code == 200 and "token" in r.json()
    assert verificados == ["token-bueno"]


def test_el_cliente_activa_app_check_con_la_clave_de_sitio_enterprise():
    js = (RAIZ / "auth.js").read_text(encoding="utf-8")
    # clave de sitio de Fraud Defense (reCAPTCHA Enterprise), pública por diseño; el v3 clásico está obsoleto
    assert re.search(r'const APPCHECK_SITE_KEY = "6L[0-9A-Za-z_-]{30,}";', js)
    assert "new firebase.appCheck.ReCaptchaEnterpriseProvider(APPCHECK_SITE_KEY)" in js
    assert "127\.0\.0\.1|localhost" in js              # en local no se activa (haría falta un token de depuración)
    for pagina in ("login.html", "registro.html", "main.html", "main-clasico.html", "success.html"):
        assert "firebase-app-check-compat.js" in (RAIZ / pagina).read_text(encoding="utf-8"), pagina
