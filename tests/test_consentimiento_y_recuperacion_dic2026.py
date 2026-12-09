"""Auditoría 8-dic-2026, hallazgos 3 y 5.

3. El consentimiento (LFPDPPP) se graba aunque la beta esté cerrada y la persona aún no esté en la allowlist (alta que va directo a
   pagar, Google con código BETA-* sin canjear): POST /api/account/consent, sin allowlist pero solo con los campos del alta.
5. La recuperación del 2FA por correo se bloquea tras cambiar la contraseña; un enlace pedido antes del cambio ya no sirve.
"""
import re
import time
import urllib.parse

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

import api
import persistence
from conftest import FakeAuth, totp_now


@pytest.fixture
def auth():
    return FakeAuth(uid="uid_c5", email="c5@example.test", name="Cinco")


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)


def _perfil(uid="uid_c5"):
    with Session(persistence.get_engine()) as s:
        u = s.get(persistence.AppUser, uid)
        return dict((u.profile_data if u else None) or {})


# ── 3. Consentimiento con la beta cerrada ─────────────────────────────────────

def test_el_consentimiento_se_graba_con_la_beta_cerrada(client, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    cuerpo = {"consent": {"terms": True, "comms": True}, "fullName": "Cinco", "requestedPlan": "Advisor Pro"}
    # el PATCH normal sigue cerrado para quien no está en la allowlist…
    r = client.patch("/api/account/profile", json=cuerpo)
    assert r.status_code == 403 and r.json()["detail"] == "beta_closed"
    # …pero el consentimiento y los datos del alta tienen su propia vía
    r = client.post("/api/account/consent", json=cuerpo)
    assert r.status_code == 200, r.text
    p = _perfil()
    assert p["consentAcceptedAt"] and p["termsVersion"] and p["privacyVersion"]
    assert p["commsOptIn"] is True and p["fullName"] == "Cinco" and p["requestedPlan"] == "Advisor Pro"


def test_la_ruta_de_consentimiento_ignora_todo_lo_demas(client, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    r = client.post("/api/account/consent", json={
        "consent": {"terms": True}, "investorProfile": {"x": 1}, "lastSeen": "hoy", "billingEventAt": 9, "plan": "Advisor Pro",
    })
    assert r.status_code == 200
    p = _perfil()
    assert "investorProfile" not in p and "lastSeen" not in p and "billingEventAt" not in p and "plan" not in p
    # y la beta cerrada sigue cerrada para el resto del perfil
    assert client.get("/api/account/profile").status_code == 403


def test_la_primera_aceptacion_no_se_sobrescribe(client):
    client.post("/api/account/consent", json={"consent": {"terms": True}})
    antes = _perfil()["consentAcceptedAt"]
    time.sleep(0.01)
    client.post("/api/account/consent", json={"consent": {"terms": True, "comms": False}})
    assert _perfil()["consentAcceptedAt"] == antes


def test_la_ruta_de_consentimiento_pide_sesion(client):
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    assert client.post("/api/account/consent", json={"consent": {"terms": True}}).status_code in (401, 403)


# ── 5. Recuperación del 2FA tras cambiar la contraseña ────────────────────────

@pytest.fixture
def correos(monkeypatch):
    enviados = []
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: enviados.append((to, a, t)) or True)
    return enviados


def _activar_2fa(client):
    s = client.post("/api/2fa/setup").json()
    secret = urllib.parse.parse_qs(urllib.parse.urlparse(s["otpauthUri"]).query)["secret"][0]
    assert client.post("/api/2fa/verify-setup", json={"code": totp_now(secret)}).status_code == 200


def test_tras_cambiar_la_contrasena_no_se_puede_pedir_la_recuperacion(client, correos, monkeypatch):
    _activar_2fa(client)
    monkeypatch.setattr(api, "_password_changed_at", lambda uid: time.time() - 60)       # hace un minuto
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 403 and "contraseña" in r.json()["detail"]
    assert correos == [] and "twofaRecovery" not in _perfil()


def test_pasada_la_espera_la_recuperacion_se_abre(client, correos, monkeypatch):
    _activar_2fa(client)
    monkeypatch.setattr(api, "_password_changed_at", lambda uid: time.time() - api._RECOVERY_AFTER_PASSWORD_SECONDS - 60)
    assert client.post("/api/2fa/recovery/request").status_code == 200 and len(correos) == 1


def test_un_enlace_pedido_antes_del_cambio_de_contrasena_ya_no_sirve(client, correos, monkeypatch):
    _activar_2fa(client)
    assert client.post("/api/2fa/recovery/request").status_code == 200
    crudo = re.search(r"#recover=([A-Za-z0-9_-]+)", correos[0][2]).group(1)
    monkeypatch.setattr(api, "_password_changed_at", lambda uid: time.time() + 1)        # la contraseña cambió DESPUÉS
    r = client.post("/api/2fa/recovery/confirm", json={"token": crudo})
    assert r.status_code == 400
    with Session(persistence.get_engine()) as s:
        assert s.get(persistence.TotpCredential, "uid_c5").enabled is True                # el 2FA sigue puesto


def test_si_firebase_no_responde_la_recuperacion_falla_cerrada(client, correos, monkeypatch):
    _activar_2fa(client)
    monkeypatch.undo()   # quita el valor por defecto del conftest y deja la función real
    monkeypatch.setattr(api._fb_auth, "get_user", lambda uid: (_ for _ in ()).throw(RuntimeError("sin red")))
    monkeypatch.setattr(api, "initialize_firebase_admin", lambda: None)
    assert client.post("/api/2fa/recovery/request").status_code == 503 and correos == []


# ── Auditoría 8-dic-2026, sección 4.2 / 4.3 ───────────────────────────────────

def test_bootstrap_devuelve_el_estado_de_los_avisos_por_correo(client):
    assert client.get("/api/account/bootstrap").json()["user"]["commsOptIn"] is False
    client.patch("/api/account/profile", json={"consent": {"terms": True, "comms": True}})
    assert client.get("/api/account/bootstrap").json()["user"]["commsOptIn"] is True


def test_los_enlaces_de_correo_no_llegan_a_logs_ni_a_sentry():
    import secret_redaction as sr
    t = "GET /restablecer#codigo=abcdefghijklmnopqrstuvwxyz0123 y /login#recover=ABCDEFGHIJKLMNOPQRSTUVWXYZ_-12"
    out = sr.redact_secrets(t)
    assert "abcdefghijklmnop" not in out and "ABCDEFGHIJKLMNOP" not in out and "#codigo=" in out


def test_vol_forecast_rechaza_pesos_que_suman_mas_de_100(client, monkeypatch):
    client.get("/api/account/bootstrap")
    with persistence._session_factory() as s:
        s.get(persistence.AppUser, "uid_c5").plan = "Investor"   # el motor cuantitativo es de Investor hacia arriba
        s.commit()
    r = client.post("/api/quant/vol-forecast", json={"tickers": ["VOO", "QQQ"], "weights": [0.9, 0.9], "ccys": ["USD", "USD"]})
    assert r.status_code == 400


def test_la_ruta_publica_no_se_cachea(client):
    r = client.get("/api/public/portfolio", params={"t": "x" * 32})
    assert r.headers.get("cache-control") == "no-store"


# ── Borrado de cuenta: restos de Firestore (auditoría 9-dic-2026) ─────────────

def _firestore_falso(monkeypatch, fallo=False):
    import firebase_admin.firestore as fs
    borrados = []

    class _Col:
        def __init__(self, nombre): self.nombre = nombre
        def document(self, uid): return (self.nombre, uid)

    class _Cliente:
        def collection(self, nombre): return _Col(nombre)
        def recursive_delete(self, ref):
            if fallo:
                raise RuntimeError("PERMISSION_DENIED")
            borrados.append(ref)

    monkeypatch.setattr(fs, "client", lambda *a, **k: _Cliente())
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setenv("FIRESTORE_ERASE", "1")
    return borrados


def test_borrar_la_cuenta_borra_los_cuatro_documentos_de_firestore(client, monkeypatch):
    borrados = _firestore_falso(monkeypatch)
    client.get("/api/account/bootstrap")
    assert client.delete("/api/account").status_code == 200
    assert borrados == [("users", "uid_c5"), ("portfolios", "uid_c5"), ("hubState", "uid_c5"), ("analyzerState", "uid_c5")]
    assert _perfil() == {}   # y la fila de PostgreSQL ya no existe


def test_si_firestore_falla_la_cuenta_se_borra_igual(client, monkeypatch):
    borrados = _firestore_falso(monkeypatch, fallo=True)
    client.get("/api/account/bootstrap")
    assert client.delete("/api/account").status_code == 200
    assert borrados == []
    with Session(persistence.get_engine()) as s:
        assert s.get(persistence.AppUser, "uid_c5") is None


def test_purge_user_tambien_borra_los_documentos_de_firestore(monkeypatch):
    borrados = _firestore_falso(monkeypatch)
    with persistence._session_factory() as s:
        persistence.purge_user(s, uid="uid_purga")
    assert ("users", "uid_purga") in borrados and ("analyzerState", "uid_purga") in borrados


def test_el_cliente_ya_no_intenta_borrar_firestore_desde_el_navegador():
    import pathlib
    src = pathlib.Path(__file__).resolve().parents[1].joinpath("campo", "settings-account.js").read_text(encoding="utf-8")
    assert "collection('users').doc(" not in src


def test_el_log_de_accesos_de_uvicorn_se_redacta_sin_romper_su_formateador():
    import logging
    import secret_redaction as sr
    token = "A" * 32
    rec = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, '%s - "%s %s HTTP/%s" %d',
                            ("1.2.3.4:5", "GET", f"/api/public/portfolio?t={token}", "1.1", 404), None)
    sr._redact_record(rec)
    assert len(rec.args) == 5                                  # uvicorn desempaca 5: antes quedaba en 0
    assert token not in rec.getMessage() and "[REDACTED]" in rec.getMessage() and "404" in rec.getMessage()
    otro = logging.LogRecord("x", logging.INFO, __file__, 1, "token ?t=%s", (token,), None)
    sr._redact_record(otro)
    assert token not in otro.getMessage()


# ── Auditoría dic-2026, commit 3: recuperación del 2FA en una cuenta de menos de 24 h ──────────────────────────────

def _firebase_real(monkeypatch, creada_ms, valid_after_ms):
    """Deja la función real _password_changed_at (el conftest la fija en 0) y simula el registro de Firebase."""
    import types
    monkeypatch.undo()
    registro = types.SimpleNamespace(tokens_valid_after_timestamp=valid_after_ms,
                                     user_metadata=types.SimpleNamespace(creation_timestamp=creada_ms))
    monkeypatch.setattr(api._fb_auth, "get_user", lambda uid: registro)
    monkeypatch.setattr(api, "initialize_firebase_admin", lambda: None)


@pytest.mark.parametrize("horas", [0.01, 1, 23])
def test_una_cuenta_de_menos_de_24_h_puede_recuperar_su_2fa(client, correos, monkeypatch, horas):
    """Firebase fija tokens_valid_after = creación de la cuenta: eso NO es un cambio de contraseña. Antes, quien se registraba y
    perdía el autenticador el mismo día quedaba fuera 24 h («cambiaste tu contraseña hace poco»)."""
    ahora_ms = int(time.time() * 1000)
    creada = ahora_ms - int(horas * 3600 * 1000)
    _firebase_real(monkeypatch, creada, creada + 1_500)        # el alta deja el sello ~1.5 s después de crear
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: correos.append((to, a, t)) or True)
    _activar_2fa(client)
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 200, r.text
    assert len(correos) == 1 and re.search(r"#recover=[A-Za-z0-9_-]+", correos[0][2])


def test_una_cuenta_nueva_que_si_cambio_la_contrasena_sigue_bloqueada(client, correos, monkeypatch):
    ahora_ms = int(time.time() * 1000)
    _firebase_real(monkeypatch, ahora_ms - 3 * 3600 * 1000, ahora_ms - 60_000)   # creada hace 3 h, contraseña cambiada hace 1 min
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: correos.append((to, a, t)) or True)
    _activar_2fa(client)
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 403 and "contraseña" in r.json()["detail"] and correos == []
