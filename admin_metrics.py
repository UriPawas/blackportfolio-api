"""Lectura del panel de administración: usuarios, actividad, CRM, embudo, cohortes, IA, snapshots y salud.

Solo LEE (salvo `take_daily_snapshot`, que escribe su propia fila). Reglas que se cumplen en TODA consulta:
  · La cuenta demo (`app_users.is_demo`) jamás cuenta.
  · Las fechas son las del servidor (`created_at`, `last_seen_at`), nunca `profile_data.createdAt/lastSeen`,
    que el cliente puede editar.
  · Zero-Knowledge: de un portafolio solo se expone CONTEOS y divisas (columnas de `portfolio_snapshots`).
  · El plan que se cuenta es `effective_plan` (normalizado y con la beta/cortesía caducada evaluada), así la
    suma por plan cuadra exacta con el total.
"""
from __future__ import annotations

import logging
import os
import re
import statistics
import threading
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import and_, case, exists, func, or_, select
from sqlalchemy.orm import Session

import admin_billing
from admin_models import (
    AiUsageEvent, BetaCodeRedemption, BillingInvoice, BillingSubscription, CrmNote, CrmProfile,
    DailyMetricSnapshot, MrrMovement, UserDailyActivity, effective_plan,
)
from persistence import (
    AiCache, AnalyticsEvent, AppUser, BetaAllowlist, BetaCode, BillingEvent, Feedback, PortfolioSnapshot,
    SecurityActivity, TotpCredential, normalize_plan, utc_now,
)
from secret_redaction import exc_label

logger = logging.getLogger("blackportfolio.admin.metrics")

RANGE_DAYS = {"30d": 30, "90d": 90, "12m": 365}
STAGES = ("lead", "onboarding", "active_free", "trial_beta", "paying", "at_risk", "churned", "vip")
_LIKE_ESC = re.compile(r"([\\%_])")


def _aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    dt = _aware(dt)
    return dt.isoformat() if dt else None


def _days_since(dt: datetime | None, now: datetime) -> int | None:
    dt = _aware(dt)
    return max(0, (now - dt).days) if dt else None


def _pct(a: float, b: float) -> float | None:
    return round(100.0 * a / b, 1) if b else None


# ── Subconsultas reutilizables ────────────────────────────────────────────────
def _twofa_exists():
    return exists().where(TotpCredential.firebase_uid == AppUser.firebase_uid, TotpCredential.enabled.is_(True))


def _paying_exists():
    return exists().where(
        BillingSubscription.firebase_uid == AppUser.firebase_uid,
        BillingSubscription.status.in_(admin_billing.LIVE_STATES),
        BillingSubscription.net_mrr_cents > 0,
    )


def _stage_expr(now: datetime):
    """Etapa efectiva: la que fijó el equipo en el CRM o, si no hay, una derivada de la actividad real."""
    d14, d30 = now - timedelta(days=14), now - timedelta(days=30)
    auto = case(
        (and_(_paying_exists(), AppUser.last_seen_at < d14), "at_risk"),
        (_paying_exists(), "paying"),
        (AppUser.profile_data["billingStatus"].as_string().in_(("beta", "comp")), "trial_beta"),
        (AppUser.email_verified.is_(False), "lead"),
        (or_(PortfolioSnapshot.portfolio_count.is_(None), PortfolioSnapshot.portfolio_count == 0), "onboarding"),
        (AppUser.last_seen_at < d30, "churned"),
        (AppUser.last_seen_at < d14, "at_risk"),
        else_="active_free",
    )
    return func.coalesce(CrmProfile.stage, auto)


def _real(stmt):
    return stmt.where(AppUser.is_demo.is_(False))


# ═════════════════════════════════════════════════════════════════════════════
# Resumen ejecutivo
# ═════════════════════════════════════════════════════════════════════════════

def user_kpis(session: Session, now: datetime, range_days: int = 30) -> dict[str, Any]:
    users = session.execute(
        select(AppUser.firebase_uid, AppUser.plan, AppUser.profile_data, AppUser.email_verified, AppUser.created_at,
               AppUser.last_seen_at, AppUser.role).where(AppUser.is_demo.is_(False))
    ).all()
    d1, d7, d14, d30 = (now - timedelta(days=n) for n in (1, 7, 14, 30))
    range_start = now - timedelta(days=range_days)
    by_plan: dict[str, int] = {}
    k = dict(total=0, verified=0, dau=0, wau=0, mau=0, new7d=0, new30d=0, newInRange=0, inactive7=0, inactive14=0,
             inactive30=0, admins=0)
    for uid, plan, profile, verified, created, seen, role in users:
        u = AppUser(firebase_uid=uid, plan=plan, profile_data=profile)   # solo para effective_plan (no se persiste)
        by_plan[effective_plan(u, now)] = by_plan.get(effective_plan(u, now), 0) + 1
        k["total"] += 1
        k["verified"] += 1 if verified else 0
        k["admins"] += 1 if role == "admin" else 0
        created, seen = _aware(created), _aware(seen)
        if seen:
            k["dau"] += seen >= d1
            k["wau"] += seen >= d7
            k["mau"] += seen >= d30
            k["inactive7"] += seen < d7
            k["inactive14"] += seen < d14
            k["inactive30"] += seen < d30
        if created:
            k["new7d"] += created >= d7
            k["new30d"] += created >= d30
            k["newInRange"] += created >= range_start
    k["byPlan"] = by_plan
    k["byPlanSum"] = sum(by_plan.values())            # = total: la prueba de que el desglose cuadra
    k["withTwofa"] = session.execute(_real(select(func.count()).select_from(AppUser).where(_twofa_exists()))).scalar() or 0
    k["withPortfolio"] = session.execute(_real(
        select(func.count()).select_from(AppUser).join(PortfolioSnapshot, PortfolioSnapshot.firebase_uid == AppUser.firebase_uid)
        .where(PortfolioSnapshot.portfolio_count > 0))).scalar() or 0
    return k


def action_queue(session: Session, now: datetime) -> list[dict[str, Any]]:
    q: list[dict[str, Any]] = []
    d3, d7, d14 = (now - timedelta(days=n) for n in (3, 7, 14))
    dun = admin_billing.dunning_queue(session, 200)
    if dun:
        q.append({"kind": "dunning", "severity": "high", "count": len(dun), "tab": "billing",
                  "amountCents": sum(d["amountDueCents"] for d in dun), "label": "Cobros fallidos por recuperar"})
    risk = session.execute(_real(select(func.count()).select_from(AppUser).where(
        _paying_exists(), AppUser.last_seen_at < d14))).scalar() or 0
    if risk:
        q.append({"kind": "paying_inactive", "severity": "high", "count": risk, "tab": "clients",
                  "label": "Clientes de pago sin actividad en 14 días"})
    unver = session.execute(_real(select(func.count()).select_from(AppUser).where(
        AppUser.email_verified.is_(False), AppUser.created_at < d3))).scalar() or 0
    if unver:
        q.append({"kind": "unverified", "severity": "medium", "count": unver, "tab": "clients",
                  "label": "Cuentas sin verificar correo (más de 3 días)"})
    sla = feedback_sla(session, now)
    if sla["breached"]:
        q.append({"kind": "feedback_sla", "severity": "high", "count": sla["breached"], "tab": "support",
                  "label": "Feedback fuera de SLA"})
    elif sla["open"]:
        q.append({"kind": "feedback_open", "severity": "low", "count": sla["open"], "tab": "support",
                  "label": "Feedback abierto"})
    due = session.execute(select(func.count()).select_from(CrmProfile).where(
        CrmProfile.next_followup_at.is_not(None), CrmProfile.next_followup_at <= now)).scalar() or 0
    if due:
        q.append({"kind": "followups", "severity": "medium", "count": due, "tab": "clients",
                  "label": "Seguimientos vencidos"})
    bad_events = session.execute(select(func.count()).select_from(BillingEvent).where(
        BillingEvent.processing_status.in_(("orphan", "error")), BillingEvent.created_at >= d7)).scalar() or 0
    if bad_events:
        q.append({"kind": "webhook_issues", "severity": "high", "count": bad_events, "tab": "billing",
                  "label": "Eventos de Stripe huérfanos o con error"})
    no2fa = session.execute(select(func.count()).select_from(AppUser).where(
        AppUser.role == "admin", AppUser.is_demo.is_(False), ~_twofa_exists())).scalar() or 0
    if no2fa:
        q.append({"kind": "admin_no_2fa", "severity": "high", "count": no2fa, "tab": "system",
                  "label": "Administradores sin 2FA"})
    pending_ledger = session.execute(_real(select(func.count()).select_from(AppUser).where(
        AppUser.stripe_customer_id.is_not(None),
        ~exists().where(BillingSubscription.stripe_customer_id == AppUser.stripe_customer_id)))).scalar() or 0
    if pending_ledger:
        q.append({"kind": "ledger_incomplete", "severity": "medium", "count": pending_ledger, "tab": "billing",
                  "label": "Clientes de Stripe sin suscripción en el libro (ejecuta sync-stripe)"})
    order = {"high": 0, "medium": 1, "low": 2}
    return sorted(q, key=lambda i: order.get(i["severity"], 3))


def overview(session: Session, range_key: str = "30d") -> dict[str, Any]:
    now = utc_now()
    days = RANGE_DAYS.get(range_key, 30)
    since = now - timedelta(days=days)
    u = user_kpis(session, now, days)
    rev = admin_billing.mrr_summary(session)
    ai = ai_totals(session, now - timedelta(days=30))
    non_admin = u["total"] - u["admins"]
    return {
        "generatedAt": now.isoformat(), "range": range_key if range_key in RANGE_DAYS else "30d",
        "users": u,
        # numerador y denominador sin administradores; sin cuentas (no admin) no hay conversión que medir: None, no 0 %
        "revenue": {**rev, "conversionFreeToPaidPct": _pct(rev["payingNonAdmin"], non_admin) if non_admin > 0 else None},
        "waterfall": admin_billing.waterfall(session, since, now),
        "waterfallSeries": admin_billing.waterfall_series(session, since, "week" if days <= 90 else "month"),
        "ai": {
            "costUsd30d": ai["costUsd"], "calls30d": ai["calls"], "cacheHitRatePct": ai["cacheHitRatePct"],
            "grossMarginPct": ai_margin(session, now)["overall"]["grossMarginPct"],
        },
        "actionQueue": action_queue(session, now),
    }


# ═════════════════════════════════════════════════════════════════════════════
# Clientes
# ═════════════════════════════════════════════════════════════════════════════

_QUICK_FILTERS = {"all", "active7", "inactive14", "paying", "at_risk", "no2fa", "unverified"}
_SORTS = {"lastSeen": AppUser.last_seen_at, "created": AppUser.created_at, "email": func.lower(AppUser.email)}


def _like(text_: str) -> str:
    return "%" + _LIKE_ESC.sub(r"\\\1", text_.lower()) + "%"


def clients_query(session: Session, body: dict[str, Any], *, can_see_email: bool) -> dict[str, Any]:
    """Búsqueda y filtros EN EL SERVIDOR (JSON en el cuerpo: ningún correo viaja en una URL)."""
    now = utc_now()
    stage = _stage_expr(now).label("stage")
    paying = _paying_exists().label("is_paying")
    twofa = _twofa_exists().label("has_2fa")
    base = (
        select(AppUser, stage, paying, twofa, PortfolioSnapshot.portfolio_count, PortfolioSnapshot.position_count,
               PortfolioSnapshot.tx_count, PortfolioSnapshot.currencies_json, CrmProfile.tags, CrmProfile.next_followup_at)
        .outerjoin(PortfolioSnapshot, PortfolioSnapshot.firebase_uid == AppUser.firebase_uid)
        .outerjoin(CrmProfile, CrmProfile.firebase_uid == AppUser.firebase_uid)
        .where(AppUser.is_demo.is_(False))
    )
    flt = body.get("filter") if body.get("filter") in _QUICK_FILTERS else "all"
    if flt == "active7":
        base = base.where(AppUser.last_seen_at >= now - timedelta(days=7))
    elif flt == "inactive14":
        base = base.where(AppUser.last_seen_at < now - timedelta(days=14))
    elif flt == "paying":
        base = base.where(_paying_exists())
    elif flt == "at_risk":
        base = base.where(_stage_expr(now) == "at_risk")
    elif flt == "no2fa":
        base = base.where(~_twofa_exists())
    elif flt == "unverified":
        base = base.where(AppUser.email_verified.is_(False))
    if body.get("plan"):
        base = base.where(AppUser.plan == normalize_plan(body["plan"]))
    if body.get("stage") in STAGES:
        base = base.where(_stage_expr(now) == body["stage"])
    for key, col_exp in (("verified", AppUser.email_verified), ):
        if isinstance(body.get(key), bool):
            base = base.where(col_exp.is_(body[key]))
    if isinstance(body.get("twofa"), bool):
        base = base.where(_twofa_exists() if body["twofa"] else ~_twofa_exists())
    if isinstance(body.get("paying"), bool):
        base = base.where(_paying_exists() if body["paying"] else ~_paying_exists())
    if isinstance(body.get("hasPortfolio"), bool):
        has = PortfolioSnapshot.portfolio_count > 0
        base = base.where(has if body["hasPortfolio"] else or_(PortfolioSnapshot.portfolio_count.is_(None),
                                                               PortfolioSnapshot.portfolio_count == 0))
    q = str(body.get("q") or "").strip()[:80]
    if q:
        pat = _like(q)
        base = base.where(or_(func.lower(AppUser.email).like(pat, escape="\\"),
                              func.lower(AppUser.display_name).like(pat, escape="\\"),
                              AppUser.firebase_uid == q))
    total = session.execute(select(func.count()).select_from(base.order_by(None).subquery())).scalar() or 0
    sort_col = _SORTS.get(body.get("sort"), AppUser.last_seen_at)
    order = sort_col.asc() if body.get("dir") == "asc" else sort_col.desc()
    size = min(100, max(1, int(body.get("pageSize") or 25)))
    page = max(1, int(body.get("page") or 1))
    rows = session.execute(base.order_by(order, AppUser.firebase_uid).limit(size).offset((page - 1) * size)).all()
    uids = [r[0].firebase_uid for r in rows]
    mrr = dict(session.execute(
        select(BillingSubscription.firebase_uid, func.sum(BillingSubscription.net_mrr_cents))
        .where(BillingSubscription.firebase_uid.in_(uids), BillingSubscription.status.in_(admin_billing.LIVE_STATES))
        .group_by(BillingSubscription.firebase_uid)).all()) if uids else {}
    from secret_redaction import mask_email
    out = []
    for u, st, is_paying, has_2fa, pc, pos, tx, ccy, tags, follow in rows:
        out.append({
            "uid": u.firebase_uid,
            "email": u.email if can_see_email else mask_email(u.email),
            "name": u.display_name if can_see_email else None,
            "plan": effective_plan(u, now), "stage": st, "isPaying": bool(is_paying),
            "netMrrCents": int(mrr.get(u.firebase_uid) or 0),
            "verified": bool(u.email_verified), "twofa": bool(has_2fa), "role": u.role,
            "provider": u.auth_provider,
            "portfolios": {"count": pc or 0, "positions": pos or 0, "transactions": tx or 0, "currencies": ccy or []},
            "createdAt": _iso(u.created_at), "lastSeenAt": _iso(u.last_seen_at),
            "daysInactive": _days_since(u.last_seen_at, now),
            "tags": tags or [], "nextFollowupAt": _iso(follow),
        })
    return {"total": int(total), "page": page, "pageSize": size, "clients": out}


_CHECKSUM_RE = re.compile(r";?\s*checksum=[0-9a-f]+")


def client_detail(session: Session, uid: str, *, can_see_email: bool) -> dict[str, Any] | None:
    """Vista 360° respetuosa de la privacidad: conteos y divisas, jamás tickers, cantidades ni saldos."""
    user = session.get(AppUser, uid)
    if user is None:
        return None
    now = utc_now()
    from secret_redaction import mask_email
    profile = user.profile_data or {}
    snap = session.get(PortfolioSnapshot, uid)
    crm = session.get(CrmProfile, uid)
    cred = session.get(TotpCredential, uid)
    d30 = now - timedelta(days=30)
    notes = session.execute(select(CrmNote).where(CrmNote.firebase_uid == uid)
                            .order_by(CrmNote.pinned.desc(), CrmNote.created_at.desc()).limit(50)).scalars().all()
    subs = session.execute(select(BillingSubscription).where(BillingSubscription.firebase_uid == uid)
                           .order_by(BillingSubscription.updated_at.desc()).limit(10)).scalars().all()
    invs = session.execute(select(BillingInvoice).where(BillingInvoice.firebase_uid == uid)
                           .order_by(BillingInvoice.created_at.desc()).limit(20)).scalars().all()
    events = session.execute(
        select(AnalyticsEvent.event, func.count(AnalyticsEvent.id)).where(
            AnalyticsEvent.firebase_uid == uid, AnalyticsEvent.created_at >= d30)
        .group_by(AnalyticsEvent.event).order_by(func.count(AnalyticsEvent.id).desc()).limit(20)).all()
    days_active = session.execute(select(func.count()).select_from(UserDailyActivity).where(
        UserDailyActivity.firebase_uid == uid, UserDailyActivity.activity_date >= d30.strftime("%Y-%m-%d"))).scalar() or 0
    ai = session.execute(
        select(AiUsageEvent.endpoint, func.count(AiUsageEvent.id), func.coalesce(func.sum(AiUsageEvent.cost_usd), 0.0),
               func.coalesce(func.sum(AiUsageEvent.total_tokens), 0))
        .where(AiUsageEvent.firebase_uid == uid, AiUsageEvent.created_at >= d30).group_by(AiUsageEvent.endpoint)).all()
    fb = session.execute(select(Feedback).where(Feedback.firebase_uid == uid).order_by(Feedback.created_at.desc()).limit(20)).scalars().all()
    sec = session.execute(select(SecurityActivity).where(SecurityActivity.firebase_uid == uid)
                          .order_by(SecurityActivity.created_at.desc()).limit(20)).scalars().all()
    stage_row = session.execute(
        select(_stage_expr(now)).select_from(AppUser)
        .outerjoin(PortfolioSnapshot, PortfolioSnapshot.firebase_uid == AppUser.firebase_uid)
        .outerjoin(CrmProfile, CrmProfile.firebase_uid == AppUser.firebase_uid)
        .where(AppUser.firebase_uid == uid)).scalar()
    return {
        "uid": uid,
        "email": user.email if can_see_email else mask_email(user.email),
        "name": user.display_name if can_see_email else None,
        "isDemo": bool(user.is_demo), "role": user.role,
        "plan": effective_plan(user, now), "storedPlan": normalize_plan(user.plan), "stage": stage_row,
        "verified": bool(user.email_verified), "twofa": bool(cred and cred.enabled), "provider": user.auth_provider,
        "createdAt": _iso(user.created_at), "lastSeenAt": _iso(user.last_seen_at),
        "daysInactive": _days_since(user.last_seen_at, now),
        "billing": {
            "status": profile.get("billingStatus"), "cycle": profile.get("billingCycle"),
            "cancelAtPeriodEnd": bool(profile.get("cancelAtPeriodEnd")), "hasStripeCustomer": bool(user.stripe_customer_id),
            "betaGrant": ({k: v for k, v in profile["betaGrant"].items() if k != "code" or can_see_email}
                          if isinstance(profile.get("betaGrant"), dict) else None),
            "compGrant": profile.get("compGrant") if isinstance(profile.get("compGrant"), dict) else None,
            "subscriptions": [_sub_row(s) for s in subs],
            "invoices": [_inv_row(i) for i in invs],
        },
        "portfolio": ({
            "portfolios": snap.portfolio_count, "positions": snap.position_count, "transactions": snap.tx_count,
            "currencies": snap.currencies_json or [], "updatedAt": _iso(snap.updated_at), "version": snap.version,
            "source": snap.source,
        } if snap else None),
        "usage": {
            "activeDays30d": int(days_active),
            "events30d": [{"event": e, "count": int(c)} for e, c in events],
            "ai30d": [{"endpoint": ep, "calls": int(c), "costUsd": round(float(cost), 4), "tokens": int(t)} for ep, c, cost, t in ai],
        },
        "support": [{"id": f.id, "category": f.category, "status": f.status, "priority": f.priority,
                     "message": f.message[:600], "createdAt": _iso(f.created_at)} for f in fb],
        "security": [{"event": s.event, "detail": _CHECKSUM_RE.sub("", s.detail or "")[:160] or None,
                      "createdAt": _iso(s.created_at)} for s in sec],
        "crm": {
            "stage": crm.stage if crm else None, "ownerUid": crm.owner_uid if crm else None,
            "tags": (crm.tags if crm else None) or [], "leadSource": crm.lead_source if crm else None,
            "healthScore": crm.health_score if crm else None, "nextFollowupAt": _iso(crm.next_followup_at) if crm else None,
            "compPlan": crm.comp_plan if crm else None, "compExpiresAt": _iso(crm.comp_expires_at) if crm else None,
            "compReason": crm.comp_reason if crm else None,
        },
        "notes": [{"id": n.id, "kind": n.kind, "body": n.body, "pinned": n.pinned, "author": n.author_label,
                   "createdAt": _iso(n.created_at)} for n in notes],
    }


def _sub_row(s: BillingSubscription) -> dict[str, Any]:
    return {
        "id": s.stripe_subscription_id, "status": s.status, "plan": s.plan, "cycle": s.billing_cycle,
        "grossMrrCents": s.gross_mrr_cents, "netMrrCents": s.net_mrr_cents, "discountKind": s.discount_kind,
        "discountPercent": s.discount_percent, "couponId": s.coupon_id, "promo": s.promo_code,
        "cancelAtPeriodEnd": s.cancel_at_period_end, "currentPeriodEnd": _iso(s.current_period_end),
        "startedAt": _iso(s.started_at), "canceledAt": _iso(s.canceled_at),
    }


def _inv_row(i: BillingInvoice) -> dict[str, Any]:
    return {
        "id": i.stripe_invoice_id, "status": i.status, "reason": i.billing_reason, "currency": i.currency,
        "subtotalCents": i.subtotal_cents, "discountCents": i.discount_cents, "amountDueCents": i.amount_due_cents,
        "amountPaidCents": i.amount_paid_cents, "refundedCents": i.amount_refunded_cents or 0,
        "attempt": i.attempt_count, "failureCode": i.failure_code, "hostedUrl": i.hosted_invoice_url,
        "plan": i.plan_snapshot, "createdAt": _iso(i.created_at), "paidAt": _iso(i.paid_at),
    }


# ═════════════════════════════════════════════════════════════════════════════
# Producto: embudo, cohortes, funciones
# ═════════════════════════════════════════════════════════════════════════════

def funnel(session: Session) -> dict[str, Any]:
    now = utc_now()
    base = select(func.count()).select_from(AppUser).where(AppUser.is_demo.is_(False))
    total = session.execute(base).scalar() or 0
    verified = session.execute(base.where(AppUser.email_verified.is_(True))).scalar() or 0
    twofa = session.execute(base.where(_twofa_exists())).scalar() or 0
    snap = base.join(PortfolioSnapshot, PortfolioSnapshot.firebase_uid == AppUser.firebase_uid)
    portfolio = session.execute(snap.where(PortfolioSnapshot.portfolio_count > 0)).scalar() or 0
    tx = session.execute(snap.where(PortfolioSnapshot.tx_count > 0)).scalar() or 0
    returned = session.execute(
        select(func.count()).select_from(
            select(UserDailyActivity.firebase_uid)
            .join(AppUser, AppUser.firebase_uid == UserDailyActivity.firebase_uid).where(AppUser.is_demo.is_(False))
            .group_by(UserDailyActivity.firebase_uid)
            .having(func.count(UserDailyActivity.activity_date) >= 2).subquery())).scalar() or 0
    paid = session.execute(base.where(_paying_exists())).scalar() or 0
    steps = [("Registrados", total), ("Correo verificado", verified), ("2FA activo", twofa),
             ("Primer portafolio", portfolio), ("Con movimientos", tx), ("Volvieron (2+ días)", returned),
             ("De pago", paid)]
    ttfp = [
        (_aware(s) - _aware(c)).total_seconds() / 3600.0
        for c, s in session.execute(
            select(AppUser.created_at, PortfolioSnapshot.created_at)
            .join(PortfolioSnapshot, PortfolioSnapshot.firebase_uid == AppUser.firebase_uid)
            .where(AppUser.is_demo.is_(False), PortfolioSnapshot.portfolio_count > 0)).all()
        if s and c and _aware(s) >= _aware(c)
    ]
    ttfp.sort()
    pick = lambda p: round(ttfp[min(len(ttfp) - 1, int(p * len(ttfp)))], 1) if ttfp else None  # noqa: E731
    return {
        "generatedAt": now.isoformat(),
        "steps": [{"label": l, "count": int(n), "pctOfTotal": _pct(n, total)} for l, n in steps],
        "timeToFirstPortfolioHours": {"median": round(statistics.median(ttfp), 1) if ttfp else None,
                                      "p25": pick(0.25), "p75": pick(0.75), "samples": len(ttfp)},
        "note": "Los pasos «Volvieron» y las cohortes cuentan desde que se instaló la telemetría diaria.",
    }


def cohorts(session: Session, weeks: int = 12) -> dict[str, Any]:
    """Retención por cohorte de alta (semanal) y D1/D7/D30 (actividad EN ese día exacto)."""
    now = utc_now()
    since = (now - timedelta(weeks=weeks)).replace(hour=0, minute=0, second=0, microsecond=0)
    since -= timedelta(days=since.weekday())          # lunes: la cohorte más vieja entra completa, no recortada a media semana
    first_day = session.execute(select(func.min(UserDailyActivity.activity_date))).scalar()
    if first_day is None:                             # sin telemetría no hay retención que medir (no es 0 %)
        return {"telemetryStartsOn": None, "d1Pct": None, "d7Pct": None, "d30Pct": None,
                "eligible": {"d1": 0, "d7": 0, "d30": 0}, "weekly": []}
    users = session.execute(select(AppUser.firebase_uid, AppUser.created_at).where(
        AppUser.is_demo.is_(False), AppUser.created_at >= since)).all()
    act: dict[str, set[str]] = {}
    for uid, day in session.execute(
        select(UserDailyActivity.firebase_uid, UserDailyActivity.activity_date).where(
            UserDailyActivity.activity_date >= since.strftime("%Y-%m-%d")).limit(300_000)):
        act.setdefault(uid, set()).add(day)
    today = now.strftime("%Y-%m-%d")

    def day_of(dt: datetime, add: int = 0) -> str:
        return (_aware(dt) + timedelta(days=add)).strftime("%Y-%m-%d")

    weekly: dict[str, dict[str, Any]] = {}
    dn = {1: [0, 0], 7: [0, 0], 30: [0, 0]}     # n -> [retenidos, elegibles]
    for uid, created in users:
        c = _aware(created)
        monday = (c - timedelta(days=c.weekday())).strftime("%Y-%m-%d")
        w = weekly.setdefault(monday, {"cohort": monday, "size": 0, "retained": [0] * (weeks + 1), "eligible": [0] * (weeks + 1)})
        w["size"] += 1
        days = act.get(uid, set())
        for k in range(0, weeks + 1):
            start = day_of(c, 7 * k - c.weekday())
            end = day_of(c, 7 * k - c.weekday() + 6)
            if start > today or end < first_day:
                continue                                          # periodo futuro o anterior a la telemetría
            w["eligible"][k] += 1
            if any(start <= d <= end for d in days):
                w["retained"][k] += 1
        for n in dn:
            target = day_of(c, n)
            if target < today and target >= first_day:   # solo días UTC cerrados: hoy aún puede volver
                dn[n][1] += 1
                dn[n][0] += 1 if target in days else 0
    rows = []
    for key in sorted(weekly):
        w = weekly[key]
        rows.append({"cohort": key, "size": w["size"],
                     "retentionPct": [_pct(r, e) if e else None for r, e in zip(w["retained"], w["eligible"])]})
    return {
        "telemetryStartsOn": first_day,
        "d1Pct": _pct(*dn[1]), "d7Pct": _pct(*dn[7]), "d30Pct": _pct(*dn[30]),
        "eligible": {"d1": dn[1][1], "d7": dn[7][1], "d30": dn[30][1]},
        "weekly": rows,
    }


def features(session: Session, days: int = 30) -> dict[str, Any]:
    since = utc_now() - timedelta(days=days)
    rows = session.execute(
        select(AnalyticsEvent.event, func.count(AnalyticsEvent.id), func.count(func.distinct(AnalyticsEvent.firebase_uid)))
        .outerjoin(AppUser, AppUser.firebase_uid == AnalyticsEvent.firebase_uid)
        .where(AnalyticsEvent.created_at >= since, or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False)))
        .group_by(AnalyticsEvent.event).order_by(func.count(AnalyticsEvent.id).desc())).all()
    routes: dict[str, int] = {}
    for (props,) in session.execute(
        select(AnalyticsEvent.props)
        .outerjoin(AppUser, AppUser.firebase_uid == AnalyticsEvent.firebase_uid)
        .where(AnalyticsEvent.event == "route_view", AnalyticsEvent.created_at >= since,
               or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False))).limit(50_000)):
        r = (props or {}).get("route") if isinstance(props, dict) else None
        if isinstance(r, str):
            routes[r[:40]] = routes.get(r[:40], 0) + 1
    dau = session.execute(
        select(UserDailyActivity.activity_date, func.count())
        .join(AppUser, AppUser.firebase_uid == UserDailyActivity.firebase_uid)
        .where(UserDailyActivity.activity_date >= since.strftime("%Y-%m-%d"), AppUser.is_demo.is_(False))
        .group_by(UserDailyActivity.activity_date).order_by(UserDailyActivity.activity_date)).all()
    return {
        "days": days,
        "events": [{"event": e, "count": int(c), "users": int(u)} for e, c, u in rows],
        "routes": sorted(({"route": k, "views": v} for k, v in routes.items()), key=lambda r: -r["views"])[:20],
        "dauSeries": [{"day": d, "users": int(n)} for d, n in dau],
    }


# ═════════════════════════════════════════════════════════════════════════════
# Economía de la IA
# ═════════════════════════════════════════════════════════════════════════════

def ai_totals(session: Session, since: datetime) -> dict[str, Any]:
    row = session.execute(
        select(func.count(AiUsageEvent.id),
               func.coalesce(func.sum(AiUsageEvent.cost_usd), 0.0),
               func.coalesce(func.sum(AiUsageEvent.total_tokens), 0),
               func.coalesce(func.sum(case((AiUsageEvent.cache_hit.is_(True), 1), else_=0)), 0),
               func.coalesce(func.sum(case((AiUsageEvent.status == "error", 1), else_=0)), 0))
        .where(AiUsageEvent.created_at >= since)).one()
    calls, cost, tokens, hits, errors = int(row[0]), float(row[1]), int(row[2]), int(row[3]), int(row[4])
    return {"calls": calls, "costUsd": round(cost, 4), "tokens": tokens, "cacheHits": hits, "errors": errors,
            "cacheHitRatePct": _pct(hits, calls)}


def ai_margin(session: Session, now: datetime) -> dict[str, Any]:
    """Margen bruto por plan (30 d): Net MRR − comisiones de Stripe − costo de IA. Las comisiones son las de la
    tarifa publicada (estimación) aplicada al MRR mensual; el costo de IA es el real registrado."""
    since = now - timedelta(days=30)
    rev = admin_billing.mrr_summary(session)
    # el plan del evento viene como lo escribió cada versión ("investor", "pro", "Investor"…): se normaliza para que
    # cruce con las filas de MRR, que también vienen normalizadas
    cost_by_plan: dict[str, float] = {}
    for p, c in session.execute(
            select(AiUsageEvent.plan, func.coalesce(func.sum(AiUsageEvent.cost_usd), 0.0))
            .where(AiUsageEvent.created_at >= since).group_by(AiUsageEvent.plan)).all():
        k = normalize_plan(p) if p else "Explorer"
        cost_by_plan[k] = cost_by_plan.get(k, 0.0) + float(c)
    plans: dict[str, dict[str, Any]] = {}
    for plan in set(cost_by_plan) | set(rev["byPlan"]):
        b = rev["byPlan"].get(plan, {"paying": 0, "netMrrCents": 0, "fixedFeeCents": 0.0})
        net = b["netMrrCents"] / 100.0
        # la cuota fija va por mes según el ciclo de cada suscripción (anual = 1/12 de la cuota)
        fees = (net * admin_billing.STRIPE_FEE_PCT / 100.0 + b.get("fixedFeeCents", 0.0) / 100.0) if net > 0 else 0.0
        ai = cost_by_plan.get(plan, 0.0)
        margin = net - fees - ai
        plans[plan] = {"netMrrUsd": round(net, 2), "stripeFeesUsd": round(fees, 2), "aiCostUsd": round(ai, 4),
                       "marginUsd": round(margin, 2), "grossMarginPct": _pct(margin, net) if net > 0 else None,
                       "payingCustomers": b["paying"]}
    tot_net = sum(p["netMrrUsd"] for p in plans.values())
    tot_margin = sum(p["marginUsd"] for p in plans.values())
    return {"byPlan": plans, "overall": {"netMrrUsd": round(tot_net, 2), "marginUsd": round(tot_margin, 2),
                                         "grossMarginPct": _pct(tot_margin, tot_net) if tot_net > 0 else None}}


def negative_margin_users(session: Session, now: datetime, limit: int = 20) -> list[dict[str, Any]]:
    """Usuarios cuyo costo de IA de 30 días supera lo que aportan (MRR − comisión estimada)."""
    since = now - timedelta(days=30)
    cost = {u: float(c) for u, c in session.execute(
        select(AiUsageEvent.firebase_uid, func.sum(AiUsageEvent.cost_usd))
        .where(AiUsageEvent.created_at >= since, AiUsageEvent.firebase_uid.is_not(None))
        .group_by(AiUsageEvent.firebase_uid)).all()}
    if not cost:
        return []
    # Fila por fila (no SUM en SQL): un cupón vencido desde el último evento ya no debe restar del MRR que aporta la persona.
    mrr: dict[str, int] = {}
    fixed: dict[str, float] = {}
    for sub in session.execute(
        select(BillingSubscription).where(BillingSubscription.firebase_uid.in_(list(cost)),
                                          BillingSubscription.status.in_(admin_billing.LIVE_STATES))
    ).scalars():
        n = admin_billing.effective_net_mrr(sub, now)
        mrr[sub.firebase_uid] = mrr.get(sub.firebase_uid, 0) + n
        if n > 0:
            fixed[sub.firebase_uid] = fixed.get(sub.firebase_uid, 0.0) + admin_billing.monthly_fixed_fee_cents(sub.billing_cycle)
    plans = dict(session.execute(select(AppUser.firebase_uid, AppUser.plan).where(AppUser.firebase_uid.in_(list(cost)),
                                                                                 AppUser.is_demo.is_(False))).all())
    out = []
    for uid, c in cost.items():
        if uid not in plans:
            continue                                   # la demo o una cuenta ya purgada
        net = (mrr.get(uid) or 0) / 100.0
        fee = (net * admin_billing.STRIPE_FEE_PCT / 100.0 + fixed.get(uid, 0.0) / 100.0) if net > 0 else 0.0
        margin = net - fee - c
        if margin < 0:
            out.append({"uid": uid, "plan": normalize_plan(plans[uid]), "netMrrUsd": round(net, 2),
                        "aiCostUsd": round(c, 4), "marginUsd": round(margin, 4),
                        "kind": "paying" if net > 0 else "subsidized"})
    return sorted(out, key=lambda r: r["marginUsd"])[:limit]


def ai_economics(session: Session, days: int = 30) -> dict[str, Any]:
    now = utc_now()
    since = now - timedelta(days=days)
    totals = ai_totals(session, since)

    def group(col, label):
        rows = session.execute(
            select(col, func.count(AiUsageEvent.id), func.coalesce(func.sum(AiUsageEvent.cost_usd), 0.0),
                   func.coalesce(func.sum(AiUsageEvent.total_tokens), 0),
                   func.coalesce(func.sum(case((AiUsageEvent.cache_hit.is_(True), 1), else_=0)), 0))
            .where(AiUsageEvent.created_at >= since).group_by(col).order_by(func.sum(AiUsageEvent.cost_usd).desc())).all()
        return [{label: k or "—", "calls": int(c), "costUsd": round(float(cost), 4), "tokens": int(t), "cacheHits": int(h)}
                for k, c, cost, t, h in rows]

    daily = session.execute(
        select(func.date(AiUsageEvent.created_at), func.count(AiUsageEvent.id), func.coalesce(func.sum(AiUsageEvent.cost_usd), 0.0))
        .where(AiUsageEvent.created_at >= since).group_by(func.date(AiUsageEvent.created_at))
        .order_by(func.date(AiUsageEvent.created_at))).all()
    src = dict(session.execute(select(AiUsageEvent.cost_source, func.count(AiUsageEvent.id))
                               .where(AiUsageEvent.created_at >= since).group_by(AiUsageEvent.cost_source)).all())
    return {
        "days": days, "totals": totals, "saved": admin_billing.ai_hits_saved_usd(session, since),
        "byModel": group(AiUsageEvent.model_used, "model"), "byEndpoint": group(AiUsageEvent.endpoint, "endpoint"),
        "byPlan": group(AiUsageEvent.plan, "plan"),
        "daily": [{"day": str(d), "calls": int(c), "costUsd": round(float(cost), 4)} for d, c, cost in daily],
        "costSources": {k: int(v) for k, v in src.items()},
        "margin": ai_margin(session, now),
        "negativeMarginUsers": negative_margin_users(session, now),
        "cacheEntries": session.execute(select(func.count()).select_from(AiCache)).scalar() or 0,
    }


# ═════════════════════════════════════════════════════════════════════════════
# Crecimiento: allowlist, lista de espera y ROI de códigos
# ═════════════════════════════════════════════════════════════════════════════

def allowlist_rows(session: Session, now: datetime) -> list[dict[str, Any]]:
    rows = session.execute(select(BetaAllowlist).order_by(BetaAllowlist.created_at.desc())).scalars().all()
    emails = [r.email.lower() for r in rows]
    users = {}
    if emails:
        for u in session.execute(select(AppUser).where(func.lower(AppUser.email).in_(emails))).scalars():
            users[(u.email or "").lower()] = u
    out = []
    for r in rows:
        u = users.get(r.email.lower())
        seen = _aware(u.last_seen_at) if u else None
        out.append({
            "email": r.email, "note": r.note, "addedBy": r.added_by, "createdAt": _iso(r.created_at),
            "registered": u is not None, "active": bool(seen and seen >= now - timedelta(days=14)),
            "uid": u.firebase_uid if u else None, "plan": effective_plan(u, now) if u else None,
            "lastSeenAt": _iso(seen),
        })
    return out


def waitlist_rows(session: Session, now: datetime, limit: int = 200) -> list[dict[str, Any]]:
    """Cuentas que ya existen en la base y todavía NO están en la allowlist (ni son admin, ni pagan, ni tienen beta).
    Solo ve a quien ya tocó una ruta que crea su fila: el gate de beta cierra antes de crearla."""
    from persistence import _BETA_EXEMPT_EMAILS
    rows = session.execute(
        select(AppUser).where(
            AppUser.is_demo.is_(False), AppUser.role != "admin",
            ~exists().where(func.lower(BetaAllowlist.email) == func.lower(AppUser.email)),
            ~_paying_exists(),
        ).order_by(AppUser.created_at.desc()).limit(limit)).scalars().all()
    return [{"uid": u.firebase_uid, "email": u.email, "verified": bool(u.email_verified), "createdAt": _iso(u.created_at),
             "lastSeenAt": _iso(u.last_seen_at)} for u in rows
            if (u.email or "").lower() not in _BETA_EXEMPT_EMAILS and not (u.profile_data or {}).get("betaGrant")]


def beta_code_roi(session: Session, now: datetime) -> list[dict[str, Any]]:
    codes = session.execute(select(BetaCode).order_by(BetaCode.created_at.desc())).scalars().all()
    out = []
    for bc in codes:
        redeemers = [r[0] for r in session.execute(
            select(BetaCodeRedemption.firebase_uid).where(BetaCodeRedemption.code == bc.code)).all()]
        active = paying = 0
        mrr = 0
        if redeemers:
            users = session.execute(select(AppUser).where(AppUser.firebase_uid.in_(redeemers),
                                                          AppUser.is_demo.is_(False))).scalars().all()
            active = sum(1 for u in users if u.last_seen_at and _aware(u.last_seen_at) >= now - timedelta(days=14))
            rows = session.execute(
                select(BillingSubscription.firebase_uid, func.sum(BillingSubscription.net_mrr_cents))
                .where(BillingSubscription.firebase_uid.in_(redeemers),
                       BillingSubscription.status.in_(admin_billing.LIVE_STATES), BillingSubscription.net_mrr_cents > 0)
                .group_by(BillingSubscription.firebase_uid)).all()
            paying, mrr = len(rows), sum(int(v or 0) for _, v in rows)
        redeemed = len(redeemers)
        out.append({
            "code": bc.code, "plan": bc.plan, "durationDays": bc.duration_days, "maxRedemptions": bc.max_redemptions,
            "redemptions": bc.redemptions, "trackedRedemptions": redeemed, "active": bc.active, "note": bc.note,
            "createdAt": _iso(bc.created_at), "activeRedeemers14d": active, "convertedToPaid": paying,
            "conversionPct": _pct(paying, redeemed), "convertedMrrCents": mrr,
        })
    return out


def promo_roi(session: Session, promo_ids: list[str]) -> dict[str, dict[str, Any]]:
    """ROI de cada código de promoción de Stripe (por su id): suscripciones atribuidas, las que pagan hoy, el MRR
    que dejaron y el descuento que costaron."""
    out: dict[str, dict[str, Any]] = {pid: {"subscriptions": 0, "payingNow": 0, "netMrrCents": 0, "discountGivenCents": 0,
                                           "collectedCents": 0} for pid in promo_ids}
    if not promo_ids:
        return out
    for pid, status, net in session.execute(
        select(BillingSubscription.promo_code, BillingSubscription.status, BillingSubscription.net_mrr_cents)
        .where(BillingSubscription.promo_code.in_(promo_ids))).all():
        o = out[pid]
        o["subscriptions"] += 1
        if status in admin_billing.LIVE_STATES and net > 0:
            o["payingNow"] += 1
            o["netMrrCents"] += net
    for pid, disc, paid in session.execute(
        select(BillingInvoice.promo_code, func.coalesce(func.sum(BillingInvoice.discount_cents), 0),
               func.coalesce(func.sum(BillingInvoice.amount_paid_cents), 0))
        .where(BillingInvoice.promo_code.in_(promo_ids)).group_by(BillingInvoice.promo_code)).all():
        out[pid]["discountGivenCents"], out[pid]["collectedCents"] = int(disc), int(paid)
    return out


# ═════════════════════════════════════════════════════════════════════════════
# Soporte
# ═════════════════════════════════════════════════════════════════════════════

def _sla_hours(plan: str | None) -> int:
    return 24 if normalize_plan(plan) != "Explorer" else 72


def feedback_sla(session: Session, now: datetime) -> dict[str, int]:
    rows = session.execute(select(Feedback.plan, Feedback.created_at, Feedback.first_response_at).where(
        Feedback.status != "resolved")).all()
    breached = 0
    for plan, created, first in rows:
        if first is None and created and _aware(created) < now - timedelta(hours=_sla_hours(plan)):
            breached += 1
    return {"open": len(rows), "breached": breached}


def feedback_rows(session: Session, now: datetime, *, status: str | None, can_see_email: bool, limit: int = 300) -> dict[str, Any]:
    from secret_redaction import mask_email
    q = select(Feedback).order_by(Feedback.created_at.desc()).limit(limit)
    if status in ("new", "read", "resolved", "open"):
        q = q.where(Feedback.status != "resolved") if status == "open" else q.where(Feedback.status == status)
    rows = session.execute(q).scalars().all()
    out = []
    for f in rows:
        sla = _sla_hours(f.plan)
        due = _aware(f.created_at) + timedelta(hours=sla) if f.created_at else None
        out.append({
            "id": f.id, "uid": f.firebase_uid, "email": f.email if can_see_email else mask_email(f.email),
            "name": f.display_name if can_see_email else None, "plan": f.plan, "category": f.category,
            "message": f.message, "page": f.page, "appVersion": f.app_version, "status": f.status,
            "priority": f.priority or "normal", "assignedTo": f.assigned_to, "internalNotes": f.internal_notes,
            "createdAt": _iso(f.created_at), "firstResponseAt": _iso(f.first_response_at), "resolvedAt": _iso(f.resolved_at),
            "slaHours": sla, "slaDueAt": _iso(due),
            "slaBreached": bool(f.first_response_at is None and f.status != "resolved" and due and due < now),
        })
    return {"feedback": out, "sla": feedback_sla(session, now),
            "newCount": session.execute(select(func.count()).select_from(Feedback).where(Feedback.status == "new")).scalar() or 0}


# ═════════════════════════════════════════════════════════════════════════════
# Snapshot diario y salud del sistema
# ═════════════════════════════════════════════════════════════════════════════

def take_daily_snapshot(session: Session, day: str | None = None) -> DailyMetricSnapshot:
    """Calcula y guarda (o reemplaza) la fila del día con los KPIs de negocio."""
    now = utc_now()
    day = day or now.strftime("%Y-%m-%d")
    u = user_kpis(session, now)
    rev = admin_billing.mrr_summary(session)
    ai = ai_totals(session, now - timedelta(days=1))
    row = session.get(DailyMetricSnapshot, day) or DailyMetricSnapshot(day=day)
    row.mrr_cents, row.arr_cents, row.paying = rev["netMrrCents"], rev["arrCents"], rev["payingCustomers"]
    row.total_users, row.verified = u["total"], u["verified"]
    row.dau, row.wau, row.mau = u["dau"], u["wau"], u["mau"]
    row.ai_cost_usd, row.ai_calls, row.cache_hits = ai["costUsd"], ai["calls"], ai["cacheHits"]
    row.twofa_users = u["withTwofa"]
    row.breakdown_json = {"byPlan": u["byPlan"], "mrrByPlan": rev["byPlan"]}
    row.created_at = now
    session.add(row)
    session.commit()
    return row


def start_metrics_scheduler() -> bool:
    """Foto diaria de KPIs. Mismo patrón que los demás schedulers: hilo daemon, apagable con ADMIN_METRICS_SCHEDULER=0."""
    if not os.environ.get("DATABASE_URL") or os.environ.get("ADMIN_METRICS_SCHEDULER", "1").strip().lower() in ("0", "false", "no", "off"):
        return False
    from persistence import get_session

    def worker():
        threading.Event().wait(600)
        while True:
            gen = None
            try:
                gen = get_session()
                take_daily_snapshot(next(gen))
            except Exception as exc:  # noqa: BLE001
                logger.error("[admin] snapshot diario falló (%s).", exc_label(exc, with_message=True))
            finally:
                if gen is not None:
                    try:
                        gen.close()
                    except Exception:  # noqa: BLE001
                        pass
            threading.Event().wait(86400)

    threading.Thread(target=worker, name="admin-daily-metrics", daemon=True).start()
    return True


_STARTED_AT = utc_now()


def _rss_mb() -> float | None:
    try:
        with open("/proc/self/status", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        pass
    try:
        import resource
        return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1)
    except Exception:  # noqa: BLE001 — Windows no tiene `resource`
        return None


def system_health(session: Session) -> dict[str, Any]:
    now = utc_now()
    import persistence
    pool = None
    try:
        p = persistence.get_engine().pool
        pool = {"size": p.size(), "checkedOut": p.checkedout(), "overflow": p.overflow()}
    except Exception:  # noqa: BLE001 — SQLite (pruebas) usa otro tipo de pool
        pool = None
    backup = {"destination": "none", "lastBackupAt": None, "count": None}
    try:
        import backup_service
        directory = backup_service._backup_dir()
        if os.environ.get("BACKUP_ENCRYPTION_KEY") and directory:
            files = backup_service._local_backups(directory)
            backup = {"destination": "volume", "count": len(files),
                      "lastBackupAt": datetime.fromtimestamp(files[-1].stat().st_mtime, timezone.utc).isoformat() if files else None}
        elif os.environ.get("BACKUP_ENCRYPTION_KEY") and os.environ.get("FIREBASE_BACKUP_BUCKET"):
            backup = {"destination": "firebase", "lastBackupAt": None, "count": None}   # no se consulta aquí: sería HTTP
    except Exception as exc:  # noqa: BLE001
        backup["error"] = exc_label(exc)
    alive = {t.name for t in threading.enumerate()}
    schedulers = {n: (n in alive) for n in ("postgres-backup", "price-alerts", "weekly-digest", "analytics-retention",
                                            "quant-regime", "admin-daily-metrics")}
    d1 = now - timedelta(days=1)
    wh = dict(session.execute(select(BillingEvent.processing_status, func.count()).where(BillingEvent.created_at >= d1)
                              .group_by(BillingEvent.processing_status)).all())
    last_wh = session.execute(select(func.max(BillingEvent.created_at))).scalar()
    admins = session.execute(
        select(AppUser.firebase_uid, AppUser.role, _twofa_exists()).where(AppUser.role == "admin", AppUser.is_demo.is_(False))).all()
    total_users = session.execute(_real(select(func.count()).select_from(AppUser))).scalar() or 0
    twofa_users = session.execute(_real(select(func.count()).select_from(AppUser).where(_twofa_exists()))).scalar() or 0
    return {
        "generatedAt": now.isoformat(), "startedAt": _STARTED_AT.isoformat(),
        "uptimeHours": round((now - _STARTED_AT).total_seconds() / 3600.0, 1),
        "database": {"dialect": session.get_bind().dialect.name, "pool": pool},
        "memoryMb": _rss_mb(), "backup": backup, "schedulers": schedulers,
        "integrations": {
            "stripe": bool(getattr(__import__("stripe"), "api_key", None)),
            "webhookSecret": bool(os.environ.get("STRIPE_WEBHOOK_SECRET")),
            "smtp": bool(os.environ.get("SMTP_HOST")), "openrouter": bool(os.environ.get("OPENROUTER_API_KEY")),
            "sentry": bool(os.environ.get("SENTRY_DSN")), "betaClosed": persistence.BETA_CLOSED,
        },
        "webhooks": {"last24h": {k or "legacy": int(v) for k, v in wh.items()}, "lastEventAt": _iso(last_wh)},
        "twofa": {"adoptionPct": _pct(twofa_users, total_users), "users": int(twofa_users), "total": int(total_users),
                  "admins": [{"uid": a[0], "twofa": bool(a[2])} for a in admins],
                  "adminsWithoutTwofa": sum(1 for a in admins if not a[2])},
        "stripeEventsRequired": [
            "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
            "invoice.paid", "invoice.payment_failed", "charge.refunded", "charge.dispute.created",
            "checkout.session.completed", "customer.discount.deleted"],
    }
