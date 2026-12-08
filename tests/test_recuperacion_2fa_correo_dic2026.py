"""Recuperación de la cuenta por correo (dic-2026). Sustituye a los códigos de respaldo descargables.

Quien pierde el autenticador pide un enlace a SU correo, inicia sesión con su contraseña y confirma con el enlace: con la
contraseña sola no se quita el 2FA, y con el correo solo tampoco (hace falta la sesión de Firebase)."""
import re
import urllib.parse

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

import api
import persistence
from conftest import FakeAuth, totp_now


@pytest.fixture
def auth():
    return FakeAuth(uid="uid_rec", email="dueno.recupera@example.test", name="Dueño")


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)


@pytest.fixture
def correos(monkeypatch):
    """Captura lo que saldría por SMTP. `enviado[0]` = ¿el envío tiene éxito?"""
    class Buzon(list):
        estado = {"ok": True}

    enviados = Buzon()
    enviados.estado = {"ok": True}

    def falso(to, asunto, cuerpo, html=None):
        enviados.append((to, asunto, cuerpo))
        return enviados.estado["ok"]
    monkeypatch.setattr(api, "_send_email", falso)
    return enviados


def _activar_2fa(client):
    s = client.post("/api/2fa/setup").json()
    secret = urllib.parse.parse_qs(urllib.parse.urlparse(s["otpauthUri"]).query)["secret"][0]
    v = client.post("/api/2fa/verify-setup", json={"code": totp_now(secret)})
    assert v.status_code == 200
    return secret, v.json()


def _secreto_del_enlace(cuerpo):
    m = re.search(r"/login#recover=([A-Za-z0-9_-]+)", cuerpo)
    assert m, cuerpo
    return m.group(1)


def _perfil(uid="uid_rec"):
    persistence.get_engine()
    with Session(persistence.get_engine()) as s:
        return dict(s.get(persistence.AppUser, uid).profile_data or {})


def _2fa_activo(uid="uid_rec"):
    with Session(persistence.get_engine()) as s:
        c = s.get(persistence.TotpCredential, uid)
        return bool(c and c.enabled)


def test_el_alta_del_2fa_ya_no_entrega_codigos_para_descargar(client):
    _, resp = _activar_2fa(client)
    assert resp["ok"] is True and "token" in resp
    assert "backupCodes" not in resp
    assert client.get("/api/2fa/status").json() == {"enabled": True}
    assert client.post("/api/2fa/backup-codes/regenerate", json={"code": "123456"}).status_code in (404, 405)


def test_sin_2fa_activo_no_hay_nada_que_recuperar(client, correos):
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 400 and correos == []


def test_el_enlace_llega_al_correo_de_la_cuenta_y_no_se_guarda_en_claro(client, correos):
    _activar_2fa(client)
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 200, r.text
    assert r.json()["email"] != "dueno.recupera@example.test" and "@" in r.json()["email"]   # enmascarado

    assert len(correos) == 1
    para, asunto, cuerpo = correos[0]
    assert para == "dueno.recupera@example.test" and "dos pasos" in asunto
    crudo = _secreto_del_enlace(cuerpo)
    assert "https://" in cuerpo and "#recover=" in cuerpo                      # fragmento: no viaja al servidor del sitio
    rec = _perfil()["twofaRecovery"]
    assert crudo not in str(rec) and len(rec["h"]) == 64                       # solo el hash SHA-256
    # nunca sale por la API de perfil ni por la exportación
    assert "twofaRecovery" not in client.get("/api/account/profile").json()
    assert "twofaRecovery" not in client.get("/api/account/export").text


def test_pedir_otro_enlace_al_instante_se_frena(client, correos):
    _activar_2fa(client)
    assert client.post("/api/2fa/recovery/request").status_code == 200
    assert client.post("/api/2fa/recovery/request").status_code == 429
    assert len(correos) == 1


def test_si_el_correo_no_sale_no_queda_un_enlace_vivo_ni_cooldown(client, correos):
    _activar_2fa(client)
    correos.estado["ok"] = False
    r = client.post("/api/2fa/recovery/request")
    assert r.status_code == 503
    assert "twofaRecovery" not in _perfil()
    correos.estado["ok"] = True
    assert client.post("/api/2fa/recovery/request").status_code == 200          # reintento inmediato, sin esperar


def test_con_el_enlace_correcto_se_restablece_el_2fa_y_se_vuelve_a_activar(client, correos):
    secret, _ = _activar_2fa(client)
    client.post("/api/2fa/recovery/request")
    crudo = _secreto_del_enlace(correos[0][2])

    r = client.post("/api/2fa/recovery/confirm", json={"token": crudo})
    assert r.status_code == 200 and r.json()["ok"] is True
    assert _2fa_activo() is False and "twofaRecovery" not in _perfil()
    assert len(correos) == 2 and "Se restableció" in correos[1][1]               # aviso al dueño

    # el autenticador viejo ya no sirve, y se puede dar de alta uno nuevo (antes: 409 «ya está activo»)
    assert client.post("/api/2fa/verify", json={"code": totp_now(secret)}).status_code == 400
    nuevo, _ = _activar_2fa(client)
    assert nuevo != secret and _2fa_activo() is True


def test_el_enlace_es_de_un_solo_uso(client, correos):
    _activar_2fa(client)
    client.post("/api/2fa/recovery/request")
    crudo = _secreto_del_enlace(correos[0][2])
    assert client.post("/api/2fa/recovery/confirm", json={"token": crudo}).status_code == 200
    _activar_2fa(client)
    assert client.post("/api/2fa/recovery/confirm", json={"token": crudo}).status_code == 400
    assert _2fa_activo() is True                                                 # el segundo intento no lo vuelve a quitar


@pytest.mark.parametrize("token", ["", "x", "A" * 43, "no-es-el-enlace"])
def test_un_secreto_equivocado_no_quita_nada(client, correos, token):
    _activar_2fa(client)
    client.post("/api/2fa/recovery/request")
    assert client.post("/api/2fa/recovery/confirm", json={"token": token}).status_code == 400
    assert _2fa_activo() is True and "twofaRecovery" in _perfil()               # el enlace bueno sigue vivo


def test_un_enlace_caducado_no_sirve(client, correos, monkeypatch):
    _activar_2fa(client)
    client.post("/api/2fa/recovery/request")
    crudo = _secreto_del_enlace(correos[0][2])
    ahora = api._time_module.time()
    monkeypatch.setattr(api._time_module, "time", lambda: ahora + api._RECOVERY_TTL_SECONDS + 5)
    r = client.post("/api/2fa/recovery/confirm", json={"token": crudo})
    assert r.status_code == 400 and _2fa_activo() is True


def test_el_enlace_de_otra_cuenta_no_sirve(client, correos):
    _activar_2fa(client)
    client.post("/api/2fa/recovery/request")
    crudo = _secreto_del_enlace(correos[0][2])

    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="uid_otra", email="otra@example.test")
    try:
        r = client.post("/api/2fa/recovery/confirm", json={"token": crudo})
        assert r.status_code == 400
    finally:
        api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="uid_rec", email="dueno.recupera@example.test", name="Dueño")
    assert _2fa_activo("uid_rec") is True


def test_sin_sesion_de_firebase_no_hay_recuperacion(client, correos):
    """Con solo el correo (el enlace) no basta: confirmar exige la sesión de Firebase, o sea la contraseña."""
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    r = client.post("/api/2fa/recovery/confirm", json={"token": "lo-que-sea"})
    assert r.status_code in (401, 403)
    assert client.post("/api/2fa/recovery/request").status_code in (401, 403)


# ── Cliente: ya no hay códigos de respaldo; todo se recupera por correo ───────
from pathlib import Path

_RAIZ = Path(__file__).resolve().parent.parent


def _src(nombre):
    return (_RAIZ / nombre).read_text(encoding="utf-8")


@pytest.mark.parametrize("archivo", ["login.html", "login.js", "auth.js", "campo/settings-account.js"])
def test_el_cliente_ya_no_pide_guardar_ni_descargar_codigos(archivo):
    src = _src(archivo)
    for resto in ("backupCodes", "regenerateBackupCodes", "totpSetupBackup", "otpBackup", "Descargar .txt", "códigos de respaldo", "Códigos de respaldo"):
        assert resto not in src, f"{archivo} aún menciona {resto}"


def test_la_pantalla_de_acceso_ofrece_olvide_mi_contrasena_y_perdi_mi_autenticador_por_correo():
    html, js, auth = _src("login.html"), _src("login.js"), _src("auth.js")
    assert 'id="forgotOverlay"' in html and 'id="forgotEmail"' in html and "Perdí mi autenticador: restablecerlo por correo" in html
    assert "sendPasswordReset" in js and "requestTwoFactorRecovery" in js and "confirmTwoFactorRecovery" in js
    # la contraseña olvidada responde igual exista o no la cuenta (no revela quién tiene cuenta)
    assert 'code === "auth/user-not-found") return { ok: true }' in auth
    # el secreto del enlace va en el fragmento y se borra de la barra de direcciones
    assert 'replaceState(null, "", location.pathname + location.search)' in auth


def test_el_enlace_de_recuperacion_apunta_al_login_con_el_secreto_en_el_fragmento():
    assert 'f"{FRONTEND_BASE_URL}/login#recover={raw}"' in _src("api.py")
