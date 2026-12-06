"""Página de suscripción activa (success.html): el plan que confirma el servidor es el que Stripe cobra.

La página muestra lo que devuelve POST /api/billing/stripe/confirm y, con el perfil del servidor (GET
/api/account/profile), el ciclo y la renovación. Estas pruebas fijan, para los tres planes de pago y los dos
ciclos, que el plan sale del PRECIO vivo de la suscripción (no del metadata del recibo ni de nada que mande el
navegador) y que el perfil que lee la página lo refleja.
"""
import pytest
from fastapi.testclient import TestClient

import persistence
from conftest import FakeAuth

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)

from test_billing_webhook import _mock_stripe, _plan_in_db, _profile, _seed_user  # noqa: E402


@pytest.fixture
def client():
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="user_pay", email="payer@example.com")
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def _precio(plan, ciclo):
    return {
        "id": "price_x", "currency": "usd",
        "unit_amount": api.PLAN_PRICES[plan][ciclo],
        "recurring": {"interval": "year" if ciclo == "yearly" else "month"},
    }


@pytest.mark.parametrize("plan", ["Investor", "Advisor Pro", "Wealth Desk"])
@pytest.mark.parametrize("ciclo", ["monthly", "yearly"])
def test_confirm_devuelve_el_plan_que_stripe_cobra_y_el_perfil_lo_refleja(client, monkeypatch, plan, ciclo):
    _seed_user(client)
    fin = 1_830_000_000
    # el recibo del checkout dice OTRO plan (como si alguien intentara engañar a la página): manda el precio vivo
    _mock_stripe(
        monkeypatch,
        checkout={"metadata": {"plan": "Investor" if plan != "Investor" else "Wealth Desk", "billing_cycle": "monthly"}},
        subscription={"items": {"data": [{"price": _precio(plan, ciclo)}]}, "current_period_end": fin},
    )
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_test_abcdef123456"})
    assert r.status_code == 200, r.text
    assert r.json() == {"plan": plan, "checkoutReady": True}
    assert _plan_in_db("user_pay") == plan

    # lo que lee la página después (auth.syncFromFirestore → GET /api/account/profile)
    perfil = client.get("/api/account/profile").json()
    assert perfil["plan"] == plan and perfil["selectedPlan"] == plan
    assert perfil["billingCycle"] == ciclo
    assert perfil["billingCurrentPeriodEnd"] == fin
    assert perfil["billingStatus"] == "active"
    # y lo que nunca debe llegarle al navegador
    assert "stripeCustomerId" not in perfil and "stripeSubscriptionId" not in perfil
    assert "pendingCheckout" not in perfil and "pendingCheckout" not in _profile("user_pay")


def test_el_plan_no_depende_de_nada_que_mande_el_navegador(client, monkeypatch):
    """El cuerpo solo lleva sessionId: un `plan` extra se ignora."""
    _seed_user(client)
    _mock_stripe(monkeypatch, subscription={"items": {"data": [{"price": _precio("Investor", "monthly")}]}})
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_test_abcdef123456", "plan": "Wealth Desk"})
    assert r.status_code == 200 and r.json()["plan"] == "Investor"
    assert _plan_in_db("user_pay") == "Investor"


def test_la_pagina_lee_los_mismos_planes_que_el_backend():
    """campo-landing-data.js (de donde la página saca lo que incluye cada plan) y PLAN_PRICES no se desfasan."""
    import pathlib
    import re
    js = (pathlib.Path(__file__).resolve().parent.parent / "campo-landing-data.js").read_text(encoding="utf-8")
    filas = re.findall(r"name: '([^']+)',\s+tag: '[^']*',\s+usd: (\d+),\s+usdYear: (\d+)", js)
    assert {n for n, _, _ in filas} == {"Explorer", "Investor", "Advisor Pro", "Wealth Desk"}
    for nombre, usd, usd_anual in filas:
        assert int(usd) * 100 == api.PLAN_PRICES[nombre]["monthly"], nombre
        assert int(usd_anual) * 12 * 100 == api.PLAN_PRICES[nombre]["yearly"], nombre   # la página muestra US$ al año = usdYear × 12
