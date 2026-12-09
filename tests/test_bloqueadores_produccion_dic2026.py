"""Auditoría forense 9-dic-2026, commit 1: bloqueadores críticos de producción.

CSP de App Check / reCAPTCHA Enterprise, compatibilidad con stripe==15.1.0 (`2026-04-22.dahlia`) en el libro del CRM y en
/confirm, redacción del Step-Up, `purge_user` en una sola transacción, `restore_service` con la bitácora inmutable y secuencias,
recuperación del 2FA (cuentas recién creadas, Firebase fuera del bloqueo de fila) y el consentimiento (GET /account/consent).
"""
import json
import pathlib
import re
import time
import types
import urllib.parse
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event

import admin_billing
import admin_metrics
import admin_models
import persistence
import restore_service
import secret_redaction
from conftest import FakeAuth, totp_now

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)

RAIZ = pathlib.Path(__file__).resolve().parent.parent
NOW = lambda: persistence.utc_now()  # noqa: E731


def db():
    persistence.get_engine()
    return persistence._session_factory()


def make_user(uid, email="u@example.com", plan="Investor", **extra):
    with db() as s:
        s.add(persistence.AppUser(
            firebase_uid=uid, email=email, display_name=uid, email_verified=True, role="user", plan=plan,
            created_at=NOW(), last_seen_at=NOW(), profile_data=extra.pop("profile_data", {}), **extra))
        s.commit()


# ═════════════════════════════════════════════════════════════════════════════
# 1. CSP de App Check / reCAPTCHA Enterprise
# ═════════════════════════════════════════════════════════════════════════════

def _csp(source):
    cfg = json.loads((RAIZ / "firebase.json").read_text(encoding="utf-8"))
    bloque = next(b for b in cfg["hosting"]["headers"] if b["source"] == source)
    valor = next(h["value"] for h in bloque["headers"] if h["key"] == "Content-Security-Policy")
    partes = [p.split() for p in (x.strip() for x in valor.split(";")) if p]
    return {p[0]: p[1:] for p in partes}, valor


def test_la_csp_global_deja_que_app_check_hable_con_recaptcha():
    csp, _ = _csp("**")
    assert "https://www.google.com/recaptcha/" in csp["connect-src"] and "https://www.gstatic.com" in csp["connect-src"]
    # lo que ya estaba sigue estando
    assert "https://www.google.com/recaptcha/" in csp["script-src"]
    assert "https://www.google.com/recaptcha/" in csp["frame-src"] and "https://recaptcha.google.com/recaptcha/" in csp["frame-src"]


def test_la_csp_del_panel_admin_admite_recaptcha_sin_aflojar_lo_demas():
    csp, crudo = _csp("/admin**")
    assert "https://www.google.com/recaptcha/" in csp["script-src"]
    assert {"https://www.google.com/recaptcha/", "https://www.gstatic.com"} <= set(csp["connect-src"])
    assert {"https://www.google.com/recaptcha/", "https://recaptcha.google.com/recaptcha/"} <= set(csp["frame-src"])
    assert "unsafe-inline" not in crudo and "unsafe-eval" not in crudo
    assert csp["frame-ancestors"] == ["'none'"] and csp["object-src"] == ["'none'"]


# ═════════════════════════════════════════════════════════════════════════════
# 2. Redacción del Step-Up del panel
# ═════════════════════════════════════════════════════════════════════════════

def test_el_step_up_del_admin_no_llega_a_logs_ni_a_sentry():
    assert "x-admin-stepup" in secret_redaction.SENSITIVE_HEADERS
    out = secret_redaction.redact_secrets("X-Admin-StepUp: tokenSecretoDelStepUp123 ok")
    assert "tokenSecretoDelStepUp123" not in out and "[REDACTED]" in out
    limpio = secret_redaction._scrub({"headers": {"X-Admin-StepUp": "secreto", "accept": "json"}})
    assert "X-Admin-StepUp" not in limpio["headers"] and limpio["headers"]["accept"] == "json"


# ═════════════════════════════════════════════════════════════════════════════
# 3. stripe==15.1.0: el fin del periodo vive en el ítem
# ═════════════════════════════════════════════════════════════════════════════

def test_period_end_sale_del_item_cuando_la_suscripcion_ya_no_lo_trae():
    assert api._subscription_period_end({"items": {"data": [{"current_period_end": 1900000000}]}}) == 1900000000
    assert api._subscription_period_end({"current_period_end": 5, "items": {"data": [{"current_period_end": 9}]}}) == 5
    assert api._subscription_period_end({}) is None
    assert api._subscription_period_end({"items": {"data": []}}) is None
    assert api._subscription_period_end({"items": None}) is None


WEBHOOK_SECRET = "whsec_test_dummy_secret"


def _firmar(payload):
    import hashlib
    import hmac
    t = int(time.time())
    sig = hmac.new(WEBHOOK_SECRET.encode(), f"{t}.{payload}".encode(), hashlib.sha256).hexdigest()
    return f"t={t},v1={sig}"


_BASE = int(time.time()) - 2 * 86400
_eid = iter(range(1, 10_000))


def _enviar(client, tipo, obj, created=1000):
    evento = {"id": f"evt_c1_{next(_eid)}", "object": "event", "type": tipo, "created": _BASE + created,
              "data": {"object": obj}}
    payload = json.dumps(evento)
    r = client.post("/api/billing/stripe/webhook", content=payload,
                    headers={"stripe-signature": _firmar(payload), "content-type": "application/json"})
    assert r.status_code == 200, r.text
    return r.json()


def _sub(sub_id="sub_1", uid="U", cents=1900, *, status="active", customer="cus_1", cupon=None, descuentos=None,
         periodo_en_item=True, created=1000):
    item = {"quantity": 1, "price": {"id": f"price_{cents}", "unit_amount": cents, "currency": "usd",
                                      "recurring": {"interval": "month"}}}
    obj = {"id": sub_id, "object": "subscription", "status": status, "customer": customer, "metadata": {"uid": uid},
           "currency": "usd", "created": _BASE + created, "start_date": _BASE + created, "cancel_at_period_end": False,
           "items": {"data": [item]}}
    if periodo_en_item:
        item["current_period_start"] = _BASE + created
        item["current_period_end"] = _BASE + created + 2592000
    else:
        obj["current_period_end"] = _BASE + created + 2592000
    if cupon:
        obj["discount"] = {"coupon": cupon}
    if descuentos is not None:
        obj["discounts"] = descuentos
    return obj


@pytest.fixture
def client():
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def test_el_webhook_guarda_la_renovacion_aunque_venga_en_el_item(client):
    make_user("U")
    obj = _sub(periodo_en_item=True)
    assert "current_period_end" not in obj
    _enviar(client, "customer.subscription.updated", obj)
    with db() as s:
        perfil = s.get(persistence.AppUser, "U").profile_data
    assert perfil["billingCurrentPeriodEnd"] == _BASE + 1000 + 2592000


def test_confirm_guarda_renovacion_del_item_y_el_customer_en_la_columna(client, monkeypatch):
    from test_billing_webhook import _mock_stripe, _profile, _seed_user
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="user_pay", email="payer@example.com")
    _seed_user(client)
    fin = 1_830_000_000
    _mock_stripe(monkeypatch, subscription={
        "current_period_end": None,
        "items": {"data": [{"price": {"id": "p", "currency": "usd", "unit_amount": api.PLAN_PRICES["Investor"]["monthly"],
                                      "recurring": {"interval": "month"}}, "current_period_end": fin}]}})
    r = client.post("/api/billing/stripe/confirm", json={"sessionId": "cs_test_abcdef123456"})
    assert r.status_code == 200, r.text
    assert _profile("user_pay")["billingCurrentPeriodEnd"] == fin
    with db() as s:
        # sin esta columna el libro del CRM y el webhook no ubican al cliente que pagó antes de que llegue el webhook
        assert s.get(persistence.AppUser, "user_pay").stripe_customer_id == "cus_test_123"


# ── libro del CRM (admin_billing) ──────────────────────────────────────────────

class _Pager:
    def __init__(self, items):
        self.items = items

    def auto_paging_iter(self):
        return iter(self.items)


def test_force_corrige_una_fila_aunque_su_reloj_sea_mas_nuevo():
    with db() as s:
        admin_billing.apply_subscription(s, _sub(), event_id="evt_a", event_created=_BASE + 2000, uid="U")
        s.commit()
        viejo = admin_billing.apply_subscription(s, _sub(status="canceled"), event_id=None, event_created=_BASE + 1000, uid="U")
        assert viejo["skipped"] == "older_than_mirror"                        # un evento viejo no pisa el espejo…
        admin_billing.apply_subscription(s, _sub(status="canceled"), event_id=None, event_created=_BASE + 1000, uid="U",
                                         force=True)                           # …pero una LECTURA de Stripe sí
        s.commit()
        fila = s.get(admin_models.BillingSubscription, "sub_1")
        assert fila.status == "canceled" and fila.net_mrr_cents == 0


def test_sync_stripe_corrige_la_deriva_de_una_fila_existente(monkeypatch):
    import stripe
    now_ts = int(time.time())
    with db() as s:
        admin_billing.apply_subscription(s, _sub(), event_id="evt_prev", event_created=now_ts - 100, uid="U")   # reloj más nuevo que `created`
        s.commit()
    monkeypatch.setattr(stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(stripe.Subscription, "list", lambda **k: _Pager([_sub(status="canceled")]))
    monkeypatch.setattr(stripe.Invoice, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(stripe.Charge, "list", lambda **k: _Pager([]))
    with db() as s:
        informe = admin_billing.sync_stripe(s, dry_run=False)
    assert informe["subscriptions"]["drift"] == 1
    with db() as s:
        fila = s.get(admin_models.BillingSubscription, "sub_1")
        assert fila.status == "canceled" and fila.net_mrr_cents == 0                 # antes: `older_than_mirror` y la deriva se quedaba
        assert fila.last_event_at >= now_ts                                           # el reloj del espejo avanzó al de la conciliación
        mov = s.query(admin_models.MrrMovement).filter_by(kind="churn").one()
        assert abs(mov.occurred_at.timestamp() - now_ts) < 60 if mov.occurred_at.tzinfo else True


def test_sync_stripe_resuelve_el_cupon_que_llega_como_id(monkeypatch):
    import stripe
    pedidos = []
    cupon_id = [{"id": "di_1", "source": {"type": "coupon", "coupon": "c50"}}]
    monkeypatch.setattr(stripe, "api_key", "sk_test_x")
    monkeypatch.setattr(stripe.Subscription, "list", lambda **k: pedidos.append(k.get("expand")) or _Pager([_sub(descuentos=cupon_id)]))
    monkeypatch.setattr(stripe.Invoice, "list", lambda **k: pedidos.append(k.get("expand")) or _Pager([]))
    monkeypatch.setattr(stripe.Charge, "list", lambda **k: _Pager([]))
    monkeypatch.setattr(stripe.Coupon, "list", lambda **k: _Pager([{"id": "c50", "percent_off": 50.0, "duration": "forever"}]))
    with db() as s:
        admin_billing.sync_stripe(s, dry_run=False)
    with db() as s:
        fila = s.get(admin_models.BillingSubscription, "sub_1")
        assert (fila.discount_kind, fila.coupon_id, fila.net_mrr_cents) == ("percent", "c50", 950)
    assert pedidos[0] == ["data.discounts", "data.discounts.source.coupon"]          # se pide expandir el cupón…
    assert pedidos[1] == ["data.discounts", "data.payments"]                         # …y los pagos de la factura


def test_parse_subscription_sin_catalogo_deja_el_cupon_sin_resolver():
    d = [{"id": "di_1", "source": {"type": "coupon", "coupon": "c50"}}]
    assert admin_billing.parse_subscription(_sub(descuentos=d))["discount_kind"] is None
    con = admin_billing.parse_subscription(_sub(descuentos=d), {"c50": {"id": "c50", "percent_off": 25, "duration": "once"}})
    assert (con["discount_kind"], con["discount_percent"], con["discount_duration"]) == ("percent", 25.0, "once")


def test_el_expand_se_degrada_de_a_uno_en_vez_de_perderse_entero():
    llamadas = []

    def fetch(limit, **kw):
        llamadas.append(kw.get("expand"))
        if kw.get("expand") and "data.payments" in kw["expand"]:
            raise RuntimeError("esa versión de la API no puede expandirlo")
        return _Pager([{"id": "x"}])

    assert admin_billing._list_all(fetch, expand=["data.discounts", "data.payments"]) == [{"id": "x"}]
    assert llamadas == [["data.discounts", "data.payments"], ["data.discounts"]]

    def siempre_falla(limit, **kw):
        raise RuntimeError("caído")

    with pytest.raises(RuntimeError):
        admin_billing._list_all(siempre_falla, expand=["a"])


def _factura(**extra):
    return {"id": "in_1", "object": "invoice", "customer": "cus_1", "status": "paid", "currency": "usd", "subtotal": 1900,
            "amount_due": 1900, "amount_paid": 1900, "created": _BASE, "total_discount_amounts": [], **extra}


def test_la_factura_toma_cargo_y_payment_intent_de_payments():
    nueva = _factura(payments={"data": [
        {"status": "open", "payment": {"type": "payment_intent", "payment_intent": "pi_abierto", "charge": None}},
        {"status": "paid", "payment": {"type": "payment_intent", "payment_intent": "pi_9", "charge": "ch_9"}}]})
    with db() as s:
        fila = admin_billing.apply_invoice(s, nueva, uid="U")
        assert (fila.stripe_charge_id, fila.payment_intent_id) == ("ch_9", "pi_9")          # se prefiere el pago ya cobrado
    assert admin_billing._invoice_payment_refs(_factura(charge="ch_7", payment_intent="pi_7")) == ("ch_7", "pi_7")   # heredado
    assert admin_billing._invoice_payment_refs(_factura()) == (None, None)


def test_la_disputa_ubica_la_factura_por_los_pagos_y_por_cliente_e_importe():
    with db() as s:
        admin_billing.apply_invoice(s, _factura(payments={"data": [
            {"status": "paid", "payment": {"type": "payment_intent", "payment_intent": "pi_9", "charge": "ch_9"}}]}), uid="U")
        admin_billing.apply_invoice(s, _factura(id="in_2", customer="cus_2", amount_paid=4900, amount_due=4900), uid="V")
        s.commit()
        assert admin_billing._mark_dispute(s, {"id": "dp_1", "charge": "ch_9", "amount": 1900}) == "U"
        # factura sin cargo ni payment_intent: último recurso, cliente + importe (igual que los reembolsos)
        assert admin_billing._mark_dispute(s, {"id": "dp_2", "charge": "ch_x", "payment_intent": "pi_x", "customer": "cus_2",
                                               "amount": 4900}) == "V"
        assert admin_billing._mark_dispute(s, {"id": "dp_3", "charge": "ch_x", "customer": "cus_2", "amount": 1}) is None


def test_un_cupon_vencido_deja_de_restar_del_mrr_sin_esperar_otro_evento():
    ahora = NOW()
    make_user("U")
    with db() as s:
        s.add(admin_models.BillingSubscription(
            stripe_subscription_id="sub_v", firebase_uid="U", status="active", plan="Investor", billing_cycle="monthly",
            unit_amount_cents=1900, quantity=1, discount_kind="percent", discount_percent=50.0, discount_duration="repeating",
            discount_ends_at=ahora - timedelta(days=1), gross_mrr_cents=1900, net_mrr_cents=950, updated_at=ahora))
        s.add(admin_models.AiUsageEvent(firebase_uid="U", cost_usd=15.0, created_at=ahora))
        s.commit()
        fila = s.get(admin_models.BillingSubscription, "sub_v")
        assert admin_billing.effective_net_mrr(fila, ahora) == 1900                 # el descuento ya terminó
        assert admin_billing.effective_net_mrr(fila, ahora - timedelta(days=2)) == 950   # a esa fecha seguía vigente
        resumen = admin_billing.mrr_summary(s)
        assert resumen["netMrrCents"] == 1900 and resumen["discountDragCents"] == 0
        assert resumen["byPlan"]["Investor"]["netMrrCents"] == 1900
        # con 19 USD netos el costo de IA (15) no deja margen negativo; con los 9.50 viejos del espejo sí lo dejaba
        assert admin_metrics.negative_margin_users(s, ahora) == []
        fila.discount_ends_at = ahora + timedelta(days=1)
        s.commit()
        assert admin_billing.effective_net_mrr(fila, ahora) == 950
        assert [r["uid"] for r in admin_metrics.negative_margin_users(s, ahora)] == ["U"]


def test_customer_discount_deleted_devuelve_el_mrr_bruto_y_lo_anota(client):
    make_user("U")
    cupon = {"id": "c50", "percent_off": 50.0, "duration": "repeating"}
    _enviar(client, "customer.subscription.updated", _sub(cupon=cupon), created=1000)
    with db() as s:
        assert s.get(admin_models.BillingSubscription, "sub_1").net_mrr_cents == 950
    _enviar(client, "customer.discount.deleted",
            {"id": "di_1", "object": "discount", "customer": "cus_1", "subscription": "sub_1", "coupon": cupon}, created=1100)
    with db() as s:
        fila = s.get(admin_models.BillingSubscription, "sub_1")
        assert (fila.net_mrr_cents, fila.discount_kind, fila.coupon_id) == (1900, None, None)
        mov = s.query(admin_models.MrrMovement).filter_by(kind="expansion").one()
        assert (mov.previous_mrr_cents, mov.new_mrr_cents) == (950, 1900)
        ev = s.query(persistence.BillingEvent).filter_by(event_type="customer.discount.deleted").one()
        assert ev.processing_status == "processed" and ev.payload_summary["matched"] == 1
    # se pide a Stripe que lo envíe
    with db() as s:
        assert "customer.discount.deleted" in admin_metrics.system_health(s)["stripeEventsRequired"]


def test_customer_discount_deleted_de_otro_cupon_no_toca_el_de_la_suscripcion(client):
    make_user("U")
    cupon = {"id": "c50", "percent_off": 50.0, "duration": "forever"}
    _enviar(client, "customer.subscription.updated", _sub(cupon=cupon), created=1000)
    _enviar(client, "customer.discount.deleted",
            {"id": "di_9", "object": "discount", "customer": "cus_1", "coupon": {"id": "otro"}}, created=1100)
    with db() as s:
        assert s.get(admin_models.BillingSubscription, "sub_1").net_mrr_cents == 950


# ═════════════════════════════════════════════════════════════════════════════
# purge_user: una sola transacción para todas las identidades
# ═════════════════════════════════════════════════════════════════════════════

def test_purge_de_varias_identidades_borra_todas_y_confirma_antes_de_tocar_firebase(monkeypatch):
    for uid in ("ua", "ub"):
        make_user(uid, "dup@example.com", profile_data={"stripeCustomerId": f"cus_{uid}"})
        with db() as s:
            s.add(persistence.SecurityActivity(firebase_uid=uid, event="login", detail="", created_at=NOW()))
            s.commit()
    cancelados, vistos = [], {}
    monkeypatch.setattr(persistence, "cancel_stripe_subscriptions",
                        lambda perfil: cancelados.append(perfil["stripeCustomerId"]) or 1)
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)

    def sin_firebase(*a, **k):
        raise RuntimeError("sin Firebase en pruebas")

    def borrar_identidad(uid):
        with db() as otra:                      # OTRA conexión: solo ve lo que ya está confirmado
            vistos[uid] = (otra.get(persistence.AppUser, uid) is None,
                           otra.query(persistence.SecurityActivity).filter_by(firebase_uid=uid).count() == 0)

    monkeypatch.setattr(persistence.firebase_auth, "get_user_by_email", sin_firebase)
    monkeypatch.setattr(persistence.firebase_auth, "delete_user", borrar_identidad)
    with db() as s:
        out = persistence.purge_user(s, email="dup@example.com")
    # antes: el `_release_connection` de la 2.ª identidad deshacía el borrado aún sin confirmar de la 1.ª
    assert sorted(out["uidsRemoved"]) == ["ua", "ub"] and sorted(cancelados) == ["cus_ua", "cus_ub"]
    assert vistos == {"ua": (True, True), "ub": (True, True)}
    with db() as s:
        assert s.query(persistence.AppUser).count() == 0


# ═════════════════════════════════════════════════════════════════════════════
# restore_service: bitácora inmutable y secuencias
# ═════════════════════════════════════════════════════════════════════════════

def _fila_auditoria(i, **extra):
    base = {"id": i, "actor_uid": "adm", "actor_role": "superadmin", "action": "client.purged", "target_type": "user",
            "target_id": "u", "reason": "original", "before_state": None, "after_state": None, "step_up_2fa": True,
            "ip_address": None, "request_id": None, "created_at": {"__datetime__": NOW().isoformat()}}
    base.update(extra)
    return base


def test_restaurar_no_aborta_con_filas_de_la_bitacora_que_ya_existen():
    with db() as s:
        s.add(admin_models.AdminAuditLog(id=1, actor_uid="adm", action="client.purged", reason="original", created_at=NOW()))
        s.commit()
    payload = {"tables": {"admin_audit_log": [_fila_auditoria(1, reason="copia del respaldo"), _fila_auditoria(2, action="otra")]}}
    aplicado = restore_service.restore(payload)           # antes: merge() → before_update → RuntimeError y todo se deshacía
    assert aplicado["admin_audit_log"] == 2
    with db() as s:
        filas = {r.id: r for r in s.query(admin_models.AdminAuditLog)}
        assert sorted(filas) == [1, 2]
        assert filas[1].reason == "original"               # la inmutable no se reescribe
        assert filas[2].action == "otra"


def test_restaurar_pone_las_secuencias_de_postgres_en_max_mas_uno():
    class Res:
        def __init__(self, valor):
            self.valor = valor

        def scalar(self):
            return self.valor

    class PgFalso:
        def __init__(self):
            self.sql = []

        def get_bind(self):
            return types.SimpleNamespace(dialect=types.SimpleNamespace(name="postgresql"))

        def execute(self, stmt, params=None):
            self.sql.append((str(stmt), params))
            return Res(f"public.{params['t']}_{params['c']}_seq" if params and "t" in params else None)

    pg = PgFalso()
    hechas = restore_service._reset_sequences(pg)
    assert "admin_audit_log" in hechas and "mrr_movements" in hechas
    assert "app_users" not in hechas and "portfolio_snapshots" not in hechas            # llaves de texto: sin secuencia
    setval = [(q, p) for q, p in pg.sql if "setval" in q and p["s"] == "public.admin_audit_log_id_seq"]
    assert len(setval) == 1
    assert 'MAX("id")' in setval[0][0] and 'FROM "admin_audit_log"' in setval[0][0] and "+ 1, false" in setval[0][0]
    # SQLite no tiene secuencias: no hace nada
    with db() as s:
        assert restore_service._reset_sequences(s) == []


# ═════════════════════════════════════════════════════════════════════════════
# admin: bitácora de purga sin correo en claro, y respaldo de stripe_customer_id
# ═════════════════════════════════════════════════════════════════════════════

def test_la_purga_por_correo_no_deja_el_correo_en_claro_en_la_bitacora(monkeypatch):
    import admin_router
    monkeypatch.setattr(persistence, "initialize_firebase_admin", lambda: None)
    monkeypatch.setattr(persistence.firebase_auth, "get_user_by_email", lambda e: (_ for _ in ()).throw(RuntimeError("x")))
    make_user("ux", "victima@example.com")
    with db() as s:
        admin_router._run_purge(s, types.SimpleNamespace(headers={}, client=None, state=types.SimpleNamespace()),
                                {"uid": "adm", "email": "adm@example.com"}, uid=None, email="victima@example.com",
                                target_email="victima@example.com", confirm="victima@example.com", reason="prueba de borrado")
    with db() as s:
        ids = [r.target_id for r in s.query(admin_models.AdminAuditLog)]
    assert ids and all(i == secret_redaction.mask_email("victima@example.com") for i in ids)
    assert not any("victima@example.com" in (i or "") for i in ids)


def test_el_relleno_de_stripe_customer_id_ignora_las_cadenas_vacias():
    make_user("vacio", "v@example.com", profile_data={"stripeCustomerId": ""})
    make_user("lleno", "l@example.com", profile_data={"stripeCustomerId": "cus_real"})
    admin_models._backfill(persistence.get_engine())
    with db() as s:
        assert s.get(persistence.AppUser, "vacio").stripe_customer_id is None
        assert s.get(persistence.AppUser, "lleno").stripe_customer_id == "cus_real"


# ═════════════════════════════════════════════════════════════════════════════
# 2FA: recuperación por correo y consentimiento
# ═════════════════════════════════════════════════════════════════════════════

@pytest.fixture
def sesion():
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(uid="uid_c1", email="c1@example.test", name="Uno")
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)


def _firebase(monkeypatch, valid_after_ms, created_ms):
    monkeypatch.undo()   # quita el valor por defecto del conftest y deja la función real
    registro = types.SimpleNamespace(tokens_valid_after_timestamp=valid_after_ms,
                                     user_metadata=types.SimpleNamespace(creation_timestamp=created_ms))
    monkeypatch.setattr(api._fb_auth, "get_user", lambda uid: registro)
    monkeypatch.setattr(api, "initialize_firebase_admin", lambda: None)
    return registro


@pytest.mark.parametrize("valid_after,esperado", [
    (1_000_000 + 5_000, 0.0),                      # fijado al crear la cuenta
    (1_000_000 + 60_000, 0.0),                     # justo en el borde
    (1_000_000 + 61_000, 1_061_000 / 1000.0),      # un cambio de contraseña de verdad
    (None, 0.0),
])
def test_una_cuenta_recien_creada_no_cuenta_como_contrasena_cambiada(monkeypatch, valid_after, esperado):
    _firebase(monkeypatch, valid_after, 1_000_000)
    assert api._password_changed_at("uid_c1") == esperado


def test_sin_metadatos_de_creacion_se_usa_el_valor_de_firebase(monkeypatch):
    registro = _firebase(monkeypatch, 2_000_000, 0)
    del registro.user_metadata
    assert api._password_changed_at("uid_c1") == 2000.0


def _activar_2fa(client):
    s = client.post("/api/2fa/setup").json()
    secret = urllib.parse.parse_qs(urllib.parse.urlparse(s["otpauthUri"]).query)["secret"][0]
    assert client.post("/api/2fa/verify-setup", json={"code": totp_now(secret)}).status_code == 200


def test_quien_acaba_de_crear_su_cuenta_puede_pedir_la_recuperacion_del_2fa(sesion, monkeypatch):
    enviados = []
    ahora_ms = int(time.time() * 1000)
    _firebase(monkeypatch, ahora_ms, ahora_ms - 2_000)       # cuenta de hace 2 s: tokens_valid_after == creación
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: enviados.append(t) or True)
    _activar_2fa(sesion)
    assert sesion.post("/api/2fa/recovery/request").status_code == 200 and len(enviados) == 1


def test_confirmar_la_recuperacion_consulta_a_firebase_antes_de_tocar_la_fila(sesion, monkeypatch):
    enviados = []
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: enviados.append(t) or True)
    _activar_2fa(sesion)
    assert sesion.post("/api/2fa/recovery/request").status_code == 200
    crudo = re.search(r"#recover=([A-Za-z0-9_-]+)", enviados[0]).group(1)
    orden = []
    motor = persistence.get_engine()

    def antes(conn, cursor, statement, parameters, context, executemany):
        if "app_users" in statement:
            orden.append("sql")

    event.listen(motor, "before_cursor_execute", antes)
    monkeypatch.setattr(api, "_password_changed_at", lambda uid: orden.append("firebase") or 0.0)
    try:
        r = sesion.post("/api/2fa/recovery/confirm", json={"token": crudo})
    finally:
        event.remove(motor, "before_cursor_execute", antes)
    assert r.status_code == 200, r.text
    # con el FOR UPDATE ya puesto, una llamada lenta a Firebase retenía el bloqueo (y la conexión)
    assert orden[0] == "firebase" and "sql" in orden


def test_si_firebase_falla_al_confirmar_no_se_toma_ningun_bloqueo(sesion, monkeypatch):
    enviados = []
    monkeypatch.setattr(api, "_send_email", lambda to, a, t, h=None: enviados.append(t) or True)
    _activar_2fa(sesion)
    sesion.post("/api/2fa/recovery/request")
    crudo = re.search(r"#recover=([A-Za-z0-9_-]+)", enviados[0]).group(1)
    sentencias = []
    motor = persistence.get_engine()

    def antes(conn, cursor, statement, parameters, context, executemany):
        sentencias.append(statement)

    def roto(uid):
        raise api.HTTPException(status_code=503, detail="sin Firebase")

    monkeypatch.setattr(api, "_password_changed_at", roto)
    event.listen(motor, "before_cursor_execute", antes)
    try:
        r = sesion.post("/api/2fa/recovery/confirm", json={"token": crudo})
    finally:
        event.remove(motor, "before_cursor_execute", antes)
    assert r.status_code == 503
    assert not any("app_users" in q for q in sentencias)


def test_get_consent_dice_si_ya_se_acepto_incluso_con_la_beta_cerrada(sesion, monkeypatch):
    monkeypatch.setattr(persistence, "BETA_CLOSED", True)
    assert sesion.get("/api/account/profile").status_code == 403                        # el perfil sigue cerrado
    r = sesion.get("/api/account/consent")
    assert r.status_code == 200 and r.json() == {"accepted": False}                    # y NO crea la fila
    with db() as s:
        assert s.get(persistence.AppUser, "uid_c1") is None
    assert sesion.post("/api/account/consent", json={"consent": {"terms": True}}).status_code == 200
    assert sesion.get("/api/account/consent").json() == {"accepted": True}


def test_get_consent_exige_sesion(sesion):
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    assert sesion.get("/api/account/consent").status_code in (401, 403)


def test_el_consentimiento_se_graba_con_la_version_vigente_de_los_textos(sesion):
    assert api.TERMS_VERSION == "2026-12-07-v2.0" and api.PRIVACY_VERSION == "2026-12-07-v2.0"
    sesion.post("/api/account/consent", json={"consent": {"terms": True}})
    with db() as s:
        perfil = s.get(persistence.AppUser, "uid_c1").profile_data
    assert perfil["termsVersion"] == perfil["privacyVersion"] == "2026-12-07-v2.0"
