"""Contraseña olvidada por correo (dic-2026) y el contenido de los correos de recuperación.

El servidor genera el enlace con el Admin SDK y lo manda desde portify.lat a una página propia (/restablecer). La respuesta es la
misma exista o no la cuenta; lo que se prueba aquí es eso, el contenido de los correos y que lleguen como multipart con las cabeceras
que los filtros de spam esperan."""
import email
import smtplib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from firebase_admin import auth as firebase_auth

import api
import correo

RAIZ = Path(__file__).resolve().parent.parent
OOB = "AbCdEfGhIjKlMnOpQrStUvWx0123456789"
LINK_FIREBASE = f"https://portify-6467f.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode={OOB}&apiKey=k&lang=en"


@pytest.fixture
def client():
    api._PW_RESET_SEEN.clear()
    with TestClient(api.app) as c:
        yield c
    api._PW_RESET_SEEN.clear()


@pytest.fixture
def firebase(monkeypatch):
    """Firebase Admin simulado: `cuentas` = {correo: proveedores}. Registra los correos que saldrían por SMTP."""
    estado = SimpleNamespace(cuentas={}, enviados=[], smtp_ok=True, deshabilitadas=set())

    def get_user_by_email(e):
        if e not in estado.cuentas:
            raise firebase_auth.UserNotFoundError("sin cuenta")
        return SimpleNamespace(disabled=e in estado.deshabilitadas,
                               provider_data=[SimpleNamespace(provider_id=p) for p in estado.cuentas[e]])

    def enviar(to, asunto, texto, html=None):
        estado.enviados.append(SimpleNamespace(to=to, asunto=asunto, texto=texto, html=html))
        return estado.smtp_ok

    monkeypatch.setattr(api, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(api._fb_auth, "get_user_by_email", get_user_by_email)
    monkeypatch.setattr(api._fb_auth, "generate_password_reset_link", lambda e, *a, **k: LINK_FIREBASE)
    monkeypatch.setattr(api, "_send_email", enviar)
    return estado


def _pedir(client, correo_):
    return client.post("/api/auth/password-reset", json={"email": correo_})


# ── El endpoint ───────────────────────────────────────────────────────────────

def test_quien_tiene_contrasena_recibe_un_enlace_a_la_pagina_propia(client, firebase):
    firebase.cuentas["ana@example.com"] = ["password"]
    r = _pedir(client, "ana@example.com")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert len(firebase.enviados) == 1
    m = firebase.enviados[0]
    assert m.to == "ana@example.com" and m.asunto == "Crea una contraseña nueva"
    enlace = f"{api.FRONTEND_BASE_URL}/restablecer#codigo={OOB}"
    assert enlace in m.texto and enlace in m.html                       # el código va en el FRAGMENTO, no en la consulta
    assert "firebaseapp.com" not in m.texto and "apiKey" not in m.texto   # nada del enlace feo de Firebase


def test_sin_cuenta_la_respuesta_es_identica_y_no_sale_ningun_correo(client, firebase):
    firebase.cuentas["ana@example.com"] = ["password"]
    existe = _pedir(client, "ana@example.com")
    no_existe = _pedir(client, "nadie@example.com")
    assert (existe.status_code, existe.json()) == (no_existe.status_code, no_existe.json()) == (200, {"ok": True})
    assert [m.to for m in firebase.enviados] == ["ana@example.com"]


def test_la_cuenta_que_solo_entra_con_google_recibe_un_aviso_sin_enlace_de_restablecimiento(client, firebase):
    firebase.cuentas["gus@example.com"] = ["google.com"]
    assert _pedir(client, "gus@example.com").json() == {"ok": True}
    m = firebase.enviados[0]
    assert m.asunto == "Tu cuenta de Portify entra con Google"
    assert "restablecer#codigo" not in m.texto and "Continuar con Google" in m.texto


def test_la_cuenta_con_google_y_contrasena_recibe_el_enlace(client, firebase):
    firebase.cuentas["mix@example.com"] = ["google.com", "password"]
    _pedir(client, "mix@example.com")
    assert "restablecer#codigo" in firebase.enviados[0].texto


def test_cuenta_deshabilitada_o_demo_no_reciben_nada(client, firebase):
    firebase.cuentas["off@example.com"] = ["password"]
    firebase.deshabilitadas.add("off@example.com")
    firebase.cuentas[api.DEMO_LOGIN_EMAIL.lower()] = ["password"]
    assert _pedir(client, "off@example.com").status_code == 200
    assert _pedir(client, api.DEMO_LOGIN_EMAIL).status_code == 200
    assert firebase.enviados == []


@pytest.mark.parametrize("malo", ["", "   ", "sin-arroba", "a@b", "a b@c.com", "@x.com", "x@.com"])
def test_un_correo_mal_formado_se_rechaza(client, firebase, malo):
    assert _pedir(client, malo).status_code == 400 and firebase.enviados == []


def test_el_correo_se_normaliza_y_un_segundo_pedido_en_un_minuto_no_manda_otro(client, firebase):
    firebase.cuentas["ana@example.com"] = ["password"]
    assert _pedir(client, "  Ana@Example.com ").status_code == 200
    assert _pedir(client, "ana@example.com").status_code == 200          # misma respuesta, sin segundo correo
    assert len(firebase.enviados) == 1


def test_si_el_smtp_o_firebase_fallan_el_cliente_sigue_recibiendo_lo_mismo(client, firebase, monkeypatch):
    firebase.cuentas["ana@example.com"] = ["password"]
    firebase.smtp_ok = False
    assert _pedir(client, "ana@example.com").json() == {"ok": True}
    api._PW_RESET_SEEN.clear()

    def revienta(e):
        raise RuntimeError("Firebase caído")
    monkeypatch.setattr(api._fb_auth, "get_user_by_email", revienta)
    assert _pedir(client, "ana@example.com").json() == {"ok": True}


def test_el_enfriamiento_no_crece_sin_limite(client, firebase):
    for i in range(api._PW_RESET_MAX + 50):
        api._pw_reset_en_enfriamiento(f"u{i}@example.com")
    assert len(api._PW_RESET_SEEN) <= api._PW_RESET_MAX + 1


# ── El contenido de los correos ───────────────────────────────────────────────

@pytest.mark.parametrize("fabrica,arg", [
    (correo.recuperar_2fa, "https://portify.lat/login#recover=XYZ"),
    (correo.restablecer_password, "https://portify.lat/restablecer#codigo=XYZ"),
    (correo.cuenta_google, "https://portify.lat/login"),
    (correo.aviso_2fa_restablecido, None),
])
def test_cada_correo_trae_asunto_texto_y_html_coherentes(fabrica, arg):
    asunto, texto, html = fabrica(arg) if arg else fabrica()
    assert asunto and "!" not in asunto and asunto != asunto.upper()
    assert texto.count("\n") > 3 and "Portify" in texto                     # saltos de linea reales, no "\n" literal
    assert html.startswith("<!DOCTYPE html>") and 'lang="es"' in html
    assert "<script" not in html.lower() and "<img" not in html.lower()    # sin imagenes remotas ni pixeles de rastreo
    if arg:
        assert arg in texto and arg in html
    # un solo enlace de accion (el boton) y el del pie del sitio; el aviso, que no pide hacer nada, solo lleva el del pie
    assert html.count("href=") == (2 if arg else 1)


def test_el_enlace_se_escapa_en_el_html_y_no_en_el_texto():
    peligroso = 'https://portify.lat/x?a=1&b="2"<script>'
    _, texto, html = correo.recuperar_2fa(peligroso)
    assert peligroso in texto
    assert peligroso not in html and "&amp;" in html and "&quot;" in html and "&lt;script&gt;" in html


def test_el_correo_del_2fa_usa_la_plantilla_y_manda_html(monkeypatch):
    import persistence
    from conftest import FakeAuth
    enviados = []
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: enviados.append((to, a, t, h)) or True)
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="u_tpl", email="tpl@example.com")
    try:
        with TestClient(api.app) as c:
            from conftest import totp_now
            import urllib.parse
            s = c.post("/api/2fa/setup").json()
            secret = urllib.parse.parse_qs(urllib.parse.urlparse(s["otpauthUri"]).query)["secret"][0]
            assert c.post("/api/2fa/verify-setup", json={"code": totp_now(secret)}).status_code == 200
            assert c.post("/api/2fa/recovery/request").status_code == 200
    finally:
        api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    to, asunto, texto, html = enviados[0]
    assert asunto == "Restablece tu verificación en dos pasos" and html and "#recover=" in html and "#recover=" in texto


# ── El envío SMTP ─────────────────────────────────────────────────────────────

class _SMTPFalso:
    ultimo = None

    def __init__(self, host, port, timeout=None, **kw):
        _SMTPFalso.ultimo = self
        self.host, self.port, self.enviado = host, port, None

    def __enter__(self): return self
    def __exit__(self, *a): return False
    def ehlo(self): pass
    def starttls(self, context=None): self.tls = True
    def login(self, u, p): self.login_ok = (u, p)
    def send_message(self, msg): self.enviado = msg


def test_el_correo_sale_multipart_con_date_message_id_y_marca_de_automatico(monkeypatch):
    monkeypatch.setattr(smtplib, "SMTP", _SMTPFalso)
    monkeypatch.setenv("SMTP_HOST", "smtp.ejemplo.test")
    monkeypatch.setenv("SMTP_PORT", "587")
    monkeypatch.setenv("SMTP_USER", "u")
    monkeypatch.setenv("SMTP_PASS", "p")
    monkeypatch.setenv("SMTP_FROM", "Portify <no-reply@portify.lat>")
    monkeypatch.setenv("SMTP_REPLY_TO", "soporte@portify.lat")
    asunto, texto, html = correo.restablecer_password("https://portify.lat/restablecer#codigo=XYZ")
    assert api._send_email("ana@example.com", asunto, texto, html) is True
    msg = _SMTPFalso.ultimo.enviado
    assert msg.is_multipart() and msg.get_content_type() == "multipart/alternative"
    tipos = [p.get_content_type() for p in msg.iter_parts()]
    assert tipos == ["text/plain", "text/html"]
    assert msg["From"] == "Portify <no-reply@portify.lat>" and msg["Reply-To"] == "soporte@portify.lat"
    assert msg["Date"] and msg["Message-ID"].endswith("@portify.lat>")
    assert msg["Auto-Submitted"] == "auto-generated"


def test_sin_html_el_envio_sigue_siendo_de_texto_simple_como_las_alertas(monkeypatch):
    monkeypatch.setattr(smtplib, "SMTP", _SMTPFalso)
    monkeypatch.setenv("SMTP_HOST", "smtp.ejemplo.test")
    monkeypatch.setenv("SMTP_FROM", "Portify <no-reply@portify.lat>")
    assert api._send_email("ana@example.com", "Alerta", "cuerpo") is True
    assert not _SMTPFalso.ultimo.enviado.is_multipart()


# ── La página nueva ───────────────────────────────────────────────────────────

def _src(nombre):
    return (RAIZ / nombre).read_text(encoding="utf-8")


def test_la_pagina_de_restablecer_no_se_indexa_ni_filtra_el_referer():
    html = _src("restablecer.html")
    assert 'name="robots" content="noindex, nofollow"' in html and 'name="referrer" content="no-referrer"' in html
    assert "|restablecer|" in _src("firebase.json")


def test_la_pagina_lee_el_codigo_del_fragmento_y_lo_quita_de_la_barra():
    js = _src("restablecer.js")
    assert "codigo=" in js and "location.hash" in js
    assert "history.replaceState(null, '', location.pathname + location.search)" in js
    assert "verifyPasswordResetCode" in js and "confirmPasswordReset" in js
    assert "fetch(" not in js                                              # el código solo va a Firebase, nunca a nuestro servidor


def test_el_cliente_pide_el_enlace_al_servidor_y_solo_si_este_no_responde_usa_firebase():
    auth = _src("auth.js")
    assert 'API_BASE + "/auth/password-reset"' in auth
    i = auth.index("async function sendPasswordReset(email)")
    assert "_sendFirebasePasswordReset(addr)" in auth[i:i + 1400]
