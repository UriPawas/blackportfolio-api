"""Bloqueadores de lanzamiento (auditoría 7-dic-2026, sección 3.1).

BLK-1: quien PAGA en Stripe no puede toparse con 403 beta_closed al entrar a la app. Checkout, /confirm y el webhook cobran
sin pasar por la allowlist; la app sí la exigía, así que el cliente pagaba y salía expulsado a login.html?beta=closed.
"""
import pytest
from fastapi.testclient import TestClient

import persistence
from conftest import FakeAuth

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)

from test_billing_webhook import (  # noqa: E402
    _checkout_event, _mock_stripe, _plan_in_db, _seed_user, _send_event, _set_profile,
)

EMAIL = "payer@example.com"


@pytest.fixture
def auth():
    return FakeAuth(uid="user_pay", email=EMAIL)


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def _in_allowlist(email: str = EMAIL):
    persistence.get_engine()
    with persistence._session_factory() as s:
        return s.get(persistence.BetaAllowlist, email)


def _boot(client):
    return client.get("/api/account/bootstrap")


def test_explorer_sigue_fuera_con_la_beta_cerrada(client, monkeypatch):
    """La regla no se afloja para quien no ha pagado."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    r = _boot(client)
    assert r.status_code == 403 and r.json()["detail"] == "beta_closed"


def test_el_cliente_que_confirma_su_pago_entra_con_la_beta_cerrada(client, monkeypatch):
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    assert _boot(client).status_code == 403          # antes de pagar: fuera

    _mock_stripe(monkeypatch)
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_1"})
    assert r.status_code == 200, r.text

    assert _boot(client).status_code == 200          # «Ir a mi portafolio» ya no expulsa
    fila = _in_allowlist()
    assert fila is not None and fila.added_by == "stripe" and "Advisor Pro" in (fila.note or "")


def test_el_webhook_de_checkout_tambien_da_acceso(client, monkeypatch):
    """El cliente puede cerrar la pestaña antes de /confirm: lo cubre el webhook firmado."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    r = _send_event(client, _checkout_event("evt_blk1", "user_pay", "Investor"))
    assert r.status_code == 200, r.text
    assert _in_allowlist() is not None
    assert _boot(client).status_code == 200


def test_confirm_y_webhook_juntos_no_chocan_por_la_clave(client, monkeypatch):
    """Los dos llegan casi a la vez: el alta es idempotente (ON CONFLICT DO NOTHING), sin 500 ni duplicados."""
    _seed_user(client)
    _mock_stripe(monkeypatch)
    assert _send_event(client, _checkout_event("evt_a", "user_pay", "Advisor Pro")).status_code == 200
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_1"})
    assert r.status_code == 200, r.text
    assert _in_allowlist() is not None


def test_quien_cancela_conserva_el_acceso_a_su_cuenta(client, monkeypatch):
    """Si al terminar la suscripción lo sacáramos, quedaría fuera de la app con su portafolio adentro (sin poder exportarlo
    ni borrar la cuenta)."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    _send_event(client, _checkout_event("evt_pago", "user_pay", "Advisor Pro"))
    _send_event(client, {
        "id": "evt_baja", "object": "event", "type": "customer.subscription.deleted",
        "data": {"object": {"object": "subscription", "id": "sub_test_123",
                            "customer": "cus_test_123", "metadata": {"uid": "user_pay"}}},
    })
    assert _plan_in_db("user_pay") == "Explorer"
    assert _boot(client).status_code == 200


def test_el_plan_vivo_basta_aunque_falte_la_fila_de_la_allowlist(client, monkeypatch):
    """Defensa en profundidad: un cliente anterior a esta corrección (pagó y nunca se dio de alta) entra por su plan."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    persistence.get_engine()
    with persistence._session_factory() as s:
        u = s.get(persistence.AppUser, "user_pay")
        u.plan = "Investor"
        u.profile_data = {"billingStatus": "active"}
        s.commit()
    assert _in_allowlist() is None
    assert _boot(client).status_code == 200


@pytest.mark.parametrize("estado", ["beta", "canceled", "unpaid", "beta_expired", None])
def test_un_plan_sin_suscripcion_viva_no_abre_la_beta(client, monkeypatch, estado):
    """El plan solo cuenta con una suscripción viva: un acceso de beta con caducidad o una baja no son clientes."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    persistence.get_engine()
    with persistence._session_factory() as s:
        u = s.get(persistence.AppUser, "user_pay")
        u.plan = "Investor"
        u.profile_data = {"billingStatus": estado} if estado else {}
        s.commit()
    r = _boot(client)
    assert r.status_code == 403 and r.json()["detail"] == "beta_closed"


def test_las_rutas_de_mercado_tambien_dejan_pasar_al_cliente(client, monkeypatch):
    """require_verified_session (datos de mercado) usa la misma regla que require_2fa."""
    _seed_user(client)
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    _set_profile("user_pay", billingStatus="trialing")
    persistence.get_engine()
    with persistence._session_factory() as s:
        u = s.get(persistence.AppUser, "user_pay")
        u.plan = "Wealth Desk"
        s.commit()
        assert persistence.is_beta_allowed(s, EMAIL, False, "user_pay") is True
        assert persistence.is_beta_allowed(s, EMAIL, False, None) is False     # sin uid no hay a quién mirar
        assert persistence.is_beta_allowed(s, "otro@example.com", False, "nadie") is False


# ── BLK-2: las páginas legales publicadas ─────────────────────────────────────

import re
from datetime import timedelta
from pathlib import Path

_RAIZ = Path(__file__).resolve().parent.parent


def _html(nombre: str) -> str:
    return (_RAIZ / nombre).read_text(encoding="utf-8")


@pytest.mark.parametrize("pagina", ["privacy.html", "terms.html"])
def test_los_buzones_legales_son_del_dominio_publico(pagina):
    """privacy@/legal@blackportfolio.ai nunca existieron: el contacto es del dominio que sirve el sitio."""
    html = _html(pagina)
    assert "@blackportfolio.ai" not in html
    assert re.search(r"(privacidad|legal)@portify\.lat", html)


def test_la_autoridad_es_la_sabg_y_no_el_inai():
    html = _html("privacy.html")
    assert "SABG" in html and "gob.mx/buengobierno" in html
    assert "home.inai.org.mx" not in html          # el INAI fue extinguido en 2025
    assert "sustituyó al INAI" in html             # solo se nombra para explicar el cambio


def test_no_hay_garantia_ni_devoluciones_y_ningun_texto_publico_dice_lo_contrario():
    """Decisión del dueño (7-dic): sin garantía de 14 días y sin reembolsos. Planes, landing y términos dicen lo mismo."""
    for pagina in ("planes.html", "index.html", "terms.html", "privacy.html"):
        assert "14 días de garantía" not in _html(pagina), pagina
        assert "Garantía de 14 días" not in _html(pagina), pagina
    for pagina in ("planes.html", "index.html"):
        assert "no incluyen garantía ni devoluciones" in _html(pagina)
    terms = _html("terms.html")
    assert "No hay devoluciones ni garantía" in terms and "reembolsamos" not in terms


def test_el_aviso_ya_no_dice_que_el_totp_va_en_claro_ni_promete_una_purga_inexistente():
    html = _html("privacy.html")
    assert "no ciframos el" not in html.lower() and "Tampoco ciframos" not in html
    assert "cifrado en reposo" in html            # Fernet, TOTP_ENCRYPTION_KEY obligatoria en producción
    assert "todavía no está implementada" not in html


def test_las_paginas_legales_no_llevan_banner_de_pendiente_ni_huecos_en_rojo():
    """Sin razón social todavía: va como supuesto en texto normal, sin avisar que «no se puede publicar» (era redundante)."""
    for pagina in ("privacy.html", "terms.html"):
        html = _html(pagina)
        assert "legal__warning" not in html and 'class="gap"' not in html and "todavía no se puede publicar" not in html
    privacy = _html("privacy.html")
    assert "[razón social por definir]" in privacy and "[domicilio por definir]" in privacy
    assert "7 de diciembre de 2026" in privacy and "pendiente de publicación" not in privacy


def test_la_analitica_de_uso_se_purga_a_los_12_meses():
    """El aviso (§9) promete eliminar los eventos de analítica a los 12 meses."""
    persistence.get_engine()
    ahora = persistence.utc_now()
    with persistence._session_factory() as s:
        s.query(persistence.AnalyticsEvent).delete()
        for dias in (10, 364, 366, 800):
            s.add(persistence.AnalyticsEvent(firebase_uid="u", event=f"e{dias}", created_at=ahora - timedelta(days=dias)))
        s.commit()
        assert persistence.purge_old_analytics(s) == 2
        assert sorted(e.event for e in s.query(persistence.AnalyticsEvent).all()) == ["e10", "e364"]
        s.query(persistence.AnalyticsEvent).delete()
        s.commit()


# ── BLK-3: el selector de plan de Google, con los tokens de Campo ─────────────

def test_el_selector_de_plan_usa_los_tokens_de_campo_y_se_puede_reabrir():
    js = _html("plan-picker.js")
    for viejo in ("--surface", "--border", "--muted"):
        assert viejo not in js, f"{viejo} no existe en Campo: caía al fondo oscuro con texto oscuro en el tema claro"
    for token in ("--s1", "--line", "--text-2", "--primary", "--on-primary"):
        assert f"var({token}" in js
    # cleanup() debe soltar `injected`: sin eso el modal no volvía a abrirse tras cerrarlo
    cleanup = js[js.index("function cleanup()"):]
    assert "injected = false" in cleanup.split("}")[0]
