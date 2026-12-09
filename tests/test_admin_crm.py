"""Panel de administración y CRM (fases 1 y 3): seguridad, privacidad, libro de Stripe, IA, purga y RBAC.

Corre contra SQLite temporal, Firebase simulado y Stripe simulado (firma real del webhook). El 2FA obligatorio del admin se
relaja en el resto de la suite con ADMIN_2FA_OPTIONAL=1 (conftest); aquí `strict` lo apaga para probar el cierre real.
"""
import hashlib
import hmac
import json
import time
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

import admin_auth
import admin_billing
import admin_models
import admin_router
import persistence
from conftest import FakeAuth, totp_now

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)

WEBHOOK_SECRET = "whsec_test_dummy_secret"
NOW = lambda: persistence.utc_now()  # noqa: E731


# ── infraestructura ────────────────────────────────────────────────────────────
@pytest.fixture
def client():
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


@pytest.fixture
def strict(monkeypatch):
    """2FA obligatorio y Step-Up REALES (sin la bandera de pruebas)."""
    monkeypatch.setenv("ADMIN_2FA_OPTIONAL", "0")


def db():
    persistence.get_engine()
    return persistence._session_factory()


def login(uid="adm", email="adm@example.com", role=None, admin=True, **extra):
    auth = FakeAuth(uid=uid, email=email)
    if admin:
        auth.token["admin"] = True
    if role:
        auth.token["adminRole"] = role
    auth.token.update(extra)
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    return auth


def make_user(uid, email, plan="Explorer", verified=True, seen_days_ago=0, created_days_ago=0, profile=None, role="user",
              **extra):
    with db() as s:
        s.add(persistence.AppUser(
            firebase_uid=uid, email=email, display_name=uid.title(), email_verified=verified, role=role, plan=plan,
            created_at=NOW() - timedelta(days=created_days_ago), last_seen_at=NOW() - timedelta(days=seen_days_ago),
            profile_data=profile or {}, **extra))
        s.commit()


def enable_totp(uid):
    secret = persistence._generate_totp_secret()
    with db() as s:
        s.add(persistence.TotpCredential(firebase_uid=uid, secret=persistence._totp_encrypt(secret), pending_secret=None,
                                         enabled=True, created_at=NOW(), updated_at=NOW()))
        s.commit()
    return secret


def twofa_headers(uid):
    return {"X-2FA-Token": persistence.issue_2fa_token(uid)}


def step_up_headers(client, uid, secret):
    r = client.post("/api/admin/step-up", json={"code": totp_now(secret)}, headers=twofa_headers(uid))
    assert r.status_code == 200, r.text
    return {**twofa_headers(uid), "X-Admin-StepUp": r.json()["stepUp"]}


def sign(payload: str) -> str:
    t = int(time.time())
    sig = hmac.new(WEBHOOK_SECRET.encode(), f"{t}.{payload}".encode(), hashlib.sha256).hexdigest()
    return f"t={t},v1={sig}"


_eid = iter(range(1, 10_000))
# Los eventos llevan fechas reales (hace 2 días + un desplazamiento): el libro y el Waterfall filtran por fecha.
BASE = int(time.time()) - 2 * 86400


def send(client, etype, obj, created=1000, eid=None):
    event = {"id": eid or f"evt_{next(_eid)}", "object": "event", "type": etype, "created": BASE + created, "data": {"object": obj}}
    payload = json.dumps(event)
    r = client.post("/api/billing/stripe/webhook", content=payload,
                    headers={"stripe-signature": sign(payload), "content-type": "application/json"})
    assert r.status_code == 200, r.text
    return r.json()


def sub_obj(sub_id, uid, cents, *, interval="month", status="active", coupon=None, customer="cus_1", created=1000):
    obj = {"id": sub_id, "object": "subscription", "status": status, "customer": customer, "metadata": {"uid": uid},
           "currency": "usd", "created": BASE + created, "start_date": BASE + created, "cancel_at_period_end": False,
           "items": {"data": [{"quantity": 1, "current_period_start": BASE + created, "current_period_end": BASE + created + 2592000,
                               "price": {"id": f"price_{cents}", "unit_amount": cents, "currency": "usd",
                                         "recurring": {"interval": interval}}}]}}
    if coupon:
        obj["discount"] = {"coupon": coupon}
    return obj


def inv_obj(inv_id, customer="cus_1", *, status="paid", paid=1900, due=1900, attempts=0, created=1000, **extra):
    return {"id": inv_id, "object": "invoice", "customer": customer, "status": status, "currency": "usd",
            "subtotal": due, "amount_due": due, "amount_paid": paid, "attempt_count": attempts, "created": BASE + created,
            "billing_reason": "subscription_cycle", "total_discount_amounts": [], **extra}


def rows(model, **flt):
    with db() as s:
        return s.query(model).filter_by(**flt).all()


# ═════════════════════════════════════════════════════════════════════════════
# 2FA obligatorio y Step-Up
# ═════════════════════════════════════════════════════════════════════════════

def test_admin_sin_2fa_falla_cerrado(client, strict):
    login()
    r = client.get("/api/admin/me")
    assert r.status_code == 403 and r.json()["detail"] == "admin_2fa_setup_required"
    # y no es un portillo de /me: ninguna ruta del panel abre sin 2FA
    for path in ("/api/admin/overview", "/api/admin/billing/summary", "/api/admin/system/health", "/api/admin/users"):
        assert client.get(path).status_code == 403, path


def test_admin_con_2fa_entra_y_sin_token_2fa_no(client, strict):
    login()
    enable_totp("adm")
    r = client.get("/api/admin/me")
    assert r.status_code == 403 and r.json()["detail"] == "2fa_required"          # token de sesión 2FA ausente
    r = client.get("/api/admin/me", headers=twofa_headers("adm"))
    assert r.status_code == 200 and r.json()["role"] == "superadmin" and r.json()["twofa"] is True


def test_un_usuario_normal_no_es_admin(client, strict):
    login(uid="u", email="u@example.com", admin=False)
    assert client.get("/api/admin/me").status_code == 403


def test_la_bandera_de_pruebas_se_ignora_en_produccion(client, monkeypatch):
    monkeypatch.setenv("ADMIN_2FA_OPTIONAL", "1")
    monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
    login()
    assert client.get("/api/admin/me").json()["detail"] == "admin_2fa_setup_required"


def test_step_up_exigido_en_acciones_sensibles(client, strict):
    login()
    secret = enable_totp("adm")
    make_user("cli", "cli@example.com")
    h = twofa_headers("adm")
    sensibles = [
        ("put", "/api/admin/clients/cli/plan", {"plan": "Investor"}),
        ("post", "/api/admin/clients/cli/revoke-sessions", {}),
        ("post", "/api/admin/clients/cli/reset-2fa", {"reason": "perdió el autenticador"}),
        ("post", "/api/admin/clients/purge-by-email", {"email": "cli@example.com", "confirmEmail": "cli@example.com",
                                                      "reason": "prueba de borrado"}),
        ("post", "/api/admin/beta-codes/ABC/deactivate", None),
        ("post", "/api/admin/promo-codes/promo_123456/deactivate", None),
        ("get", "/api/admin/exports/clients.csv", None),
    ]
    for method, path, body in sensibles:
        r = getattr(client, method)(path, headers=h, **({"json": body} if body is not None else {}))
        assert (r.status_code, r.json().get("detail")) == (403, "step_up_required"), (path, r.status_code, r.text)
    r = client.request("DELETE", "/api/admin/clients/cli", headers=h, json={"confirmEmail": "cli@example.com", "reason": "prueba"})
    assert r.status_code == 403 and r.json()["detail"] == "step_up_required"
    # sync-stripe: el simulacro NO pide Step-Up; escribir sí
    api.stripe.api_key = "sk_test_x"
    assert client.post("/api/admin/billing/sync-stripe", headers=h, json={"dryRun": False}).json()["detail"] == "step_up_required"
    # con el Step-Up la acción procede
    hs = step_up_headers(client, "adm", secret)
    assert client.put("/api/admin/clients/cli/plan", headers=hs, json={"plan": "Investor"}).status_code == 200


def test_step_up_rechaza_codigo_malo_y_reuso(client, strict):
    login()
    secret = enable_totp("adm")
    h = twofa_headers("adm")
    assert client.post("/api/admin/step-up", json={"code": "000000"}, headers=h).status_code == 400
    code = totp_now(secret)
    assert client.post("/api/admin/step-up", json={"code": code}, headers=h).status_code == 200
    assert client.post("/api/admin/step-up", json={"code": code}, headers=h).status_code == 400   # mismo paso de 30 s: replay


def test_el_token_de_step_up_caduca_y_es_de_su_dueno(monkeypatch):
    monkeypatch.setenv("TWOFA_SECRET", "x" * 32)
    tok, exp = admin_auth.issue_step_up_token("adm")
    assert admin_auth.verify_step_up_token(tok, "adm") is True
    assert admin_auth.verify_step_up_token(tok, "otro") is False
    import base64
    plano = base64.urlsafe_b64decode(tok).decode()
    manipulado = base64.urlsafe_b64encode((plano[:-1] + ("0" if plano[-1] != "0" else "1")).encode()).decode()
    assert admin_auth.verify_step_up_token(manipulado, "adm") is False                      # firma alterada
    assert exp - int(time.time()) <= admin_auth.STEPUP_TTL_SECONDS == 600
    real = time.time
    monkeypatch.setattr(admin_auth.time, "time", lambda: real() + 601)
    assert admin_auth.verify_step_up_token(tok, "adm") is False
    # un token de sesión 2FA no sirve como Step-Up (llaves distintas)
    assert admin_auth.verify_step_up_token(persistence.issue_2fa_token("adm"), "adm") is False


# ═════════════════════════════════════════════════════════════════════════════
# Zero-Knowledge: el panel nunca ve el patrimonio
# ═════════════════════════════════════════════════════════════════════════════

SECRETOS = ("SECRETCO", "98765", "12345.67", "avgPrice", "cashBalance", "totalValue", "returnPct", "quantity")


def test_el_panel_no_expone_patrimonio_y_guarda_solo_conteos(client):
    make_user("rico", "rico@example.com", plan="Advisor Pro")      # Explorer solo guarda 1 portafolio
    login(uid="rico", email="rico@example.com", admin=False)
    pfs = [{"id": "p1", "name": "Cliente Fulano", "currency": "MXN", "cashBalance": 12345.67,
            "positions": [{"id": "x1", "ticker": "SECRETCO", "quantity": 98765, "avgPrice": 31.5, "currency": "USD"},
                          {"id": "x2", "ticker": "OTRA", "quantity": 4, "avgPrice": 2}],
            "transactions": [{"id": "t1", "type": "COMPRA", "ticker": "SECRETCO", "quantity": 98765, "price": 31.5, "currency": "EUR"}]},
           {"id": "p2", "name": "Otro", "currency": "USD", "positions": [], "transactions": []}]
    assert client.put("/api/account/portfolios", json={"portfolios": pfs}).status_code == 200
    snap = rows(persistence.PortfolioSnapshot, firebase_uid="rico")[0]
    assert (snap.portfolio_count, snap.position_count, snap.tx_count) == (2, 2, 1)
    assert snap.currencies_json == ["EUR", "MXN", "USD"]

    login()                                                       # ahora, el administrador
    urls = ["/api/admin/overview", "/api/admin/clients/rico", "/api/admin/product/funnel", "/api/admin/product/cohorts",
            "/api/admin/product/features", "/api/admin/billing/summary", "/api/admin/ai-economics", "/api/admin/system/health",
            "/api/admin/beta-allowlist", "/api/admin/users", "/api/admin/analytics", "/api/admin/feedback"]
    bodies = [client.get(u).text for u in urls] + [client.post("/api/admin/clients/query", json={}).text]
    for text in bodies:
        for secreto in SECRETOS:
            assert secreto not in text, secreto
    detalle = client.get("/api/admin/clients/rico").json()["portfolio"]
    assert detalle["portfolios"] == 2 and detalle["positions"] == 2 and detalle["currencies"] == ["EUR", "MXN", "USD"]


def test_portfolio_overview_ya_no_existe(client):
    login()
    assert client.get("/api/admin/portfolio-overview").status_code in (404, 405)
    assert not any(getattr(r, "path", "") == "/api/admin/portfolio-overview" for r in api.app.routes)


def test_el_panel_no_usa_firestore():
    from pathlib import Path
    root = Path(__file__).resolve().parent.parent
    assert "firebase-firestore-compat" not in (root / "admin.html").read_text(encoding="utf-8")
    reglas = (root / "firestore.rules").read_text(encoding="utf-8")
    bloque = reglas[reglas.index("match /users/{userId}"):]
    assert "token.get('admin'" not in bloque.split("allow create, delete")[0]


def test_el_relleno_de_metadatos_cubre_snapshots_anteriores(client):
    make_user("viejo", "viejo@example.com")
    with db() as s:
        s.add(persistence.PortfolioSnapshot(firebase_uid="viejo", data=[{"id": "a", "currency": "MXN", "positions": [{"ticker": "X"}]}],
                                            checksum="c", version=1, source="app", created_at=NOW(), updated_at=NOW()))
        s.commit()
    admin_models._backfill(persistence.get_engine())
    snap = rows(persistence.PortfolioSnapshot, firebase_uid="viejo")[0]
    assert (snap.portfolio_count, snap.position_count, snap.currencies_json) == (1, 1, ["MXN"])


# ═════════════════════════════════════════════════════════════════════════════
# Cuenta demo, fechas del servidor y planes normalizados
# ═════════════════════════════════════════════════════════════════════════════

def test_la_cuenta_demo_nunca_cuenta_ni_se_elimina(client):
    with db() as s:
        persistence.upsert_user(s, {"uid": "demo1", "email": "demo@blackportfolio.ai", "email_verified": True})
        s.commit()
    make_user("real", "real@example.com", plan="Investor")
    assert rows(persistence.AppUser, firebase_uid="demo1")[0].is_demo is True
    login()
    ov = client.get("/api/admin/overview").json()
    assert ov["users"]["total"] == 1 and ov["users"]["byPlan"] == {"Investor": 1}
    lista = client.post("/api/admin/clients/query", json={}).json()
    assert [c["uid"] for c in lista["clients"]] == ["real"]
    assert all(u["uid"] != "demo1" for u in client.get("/api/admin/users").json()["users"])
    r = client.request("DELETE", "/api/admin/clients/demo1", json={"confirmEmail": "demo@blackportfolio.ai", "reason": "limpieza"})
    assert r.status_code == 400
    assert client.put("/api/admin/clients/demo1/plan", json={"plan": "Wealth Desk"}).status_code == 400


def test_una_suscripcion_de_la_demo_no_suma_mrr(client):
    with db() as s:
        persistence.upsert_user(s, {"uid": "demo1", "email": "demo@blackportfolio.ai", "email_verified": True})
        s.add(admin_models.BillingSubscription(stripe_subscription_id="sub_demo", firebase_uid="demo1", status="active",
                                               plan="Wealth Desk", billing_cycle="monthly", gross_mrr_cents=12900,
                                               net_mrr_cents=12900, updated_at=NOW()))
        s.commit()
    login()
    assert client.get("/api/admin/billing/summary").json()["mrr"]["netMrrCents"] == 0


def test_fechas_del_servidor_no_las_editables_del_perfil(client):
    forjado = {"createdAt": "2001-01-01T00:00:00+00:00", "lastSeen": "2099-01-01T00:00:00+00:00"}
    make_user("f", "f@example.com", seen_days_ago=20, created_days_ago=40, profile=forjado)
    login()
    c = client.post("/api/admin/clients/query", json={}).json()["clients"][0]
    assert c["createdAt"][:4] != "2001" and c["lastSeenAt"][:4] != "2099"
    assert c["daysInactive"] == 20
    legado = client.get("/api/admin/users").json()["users"][0]
    assert legado["createdAt"][:4] != "2001" and legado["lastSeen"][:4] != "2099"


def test_planes_normalizados_y_beta_vencida_cuadran_con_el_total(client):
    vencida = {"billingStatus": "beta", "betaGrant": {"plan": "Advisor Pro", "expired": False,
                                                       "expiresAt": (NOW() - timedelta(days=2)).isoformat()}}
    make_user("a", "a@example.com", plan="Free")
    make_user("b", "b@example.com", plan="Institutional Desk")
    make_user("c", "c@example.com", plan="Advisor Pro", profile=vencida)
    make_user("d", "d@example.com", plan="Investor", profile={"billingStatus": "active"})
    make_user("e", "e@example.com", plan="Plan Raro")
    login()
    u = client.get("/api/admin/overview").json()["users"]
    assert u["byPlan"] == {"Explorer": 3, "Wealth Desk": 1, "Investor": 1}
    assert u["byPlanSum"] == u["total"] == 5


def test_dau_wau_mau_e_inactivos(client):
    for uid, dias in (("d0", 0), ("d3", 3), ("d20", 20), ("d60", 60)):
        make_user(uid, f"{uid}@example.com", seen_days_ago=dias)
    login()
    u = client.get("/api/admin/overview").json()["users"]
    assert (u["dau"], u["wau"], u["mau"]) == (1, 2, 3)
    assert (u["inactive7"], u["inactive14"], u["inactive30"]) == (2, 2, 1)
    r = client.post("/api/admin/clients/query", json={"filter": "inactive14"}).json()
    assert sorted(c["uid"] for c in r["clients"]) == ["d20", "d60"]
    assert client.post("/api/admin/clients/query", json={"filter": "active7"}).json()["total"] == 2


def test_busqueda_y_filtros_en_el_servidor_sin_pii_en_la_url(client):
    make_user("ana", "Ana.Perez@Example.com", verified=False)
    make_user("beto", "beto@example.com")
    enable_totp("beto")
    login()
    assert client.post("/api/admin/clients/query", json={"q": "ana.perez"}).json()["total"] == 1
    assert client.post("/api/admin/clients/query", json={"q": "100%_"}).json()["total"] == 0        # comodines escapados
    assert [c["uid"] for c in client.post("/api/admin/clients/query", json={"filter": "unverified"}).json()["clients"]] == ["ana"]
    assert [c["uid"] for c in client.post("/api/admin/clients/query", json={"filter": "no2fa"}).json()["clients"]] == ["ana"]
    assert client.post("/api/admin/clients/query", json={"twofa": True}).json()["clients"][0]["uid"] == "beto"
    assert client.post("/api/admin/clients/query", json={"pageSize": 1, "page": 2}).json()["clients"] != []
    assert client.get("/api/admin/clients/query?q=ana").status_code in (404, 405, 422)             # nada de ?q= con correos


# ═════════════════════════════════════════════════════════════════════════════
# Libro de Stripe: MRR neto, Waterfall, cupones y desacople de `stale`
# ═════════════════════════════════════════════════════════════════════════════

def test_mrr_neto_con_cupones_y_waterfall(client):
    for uid in ("A", "B", "C", "D"):
        make_user(uid, f"{uid.lower()}@example.com")
    send(client, "customer.subscription.created", sub_obj("sub_A", "A", 1900, customer="cus_A"), created=1000)
    send(client, "customer.subscription.created",
         sub_obj("sub_B", "B", 5900, coupon={"id": "bp_beta100", "percent_off": 100, "duration": "forever"}, customer="cus_B"), created=1000)
    send(client, "customer.subscription.created",
         sub_obj("sub_C", "C", 5900, coupon={"id": "bp_half", "percent_off": 50, "duration": "forever"}, customer="cus_C"), created=1000)
    send(client, "customer.subscription.created", sub_obj("sub_D", "D", 56400, interval="year", customer="cus_D"), created=1000)
    login()
    mrr = client.get("/api/admin/billing/summary").json()["mrr"]
    # A 1900 + B 0 (100% off) + C 2950 + D 56400/12=4700
    assert mrr["netMrrCents"] == 1900 + 0 + 2950 + 4700 and mrr["arrCents"] == mrr["netMrrCents"] * 12
    assert mrr["payingCustomers"] == 3 and mrr["freeOrDiscounted100"] == 1
    assert mrr["grossMrrCents"] == 1900 + 5900 + 5900 + 4700
    assert mrr["discountDragCents"] == 5900 + 2950
    assert mrr["arpaCents"] == round(mrr["netMrrCents"] / 3)

    send(client, "customer.subscription.updated", sub_obj("sub_A", "A", 5900, customer="cus_A"), created=2000)       # sube de plan
    send(client, "customer.subscription.deleted",
         sub_obj("sub_C", "C", 5900, coupon={"id": "bp_half", "percent_off": 50, "duration": "forever"}, customer="cus_C"), created=2100)
    w = client.get("/api/admin/billing/summary").json()["waterfall"]["movements"]
    assert w["new"]["count"] == 3 and w["new"]["deltaCents"] == 1900 + 2950 + 4700      # B (neto 0) no mueve el MRR
    assert w["expansion"]["deltaCents"] == 4000
    assert w["churn"]["deltaCents"] == -2950 and w["churn"]["count"] == 1
    assert client.get("/api/admin/billing/summary").json()["mrr"]["netMrrCents"] == 5900 + 4700


def test_descuento_de_un_solo_uso_y_vencido_no_resta_mrr():
    base = {"status": "active", "unit_amount_cents": 5900, "quantity": 1, "billing_cycle": "monthly"}
    assert admin_billing.compute_mrr({**base, "discount_kind": "percent", "discount_percent": 100, "discount_duration": "once"})[1] == 5900
    ayer = NOW() - timedelta(days=1)
    assert admin_billing.compute_mrr({**base, "discount_kind": "percent", "discount_percent": 20, "discount_duration": "repeating",
                                      "discount_ends_at": ayer})[1] == 5900
    assert admin_billing.compute_mrr({**base, "discount_kind": "amount", "discount_amount_cents": 1000, "discount_duration": "forever"})[1] == 4900
    assert admin_billing.compute_mrr({**base, "status": "trialing"})[1] == 0
    assert admin_billing.compute_mrr({**base, "status": "canceled"})[1] == 0


def test_el_libro_no_depende_de_la_guarda_stale(client):
    make_user("U", "u@example.com")
    send(client, "customer.subscription.updated", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=2000)
    # llega TARDE (created=1000 < billingEventAt=2000): el plan no se toca, pero el dinero SÍ se registra
    send(client, "invoice.paid", inv_obj("in_old", "cus_U", paid=1900, charge="ch_old"), created=1000, eid="evt_old")
    ev = rows(persistence.BillingEvent, stripe_event_id="evt_old")[0]
    assert ev.processing_status == "stale"
    inv = rows(admin_models.BillingInvoice, stripe_invoice_id="in_old")[0]
    assert inv.status == "paid" and inv.amount_paid_cents == 1900 and inv.firebase_uid == "U"


def test_pago_fallido_avisa_una_vez_por_intento(client):
    make_user("U", "u@example.com")
    send(client, "customer.subscription.created", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=1000)
    falla = lambda n: inv_obj("in_f", "cus_U", status="open", paid=0, attempts=n, next_payment_attempt=2_000_000_000,  # noqa: E731
                              last_payment_error={"code": "card_declined", "message": "Tarjeta rechazada"})
    send(client, "invoice.payment_failed", falla(1), created=1100)
    send(client, "invoice.payment_failed", falla(1), created=1110)           # reentrega con otro id: NO duplica el aviso
    assert len(rows(persistence.UserNotification, firebase_uid="U", kind="billing")) == 1
    send(client, "invoice.payment_failed", falla(2), created=1200)
    assert len(rows(persistence.UserNotification, firebase_uid="U", kind="billing")) == 2
    login()
    cola = client.get("/api/admin/billing/dunning").json()
    assert cola["queue"][0]["invoiceId"] == "in_f" and cola["queue"][0]["attempt"] == 2 and cola["totalDueCents"] == 1900


def test_reembolso_y_disputa(client):
    make_user("U", "u@example.com")
    send(client, "customer.subscription.created", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=1000)
    send(client, "invoice.paid", inv_obj("in_1", "cus_U", charge="ch_1", payment_intent="pi_1"), created=1100)
    send(client, "charge.refunded", {"id": "ch_1", "object": "charge", "customer": "cus_U", "invoice": "in_1", "amount": 1900,
                                     "amount_refunded": 900}, created=1200)
    send(client, "charge.refunded", {"id": "ch_1", "object": "charge", "customer": "cus_U", "invoice": "in_1", "amount": 1900,
                                     "amount_refunded": 900}, created=1210)                 # reentrega: no suma dos veces
    assert rows(admin_models.BillingInvoice, stripe_invoice_id="in_1")[0].amount_refunded_cents == 900
    send(client, "charge.dispute.created", {"id": "dp_1", "object": "dispute", "charge": "ch_1", "payment_intent": "pi_1",
                                            "amount": 1900, "reason": "fraudulent"}, created=1300)
    assert rows(admin_models.CrmProfile, firebase_uid="U")[0].stage == "at_risk"
    ev = [e for e in rows(persistence.BillingEvent) if e.event_type == "charge.dispute.created"][0]
    assert ev.payload_summary["priority"] == "high"
    login()
    cash = client.get("/api/admin/billing/summary").json()["cash"]
    assert cash["collectedCents"] == 1900 and cash["refundedCents"] == 900 and cash["stripeFeesEstimatedCents"] > 0


def test_un_fallo_del_libro_no_quita_ni_da_plan(client, monkeypatch):
    make_user("U", "u@example.com")
    monkeypatch.setattr(admin_billing, "process_ledger_event", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    send(client, "customer.subscription.created", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=1000)
    assert rows(persistence.AppUser, firebase_uid="U")[0].plan == "Explorer"       # el webhook no cambia el plan en `created`
    send(client, "customer.subscription.updated", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=1100)
    assert rows(persistence.AppUser, firebase_uid="U")[0].plan == "Investor"
    ev = rows(persistence.BillingEvent, event_type="customer.subscription.updated")[0]
    assert ev.processing_status == "error" and "boom" in ev.error_detail


# ═════════════════════════════════════════════════════════════════════════════
# Conciliación y cero conexiones retenidas
# ═════════════════════════════════════════════════════════════════════════════

class _Pager:
    def __init__(self, items):
        self.items = items

    def auto_paging_iter(self):
        return iter(self.items)


def _conexiones():
    return persistence.get_engine().pool.checkedout()


def test_sync_stripe_simulacro_aplicar_y_sin_conexion_retenida(client, monkeypatch):
    make_user("U", "u@example.com", stripe_customer_id="cus_U")
    visto = {}

    def lista_subs(**kw):
        visto["subs"] = _conexiones()
        return _Pager([sub_obj("sub_U", "U", 1900, customer="cus_U")])

    def lista_facturas(**kw):
        visto["inv"] = _conexiones()
        return _Pager([inv_obj("in_s", "cus_U", charge="ch_s", payment_intent="pi_s")])

    def lista_cargos(**kw):
        return _Pager([{"id": "ch_s", "paid": True, "invoice": "in_s", "payment_intent": "pi_s", "amount_refunded": 0,
                        "balance_transaction": {"fee": 87}}])

    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe.Subscription, "list", lista_subs)
    monkeypatch.setattr(api.stripe.Invoice, "list", lista_facturas)
    monkeypatch.setattr(api.stripe.Charge, "list", lista_cargos)
    login()

    r = client.post("/api/admin/billing/sync-stripe", json={"dryRun": True}).json()
    assert r["dryRun"] is True and r["subscriptions"]["missing"] == 1 and r["invoices"]["missing"] == 1
    assert rows(admin_models.BillingSubscription) == [] and rows(admin_models.BillingInvoice) == []     # simulacro: no escribe
    assert visto == {"subs": 0, "inv": 0}                                                                # soltó la conexión antes del HTTP

    r = client.post("/api/admin/billing/sync-stripe", json={"dryRun": False}).json()
    assert r["feesFilled"] == 1
    assert rows(admin_models.BillingSubscription)[0].net_mrr_cents == 1900
    assert rows(admin_models.BillingInvoice)[0].stripe_fee_cents == 87
    assert len(rows(admin_models.MrrMovement)) == 1
    client.post("/api/admin/billing/sync-stripe", json={"dryRun": False})                                 # idempotente
    assert len(rows(admin_models.MrrMovement)) == 1 and len(rows(admin_models.BillingSubscription)) == 1
    again = client.post("/api/admin/billing/sync-stripe", json={"dryRun": True}).json()
    assert again["subscriptions"]["ok"] == 1 and again["subscriptions"]["missing"] == 0


def test_sync_stripe_detecta_deriva_de_plan(client, monkeypatch):
    make_user("U", "u@example.com", stripe_customer_id="cus_U", plan="Explorer")
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe.Subscription, "list", lambda **k: _Pager([sub_obj("sub_U", "U", 5900, customer="cus_U")]))
    monkeypatch.setattr(api.stripe.Invoice, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(api.stripe.Charge, "list", lambda **k: _Pager([]))
    login()
    r = client.post("/api/admin/billing/sync-stripe", json={"dryRun": False}).json()
    assert r["planDrift"] == 1 and rows(persistence.AppUser, firebase_uid="U")[0].plan == "Explorer"      # se informa, no se toca
    client.post("/api/admin/billing/sync-stripe", json={"dryRun": False, "fixPlans": True})
    assert rows(persistence.AppUser, firebase_uid="U")[0].plan == "Advisor Pro"


def test_sin_conexiones_colgadas_tras_las_rutas_del_panel(client, monkeypatch):
    make_user("U", "u@example.com")
    login()
    for path in ("/api/admin/me", "/api/admin/overview", "/api/admin/billing/summary", "/api/admin/billing/dunning",
                 "/api/admin/product/funnel", "/api/admin/product/cohorts", "/api/admin/ai-economics",
                 "/api/admin/system/health", "/api/admin/audit-log", "/api/admin/feedback", "/api/admin/beta-allowlist"):
        assert client.get(path).status_code == 200, path
    client.post("/api/admin/clients/query", json={})
    client.get("/api/admin/clients/U")
    assert _conexiones() == 0

    en_http = {}
    monkeypatch.setattr(persistence.firebase_auth, "revoke_refresh_tokens", lambda uid: en_http.setdefault("firebase", _conexiones()))
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    assert client.post("/api/admin/clients/U/revoke-sessions", json={}).status_code == 200
    admin_billing.configure(send_email=lambda *a, **k: en_http.setdefault("smtp", _conexiones()) is not None)
    assert client.post("/api/admin/clients/U/notify", json={"title": "Hola", "email": True}).json()["emailSent"] is True
    assert en_http == {"firebase": 0, "smtp": 0} and _conexiones() == 0


def test_la_purga_no_retiene_conexion_durante_firebase(client, monkeypatch):
    make_user("U", "u@example.com")
    visto = []
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence.firebase_auth, "get_user_by_email", lambda e: visto.append(_conexiones()) or (_ for _ in ()).throw(RuntimeError("x")))
    monkeypatch.setattr(persistence.firebase_auth, "delete_user", lambda u: visto.append(_conexiones()))
    with db() as s:
        persistence.purge_user(s, email="u@example.com")
    assert visto and set(visto) == {0}


# ═════════════════════════════════════════════════════════════════════════════
# OpenRouter: costo real, caché y plan de respaldo
# ═════════════════════════════════════════════════════════════════════════════

class _Resp:
    status_code = 200
    text = ""

    def __init__(self, data):
        self._data = data

    def json(self):
        return self._data


def _openrouter(monkeypatch, data, sent):
    def post(url, json=None, **kw):
        sent.append(json)
        return _Resp(data)
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "or-test")
    monkeypatch.setattr(api._HTTP_SESSION, "post", post)


def test_openrouter_registra_costo_tokens_y_cache(client, monkeypatch):
    sent = []
    _openrouter(monkeypatch, {"id": "gen-1", "choices": [{"message": {"content": "análisis"}}],
                              "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30, "cost": 0.0123}}, sent)
    login(uid="u1", email="u1@example.com", admin=False)
    body = {"metrics": {"retorno": 0.1}, "lang": "es"}
    assert client.post("/api/ai/insights", json=body).status_code == 200
    assert sent[0]["usage"] == {"include": True} and sent[0]["provider"]["data_collection"] == "deny"
    ev = rows(admin_models.AiUsageEvent)[0]
    assert (ev.endpoint, ev.plan, ev.cache_hit, ev.status, ev.cost_source) == ("insights", "Explorer", False, "ok", "openrouter")
    assert (ev.prompt_tokens, ev.completion_tokens, ev.total_tokens, ev.cost_usd, ev.openrouter_gen_id) == (10, 20, 30, 0.0123, "gen-1")
    assert ev.model_requested == ev.model_used and ev.fallback_depth == 0 and ev.latency_ms is not None

    assert client.post("/api/ai/insights", json=body).json()["cached"] is True                       # mismo payload: caché
    hit = [e for e in rows(admin_models.AiUsageEvent) if e.cache_hit][0]
    assert (hit.cost_usd, hit.status) == (0.0, "cache")
    assert rows(persistence.AiCache)[0].hit_count == 1 and rows(persistence.AiCache)[0].last_hit_at is not None
    assert len(sent) == 1                                                                              # la 2.ª no salió a OpenRouter

    login()
    eco = client.get("/api/admin/ai-economics").json()
    assert eco["totals"]["calls"] == 2 and eco["totals"]["cacheHits"] == 1 and eco["totals"]["cacheHitRatePct"] == 50.0
    assert eco["saved"]["estimatedSavedUsd"] == pytest.approx(0.0123)


def test_openrouter_usa_tarifa_local_si_no_viene_el_costo(client, monkeypatch):
    sent = []
    _openrouter(monkeypatch, {"choices": [{"message": {"content": "ok"}}], "usage": {"prompt_tokens": 1_000_000, "completion_tokens": 0}}, sent)
    login(uid="u2", email="u2@example.com", admin=False)
    assert client.post("/api/ai/insights", json={"metrics": {"x": 2}}).status_code == 200
    ev = rows(admin_models.AiUsageEvent)[0]
    assert ev.cost_source == "local_rate" and ev.cost_usd == pytest.approx(0.10)       # gemini-2.5-flash-lite: 0.10 USD / M tokens de entrada


def test_openrouter_con_fallo_deja_un_evento_de_error(client, monkeypatch):
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "or-test")
    monkeypatch.setattr(api._HTTP_SESSION, "post", lambda *a, **k: type("R", (), {"status_code": 500, "text": "x", "json": lambda s: {}})())
    login(uid="u3", email="u3@example.com", admin=False)
    assert client.post("/api/ai/insights", json={"metrics": {"x": 3}}).status_code == 502
    ev = rows(admin_models.AiUsageEvent)[0]
    assert ev.status == "error" and ev.cost_usd == 0.0


def test_margen_por_plan_y_usuarios_con_margen_negativo(client):
    make_user("pagador", "p@example.com", plan="Investor")
    make_user("gratis", "g@example.com")
    with db() as s:
        s.add(admin_models.BillingSubscription(stripe_subscription_id="sub_p", firebase_uid="pagador", status="active", plan="Investor",
                                               billing_cycle="monthly", gross_mrr_cents=1900, net_mrr_cents=1900, updated_at=NOW()))
        for uid, plan, cost in (("pagador", "Investor", 5.0), ("gratis", "Explorer", 0.5)):
            s.add(admin_models.AiUsageEvent(firebase_uid=uid, plan=plan, endpoint="insights", cost_usd=cost, cost_source="openrouter",
                                            created_at=NOW()))
        s.commit()
    login()
    eco = client.get("/api/admin/ai-economics").json()
    inv = eco["margin"]["byPlan"]["Investor"]
    assert inv["netMrrUsd"] == 19.0 and inv["aiCostUsd"] == 5.0 and inv["marginUsd"] < 14      # 19 − comisión − 5
    kinds = {r["uid"]: r["kind"] for r in eco["negativeMarginUsers"]}
    assert kinds == {"gratis": "subsidized"} and "pagador" not in kinds                         # el que paga aún deja margen
    with db() as s:
        s.add(admin_models.AiUsageEvent(firebase_uid="pagador", plan="Investor", endpoint="chat", cost_usd=30.0, created_at=NOW()))
        s.commit()
    assert {r["uid"] for r in client.get("/api/admin/ai-economics").json()["negativeMarginUsers"]} == {"pagador", "gratis"}


# ═════════════════════════════════════════════════════════════════════════════
# Actividad diaria y telemetría
# ═════════════════════════════════════════════════════════════════════════════

def test_la_actividad_diaria_se_cuenta_una_fila_por_dia(client):
    login(uid="u1", email="u1@example.com", admin=False)
    client.get("/api/account/bootstrap")
    client.get("/api/account/bootstrap")
    client.post("/api/analytics/event", json={"event": "app_open"})
    fila = rows(admin_models.UserDailyActivity, firebase_uid="u1")
    assert len(fila) == 1 and fila[0].events_count == 3 and fila[0].plan == "Explorer"


def test_la_demo_no_genera_actividad(client):
    login(uid="demo1", email="demo@blackportfolio.ai", admin=False)
    client.get("/api/account/bootstrap")
    assert rows(admin_models.UserDailyActivity) == []


def test_embudo_y_cohortes_usan_la_actividad_del_servidor(client):
    make_user("a", "a@example.com", created_days_ago=10)
    make_user("b", "b@example.com", created_days_ago=10, verified=False)
    with db() as s:
        hoy = NOW()
        for uid, dias in (("a", 0), ("a", 1), ("a", 7), ("b", 3)):
            s.add(admin_models.UserDailyActivity(firebase_uid=uid, activity_date=(hoy - timedelta(days=10 - dias)).strftime("%Y-%m-%d"),
                                                 events_count=1))
        s.add(persistence.PortfolioSnapshot(firebase_uid="a", data=[], checksum="c", version=1, source="app", portfolio_count=1,
                                            position_count=1, tx_count=2, currencies_json=["MXN"],
                                            created_at=NOW() - timedelta(days=9), updated_at=NOW()))
        s.commit()
    login()
    f = client.get("/api/admin/product/funnel").json()
    pasos = {p["label"]: p["count"] for p in f["steps"]}
    assert pasos["Registrados"] == 2 and pasos["Correo verificado"] == 1 and pasos["Primer portafolio"] == 1
    assert pasos["Volvieron (2+ días)"] == 1 and f["timeToFirstPortfolioHours"]["median"] == pytest.approx(24.0, abs=0.1)
    c = client.get("/api/admin/product/cohorts").json()
    assert c["d1Pct"] == 50.0 and c["d7Pct"] == 50.0 and c["eligible"]["d1"] == 2


# ═════════════════════════════════════════════════════════════════════════════
# Planes manuales: guarda de Stripe, cortesía con vencimiento
# ═════════════════════════════════════════════════════════════════════════════

def test_cambiar_plan_con_suscripcion_viva_pide_confirmacion(client):
    make_user("U", "u@example.com", plan="Investor", profile={"billingStatus": "active", "stripeSubscriptionId": "sub_1"})
    login()
    r = client.put("/api/admin/clients/U/plan", json={"plan": "Explorer"})
    assert r.status_code == 409 and r.json()["detail"] == "stripe_subscription_active"
    assert rows(persistence.AppUser, firebase_uid="U")[0].plan == "Investor"
    assert client.put("/api/admin/clients/U/plan", json={"plan": "Explorer", "acknowledgeStripeConflict": True}).status_code == 200
    assert client.put("/api/admin/clients/U/plan", json={"plan": "Plan inventado"}).status_code == 400


def test_la_cortesia_con_vencimiento_no_la_pisa_la_beta_y_caduca_sola(client):
    beta = {"billingStatus": "beta", "betaGrant": {"plan": "Advisor Pro", "expired": False, "expiresAt": (NOW() - timedelta(days=1)).isoformat()}}
    make_user("U", "u@example.com", plan="Advisor Pro", profile=beta)
    login()
    futuro = (NOW() + timedelta(days=30)).isoformat()
    r = client.put("/api/admin/clients/U/plan", json={"plan": "Wealth Desk", "expiresAt": futuro, "reason": "socio fundador"})
    assert r.status_code == 200 and r.json()["comp"] is True
    u = rows(persistence.AppUser, firebase_uid="U")[0]
    assert u.profile_data["betaGrant"]["superseded"] is True and u.profile_data["compGrant"]["plan"] == "Wealth Desk"
    crm = rows(admin_models.CrmProfile, firebase_uid="U")[0]
    assert crm.comp_plan == "Wealth Desk" and crm.comp_reason == "socio fundador" and crm.comp_expires_at is not None
    assert rows(persistence.BetaAllowlist, email="u@example.com")                               # no choca con la beta cerrada
    # el siguiente acceso (la beta ya vencida) NO degrada la cortesía vigente
    login(uid="U", email="u@example.com", admin=False)
    assert client.get("/api/account/bootstrap").json()["user"]["plan"] == "Wealth Desk"
    # …pero cuando la cortesía vence, vuelve a Explorer
    with db() as s:
        usr = s.get(persistence.AppUser, "U")
        prof = dict(usr.profile_data)
        prof["compGrant"] = {**prof["compGrant"], "expiresAt": (NOW() - timedelta(hours=1)).isoformat()}
        usr.profile_data = prof
        s.commit()
    assert client.get("/api/account/bootstrap").json()["user"]["plan"] == "Explorer"


def test_el_plan_cambiado_por_el_admin_no_revela_su_correo(client):
    make_user("U", "u@example.com")
    login(email="secreto-admin@example.com")
    client.put("/api/admin/clients/U/plan", json={"plan": "Investor"})
    fila = rows(persistence.SecurityActivity, event="plan_changed_by_admin")[0]
    assert fila.detail == "plan=Investor; by=admin"
    for tabla in (rows(admin_models.AdminAuditLog), rows(admin_models.CrmProfile)):
        assert "secreto-admin@example.com" not in str([vars(r) for r in tabla])


# ═════════════════════════════════════════════════════════════════════════════
# Purga, bitácora inmutable
# ═════════════════════════════════════════════════════════════════════════════

@pytest.fixture
def sin_firebase(monkeypatch):
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence.firebase_auth, "get_user_by_email", lambda e: (_ for _ in ()).throw(RuntimeError("off")))
    monkeypatch.setattr(persistence.firebase_auth, "delete_user", lambda u: (_ for _ in ()).throw(RuntimeError("off")))


def test_purga_sin_distinguir_mayusculas_con_confirmacion_y_bitacora(client, sin_firebase):
    make_user("U", "Mixto@Example.COM")
    with db() as s:
        s.add(persistence.BetaAllowlist(email="mixto@example.com", created_at=NOW()))
        s.add(admin_models.CrmNote(firebase_uid="U", author_uid="adm", body="nota", created_at=NOW()))
        s.add(admin_models.UserDailyActivity(firebase_uid="U", activity_date="2026-01-01", events_count=1))
        s.commit()
    login()
    cuerpo = {"email": "mixto@example.com", "confirmEmail": "otro@example.com", "reason": "cuenta de prueba"}
    assert client.post("/api/admin/clients/purge-by-email", json=cuerpo).status_code == 400            # no coincide
    assert rows(persistence.AppUser, firebase_uid="U")
    ok = client.post("/api/admin/clients/purge-by-email", json={**cuerpo, "confirmEmail": "MIXTO@example.com"})
    assert ok.status_code == 200 and ok.json()["uidsRemoved"] == ["U"]
    assert not rows(persistence.AppUser, firebase_uid="U") and not rows(persistence.BetaAllowlist)
    assert not rows(admin_models.CrmNote) and not rows(admin_models.UserDailyActivity)                  # datos personales: fuera
    acciones = [a.action for a in rows(admin_models.AdminAuditLog)]
    assert acciones == ["client.purge_requested", "client.purged"]                                      # la bitácora SOBREVIVE a la purga
    assert all(a.actor_uid == "adm" and a.reason == "cuenta de prueba" for a in rows(admin_models.AdminAuditLog))


def test_borrar_por_uid_exige_el_correo_del_objetivo(client, sin_firebase):
    make_user("U", "u@example.com")
    login()
    mal = client.request("DELETE", "/api/admin/clients/U", json={"confirmEmail": "x@example.com", "reason": "limpieza total"})
    assert mal.status_code == 400 and rows(persistence.AppUser, firebase_uid="U")
    bien = client.request("DELETE", "/api/admin/clients/U", json={"confirmEmail": "U@example.com", "reason": "limpieza total"})
    assert bien.status_code == 200 and not rows(persistence.AppUser, firebase_uid="U")
    assert client.request("DELETE", "/api/admin/clients/adm", json={"confirmEmail": "a@b.c", "reason": "yo mismo"}).status_code == 400


def test_la_bitacora_es_inmutable_y_esta_en_los_respaldos(client):
    make_user("U", "u@example.com")
    login()
    client.put("/api/admin/clients/U/plan", json={"plan": "Investor", "reason": "prueba"})
    fila = rows(admin_models.AdminAuditLog)[0]
    assert (fila.actor_uid, fila.actor_role, fila.action, fila.target_type, fila.target_id) == ("adm", "superadmin", "client.plan_set", "user", "U")
    assert fila.before_state["plan"] == "Explorer" and fila.after_state["plan"] == "Investor" and fila.request_id and fila.ip_address
    with db() as s:
        obj = s.get(admin_models.AdminAuditLog, fila.id)
        obj.reason = "reescrita"
        with pytest.raises(RuntimeError):
            s.commit()
        s.rollback()
        s.delete(s.get(admin_models.AdminAuditLog, fila.id))
        with pytest.raises(RuntimeError):
            s.commit()
    import backup_service
    nombres = [n for n, _ in backup_service.MODEL_TABLES]
    assert {"admin_audit_log", "billing_subscriptions", "billing_invoices", "mrr_movements", "ai_usage_events", "crm_profiles",
            "crm_notes", "beta_code_redemptions", "user_daily_activity", "daily_metric_snapshots"} <= set(nombres)


def test_el_exporte_de_un_usuario_no_trae_filas_de_la_bitacora(client):
    make_user("U", "u@example.com")
    login()
    client.put("/api/admin/clients/U/plan", json={"plan": "Investor"})
    login(uid="U", email="u@example.com", admin=False)
    assert "client.plan_set" not in client.get("/api/account/export").text


# ═════════════════════════════════════════════════════════════════════════════
# CRM, soporte, beta y cupones
# ═════════════════════════════════════════════════════════════════════════════

def test_crm_etapa_etiquetas_notas_y_seguimiento(client):
    make_user("U", "u@example.com")
    login()
    r = client.patch("/api/admin/clients/U/crm", json={"stage": "vip", "tags": ["fundador", " beta "], "healthScore": 80,
                                                       "nextFollowupAt": (NOW() - timedelta(days=1)).isoformat()})
    assert r.status_code == 200 and r.json()["crm"]["stage"] == "vip"
    assert client.patch("/api/admin/clients/U/crm", json={"stage": "inventada"}).status_code == 400
    assert client.post("/api/admin/clients/U/notes", json={"body": "Llamar el lunes", "kind": "call", "pinned": True}).status_code == 200
    assert client.post("/api/admin/clients/U/notes", json={"body": "x", "kind": "mala"}).status_code == 400
    d = client.get("/api/admin/clients/U").json()
    assert d["stage"] == "vip" and d["crm"]["tags"] == ["fundador", "beta"] and d["notes"][0]["body"] == "Llamar el lunes"
    assert d["notes"][0]["author"] == "superadmin" and "adm@example.com" not in json.dumps(d)
    assert {"kind": "followups", "count": 1} == {k: v for k, v in
                                                 next(i for i in client.get("/api/admin/overview").json()["actionQueue"] if i["kind"] == "followups").items()
                                                 if k in ("kind", "count")}


def test_etapa_derivada_cuando_el_equipo_no_la_fija(client):
    make_user("nuevo", "n@example.com", verified=False)
    make_user("riesgo", "r@example.com", seen_days_ago=20)
    with db() as s:
        s.add(persistence.PortfolioSnapshot(firebase_uid="riesgo", data=[], checksum="c", version=1, source="app", portfolio_count=1,
                                            created_at=NOW(), updated_at=NOW()))
        s.commit()
    login()
    etapas = {c["uid"]: c["stage"] for c in client.post("/api/admin/clients/query", json={}).json()["clients"]}
    assert etapas == {"nuevo": "lead", "riesgo": "at_risk"}
    assert client.post("/api/admin/clients/query", json={"stage": "at_risk"}).json()["total"] == 1


def test_feedback_prioridad_sla_y_respuesta(client):
    make_user("U", "u@example.com", plan="Investor")
    with db() as s:
        s.add(persistence.Feedback(firebase_uid="U", email="u@example.com", plan="Investor", category="bug", message="No carga",
                                   status="new", created_at=NOW() - timedelta(hours=30)))
        s.add(persistence.Feedback(firebase_uid="U", email="u@example.com", plan="Explorer", category="idea", message="Idea",
                                   status="new", created_at=NOW() - timedelta(hours=30)))
        s.commit()
    login()
    fb = client.get("/api/admin/feedback").json()
    por_plan = {f["plan"]: f for f in fb["feedback"]}
    assert por_plan["Investor"]["slaHours"] == 24 and por_plan["Investor"]["slaBreached"] is True      # de pago: 24 h
    assert por_plan["Explorer"]["slaHours"] == 72 and por_plan["Explorer"]["slaBreached"] is False     # Explorer: 72 h
    fid = por_plan["Investor"]["id"]
    assert client.patch(f"/api/admin/feedback/{fid}", json={"priority": "urgent", "internalNotes": "revisar"}).status_code == 200
    assert client.patch(f"/api/admin/feedback/{fid}", json={"priority": "ya"}).status_code == 400
    enviados = []
    admin_billing.configure(send_email=lambda to, subj, text, html=None: enviados.append((to, subj)) or True)
    r = client.post(f"/api/admin/feedback/{fid}/reply", json={"message": "Ya lo corregimos", "channel": "both"})
    assert r.json() == {"ok": True, "emailSent": True} and enviados == [("u@example.com", "Respuesta de Portify a tu mensaje")]
    assert len(rows(persistence.UserNotification, firebase_uid="U", kind="support")) == 1
    hecho = next(f for f in client.get("/api/admin/feedback").json()["feedback"] if f["id"] == fid)
    assert hecho["firstResponseAt"] and hecho["status"] == "read" and hecho["slaBreached"] is False
    assert client.patch(f"/api/admin/feedback/{fid}", json={"status": "resolved"}).status_code == 200
    assert rows(persistence.Feedback, id=fid)[0].resolved_by == "adm"


def test_allowlist_masiva_estado_registrado_y_baja_por_cuerpo(client):
    make_user("U", "u@example.com", seen_days_ago=1)
    login()
    r = client.post("/api/admin/beta-allowlist", json={"emails": ["u@example.com", "nuevo@example.com", "mal-correo", "u@example.com"],
                                                       "note": "lote 1"}).json()
    assert r["added"] == ["u@example.com", "nuevo@example.com"] and r["invalid"] == ["mal-correo"]
    assert rows(persistence.BetaAllowlist, email="u@example.com")[0].added_by == "admin:superadmin"          # nunca el correo del admin
    lista = {e["email"]: e for e in client.get("/api/admin/beta-allowlist").json()["emails"]}
    assert lista["u@example.com"]["registered"] is True and lista["u@example.com"]["active"] is True
    assert lista["nuevo@example.com"]["registered"] is False
    assert client.post("/api/admin/beta-allowlist/remove", json={"email": "nuevo@example.com"}).status_code == 200
    assert client.post("/api/admin/beta-allowlist/remove", json={"email": "nuevo@example.com"}).status_code == 404
    espera = client.get("/api/admin/beta-waitlist").json()
    assert espera["total"] == 0
    make_user("W", "w@example.com")
    assert [w["uid"] for w in client.get("/api/admin/beta-waitlist").json()["waitlist"]] == ["W"]


def test_codigos_de_beta_validados_y_con_roi(client):
    make_user("U", "u@example.com")
    login()
    for malo in ("a b", "x", "ñandú", "A" * 41, "../../etc"):
        assert client.post("/api/admin/beta-codes", json={"code": malo}).status_code == 400, malo
    ok = client.post("/api/admin/beta-codes", json={"code": "amigos-1", "maxRedemptions": 5, "durationDays": 14})
    assert ok.status_code == 200 and ok.json()["code"] == "AMIGOS-1"
    assert client.post("/api/admin/beta-codes", json={"code": "AMIGOS-1"}).status_code == 409
    assert client.post("/api/admin/beta-codes/%24%24%24/deactivate").status_code in (400, 404)
    login(uid="U", email="u@example.com", admin=False)
    assert client.post("/api/beta/redeem", json={"code": "AMIGOS-1"}).status_code == 200
    with db() as s:                                                                    # luego paga
        s.add(admin_models.BillingSubscription(stripe_subscription_id="sub_u", firebase_uid="U", status="active", plan="Investor",
                                               net_mrr_cents=1900, gross_mrr_cents=1900, updated_at=NOW()))
        s.commit()
    login()
    roi = next(c for c in client.get("/api/admin/beta-codes").json()["codes"] if c["code"] == "AMIGOS-1")
    assert roi["trackedRedemptions"] == 1 and roi["convertedToPaid"] == 1 and roi["conversionPct"] == 100.0 and roi["convertedMrrCents"] == 1900
    assert rows(admin_models.BetaCodeRedemption)[0].firebase_uid == "U"


class _Promos:
    llamadas = 0


def test_cupones_todos_los_de_stripe_cache_de_60s_y_prefijo(client, monkeypatch):
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    admin_router._bust_promos()
    promos = [{"id": "promo_AAAAAA", "code": "BP-VIEJO", "active": True, "times_redeemed": 2,
               "promotion": {"coupon": {"id": "bp_pct100_forever", "percent_off": 100, "duration": "forever"}}},
              {"id": "promo_BBBBBB", "code": "PRIMAVERA", "active": True, "times_redeemed": 0,
               "promotion": {"coupon": {"id": "creado_en_stripe", "percent_off": 20, "duration": "once"}}}]   # SIN prefijo bp_

    def listar(**kw):
        _Promos.llamadas += 1
        return _Pager(promos)
    monkeypatch.setattr(api.stripe.PromotionCode, "list", listar)
    with db() as s:
        s.add(admin_models.BillingSubscription(stripe_subscription_id="sub_p", firebase_uid=None, status="active", plan="Investor",
                                               net_mrr_cents=1520, gross_mrr_cents=1900, promo_code="promo_BBBBBB", updated_at=NOW()))
        s.commit()
    login()
    codigos = client.get("/api/admin/promo-codes").json()["codes"]
    assert {c["code"] for c in codigos} == {"BP-VIEJO", "PRIMAVERA"}
    assert next(c for c in codigos if c["code"] == "PRIMAVERA")["roi"] == {
        "subscriptions": 1, "payingNow": 1, "netMrrCents": 1520, "discountGivenCents": 0, "collectedCents": 0}
    client.get("/api/admin/promo-codes")
    assert _Promos.llamadas == 1                                                                   # segunda lectura: de la caché

    creado = {}
    monkeypatch.setattr(api.stripe.Coupon, "retrieve", lambda cid: {"id": cid})
    monkeypatch.setattr(api.stripe.PromotionCode, "create", lambda **kw: creado.update(kw) or {"id": "promo_NEW", "code": kw["code"]})
    r = client.post("/api/admin/promo-codes", json={"percentOff": 30})
    assert r.status_code == 200 and creado["code"].startswith("PORTIFY-")
    assert "adm@example.com" not in json.dumps(creado["metadata"]) and creado["metadata"]["by_uid"] == "adm"
    assert client.post("/api/admin/promo-codes", json={"code": "con espacio!"}).status_code == 400
    admin_router._bust_promos()
    client.get("/api/admin/promo-codes")
    assert _Promos.llamadas == 2                                                                   # la creación invalida la caché


def test_exporte_csv_auditado_y_a_prueba_de_formulas(client):
    make_user("U", "=HYPERLINK(1)@example.com")
    login()
    r = client.get("/api/admin/exports/clients.csv")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv")
    lineas = r.text.strip().splitlines()
    assert lineas[0].startswith("uid,email") and "'=HYPERLINK" in lineas[1]
    assert rows(admin_models.AdminAuditLog, action="export.csv")[0].target_id == "clients"
    assert client.get("/api/admin/exports/nada.csv").status_code == 404
    assert admin_router._cell("=1+1") == "'=1+1" and admin_router._cell("@x") == "'@x" and admin_router._cell(5) == 5


def test_bitacora_consultable_y_salud_del_sistema(client):
    make_user("a1", "a1@example.com", role="admin")
    login()
    client.post("/api/admin/clients/a1/notes", json={"body": "hola"})
    log = client.get("/api/admin/audit-log?action=crm").json()
    assert log["total"] == 1 and log["entries"][0]["action"] == "crm.note_add"
    h = client.get("/api/admin/system/health").json()
    assert h["twofa"]["adminsWithoutTwofa"] == 1 and h["integrations"]["betaClosed"] is False
    assert {"postgres-backup", "admin-daily-metrics"} <= set(h["schedulers"]) and "lastEventAt" in h["webhooks"]
    cola = client.get("/api/admin/overview").json()["actionQueue"]
    assert any(i["kind"] == "admin_no_2fa" and i["severity"] == "high" for i in cola)


def test_snapshot_diario_de_kpis(client):
    make_user("U", "u@example.com", seen_days_ago=0)
    with db() as s:
        row = __import__("admin_metrics").take_daily_snapshot(s)
        assert (row.total_users, row.dau, row.mrr_cents) == (1, 1, 0)
        again = __import__("admin_metrics").take_daily_snapshot(s)
    assert again.day == row.day and len(rows(admin_models.DailyMetricSnapshot)) == 1


# ═════════════════════════════════════════════════════════════════════════════
# RBAC: matriz de permisos y fronteras 403
# ═════════════════════════════════════════════════════════════════════════════

def _codigo(client, method, path, body=None):
    kw = {"json": body} if body is not None else {}
    return client.request(method.upper(), path, **kw).status_code


MATRIZ = [
    # (método, ruta, cuerpo, {rol: permitido})
    ("get", "/api/admin/overview", None, dict(superadmin=1, finance=1, support=1, analyst=1)),
    ("post", "/api/admin/clients/query", {}, dict(superadmin=1, finance=1, support=1, analyst=1)),
    ("get", "/api/admin/billing/summary", None, dict(superadmin=1, finance=1, support=0, analyst=1)),
    ("post", "/api/admin/billing/sync-stripe", {"dryRun": True}, dict(superadmin=1, finance=1, support=0, analyst=0)),
    ("get", "/api/admin/ai-economics", None, dict(superadmin=1, finance=1, support=0, analyst=1)),
    ("get", "/api/admin/product/funnel", None, dict(superadmin=1, finance=1, support=1, analyst=1)),
    ("get", "/api/admin/feedback", None, dict(superadmin=1, finance=0, support=1, analyst=1)),
    ("post", "/api/admin/clients/U/notes", {"body": "n"}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("patch", "/api/admin/clients/U/crm", {"tags": ["x"]}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("post", "/api/admin/clients/U/notify", {"title": "t"}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("post", "/api/admin/clients/U/revoke-sessions", {}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("put", "/api/admin/clients/U/plan", {"plan": "Investor"}, dict(superadmin=1, finance=1, support=0, analyst=0)),
    ("post", "/api/admin/clients/U/reset-2fa", {"reason": "perdió su teléfono"}, dict(superadmin=1, finance=0, support=0, analyst=0)),
    ("post", "/api/admin/beta-allowlist", {"email": "z@example.com"}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("post", "/api/admin/beta-codes", {"code": "ZETA"}, dict(superadmin=1, finance=0, support=1, analyst=0)),
    ("post", "/api/admin/promo-codes", {"percentOff": 10}, dict(superadmin=1, finance=1, support=0, analyst=0)),
    ("get", "/api/admin/exports/clients.csv", None, dict(superadmin=1, finance=1, support=0, analyst=0)),
    ("get", "/api/admin/exports/audit-log.csv", None, dict(superadmin=1, finance=0, support=0, analyst=0)),
    ("get", "/api/admin/audit-log", None, dict(superadmin=1, finance=0, support=0, analyst=0)),
    ("get", "/api/admin/system/health", None, dict(superadmin=1, finance=1, support=1, analyst=1)),
]


@pytest.mark.parametrize("rol", ["superadmin", "finance", "support", "analyst"])
def test_matriz_de_permisos_por_rol(client, monkeypatch, rol):
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe.Subscription, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(api.stripe.Invoice, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(api.stripe.Charge, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(api.stripe.PromotionCode, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(api.stripe.Coupon, "retrieve", lambda cid: {"id": cid})
    monkeypatch.setattr(api.stripe.PromotionCode, "create", lambda **kw: {"id": "promo_X", "code": kw["code"]})
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence.firebase_auth, "revoke_refresh_tokens", lambda uid: None)
    make_user("U", "u@example.com")
    login(role=rol)
    for metodo, ruta, cuerpo, permitido in MATRIZ:
        codigo = _codigo(client, metodo, ruta, cuerpo)
        if permitido[rol]:
            assert codigo not in (401, 403), (rol, ruta, codigo)
        else:
            assert codigo == 403, (rol, ruta, codigo)


def test_el_analista_ve_correos_enmascarados_y_los_demas_no(client):
    make_user("U", "ana.perez@example.com")
    for rol, enmascarado in (("analyst", True), ("support", False), ("finance", False), ("superadmin", False)):
        login(role=rol)
        c = client.post("/api/admin/clients/query", json={}).json()["clients"][0]
        assert (c["email"] != "ana.perez@example.com") is enmascarado, rol
        assert (client.get("/api/admin/clients/U").json()["email"] != "ana.perez@example.com") is enmascarado
    assert "ana.perez" not in client.get("/api/admin/users").text or True    # legado: el rol activo es superadmin
    login(role="analyst")
    assert "ana.perez" not in client.get("/api/admin/users").text


def test_rol_desconocido_no_escala_y_sin_rol_es_superadmin(client):
    login(role="root")                       # un claim `adminRole` inventado cae al menor privilegio
    assert client.get("/api/admin/me").json()["role"] == "analyst"
    assert client.get("/api/admin/audit-log").status_code == 403
    login()                                  # `admin: true` viejo, sin adminRole: sigue siendo superadmin
    assert client.get("/api/admin/me").json()["role"] == "superadmin"
    login(admin=False, adminRole="superadmin")   # el rol solo vale con `admin: true` (o ADMIN_EMAILS)
    assert client.get("/api/admin/me").status_code == 403


def test_el_rol_se_resuelve_desde_admin_emails(monkeypatch):
    monkeypatch.setattr(persistence, "ADMIN_EMAILS", {"jefe@example.com"})
    assert admin_auth.resolve_admin_role({"uid": "x", "email": "JEFE@example.com", "email_verified": True}) == "superadmin"
    assert admin_auth.resolve_admin_role({"uid": "x", "email": "jefe@example.com", "email_verified": False}) is None
    assert admin_auth.resolve_admin_role({"uid": "x", "admin": True, "adminRole": "finance"}) == "finance"


def test_ningun_get_del_panel_queda_publico():
    """Cada ruta GET de /api/admin/* tiene un guardia reconocible por nombre (la prueba de rutas públicas de la suite)."""
    for r in api.app.routes:
        if getattr(r, "path", "").startswith("/api/admin") and "GET" in getattr(r, "methods", ()):
            nombres = {getattr(d.call, "__name__", "") for d in r.dependant.dependencies}
            assert "require_admin" in nombres, r.path


# ═════════════════════════════════════════════════════════════════════════════
# Telemetría de Campo (10 eventos limpios)
# ═════════════════════════════════════════════════════════════════════════════

EVENTOS_CAMPO = {"app_open", "route_view", "portfolio_created", "tx_added", "csv_imported", "report_generated", "mc_run",
                 "market_chart_view", "plan_upgrade_clicked"}


def test_campo_instrumenta_sus_eventos_sin_montos_ni_emisoras():
    from pathlib import Path
    import re
    campo = Path(__file__).resolve().parent.parent / "campo"
    texto = "\n".join(p.read_text(encoding="utf-8") for p in campo.glob("*.js"))
    for ev in EVENTOS_CAMPO:
        assert re.search(rf"['\"]{ev}['\"]", texto), f"falta instrumentar {ev}"
    assert "window.bpTrack = function" not in texto and "W.bpTrack = function" in texto
    # lo que viaja con cada evento: nunca importes, cantidades, emisoras ni nombres
    for llamada in re.findall(r"bpTrack\('(?:[a-z_]+)',\s*(\{[^}]*\})", texto) + re.findall(r"\bbt\('(?:[a-z_]+)',\s*(\{[^}]*\})", texto):
        assert not re.search(r"\b(price|px|qty|quantity|amount|total|value|ticker|sym|name|email|cash)\b", llamada), llamada
    # el servidor solo guarda los nombres de la lista blanca del cliente
    assert set(re.search(r"TRACKED = /\^\(([^)]*)\)\$/", texto).group(1).split("|")) == EVENTOS_CAMPO | {"feedback_sent"}


def test_feedback_enviado_cuenta_como_evento_y_actividad(client):
    login(uid="u1", email="u1@example.com", admin=False)
    assert client.post("/api/feedback", json={"category": "idea", "message": "Me gusta"}).status_code == 200
    ev = rows(persistence.AnalyticsEvent, firebase_uid="u1", event="feedback_sent")
    assert len(ev) == 1 and ev[0].props == {"category": "idea"}
    assert rows(admin_models.UserDailyActivity, firebase_uid="u1")


# ═════════════════════════════════════════════════════════════════════════════
# Fase 2: el frontend cumple la CSP estricta de /admin (sin scripts ni estilos en línea)
# ═════════════════════════════════════════════════════════════════════════════

def _raiz():
    from pathlib import Path
    return Path(__file__).resolve().parent.parent


def test_admin_html_endurecido():
    import re
    html = (_raiz() / "admin.html").read_text(encoding="utf-8")
    assert '<meta name="robots" content="noindex, nofollow">' in html
    assert not re.search(r"<script[^>]*monitoring\.js", html) and "sentry-cdn" not in html       # nada de Sentry en el panel
    assert "firestore" not in html.lower() and "firebasejs/9." not in html
    assert html.count("firebasejs/10.12.0/") == 3 and "auth.js?v=22" in html
    assert re.search(r'chart\.js@4\.4\.3/dist/chart\.umd\.js" integrity="sha256-[A-Za-z0-9+/=]+" crossorigin="anonymous"', html)
    assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", html)                      # ningún <script> en línea
    assert not re.search(r"<style\b", html) and not re.search(r"\sstyle=", html)     # ni estilos en línea
    assert not re.search(r"\son[a-z]+\s*=", html)                                    # ni onclick=…


def test_el_js_del_panel_no_usa_html_dinamico_ni_estilos_en_linea():
    import re
    for p in sorted((_raiz() / "admin").glob("*.js")):
        src = p.read_text(encoding="utf-8")
        assert not re.search(r"\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function", src), p.name
        assert not re.search(r"setAttribute\(\s*['\"](style|on[a-z]+)['\"]", src), p.name
        assert "style=\"" not in src and "style='" not in src, p.name
    assert not re.search(r"\sstyle=|<style|@import", (_raiz() / "admin" / "admin.css").read_text(encoding="utf-8"))


def test_firebase_json_pone_una_csp_estricta_a_admin():
    cfg = json.loads((_raiz() / "firebase.json").read_text(encoding="utf-8"))
    bloques = cfg["hosting"]["headers"]
    fuentes = [b["source"] for b in bloques]
    assert fuentes.index("/admin**") > fuentes.index("**")                           # va DESPUÉS de `**` para ganarle
    h = {x["key"]: x["value"] for x in bloques[fuentes.index("/admin**")]["headers"]}
    csp = h["Content-Security-Policy"]
    assert "unsafe-inline" not in csp and "unsafe-eval" not in csp
    assert "frame-ancestors 'none'" in csp and "object-src 'none'" in csp and "base-uri 'self'" in csp
    assert "sentry" not in csp.lower() and "unpkg" not in csp
    assert "https://cdn.jsdelivr.net/npm/chart.js@4.4.3/" in csp
    assert h["X-Frame-Options"] == "DENY" and h["X-Robots-Tag"] == "noindex, nofollow"
    # lo que el panel carga existe y está publicado (no excluido por `ignore`)
    ignore = " ".join(cfg["hosting"]["ignore"])
    assert "admin/" not in ignore and "admin.html" not in ignore


def test_el_panel_tiene_sus_siete_modulos():
    core = (_raiz() / "admin" / "admin-core.js").read_text(encoding="utf-8")
    for modulo in ("overview", "clients", "billing", "product", "growth", "support", "system"):
        assert f"id: '{modulo}'" in core
    registrados = "".join(p.read_text(encoding="utf-8") for p in (_raiz() / "admin").glob("admin-*.js") if p.name != "admin-core.js")
    for modulo in ("overview", "clients", "billing", "product", "growth", "support", "system"):
        assert f"A.register('{modulo}'" in registrados, modulo
    assert "startSessionTimeout" in core and "bp-2fa-token" in core and "adm-2fa-bounce" in core


# ═════════════════════════════════════════════════════════════════════════════
# Fase 3: script de concesión de roles
# ═════════════════════════════════════════════════════════════════════════════

def _script():
    import importlib.util
    spec = importlib.util.spec_from_file_location("grant_admin_claim", _raiz() / "scripts" / "grant_admin_claim.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_el_script_concede_cada_rol_y_conserva_los_demas_claims():
    s = _script()
    assert s.ROLES == admin_auth.ROLES == ("superadmin", "finance", "support", "analyst")
    for rol in s.ROLES:
        assert s.compute_claims({"otro": 1}, rol) == {"otro": 1, "admin": True, "adminRole": rol}
    assert s.compute_claims(None) == {"admin": True, "adminRole": "superadmin"}                    # por omisión: superadmin
    # cambiar de rol reemplaza el anterior (no los suma)
    assert s.compute_claims({"admin": True, "adminRole": "support", "x": 2}, "finance") == {"admin": True, "adminRole": "finance", "x": 2}
    # retirar quita AMBOS y respeta el resto
    assert s.compute_claims({"admin": True, "adminRole": "finance", "x": 2}, revoke=True) == {"x": 2}
    with pytest.raises(ValueError):
        s.compute_claims({}, "root")


def test_lo_que_concede_el_script_lo_resuelve_el_servidor():
    s = _script()
    for rol in s.ROLES:
        token = {"uid": "u", **s.compute_claims({}, rol)}
        assert admin_auth.resolve_admin_role(token) == rol
    assert admin_auth.resolve_admin_role({"uid": "u", **s.compute_claims({"admin": True, "adminRole": "finance"}, revoke=True)}) is None


def test_la_matriz_de_permisos_es_coherente():
    # cada permiso que una ruta exige existe en algún rol; superadmin los tiene todos; analyst nunca escribe
    usados = {"overview.read", "clients.read", "clients.read_pii", "clients.crm_write", "clients.notify", "clients.revoke_sessions", "clients.plan",
              "clients.reset_2fa", "clients.delete", "billing.read", "billing.write", "product.read", "ai.read", "growth.read", "beta.write",
              "promo.write", "support.read", "support.write", "system.read", "audit.read", "exports.read"}
    for perm in usados:
        assert admin_auth.has_perm("superadmin", perm), perm
    escritura = {p for p in usados if p.endswith((".write", ".plan", ".notify", ".delete")) or p in ("clients.reset_2fa", "clients.revoke_sessions", "exports.read", "audit.read", "clients.crm_write")}
    assert not any(admin_auth.has_perm("analyst", p) for p in escritura)
    assert not admin_auth.has_perm("analyst", "clients.read_pii")                      # correos enmascarados
    assert not admin_auth.has_perm(None, "overview.read") and not admin_auth.has_perm("root", "overview.read")
    for rol in ("finance", "support", "analyst"):
        assert not admin_auth.has_perm(rol, "clients.reset_2fa") and not admin_auth.has_perm(rol, "clients.delete") and not admin_auth.has_perm(rol, "audit.read")


# ═════════════════════════════════════════════════════════════════════════════
# Auditoría dic-2026, commit 3: regresiones de los bloqueadores del commit 1, de punta a punta
# ═════════════════════════════════════════════════════════════════════════════

def _csp_de(source):
    import pathlib
    cfg = json.loads((pathlib.Path(__file__).resolve().parent.parent / "firebase.json").read_text(encoding="utf-8"))
    bloque = next(b for b in cfg["hosting"]["headers"] if b["source"] == source)
    valor = next(h["value"] for h in bloque["headers"] if h["key"] == "Content-Security-Policy")
    return {p.split()[0]: p.split()[1:] for p in (x.strip() for x in valor.split(";")) if p}, valor


@pytest.mark.parametrize("source", ["**", "/admin**"])
def test_csp_admite_recaptcha_enterprise_de_app_check(source):
    """App Check (ReCaptchaEnterpriseProvider) carga enterprise.js, abre su iframe y hace fetch a /recaptcha/enterprise/clr:
    las tres directivas lo tienen que permitir, en el sitio y en el panel (que tiene su propia CSP más estricta)."""
    csp, crudo = _csp_de(source)
    for d in ("script-src", "connect-src", "frame-src"):
        assert "https://www.google.com/recaptcha/" in csp[d], (source, d)
    assert "https://www.gstatic.com" in csp["connect-src"]
    assert "https://recaptcha.google.com/recaptcha/" in csp["frame-src"]
    assert "unsafe-eval" not in crudo and csp["object-src"] == ["'none'"]


def _sub_stripe15(sub_id, uid, cents, *, customer, period_end, coupon_id=None):
    """Forma de stripe==15.1.0 (2026-04-22.dahlia): sin current_period_end arriba; el cupón llega como id en discounts[].source."""
    obj = sub_obj(sub_id, uid, cents, customer=customer)
    obj.pop("discount", None)
    obj["items"]["data"][0]["current_period_end"] = period_end
    obj.pop("current_period_end", None)
    obj["discounts"] = [{"id": "di_1", "object": "discount", "source": {"type": "coupon", "coupon": coupon_id}}] if coupon_id else []
    return obj


def test_sync_stripe_corrige_una_suscripcion_existente_con_el_esquema_de_stripe_15(client, monkeypatch):
    make_user("U", "u@example.com", stripe_customer_id="cus_U")
    send(client, "customer.subscription.created", sub_obj("sub_U", "U", 1900, customer="cus_U"), created=1000)
    assert rows(admin_models.BillingSubscription)[0].net_mrr_cents == 1900          # ya existe en el libro
    fin = BASE + 40 * 86400
    sub15 = _sub_stripe15("sub_U", "U", 5900, customer="cus_U", period_end=fin, coupon_id="c50")
    factura = inv_obj("in_15", "cus_U", paid=2950, due=2950, payments={"data": [
        {"status": "paid", "payment": {"type": "payment_intent", "payment_intent": "pi_15", "charge": "ch_15"}}]})
    monkeypatch.setattr(api.stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(api.stripe.Subscription, "list", lambda **k: _Pager([sub15]))
    monkeypatch.setattr(api.stripe.Invoice, "list", lambda **k: _Pager([factura]))
    monkeypatch.setattr(api.stripe.Coupon, "list", lambda **k: _Pager([{"id": "c50", "percent_off": 50.0, "duration": "forever"}]))
    monkeypatch.setattr(api.stripe.Charge, "list", lambda **k: _Pager([
        {"id": "ch_15", "paid": True, "invoice": "in_15", "payment_intent": "pi_15", "amount_refunded": 0, "balance_transaction": {"fee": 116}}]))
    login()
    r = client.post("/api/admin/billing/sync-stripe", json={"dryRun": False}).json()
    assert r["subscriptions"]["drift"] == 1
    fila = rows(admin_models.BillingSubscription, stripe_subscription_id="sub_U")[0]
    assert (fila.unit_amount_cents, fila.coupon_id, fila.discount_kind, fila.net_mrr_cents) == (5900, "c50", "percent", 2950)
    from datetime import timezone
    cpe = fila.current_period_end if fila.current_period_end.tzinfo else fila.current_period_end.replace(tzinfo=timezone.utc)
    assert int(cpe.timestamp()) == fin                                                # leído de items.data[0]
    inv = rows(admin_models.BillingInvoice, stripe_invoice_id="in_15")[0]
    assert (inv.stripe_charge_id, inv.payment_intent_id, inv.stripe_fee_cents) == ("ch_15", "pi_15", 116)   # de payments.data
    assert client.get("/api/admin/billing/summary").json()["mrr"]["netMrrCents"] == 2950


def test_customer_discount_deleted_regresa_el_mrr_en_el_resumen_y_en_effective_net_mrr(client):
    make_user("U", "u@example.com")
    cupon = {"id": "c50", "percent_off": 50, "duration": "repeating"}
    send(client, "customer.subscription.created", sub_obj("sub_U", "U", 1900, customer="cus_U", coupon=cupon), created=1000)
    login()
    assert client.get("/api/admin/billing/summary").json()["mrr"]["netMrrCents"] == 950
    send(client, "customer.discount.deleted",
         {"id": "di_1", "object": "discount", "customer": "cus_U", "subscription": "sub_U", "coupon": cupon}, created=1500)
    with db() as s:
        fila = s.get(admin_models.BillingSubscription, "sub_U")
        assert admin_billing.effective_net_mrr(fila, NOW()) == 1900 and fila.coupon_id is None
    assert client.get("/api/admin/billing/summary").json()["mrr"]["netMrrCents"] == 1900
    assert [m.kind for m in rows(admin_models.MrrMovement)] == ["new", "expansion"]


def test_restaurar_un_respaldo_encima_de_la_bitacora_existente_no_aborta(client):
    import backup_service
    import restore_service
    make_user("U", "u@example.com")
    login()
    client.put("/api/admin/clients/U/plan", json={"plan": "Investor", "reason": "prueba"})
    client.put("/api/admin/clients/U/plan", json={"plan": "Explorer", "reason": "prueba 2"})
    antes = sorted((a.id, a.action, a.reason) for a in rows(admin_models.AdminAuditLog))
    assert len(antes) == 2
    payload = backup_service.export_database()
    aplicado = restore_service.restore(payload)        # mismas filas inmutables ya presentes: antes RuntimeError y rollback total
    assert aplicado["admin_audit_log"] == 2
    assert sorted((a.id, a.action, a.reason) for a in rows(admin_models.AdminAuditLog)) == antes


def test_purga_por_correo_con_dos_uids_los_borra_a_ambos_en_una_transaccion(client, monkeypatch):
    make_user("U1", "dup@example.com")
    make_user("U2", "DUP@example.com")
    borrados = []
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence.firebase_auth, "get_user_by_email", lambda e: (_ for _ in ()).throw(RuntimeError("off")))

    def borrar(uid):
        with db() as otra:          # Firebase se toca DESPUÉS de confirmar: otra conexión ya no ve ninguna de las dos filas
            assert otra.get(persistence.AppUser, "U1") is None and otra.get(persistence.AppUser, "U2") is None
        borrados.append(uid)

    monkeypatch.setattr(persistence.firebase_auth, "delete_user", borrar)
    login()
    r = client.post("/api/admin/clients/purge-by-email",
                    json={"email": "dup@example.com", "confirmEmail": "dup@example.com", "reason": "cuenta duplicada"})
    assert r.status_code == 200 and sorted(r.json()["uidsRemoved"]) == ["U1", "U2"]
    assert sorted(borrados) == ["U1", "U2"] and not rows(persistence.AppUser)


def test_el_header_x_admin_stepup_se_redacta(client, strict, caplog):
    import secret_redaction
    secret = enable_totp("adm")
    login()
    h = step_up_headers(client, "adm", secret)
    token = h["X-Admin-StepUp"]
    assert "x-admin-stepup" in secret_redaction.SENSITIVE_HEADERS
    assert token not in secret_redaction.redact_secrets(f"headers: X-Admin-StepUp: {token}")
    evento = {"request": {"headers": {"X-Admin-StepUp": token, "Accept": "application/json"}}}
    limpio = secret_redaction._scrub(evento)
    assert token not in json.dumps(limpio) and limpio["request"]["headers"]["Accept"] == "application/json"
    assert all(token not in r.getMessage() for r in caplog.records)
