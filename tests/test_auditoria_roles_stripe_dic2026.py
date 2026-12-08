"""Regresiones de la auditoría de roles, Stripe y aislamiento de datos (dic-2026).

Cada caso reproduce un hallazgo del informe: S-1 (el portal cambia el precio, no el
metadata), S-2 (replay de un session_id viejo), doble checkout, funciones de pago sin
validar en servidor, exportación con ids de Stripe, y borrado de cuenta que dejaba
huérfanas las tablas y la suscripción viva. Stripe va simulado; la base es SQLite.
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
    _checkout_event, _mock_stripe, _plan_in_db, _profile, _seed_user,
    _send_event, _set_profile,
)
from test_billing_hardening import _subscription_event  # noqa: E402


@pytest.fixture
def auth():
    return FakeAuth(uid="user_pay", email="payer@example.com")


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def _price(amount, interval, pid="price_x"):
    return {"id": pid, "unit_amount": amount, "currency": "usd", "recurring": {"interval": interval}}


def _items(price):
    return {"data": [{"price": price}]}


def _set_plan(uid, plan):
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.get(persistence.AppUser, uid).plan = plan
        s.commit()


# ── S-1: el plan sale del PRECIO, no del metadata que el portal no actualiza ───

def test_portal_sube_de_plan_y_el_webhook_lo_sigue(client):
    """Investor → Wealth Desk en el portal: Stripe cobra 129 USD pero el metadata de la
    suscripción sigue diciendo "Investor". Antes el cliente pagaba el plan alto y se quedaba en el medio."""
    _seed_user(client)
    _send_event(client, _checkout_event("evt_i", "user_pay", "Investor"))
    assert _plan_in_db("user_pay") == "Investor"

    _send_event(client, _subscription_event(
        "evt_sube", metadata={"uid": "user_pay", "plan": "Investor"},   # metadata viejo
        items=_items(_price(12900, "month"))))
    assert _plan_in_db("user_pay") == "Wealth Desk"
    assert _profile("user_pay")["billingCycle"] == "monthly"


def test_portal_baja_de_plan_y_el_webhook_lo_sigue(client):
    """Wealth Desk → Investor: antes conservaba el plan más alto indefinidamente."""
    _seed_user(client)
    _send_event(client, _checkout_event("evt_w", "user_pay", "Wealth Desk"))
    _send_event(client, _subscription_event(
        "evt_baja", metadata={"uid": "user_pay", "plan": "Wealth Desk"},
        items=_items(_price(1900, "month"))))
    assert _plan_in_db("user_pay") == "Investor"


def test_el_ciclo_anual_se_reconoce_por_importe_e_intervalo(client):
    _seed_user(client)
    _send_event(client, _subscription_event(
        "evt_anual", metadata={"uid": "user_pay", "plan": "Investor"},
        items=_items(_price(56400, "year"))))
    assert _plan_in_db("user_pay") == "Advisor Pro"
    assert _profile("user_pay")["billingCycle"] == "yearly"


def test_precio_del_catalogo_por_id_fijo(client, monkeypatch):
    """Con IDs de catálogo (STRIPE_PRICE_*) el plan sale del ID aunque el importe no coincida."""
    monkeypatch.setenv("STRIPE_PRICE_ADVISOR_PRO_MONTHLY", "price_catalogo_adv")
    _seed_user(client)
    _send_event(client, _subscription_event(
        "evt_cat", metadata={"uid": "user_pay", "plan": "Investor"},
        items=_items({"id": "price_catalogo_adv", "unit_amount": 777, "currency": "usd",
                      "recurring": {"interval": "month"}})))
    assert _plan_in_db("user_pay") == "Advisor Pro"


def test_precio_desconocido_no_degrada_ni_inventa_un_plan(client):
    _seed_user(client)
    _send_event(client, _checkout_event("evt_p", "user_pay", "Advisor Pro"))
    _send_event(client, _subscription_event(
        "evt_raro", metadata={"uid": "user_pay", "plan": "Investor"},
        items=_items(_price(4242, "month"))))
    assert _plan_in_db("user_pay") == "Advisor Pro"


# ── S-2: replay de un session_id viejo tras bajar de plan ──────────────────────

def test_confirm_usa_el_precio_vivo_y_no_el_recibo_historico(client, monkeypatch):
    """Contrató Wealth Desk, bajó a Investor (la suscripción sigue "active") y reenvía su
    session_id viejo: antes recuperaba Wealth Desk pagando Investor."""
    _seed_user(client)
    _mock_stripe(monkeypatch,
                 checkout={"metadata": {"plan": "Wealth Desk", "billing_cycle": "monthly"}},
                 subscription={"items": _items(_price(1900, "month"))})
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_viejo"})
    assert r.status_code == 200, r.text
    assert r.json()["plan"] == "Investor"
    assert _plan_in_db("user_pay") == "Investor"


def test_confirm_sin_suscripcion_ya_no_salta_la_verificacion(client, monkeypatch):
    _seed_user(client)
    _mock_stripe(monkeypatch, checkout={"subscription": None})
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_x"})
    assert r.status_code == 409, r.text
    assert _plan_in_db("user_pay") == "Explorer"


def test_confirm_con_precio_desconocido_se_niega(client, monkeypatch):
    _seed_user(client)
    _mock_stripe(monkeypatch, subscription={"items": _items(_price(4242, "month"))})
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_x"})
    assert r.status_code == 409, r.text
    assert _plan_in_db("user_pay") == "Explorer"


# ── Checkout: precios fijos, y candado contra el doble cobro ────────────────────

def _mock_checkout(monkeypatch, *, retrieve=None, expired=None):
    creadas = []
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe, "Subscription", type("S", (), {
        "retrieve": staticmethod(lambda *a, **k: {"status": "canceled"}),
        "list": staticmethod(lambda **k: {"data": []})}))

    def create(**kw):
        creadas.append(kw)
        n = len(creadas)
        return type("S", (), {"url": f"https://checkout.stripe.com/c/pay/cs_{n}", "id": f"cs_{n}"})()
    monkeypatch.setattr(api.stripe.checkout.Session, "create", staticmethod(create))
    monkeypatch.setattr(api.stripe.checkout.Session, "retrieve",
                        staticmethod(retrieve or (lambda sid, **k: {"status": "complete"})))
    monkeypatch.setattr(api.stripe.checkout.Session, "expire",
                        staticmethod(lambda sid, **k: (expired if expired is not None else []).append(sid)),
                        raising=False)
    return creadas


def test_checkout_usa_el_precio_fijo_del_catalogo(client, monkeypatch):
    monkeypatch.setenv("STRIPE_PRICE_INVESTOR_YEARLY", "price_inv_anual")
    _seed_user(client)
    creadas = _mock_checkout(monkeypatch)
    r = client.post("/api/billing/stripe/create-checkout-session",
                    json={"plan": "Investor", "billingCycle": "yearly"})
    assert r.status_code == 200, r.text
    assert creadas[0]["line_items"] == [{"price": "price_inv_anual", "quantity": 1}]
    assert creadas[0]["cancel_url"].endswith("/planes?checkout=cancelled")


def test_checkout_sin_catalogo_cae_a_precio_en_linea_con_la_marca_nueva(client, monkeypatch):
    _seed_user(client)
    creadas = _mock_checkout(monkeypatch)
    client.post("/api/billing/stripe/create-checkout-session",
                json={"plan": "Advisor Pro", "billingCycle": "yearly"})
    item = creadas[0]["line_items"][0]["price_data"]
    assert item["unit_amount"] == 56400 and item["recurring"] == {"interval": "year"}
    assert item["product_data"]["name"] == "Portify Advisor Pro"


def test_un_segundo_clic_reutiliza_el_checkout_abierto(client, monkeypatch):
    """Dos clics (o dos pestañas) abrían dos checkouts y, pagados, dos suscripciones."""
    _seed_user(client)
    creadas = _mock_checkout(monkeypatch, retrieve=lambda sid, **k: {
        "status": "open", "url": f"https://checkout.stripe.com/c/pay/{sid}"})
    cuerpo = {"plan": "Investor", "billingCycle": "monthly"}
    a = client.post("/api/billing/stripe/create-checkout-session", json=cuerpo).json()["url"]
    b = client.post("/api/billing/stripe/create-checkout-session", json=cuerpo).json()["url"]
    assert len(creadas) == 1
    assert a.endswith("cs_1") and b.endswith("cs_1")


def test_cambiar_de_plan_expira_el_checkout_abierto_y_abre_otro(client, monkeypatch):
    _seed_user(client)
    expiradas = []
    creadas = _mock_checkout(monkeypatch, expired=expiradas, retrieve=lambda sid, **k: {
        "status": "open", "url": f"https://checkout.stripe.com/c/pay/{sid}"})
    client.post("/api/billing/stripe/create-checkout-session", json={"plan": "Investor", "billingCycle": "monthly"})
    r = client.post("/api/billing/stripe/create-checkout-session", json={"plan": "Wealth Desk", "billingCycle": "monthly"})
    assert r.status_code == 200
    assert expiradas == ["cs_1"] and len(creadas) == 2


def test_suscripcion_viva_del_customer_bloquea_aunque_el_perfil_no_tenga_su_id(client, monkeypatch):
    """Un webhook perdido deja el perfil sin stripeSubscriptionId; el customer sí la tiene."""
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_test_123")
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe, "Subscription", type("S", (), {
        "list": staticmethod(lambda **k: {"data": [{"id": "sub_x", "status": "active"}]})}))
    r = client.post("/api/billing/stripe/create-checkout-session",
                    json={"plan": "Investor", "billingCycle": "monthly"})
    assert r.status_code == 409, r.text


def test_el_portal_vuelve_a_la_ruta_que_main_entiende(client, monkeypatch):
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_test_123")
    vistos = {}
    monkeypatch.setattr(api.stripe.billing_portal.Session, "create", staticmethod(
        lambda **kw: vistos.update(kw) or type("P", (), {"url": "https://billing.stripe.com/p/x"})()))
    r = client.post("/api/billing/stripe/portal")
    assert r.status_code == 200, r.text
    assert vistos["return_url"].endswith("/main#ajustes/plan")


# ── Funciones de pago validadas en servidor ──────────────────────────────────────

@pytest.mark.parametrize("plan,esperado", [("Explorer", 403), ("Investor", 400), ("Advisor Pro", 400), ("Wealth Desk", 400)])
def test_quant_exige_investor_o_mas(client, auth, plan, esperado):
    """400 = pasó el guardia y falló la validación de emisoras (vacías); 403 = el plan no lo incluye."""
    client.get("/api/account/bootstrap")
    _set_plan("user_pay", plan)
    for ruta, cuerpo in (("/api/quant/portfolio-inputs", {"tickers": []}),
                         ("/api/quant/vol-forecast", {"tickers": [], "weights": []})):
        r = client.post(ruta, json=cuerpo)
        assert r.status_code == esperado, f"{ruta} {plan} -> {r.status_code} {r.text}"
    if esperado == 403:
        assert client.get("/api/quant/regime").status_code == 403


def test_quant_exige_correo_verificado_y_segundo_factor(client, auth):
    client.get("/api/account/bootstrap")
    _set_plan("user_pay", "Wealth Desk")
    auth.token["email_verified"] = False
    assert client.get("/api/quant/regime").status_code == 403
    auth.token["email_verified"] = True
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.TotpCredential(
            firebase_uid="user_pay", secret="JBSWY3DPEHPK3PXP", pending_secret=None, enabled=True,
            created_at=persistence.utc_now(), updated_at=persistence.utc_now()))
        s.commit()
    r = client.get("/api/quant/regime")
    assert r.status_code == 403 and r.json()["detail"] == "2fa_required"


def test_quant_el_admin_y_la_demo_conservan_acceso_completo(client, auth, monkeypatch):
    client.get("/api/account/bootstrap")
    _set_plan("user_pay", "Explorer")
    monkeypatch.setattr(persistence, "ADMIN_EMAILS", {"payer@example.com"})
    assert client.post("/api/quant/portfolio-inputs", json={"tickers": []}).status_code == 400   # admin: pasa el guardia
    monkeypatch.setattr(persistence, "ADMIN_EMAILS", set())
    monkeypatch.setattr(persistence, "DEMO_READONLY_EMAILS", {"payer@example.com"})
    monkeypatch.setattr(api, "is_demo_account", persistence.is_demo_account)
    assert client.post("/api/quant/portfolio-inputs", json={"tickers": []}).status_code == 400   # demo


# ── La caché de IA no se comparte entre cuentas ──────────────────────────────────

def test_la_clave_de_cache_de_ia_incluye_la_cuenta():
    modelos = ["m/1"]
    a = api._ai_cache_key("uid_a", "insights", "es", modelos, "{}")
    assert a == api._ai_cache_key("uid_a", "insights", "es", modelos, "{}")
    assert a != api._ai_cache_key("uid_b", "insights", "es", modelos, "{}")


# ── Exportación y borrado de cuenta ──────────────────────────────────────────────

def test_la_exportacion_no_lleva_ids_de_stripe_ni_restos_de_totp(client):
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_secreto", stripeSubscriptionId="sub_secreto",
                 totpSecret="JBSWY3DPEHPK3PXP", pendingCheckout={"id": "cs_1"}, billingStatus="active", fullName="Ana")
    perfil = client.get("/api/account/export").json()["account"]["profile"]
    assert perfil["fullName"] == "Ana" and perfil["billingStatus"] == "active"
    for clave in ("stripeCustomerId", "stripeSubscriptionId", "totpSecret", "pendingCheckout"):
        assert clave not in perfil, clave


def test_bootstrap_informa_el_estado_de_cobro_sin_ids_de_stripe(client):
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_1", stripeSubscriptionId="sub_1", billingStatus="active",
                 billingCycle="yearly", billingCurrentPeriodEnd=1800000000, cancelAtPeriodEnd=True)
    b = client.get("/api/account/bootstrap").json()["user"]["billing"]
    assert b == {"status": "active", "cycle": "yearly", "currentPeriodEnd": 1800000000,
                 "cancelAtPeriodEnd": True, "hasCustomer": True, "hasSubscription": True}


def _sembrar_datos_del_usuario(uid):
    persistence.get_engine()
    now = persistence.utc_now()
    with persistence._session_factory() as s:
        s.add(persistence.PortfolioShare(token="tok_publico", firebase_uid=uid, portfolio_id="p1", created_at=now))
        s.add(persistence.UserAlert(firebase_uid=uid, symbol="AAPL", kind="price_above", threshold=1.0, active=True, created_at=now))
        s.add(persistence.UserNotification(firebase_uid=uid, title="hola", kind="alert", read=False, created_at=now))
        s.add(persistence.AnalyticsEvent(firebase_uid=uid, event="x", created_at=now))
        s.add(persistence.AiUsage(firebase_uid=uid, day="2026-12-05", count=2, updated_at=now))
        s.commit()


def _filas(uid):
    persistence.get_engine()
    with persistence._session_factory() as s:
        return {m.__tablename__: s.query(m).filter(m.firebase_uid == uid).count()
                for m in persistence._USER_OWNED_MODELS}


def test_borrar_la_cuenta_cancela_la_suscripcion_y_no_deja_tablas_huerfanas(client, monkeypatch):
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_test_123", stripeSubscriptionId="sub_test_123")
    _sembrar_datos_del_usuario("user_pay")
    canceladas = []
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe, "Subscription", type("S", (), {
        "retrieve": staticmethod(lambda sid, **k: {"id": sid, "status": "active"}),
        "list": staticmethod(lambda **k: {"data": [{"id": "sub_test_123", "status": "active"},
                                                   {"id": "sub_otra", "status": "past_due"},
                                                   {"id": "sub_vieja", "status": "canceled"}]}),
        "cancel": staticmethod(lambda sid, **k: canceladas.append(sid))}))
    monkeypatch.setattr(persistence, "firebase_auth", type("F", (), {"delete_user": staticmethod(lambda u: None)}))
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)

    r = client.delete("/api/account")
    assert r.status_code == 200, r.text
    assert sorted(canceladas) == ["sub_otra", "sub_test_123"]            # las vivas; la cancelada no se toca
    assert all(n == 0 for n in _filas("user_pay").values()), _filas("user_pay")
    assert _plan_in_db("user_pay") is None


def test_si_stripe_falla_la_cuenta_no_se_borra(client, monkeypatch):
    """Preferible que reintente a que quede pagando sin cuenta ni portal."""
    _seed_user(client)
    _set_profile("user_pay", stripeCustomerId="cus_test_123", stripeSubscriptionId="sub_test_123")
    _sembrar_datos_del_usuario("user_pay")
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")

    def boom(*a, **k):
        raise RuntimeError("stripe caído")
    monkeypatch.setattr(api.stripe, "Subscription", type("S", (), {"retrieve": staticmethod(boom)}))
    r = client.delete("/api/account")
    assert r.status_code == 502, r.text
    assert _plan_in_db("user_pay") is not None
    sembradas = ("portfolio_shares", "user_alerts", "user_notifications", "analytics_events", "ai_usage")
    assert all(_filas("user_pay")[t] == 1 for t in sembradas), _filas("user_pay")


def test_purge_user_limpia_las_tablas_nuevas(client, monkeypatch):
    _seed_user(client)
    _sembrar_datos_del_usuario("user_pay")
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence, "firebase_auth", type("F", (), {
        "get_user_by_email": staticmethod(lambda e: (_ for _ in ()).throw(RuntimeError("no")))
        , "delete_user": staticmethod(lambda u: None)}))
    with persistence._session_factory() as s:
        persistence.purge_user(s, uid="user_pay")
    assert all(n == 0 for n in _filas("user_pay").values()), _filas("user_pay")
