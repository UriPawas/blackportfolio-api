"""Libro financiero del panel de administración: Stripe → PostgreSQL.

Escribe `billing_subscriptions`, `billing_invoices` y `mrr_movements` a partir de los eventos del webhook y de
`sync-stripe`, y calcula Net MRR, Waterfall, cobro efectivo, dunning y margen. También registra el gasto de IA
(`ai_usage_events`).

Reglas de diseño:
  · El libro NO depende de la guarda `stale` del webhook. `stale` protege el PLAN del usuario (un evento viejo no
    lo revierte); el dinero se registra siempre (`invoice.paid`, `charge.refunded`… son hechos, no estados).
  · El libro corre en una transacción DISTINTA a la del plan: si falla, el plan ya quedó bien y el evento se marca
    `error` para que `sync-stripe` lo concilie. Un fallo aquí jamás quita (ni da) un plan.
  · Ninguna función de este módulo hace HTTP con una sesión de base abierta: `sync_stripe` suelta la conexión
    antes de hablar con Stripe.
  · No importa `api.py`: lo que necesita de él (resolver plan por precio, enviar correo, error público de Stripe)
    se inyecta con `configure(...)`.
"""
from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from admin_models import (
    AiUsageEvent, BillingInvoice, BillingSubscription, CrmProfile, MrrMovement,
)
from persistence import AppUser, UserNotification, _release_connection, normalize_plan, utc_now
from secret_redaction import exc_label

logger = logging.getLogger("blackportfolio.admin.billing")

# ── Inyección de dependencias de api.py ───────────────────────────────────────
HOOKS: dict[str, Any] = {
    "send_email": None,                # (to, subject, text, html=None) -> bool
    "plan_from_subscription": None,    # (sub_dict) -> (plan, cycle) | None | False
    "stripe_public_error": None,       # (exc) -> HTTPException
}


def configure(**hooks: Any) -> None:
    HOOKS.update({k: v for k, v in hooks.items() if v is not None})


LIVE_STATES = ("active", "past_due")          # cuentan para el MRR
_ENTITLED_STATES = ("active", "trialing", "past_due")


# ═════════════════════════════════════════════════════════════════════════════
# Utilidades de forma
# ═════════════════════════════════════════════════════════════════════════════

def to_plain(obj: Any) -> Any:
    """StripeObject → dict/list planos (en stripe>=8 no son dict y no tienen .get())."""
    if obj is None or isinstance(obj, (dict, list, str, int, float, bool)):
        return obj
    return json.loads(str(obj))


def _dig(obj: Any, *path: str) -> Any:
    cur = obj
    for key in path:
        if isinstance(cur, dict):
            cur = cur.get(key)
        elif isinstance(cur, list) and key.isdigit() and int(key) < len(cur):
            cur = cur[int(key)]
        else:
            return None
        if cur is None:
            return None
    return cur


def _ts(value: Any) -> datetime | None:
    try:
        return datetime.fromtimestamp(int(value), tz=timezone.utc) if value else None
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _coupon_of(discount: Any, coupons: dict[str, dict] | None = None) -> dict:
    """Cupón de un descuento, sea cual sea la versión de la API (coupon | source.coupon | promotion.coupon).

    Con la API nueva `source.coupon` llega como ID (`"abc123"`) salvo que se expanda: un ID suelto no dice si el cupón es del 100 %
    ni cuánto dura, y el MRR neto salía igual al bruto. `coupons` (id → cupón completo, precargado por `sync_stripe`) lo resuelve."""
    if not isinstance(discount, dict):
        return {}
    for path in (("coupon",), ("source", "coupon"), ("promotion", "coupon")):
        c = _dig(discount, *path)
        if isinstance(c, dict):
            return c
        if isinstance(c, str):
            return (coupons or {}).get(c) or {"id": c}
    return {}


def _discounts_of(obj: dict) -> list[dict]:
    out: list[dict] = []
    if isinstance(obj.get("discount"), dict):
        out.append(obj["discount"])
    for d in obj.get("discounts") or []:
        if isinstance(d, dict):
            out.append(d)
    return out


def _promo_id_of(discount: dict) -> str | None:
    pid = discount.get("promotion_code") or _dig(discount, "promotion", "promotion_code")
    return pid if isinstance(pid, str) else None


# ═════════════════════════════════════════════════════════════════════════════
# Suscripciones
# ═════════════════════════════════════════════════════════════════════════════

def _resolve_plan(sub: dict) -> tuple[str | None, str | None]:
    hook: Callable | None = HOOKS.get("plan_from_subscription")
    if hook:
        try:
            res = hook(sub)
            if res:
                return res[0], res[1]
        except Exception:  # noqa: BLE001
            pass
    meta = sub.get("metadata") or {}
    plan = normalize_plan(meta.get("plan")) if meta.get("plan") else None
    return plan, meta.get("billing_cycle")


def parse_subscription(obj: dict, coupons: dict[str, dict] | None = None) -> dict[str, Any]:
    """Subscription de Stripe → campos del libro. Tolera las dos formas de la API (periodos y descuentos
    a nivel suscripción o a nivel ítem). `coupons`: cupones completos por ID para resolver los que llegan sin expandir."""
    items = _dig(obj, "items", "data") or []
    item = next((i for i in items if isinstance(i, dict)), {})
    price = item.get("price") if isinstance(item.get("price"), dict) else {}
    interval = _dig(price, "recurring", "interval")
    plan, cycle = _resolve_plan(obj)
    cycle = cycle or {"month": "monthly", "year": "yearly"}.get(interval or "")
    disc = next(iter(_discounts_of(obj)), None)
    coupon = _coupon_of(disc, coupons)
    kind = pct = amt = None
    if coupon.get("percent_off") is not None:
        kind, pct = "percent", float(coupon["percent_off"])
    elif coupon.get("amount_off") is not None:
        kind, amt = "amount", _int(coupon["amount_off"])
    start = obj.get("current_period_start") or item.get("current_period_start")
    end = obj.get("current_period_end") or item.get("current_period_end")
    return {
        "status": obj.get("status") or "unknown",
        "plan": plan,
        "billing_cycle": cycle,
        "price_id": price.get("id"),
        "currency": (obj.get("currency") or price.get("currency") or "usd").lower(),
        "unit_amount_cents": _int(price.get("unit_amount")),
        "quantity": max(1, _int(item.get("quantity"), 1)),
        "discount_kind": kind,
        "discount_percent": pct,
        "discount_amount_cents": amt,
        "discount_duration": coupon.get("duration"),
        "discount_ends_at": _ts((disc or {}).get("end")),
        "coupon_id": coupon.get("id"),
        "promo_code": _promo_id_of(disc or {}),
        "trial_start": _ts(obj.get("trial_start")),
        "trial_end": _ts(obj.get("trial_end")),
        "current_period_start": _ts(start),
        "current_period_end": _ts(end),
        "cancel_at_period_end": bool(obj.get("cancel_at_period_end")),
        "canceled_at": _ts(obj.get("canceled_at")),
        "cancellation_reason": _dig(obj, "cancellation_details", "reason"),
        "started_at": _ts(obj.get("start_date") or obj.get("created")),
        "customer": obj.get("customer") if isinstance(obj.get("customer"), str) else _dig(obj, "customer", "id"),
    }


def compute_mrr(parsed: dict[str, Any], now: datetime | None = None) -> tuple[int, int]:
    """(bruto, neto) mensual en centavos. Solo `active` y `past_due` cuentan; `trialing` aún no paga. El descuento
    `once` no es recurrente (no resta del MRR); `repeating` resta mientras no haya vencido; `forever` siempre."""
    now = now or utc_now()
    unit = _int(parsed.get("unit_amount_cents")) * max(1, _int(parsed.get("quantity"), 1))
    yearly = parsed.get("billing_cycle") == "yearly"
    gross = round(unit / 12) if yearly else unit
    if parsed.get("status") not in LIVE_STATES:
        return gross, 0
    net = float(gross)
    kind = parsed.get("discount_kind")
    duration = parsed.get("discount_duration")
    ends = _as_aware(parsed.get("discount_ends_at"))
    discount_live = kind and duration != "once" and (ends is None or ends > now)
    if discount_live and kind == "percent":
        net = gross * (1 - float(parsed.get("discount_percent") or 0) / 100.0)
    elif discount_live and kind == "amount":
        off = _int(parsed.get("discount_amount_cents"))
        net = max(0.0, gross - (round(off / 12) if yearly else off))
    return gross, max(0, int(round(net)))


def effective_net_mrr(s: BillingSubscription, now: datetime | None = None) -> int:
    """MRR neto de una fila del espejo EN ESTE MOMENTO. `net_mrr_cents` se calculó cuando llegó el último evento de Stripe: un
    cupón `repeating` que venció desde entonces sigue restando en el espejo hasta que llegue otro evento (y puede no llegar en
    semanas: el siguiente suele ser la renovación). Si el descuento ya terminó se recalcula; si no, se usa el valor guardado."""
    now = now or utc_now()
    ends = _as_aware(s.discount_ends_at)
    if s.discount_kind and ends is not None and ends <= now:
        return compute_mrr({
            "unit_amount_cents": s.unit_amount_cents, "quantity": s.quantity, "billing_cycle": s.billing_cycle,
            "status": s.status, "discount_kind": s.discount_kind, "discount_duration": s.discount_duration,
            "discount_ends_at": s.discount_ends_at, "discount_percent": s.discount_percent,
            "discount_amount_cents": s.discount_amount_cents,
        }, now)[1]
    return int(s.net_mrr_cents or 0)


_SUB_FIELDS = (
    "status", "plan", "billing_cycle", "price_id", "currency", "unit_amount_cents", "quantity", "discount_kind",
    "discount_percent", "discount_amount_cents", "discount_duration", "discount_ends_at", "coupon_id", "promo_code",
    "trial_start", "trial_end", "current_period_start", "current_period_end", "cancel_at_period_end", "canceled_at",
    "cancellation_reason",
)


def _movement_kind(previous: int, new: int, had_value_before: bool) -> str | None:
    if previous == new:
        return None
    if previous <= 0 and new > 0:
        return "reactivation" if had_value_before else "new"
    if new <= 0 < previous:
        return "churn"
    return "expansion" if new > previous else "contraction"


def apply_subscription(
    session: Session, sub: dict, *, event_id: str | None, event_created: int | None, uid: str | None,
    force: bool = False, coupons: dict[str, dict] | None = None,
) -> dict[str, Any]:
    """Upsert de la suscripción + fila de Waterfall si cambió el MRR neto. No hace commit.

    `force=True` (lo usa `sync_stripe`): el objeto viene de LEER Stripe ahora mismo, no de un evento, así que es la verdad más
    reciente y no se compara contra el reloj del espejo. Sin esto la conciliación nunca corregía una fila con deriva: pasaba la
    fecha de CREACIÓN de la suscripción como reloj, siempre anterior al último evento, y se saltaba con `older_than_mirror`."""
    sub_id = sub.get("id")
    if not sub_id:
        return {"ok": False, "reason": "sin id"}
    parsed = parse_subscription(sub, coupons)
    gross, net = compute_mrr(parsed)
    row = session.get(BillingSubscription, sub_id)
    # Un evento más viejo que el último aplicado a ESTA suscripción no pisa su espejo (el libro tiene su propio
    # reloj; no es la guarda `stale` del plan del usuario).
    if not force and row is not None and event_created and row.last_event_at and event_created < row.last_event_at:
        return {"ok": True, "skipped": "older_than_mirror"}
    previous_net = row.net_mrr_cents if row is not None else 0
    previous_plan = row.plan if row is not None else None
    if row is None:
        row = BillingSubscription(stripe_subscription_id=sub_id, started_at=parsed["started_at"] or utc_now())
        session.add(row)
    if uid:
        row.firebase_uid = uid
    if parsed["customer"]:
        row.stripe_customer_id = parsed["customer"]
    for f in _SUB_FIELDS:
        setattr(row, f, parsed[f])
    row.gross_mrr_cents, row.net_mrr_cents = gross, net
    row.updated_at = utc_now()
    if event_created:
        row.last_event_at = max(event_created, row.last_event_at or 0)

    moved = None
    if event_id:
        had_value = bool(session.execute(
            select(func.count(MrrMovement.id)).where(MrrMovement.stripe_subscription_id == sub_id)
        ).scalar()) or bool(row.firebase_uid and session.execute(
            select(func.count(MrrMovement.id)).where(
                MrrMovement.firebase_uid == row.firebase_uid, MrrMovement.kind == "churn")
        ).scalar())
        kind = _movement_kind(previous_net, net, had_value)
        if kind and not session.execute(select(MrrMovement.id).where(MrrMovement.stripe_event_id == event_id)).first():
            session.add(MrrMovement(
                firebase_uid=row.firebase_uid, stripe_subscription_id=sub_id, kind=kind,
                previous_plan=previous_plan, new_plan=row.plan, previous_mrr_cents=previous_net,
                new_mrr_cents=net, delta_mrr_cents=net - previous_net, stripe_event_id=event_id,
                occurred_at=_ts(event_created) or utc_now(),
            ))
            moved = kind
    return {"ok": True, "net_mrr_cents": net, "movement": moved}


# ═════════════════════════════════════════════════════════════════════════════
# Facturas, reembolsos y disputas
# ═════════════════════════════════════════════════════════════════════════════

def _invoice_subscription_id(obj: dict) -> str | None:
    sid = obj.get("subscription")
    if isinstance(sid, dict):
        sid = sid.get("id")
    return sid or _dig(obj, "parent", "subscription_details", "subscription")


def _ref_id(value: Any) -> str | None:
    """ID de una referencia de Stripe, llegue como texto o como objeto expandido."""
    if isinstance(value, str):
        return value or None
    if isinstance(value, dict) and isinstance(value.get("id"), str):
        return value["id"]
    return None


def _invoice_payment_refs(obj: dict) -> tuple[str | None, str | None]:
    """(cargo, payment_intent) con que se cobró una factura. Desde la API 2025-03 (stripe==15.x) la factura ya NO trae `charge` ni
    `payment_intent`: viven en `payments.data[*].payment` (hay que expandir `data.payments`). Se prefiere el pago ya cobrado;
    sin `payments` se cae a los campos heredados."""
    pays = [p for p in (_dig(obj, "payments", "data") or []) if isinstance(p, dict) and isinstance(p.get("payment"), dict)]
    pays.sort(key=lambda p: 0 if p.get("status") == "paid" else 1)       # estable: conserva el orden de Stripe entre iguales
    charge = pi = None
    for p in pays:
        charge = charge or _ref_id(p["payment"].get("charge"))
        pi = pi or _ref_id(p["payment"].get("payment_intent"))
    return charge or _ref_id(obj.get("charge")), pi or _ref_id(obj.get("payment_intent"))


def _invoice_plan(obj: dict) -> str | None:
    line = next((l for l in (_dig(obj, "lines", "data") or []) if isinstance(l, dict)), {})
    price = line.get("price") if isinstance(line.get("price"), dict) else _dig(line, "pricing", "price_details")
    if isinstance(price, dict) and HOOKS.get("plan_from_subscription"):
        try:
            res = HOOKS["plan_from_subscription"]({"items": {"data": [{"price": price}]}})
            if res:
                return res[0]
        except Exception:  # noqa: BLE001
            pass
    return None


def apply_invoice(session: Session, obj: dict, *, uid: str | None) -> BillingInvoice | None:
    """Upsert de la factura. SIEMPRE se registra (ni `stale` ni nada la frena). No hace commit."""
    inv_id = obj.get("id")
    if not inv_id:
        return None
    row = session.get(BillingInvoice, inv_id)
    if row is None:
        row = BillingInvoice(stripe_invoice_id=inv_id, created_at=_ts(obj.get("created")) or utc_now())
        session.add(row)
    cust = obj.get("customer")
    row.stripe_customer_id = cust if isinstance(cust, str) else (_dig(obj, "customer", "id") or row.stripe_customer_id)
    row.stripe_subscription_id = _invoice_subscription_id(obj) or row.stripe_subscription_id
    if uid:
        row.firebase_uid = uid
    row.status = obj.get("status") or row.status or "open"
    row.billing_reason = obj.get("billing_reason") or row.billing_reason
    row.currency = (obj.get("currency") or row.currency or "usd").lower()
    row.subtotal_cents = _int(obj.get("subtotal"), row.subtotal_cents or 0)
    disc_total = sum(_int(d.get("amount")) for d in (obj.get("total_discount_amounts") or []) if isinstance(d, dict))
    row.discount_cents = disc_total if obj.get("total_discount_amounts") is not None else (row.discount_cents or 0)
    tax = obj.get("tax")
    if tax is None:
        tax = sum(_int(t.get("amount")) for t in (obj.get("total_taxes") or []) if isinstance(t, dict))
    row.tax_cents = _int(tax, row.tax_cents or 0)
    row.amount_due_cents = _int(obj.get("amount_due"), row.amount_due_cents or 0)
    row.amount_paid_cents = _int(obj.get("amount_paid"), row.amount_paid_cents or 0)
    row.attempt_count = max(_int(obj.get("attempt_count")), row.attempt_count or 0)
    row.next_payment_attempt = _ts(obj.get("next_payment_attempt"))
    err = obj.get("last_payment_error") or obj.get("last_finalization_error") or {}
    if isinstance(err, dict) and (err.get("code") or err.get("message")):
        row.failure_code = (err.get("decline_code") or err.get("code"))
        row.failure_message = str(err.get("message") or "")[:300] or None
    row.hosted_invoice_url = obj.get("hosted_invoice_url") or row.hosted_invoice_url
    row.period_start = _ts(obj.get("period_start")) or row.period_start
    row.period_end = _ts(obj.get("period_end")) or row.period_end
    row.paid_at = _ts(_dig(obj, "status_transitions", "paid_at")) or row.paid_at
    disc = next(iter(_discounts_of(obj)), None)
    if disc:
        c = _coupon_of(disc)
        row.coupon_id = c.get("id") or row.coupon_id
        row.promo_code = _promo_id_of(disc) or row.promo_code
    row.plan_snapshot = _invoice_plan(obj) or row.plan_snapshot
    charge_id, pi_id = _invoice_payment_refs(obj)
    row.stripe_charge_id = charge_id or row.stripe_charge_id
    row.payment_intent_id = pi_id or row.payment_intent_id
    return row


def apply_charge_refund(session: Session, charge: dict, *, uid: str | None) -> BillingInvoice | None:
    """`charge.refunded`: sube amount_refunded de la factura que cobró ese cargo. El monto de la carga es ACUMULADO,
    así que se toma el máximo (reentregas y reembolsos parciales no lo duplican)."""
    refunded = _int(charge.get("amount_refunded"))
    inv = None
    inv_id = charge.get("invoice") if isinstance(charge.get("invoice"), str) else None
    if inv_id:
        inv = session.get(BillingInvoice, inv_id)
    if inv is None and charge.get("id"):
        inv = session.execute(select(BillingInvoice).where(BillingInvoice.stripe_charge_id == charge["id"])).scalars().first()
    if inv is None and charge.get("payment_intent"):
        inv = session.execute(select(BillingInvoice).where(
            BillingInvoice.payment_intent_id == charge["payment_intent"])).scalars().first()
    if inv is None and isinstance(charge.get("customer"), str):
        # La API nueva ya no liga cargo→factura: la más reciente pagada de ese cliente con el mismo importe.
        inv = session.execute(
            select(BillingInvoice).where(
                BillingInvoice.stripe_customer_id == charge["customer"],
                BillingInvoice.status == "paid",
                BillingInvoice.amount_paid_cents == _int(charge.get("amount_captured") or charge.get("amount")),
            ).order_by(BillingInvoice.created_at.desc()).limit(1)
        ).scalars().first()
    if inv is None:
        return None
    inv.amount_refunded_cents = max(inv.amount_refunded_cents or 0, refunded)
    inv.stripe_charge_id = inv.stripe_charge_id or charge.get("id")
    if isinstance(charge.get("payment_intent"), str):
        inv.payment_intent_id = inv.payment_intent_id or charge["payment_intent"]
    bt = charge.get("balance_transaction")
    if isinstance(bt, dict) and bt.get("fee") is not None:
        inv.stripe_fee_cents = _int(bt["fee"])
    return inv


def _notify_payment_failed(session: Session, inv: BillingInvoice) -> bool:
    """Aviso in-app de cobro fallido, UNO por intento de cobro (idempotente por attempt_count)."""
    if not inv.firebase_uid or (inv.attempt_count or 0) <= (inv.dunning_notified_attempt or 0):
        return False
    when = inv.next_payment_attempt
    nxt = f" Volveremos a intentarlo el {when.strftime('%d/%m/%Y')}." if when else ""
    session.add(UserNotification(
        firebase_uid=inv.firebase_uid,
        title="No pudimos cobrar tu suscripción",
        body=("Revisa tu método de pago en Ajustes → Plan y facturación para conservar tu plan." + nxt)[:400],
        kind="billing", read=False, created_at=utc_now(),
    ))
    inv.dunning_notified_attempt = inv.attempt_count
    return True


def _mark_dispute(session: Session, dispute: dict) -> str | None:
    """Disputa abierta: la cuenta pasa a `at_risk` en el CRM. Devuelve el uid afectado (si se pudo ubicar)."""
    inv = None
    charge_id, pi_id = _ref_id(dispute.get("charge")), _ref_id(dispute.get("payment_intent"))
    if charge_id:
        inv = session.execute(select(BillingInvoice).where(
            BillingInvoice.stripe_charge_id == charge_id)).scalars().first()
    if inv is None and pi_id:
        inv = session.execute(select(BillingInvoice).where(
            BillingInvoice.payment_intent_id == pi_id)).scalars().first()
    # Último recurso (igual que en los reembolsos): la factura pagada más reciente de ese cliente por el mismo importe. Sirve cuando
    # la factura se registró sin cargo ni payment_intent (API nueva sin expandir `payments`, o factura anterior a esos campos).
    customer = _ref_id(dispute.get("customer")) or _ref_id(_dig(dispute, "charge", "customer"))
    if inv is None and customer:
        inv = session.execute(
            select(BillingInvoice).where(
                BillingInvoice.stripe_customer_id == customer,
                BillingInvoice.status == "paid",
                BillingInvoice.amount_paid_cents == _int(dispute.get("amount")),
            ).order_by(BillingInvoice.created_at.desc()).limit(1)
        ).scalars().first()
    uid = inv.firebase_uid if inv is not None else None
    if uid:
        crm = session.get(CrmProfile, uid) or CrmProfile(firebase_uid=uid)
        crm.stage = "at_risk"
        crm.updated_at = utc_now()
        session.add(crm)
    return uid


def _apply_discount_deleted(session: Session, discount: dict, *, event_id: str, event_created: int) -> dict[str, Any]:
    """`customer.discount.deleted`: un cupón que vence (o que el equipo quita) NO siempre dispara `customer.subscription.updated`;
    sin este evento el espejo seguía restando el descuento hasta la siguiente renovación. Se limpia el descuento de la
    suscripción afectada y se recalcula su MRR neto (suele ser una «expansion» en el Waterfall)."""
    sub_id, customer = _ref_id(discount.get("subscription")), _ref_id(discount.get("customer"))
    if not (sub_id or customer):
        return {"matched": 0}
    stmt = select(BillingSubscription)
    stmt = stmt.where(BillingSubscription.stripe_subscription_id == sub_id) if sub_id else stmt.where(
        BillingSubscription.stripe_customer_id == customer)
    rows = list(session.execute(stmt).scalars())
    gone = _coupon_of(discount).get("id")
    touched, moved = 0, None
    for row in rows:
        if not row.discount_kind and not row.coupon_id:
            continue
        if gone and row.coupon_id and row.coupon_id != gone:
            continue                                  # se quitó OTRO descuento del cliente: el de esta suscripción sigue
        previous = row.net_mrr_cents or 0
        row.discount_kind = row.discount_percent = row.discount_amount_cents = None
        row.discount_duration = row.discount_ends_at = row.coupon_id = row.promo_code = None
        _, net = compute_mrr({
            "unit_amount_cents": row.unit_amount_cents, "quantity": row.quantity, "billing_cycle": row.billing_cycle,
            "status": row.status,
        })
        row.net_mrr_cents, row.updated_at = net, utc_now()
        touched += 1
        kind = _movement_kind(previous, net, True)
        ev = event_id if len(rows) == 1 else f"{event_id}:{row.stripe_subscription_id}"
        if kind and not session.execute(select(MrrMovement.id).where(MrrMovement.stripe_event_id == ev)).first():
            session.add(MrrMovement(
                firebase_uid=row.firebase_uid, stripe_subscription_id=row.stripe_subscription_id, kind=kind,
                previous_plan=row.plan, new_plan=row.plan, previous_mrr_cents=previous, new_mrr_cents=net,
                delta_mrr_cents=net - previous, stripe_event_id=ev, occurred_at=_ts(event_created) or utc_now(),
            ))
            moved = kind
    return {"matched": touched, "movement": moved}


def process_ledger_event(
    session: Session, event_type: str, obj: dict, *, event_id: str, event_created: int, uid: str | None,
) -> dict[str, Any]:
    """Aplica UN evento de Stripe al libro. No hace commit. Devuelve un resumen sin PII para billing_events."""
    out: dict[str, Any] = {"object": obj.get("object"), "object_id": obj.get("id")}
    if event_type.startswith("customer.subscription."):
        if event_type == "customer.subscription.deleted":
            obj = {**obj, "status": "canceled", "canceled_at": obj.get("canceled_at") or event_created}
        res = apply_subscription(session, obj, event_id=event_id, event_created=event_created, uid=uid)
        out.update({"status": obj.get("status"), "net_mrr_cents": res.get("net_mrr_cents"), "movement": res.get("movement")})
    elif event_type.startswith("invoice."):
        inv = apply_invoice(session, obj, uid=uid)
        if inv is not None:
            out.update({"status": inv.status, "amount_paid_cents": inv.amount_paid_cents,
                        "discount_cents": inv.discount_cents, "attempt_count": inv.attempt_count})
            if event_type == "invoice.payment_failed":
                out["dunning_notified"] = _notify_payment_failed(session, inv)
    elif event_type in ("charge.refunded", "charge.refund.updated"):
        inv = apply_charge_refund(session, obj, uid=uid)
        out.update({"amount_refunded_cents": _int(obj.get("amount_refunded")), "matched_invoice": bool(inv)})
    elif event_type == "charge.dispute.created":
        hit = _mark_dispute(session, obj)
        out.update({"priority": "high", "reason": obj.get("reason"), "amount_cents": _int(obj.get("amount")),
                    "matched_user": bool(hit)})
    elif event_type == "customer.discount.deleted":
        out.update(_apply_discount_deleted(session, obj, event_id=event_id, event_created=event_created))
    return out


def run_ledger(
    session: Session, event_type: str, obj: dict, *, event_id: str, event_created: int, uid: str | None,
) -> tuple[str, str | None, dict[str, Any] | None]:
    """Transacción PROPIA del libro (el plan del usuario ya se confirmó). Devuelve (estado, detalle_error, resumen).
    Nunca lanza: un fallo aquí queda como `error` en billing_events y lo concilia `sync-stripe`."""
    handled = event_type.startswith(("customer.subscription.", "invoice.")) or event_type in (
        "charge.refunded", "charge.refund.updated", "charge.dispute.created", "customer.discount.deleted")
    if not handled:
        return "processed", None, None
    try:
        summary = process_ledger_event(session, event_type, obj, event_id=event_id,
                                       event_created=event_created, uid=uid)
        session.commit()
        return "processed", None, summary
    except Exception as exc:  # noqa: BLE001
        session.rollback()
        logger.error("[ledger] %s (%s) falló: %s", event_type, event_id, exc_label(exc, with_message=True))
        return "error", exc_label(exc, with_message=True)[:500], None


def event_columns(obj: dict, event_type: str, event_created: int) -> dict[str, Any]:
    """Columnas de billing_events que salen del propio evento (sin tocar la base)."""
    cust = obj.get("customer") if isinstance(obj.get("customer"), str) else None
    sub = obj.get("id") if event_type.startswith("customer.subscription.") else _invoice_subscription_id(obj) if isinstance(obj, dict) else None
    inv = obj.get("id") if event_type.startswith("invoice.") else (obj.get("invoice") if isinstance(obj.get("invoice"), str) else None)
    return {
        "stripe_created_at": _ts(event_created), "customer_id": cust, "subscription_id": sub if isinstance(sub, str) else None,
        "invoice_id": inv if isinstance(inv, str) else None,
    }


# ═════════════════════════════════════════════════════════════════════════════
# Lectura: MRR, Waterfall, cobro efectivo, dunning, margen
# ═════════════════════════════════════════════════════════════════════════════

STRIPE_FEE_PCT = float(os.environ.get("STRIPE_FEE_PCT", "2.9"))
STRIPE_FEE_FIXED_CENTS = int(os.environ.get("STRIPE_FEE_FIXED_CENTS", "30"))


def estimate_fee(amount_paid_cents: int) -> int:
    return int(round(amount_paid_cents * STRIPE_FEE_PCT / 100.0 + STRIPE_FEE_FIXED_CENTS)) if amount_paid_cents > 0 else 0


def monthly_fixed_fee_cents(billing_cycle: str | None) -> float:
    """Cuota fija de Stripe llevada a un mes: el plan anual la paga UNA vez al año (0.30/12 = 0.025 USD/mes);
    contarla cada mes inflaba 12× la comisión de los anuales y hundía su margen."""
    return STRIPE_FEE_FIXED_CENTS / 12.0 if (billing_cycle or "").lower() == "yearly" else float(STRIPE_FEE_FIXED_CENTS)


def mrr_summary(session: Session) -> dict[str, Any]:
    # La cuenta demo jamás cuenta en una métrica: el join por uid la excluye.
    rows = session.execute(
        select(BillingSubscription, AppUser.role).outerjoin(AppUser, AppUser.firebase_uid == BillingSubscription.firebase_uid)
        .where(or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
    ).all()
    subs = [s for s, _ in rows]
    admin_ids = {s.stripe_subscription_id for s, role in rows if role == "admin"}
    now = utc_now()
    live = [s for s in subs if s.status in LIVE_STATES]
    nets = {s.stripe_subscription_id: effective_net_mrr(s, now) for s in live}   # con los descuentos ya vencidos descontados
    paying = [s for s in live if nets[s.stripe_subscription_id] > 0]
    net = sum(nets.values())
    gross = sum(s.gross_mrr_cents for s in live)
    at_risk = sum(nets[s.stripe_subscription_id] for s in live if s.status == "past_due")
    cancelling = sum(nets[s.stripe_subscription_id] for s in live if s.cancel_at_period_end)
    by_plan: dict[str, dict[str, Any]] = {}
    for s in live:
        b = by_plan.setdefault(normalize_plan(s.plan) if s.plan else "—",
                               {"subscriptions": 0, "paying": 0, "netMrrCents": 0, "grossMrrCents": 0, "fixedFeeCents": 0.0})
        b["subscriptions"] += 1
        b["paying"] += 1 if nets[s.stripe_subscription_id] > 0 else 0
        b["netMrrCents"] += nets[s.stripe_subscription_id]
        b["grossMrrCents"] += s.gross_mrr_cents
        if nets[s.stripe_subscription_id] > 0:
            b["fixedFeeCents"] += monthly_fixed_fee_cents(s.billing_cycle)
    return {
        "netMrrCents": net,
        "grossMrrCents": gross,
        "arrCents": net * 12,
        "payingCustomers": len(paying),
        # para la conversión: un administrador que paga su propia cuenta no es un cliente convertido
        "payingNonAdmin": sum(1 for s in paying if s.stripe_subscription_id not in admin_ids),
        "freeOrDiscounted100": len(live) - len(paying),     # suscripciones vivas con neto 0 (cupón 100%)
        "arpaCents": int(round(net / len(paying))) if paying else 0,
        "discountDragCents": max(0, gross - net),
        "atRiskMrrCents": at_risk,
        "cancellingMrrCents": cancelling,
        "trialing": sum(1 for s in subs if s.status == "trialing"),
        "pastDue": sum(1 for s in live if s.status == "past_due"),
        "byPlan": by_plan,
    }


def waterfall(session: Session, since: datetime, until: datetime | None = None) -> dict[str, Any]:
    until = until or utc_now()
    rows = session.execute(
        select(MrrMovement.kind, func.count(MrrMovement.id), func.coalesce(func.sum(MrrMovement.delta_mrr_cents), 0))
        .outerjoin(AppUser, AppUser.firebase_uid == MrrMovement.firebase_uid)
        .where(MrrMovement.occurred_at >= since, MrrMovement.occurred_at <= until,
               or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
        .group_by(MrrMovement.kind)
    ).all()
    got = {k: {"count": int(c), "deltaCents": int(d)} for k, c, d in rows}
    kinds = {k: got.get(k, {"count": 0, "deltaCents": 0}) for k in ("new", "expansion", "reactivation", "contraction", "churn")}
    gained = sum(kinds[k]["deltaCents"] for k in ("new", "expansion", "reactivation"))
    lost = sum(kinds[k]["deltaCents"] for k in ("contraction", "churn"))
    return {"movements": kinds, "grossAddedCents": gained, "grossLostCents": lost, "netNewMrrCents": gained + lost}


def waterfall_series(session: Session, since: datetime, bucket: str = "month") -> list[dict[str, Any]]:
    """Serie por mes (o semana) para la gráfica: cada barra = movimientos de ese periodo."""
    rows = session.execute(
        select(MrrMovement.occurred_at, MrrMovement.kind, MrrMovement.delta_mrr_cents)
        .outerjoin(AppUser, AppUser.firebase_uid == MrrMovement.firebase_uid)
        .where(MrrMovement.occurred_at >= since, or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
        .order_by(MrrMovement.occurred_at)
    ).all()
    out: dict[str, dict[str, Any]] = {}
    for at, kind, delta in rows:
        at = _as_aware(at)
        key = at.strftime("%Y-%m") if bucket == "month" else f"{at.isocalendar()[0]}-W{at.isocalendar()[1]:02d}"
        b = out.setdefault(key, {"period": key, "new": 0, "expansion": 0, "reactivation": 0, "contraction": 0, "churn": 0})
        b[kind] = b.get(kind, 0) + int(delta)
    return list(out.values())


def cash_summary(session: Session, since: datetime) -> dict[str, Any]:
    rows = session.execute(
        select(BillingInvoice).outerjoin(AppUser, AppUser.firebase_uid == BillingInvoice.firebase_uid)
        .where(BillingInvoice.created_at >= since, or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
    ).scalars().all()
    paid = [r for r in rows if r.status == "paid" and r.amount_paid_cents > 0]
    collected = sum(r.amount_paid_cents for r in paid)
    refunds = sum(r.amount_refunded_cents or 0 for r in rows)
    known = sum(r.stripe_fee_cents for r in paid if r.stripe_fee_cents is not None)
    est = sum(estimate_fee(r.amount_paid_cents) for r in paid if r.stripe_fee_cents is None)
    return {
        "collectedCents": collected,
        "refundedCents": refunds,
        "stripeFeesCents": known + est,
        "stripeFeesEstimatedCents": est,                 # la parte que NO viene de Stripe sino de la tarifa publicada
        "netCashCents": collected - refunds - known - est,
        "discountGivenCents": sum(r.discount_cents or 0 for r in rows if r.status in ("paid", "open")),
        "invoices": len(rows), "paidInvoices": len(paid),
        "failedOpen": sum(1 for r in rows if r.status == "open" and (r.attempt_count or 0) > 0),
        "zeroValueInvoices": sum(1 for r in rows if r.status == "paid" and r.amount_paid_cents == 0),
    }


def dunning_queue(session: Session, limit: int = 100) -> list[dict[str, Any]]:
    now = utc_now()
    rows = session.execute(
        select(BillingInvoice, AppUser.email, AppUser.display_name)
        .outerjoin(AppUser, AppUser.firebase_uid == BillingInvoice.firebase_uid)
        .where(BillingInvoice.status == "open", BillingInvoice.attempt_count > 0,
               or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
        .order_by(BillingInvoice.created_at.desc()).limit(limit)
    ).all()
    out = []
    for inv, email, name in rows:
        created = _as_aware(inv.created_at)
        out.append({
            "invoiceId": inv.stripe_invoice_id, "uid": inv.firebase_uid, "email": email, "name": name,
            "amountDueCents": inv.amount_due_cents, "currency": inv.currency, "attempt": inv.attempt_count,
            "nextAttemptAt": inv.next_payment_attempt.isoformat() if inv.next_payment_attempt else None,
            "failureCode": inv.failure_code, "failureMessage": inv.failure_message,
            "daysOpen": max(0, (now - created).days) if created else None,
            "hostedInvoiceUrl": inv.hosted_invoice_url, "plan": inv.plan_snapshot,
        })
    return out


# ═════════════════════════════════════════════════════════════════════════════
# Conciliación Stripe ↔ PostgreSQL
# ═════════════════════════════════════════════════════════════════════════════

def _list_all(fetch: Callable[..., Any], max_items: int = 5000, **params: Any) -> list[dict]:
    out: list[dict] = []
    expand = list(params.pop("expand", None) or [])
    pager = None
    # Una versión de la API sin alguno de los campos expandibles responde 400: se reintenta quitando el ÚLTIMO expand cada vez
    # (los más seguros van primero) en vez de perderlos todos. El último intento, sin expand, deja pasar su error.
    for n in range(len(expand), -1, -1):
        try:
            pager = fetch(limit=100, **({**params, "expand": expand[:n]} if n else params))
            break
        except Exception:
            if n == 0:
                raise
    for item in pager.auto_paging_iter():
        out.append(to_plain(item))
        if len(out) >= max_items:
            break
    return out


def sync_stripe(session: Session, *, since_days: int = 90, dry_run: bool = True, fix_plans: bool = False) -> dict[str, Any]:
    """Backfill histórico y conciliación. `dry_run=True` solo REPORTA derivas.

    Orden (cero conexión retenida): 1) se suelta la conexión; 2) se lee Stripe (HTTP); 3) se compara y, si no es
    simulacro, se escribe en UNA transacción corta."""
    import stripe

    if not getattr(stripe, "api_key", None):
        raise RuntimeError("stripe_not_configured")
    _release_connection(session)                       # antes de cualquier HTTP: sin conexión del pool retenida
    # Reloj de la conciliación: se toma ANTES de leer Stripe. Un evento posterior a este instante nunca queda por debajo del
    # reloj del espejo (no se pierde un cambio ocurrido mientras corre el sync).
    now_ts = int(time.time())
    since = now_ts - max(1, int(since_days)) * 86400
    # API nueva (stripe>=15, 2026-04-22.dahlia): el cupón de un descuento llega como ID dentro de `source` y la factura ya no trae
    # `charge`/`payment_intent` (están en `payments`): se expanden y, si la API no deja expandir, quedan las salvaguardas de abajo.
    subs = _list_all(stripe.Subscription.list, status="all", expand=["data.discounts", "data.discounts.source.coupon"])
    invoices = _list_all(stripe.Invoice.list, created={"gte": since}, expand=["data.discounts", "data.payments"])
    # Catálogo de cupones SOLO si alguna suscripción trae un cupón sin expandir (un ID sin porcentaje ni monto): es una lectura
    # extra a Stripe que casi nunca hace falta.
    coupons_by_id: dict[str, dict] = {}
    unresolved = any(
        c.get("id") and c.get("percent_off") is None and c.get("amount_off") is None
        for sub in subs for c in (_coupon_of(d) for d in _discounts_of(sub)))
    if unresolved:
        try:
            coupons_by_id = {c["id"]: c for c in _list_all(stripe.Coupon.list) if isinstance(c.get("id"), str)}
        except Exception as exc:  # noqa: BLE001 — un extra: sin él un cupón sin expandir se resuelve como «sin descuento»
            logger.warning("[sync] sin catálogo de cupones (%s).", exc_label(exc))
    try:
        charges = _list_all(stripe.Charge.list, created={"gte": since}, expand=["data.balance_transaction"])
    except Exception as exc:  # noqa: BLE001 — las comisiones son un extra: sin ellas se estiman
        logger.warning("[sync] sin comisiones reales (%s).", exc_label(exc))
        charges = []

    report: dict[str, Any] = {
        "dryRun": dry_run, "sinceDays": since_days, "stripe": {"subscriptions": len(subs), "invoices": len(invoices)},
        "subscriptions": {"missing": 0, "drift": 0, "orphan": 0, "ok": 0},
        "invoices": {"missing": 0, "updated": 0, "ok": 0},
        "planDrift": 0, "feesFilled": 0, "samples": [],
    }

    def sample(kind: str, ident: str, detail: str) -> None:
        if len(report["samples"]) < 40:
            report["samples"].append({"kind": kind, "id": ident, "detail": detail})

    customer_to_uid: dict[str, str] = {}

    def uid_for(obj: dict) -> str | None:
        meta_uid = (obj.get("metadata") or {}).get("uid")
        cust = obj.get("customer") if isinstance(obj.get("customer"), str) else _dig(obj, "customer", "id")
        if cust and cust not in customer_to_uid:
            row = session.execute(select(AppUser.firebase_uid).where(AppUser.stripe_customer_id == cust)).first()
            customer_to_uid[cust] = row[0] if row else ""
        return meta_uid or (customer_to_uid.get(cust) if cust else None) or None

    live_by_uid: dict[str, dict] = {}
    for sub in subs:
        uid = uid_for(sub)
        parsed = parse_subscription(sub, coupons_by_id)
        _, net = compute_mrr(parsed)
        existing = session.get(BillingSubscription, sub["id"])
        if uid is None:
            report["subscriptions"]["orphan"] += 1
            sample("subscription_orphan", sub["id"], "sin usuario (uid ni customer conocidos)")
        if existing is None:
            report["subscriptions"]["missing"] += 1
            sample("subscription_missing", sub["id"], f"status={parsed['status']} net={net}")
        elif existing.status != parsed["status"] or existing.net_mrr_cents != net or existing.plan != parsed["plan"]:
            report["subscriptions"]["drift"] += 1
            sample("subscription_drift", sub["id"],
                   f"db:{existing.status}/{existing.net_mrr_cents}/{existing.plan} stripe:{parsed['status']}/{net}/{parsed['plan']}")
        else:
            report["subscriptions"]["ok"] += 1
        if uid and parsed["status"] in _ENTITLED_STATES and parsed["plan"]:
            live_by_uid[uid] = {"plan": parsed["plan"], "cycle": parsed["billing_cycle"], "status": parsed["status"]}
        if not dry_run:
            # Fila nueva: su movimiento «new» se fecha en la creación de la suscripción. Fila existente: el dato es de AHORA
            # (reloj del sync) y `force` evita que el reloj del espejo lo descarte, que es lo que dejaba la deriva sin corregir.
            apply_subscription(session, sub, event_id=f"sync:{sub['id']}:{net}:{parsed['status']}",
                               event_created=(now_ts if existing is not None else (int(sub.get("created") or 0) or None)),
                               uid=uid, force=True, coupons=coupons_by_id)

    fees_by_inv: dict[str, int] = {}
    fees_by_pi: dict[str, int] = {}
    fees_by_charge: dict[str, int] = {}
    for ch in charges:
        bt = ch.get("balance_transaction")
        if isinstance(bt, dict) and bt.get("fee") is not None and ch.get("paid"):
            if isinstance(ch.get("invoice"), str):
                fees_by_inv[ch["invoice"]] = fees_by_inv.get(ch["invoice"], 0) + _int(bt["fee"])
            if isinstance(ch.get("payment_intent"), str):
                fees_by_pi[ch["payment_intent"]] = fees_by_pi.get(ch["payment_intent"], 0) + _int(bt["fee"])
            if isinstance(ch.get("id"), str):
                fees_by_charge[ch["id"]] = fees_by_charge.get(ch["id"], 0) + _int(bt["fee"])

    for inv in invoices:
        existing = session.get(BillingInvoice, inv["id"])
        if existing is None:
            report["invoices"]["missing"] += 1
        elif existing.status != inv.get("status") or existing.amount_paid_cents != _int(inv.get("amount_paid")):
            report["invoices"]["updated"] += 1
            sample("invoice_drift", inv["id"], f"db:{existing.status}/{existing.amount_paid_cents} stripe:{inv.get('status')}/{inv.get('amount_paid')}")
        else:
            report["invoices"]["ok"] += 1
        if not dry_run:
            row = apply_invoice(session, inv, uid=uid_for(inv))
            # La API nueva ya no liga cargo→factura: se liga por el cargo y el payment_intent que trae la factura (`payments`),
            # con la liga heredada `charge.invoice` como respaldo.
            fee = fees_by_inv.get(inv["id"]) if row is not None else None
            if fee is None and row is not None and row.stripe_charge_id:
                fee = fees_by_charge.get(row.stripe_charge_id)
            if fee is None and row is not None and row.payment_intent_id:
                fee = fees_by_pi.get(row.payment_intent_id)
            if row is not None and fee is not None:
                row.stripe_fee_cents = fee
                report["feesFilled"] += 1
            if row is not None:
                refunded = sum(
                    _int(c.get("amount_refunded")) for c in charges
                    if c.get("invoice") == inv["id"]
                    or (row.stripe_charge_id and c.get("id") == row.stripe_charge_id)
                    or (row.payment_intent_id and _ref_id(c.get("payment_intent")) == row.payment_intent_id))
                row.amount_refunded_cents = max(row.amount_refunded_cents or 0, refunded)

    # Deriva plan Stripe → app_users.plan (solo se informa; se corrige con fix_plans y fuera de simulacro)
    for uid, want in live_by_uid.items():
        user = session.get(AppUser, uid)
        if user is None:
            continue
        if normalize_plan(user.plan) != want["plan"]:
            report["planDrift"] += 1
            sample("plan_drift", uid, f"db:{normalize_plan(user.plan)} stripe:{want['plan']}")
            if fix_plans and not dry_run:
                user.plan = want["plan"]
                prof = dict(user.profile_data or {})
                prof["billingStatus"] = want["status"]
                if want["cycle"]:
                    prof["billingCycle"] = want["cycle"]
                user.profile_data = prof
    if not dry_run:
        session.commit()
    else:
        session.rollback()
    return report


# ═════════════════════════════════════════════════════════════════════════════
# Gasto de IA (OpenRouter)
# ═════════════════════════════════════════════════════════════════════════════

# Tarifa de respaldo USD por MILLÓN de tokens (entrada, salida) cuando OpenRouter no devuelve `usage.cost`.
# Son estimaciones: se marcan `cost_source = local_rate`. Se sobreescriben con AI_RATES_JSON='{"modelo":[in,out]}'.
_DEFAULT_RATES = {
    "google/gemini-2.5-flash-lite": (0.10, 0.40),
    "deepseek/deepseek-v4-flash": (0.14, 0.28),
    "anthropic/claude-sonnet-5": (3.0, 15.0),
    "anthropic/claude-opus-4.8": (15.0, 75.0),
}


def _rates() -> dict[str, tuple[float, float]]:
    rates = dict(_DEFAULT_RATES)
    raw = os.environ.get("AI_RATES_JSON", "").strip()
    if raw:
        try:
            for k, v in json.loads(raw).items():
                rates[str(k)] = (float(v[0]), float(v[1]))
        except Exception:  # noqa: BLE001
            logger.warning("AI_RATES_JSON inválido: se ignora.")
    return rates


def local_cost_usd(model: str | None, prompt_tokens: int, completion_tokens: int) -> float | None:
    rate = _rates().get(model or "")
    if not rate:
        return None
    return (prompt_tokens * rate[0] + completion_tokens * rate[1]) / 1_000_000.0


def usage_from_response(data: dict, model: str | None) -> dict[str, Any]:
    """Tokens y costo de una respuesta de OpenRouter con `usage: {include: true}`."""
    usage = data.get("usage") if isinstance(data, dict) else None
    usage = usage if isinstance(usage, dict) else {}
    pt = _int(usage.get("prompt_tokens"))
    ct = _int(usage.get("completion_tokens"))
    cost = usage.get("cost")
    source = "none"
    if isinstance(cost, (int, float)) and cost >= 0:
        source = "openrouter"
    else:
        cost = local_cost_usd(model, pt, ct)
        source = "local_rate" if cost is not None else "none"
    return {
        "prompt_tokens": pt, "completion_tokens": ct, "total_tokens": _int(usage.get("total_tokens"), pt + ct),
        "cost_usd": float(cost or 0.0), "cost_source": source, "openrouter_gen_id": (data.get("id") if isinstance(data, dict) else None),
    }


def record_ai_event(**fields: Any) -> None:
    """Escribe una fila de ai_usage_events en una sesión CORTA y propia. Se llama DESPUÉS de la llamada HTTP a
    OpenRouter; nunca lanza (la telemetría no puede romper una respuesta de IA)."""
    try:
        import persistence
        persistence.get_engine()
        with persistence._session_factory() as s:
            s.add(AiUsageEvent(created_at=utc_now(), **{k: v for k, v in fields.items() if hasattr(AiUsageEvent, k)}))
            s.commit()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ai] no se registró el uso (%s).", exc_label(exc, with_message=True))


def ai_hits_saved_usd(session: Session, since: datetime) -> dict[str, Any]:
    """Ahorro estimado por caché, POR MODELO: aciertos de cada modelo × costo medio de una llamada real de ESE modelo
    (mismo periodo). Con un promedio global, un acierto de un modelo barato se valoraba al precio del caro. Si un
    modelo no tuvo llamadas reales en el periodo, se usa el promedio global."""
    base = (AiUsageEvent.created_at >= since,)
    avg_all = float(session.execute(
        select(func.avg(AiUsageEvent.cost_usd)).where(*base, AiUsageEvent.cache_hit.is_(False), AiUsageEvent.cost_usd > 0)
    ).scalar() or 0.0)
    avg_by = {m: float(a or 0.0) for m, a in session.execute(
        select(AiUsageEvent.model_used, func.avg(AiUsageEvent.cost_usd))
        .where(*base, AiUsageEvent.cache_hit.is_(False), AiUsageEvent.cost_usd > 0)
        .group_by(AiUsageEvent.model_used)).all()}
    hits_by = {m: int(n) for m, n in session.execute(
        select(AiUsageEvent.model_used, func.count(AiUsageEvent.id))
        .where(*base, AiUsageEvent.cache_hit.is_(True)).group_by(AiUsageEvent.model_used)).all()}
    by_model = {}
    for m, n in hits_by.items():
        a = avg_by.get(m) or avg_all
        by_model[m or "—"] = {"cacheHits": n, "avgCallCostUsd": a, "estimatedSavedUsd": a * n}
    hits = sum(hits_by.values())
    return {"cacheHits": hits, "avgCallCostUsd": avg_all,
            "estimatedSavedUsd": sum(v["estimatedSavedUsd"] for v in by_model.values()), "byModel": by_model}
