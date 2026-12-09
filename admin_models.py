"""Modelos, migraciones idempotentes y utilidades del Panel de Administración / CRM de Portify.

Este módulo NO importa `api.py`. Toma `Base` de `persistence` y `persistence` lo importa al
final de su propio archivo, de modo que `Base.metadata.create_all` (y las pruebas con SQLite)
vean estas tablas. Solo se usa `import admin_models` y acceso por atributo en tiempo de
llamada: así el orden de importación da igual.

Privacidad: nada de lo que se guarda aquí contiene tickers, cantidades ni saldos de los
clientes. `portfolio_snapshots` solo gana CONTEOS y divisas (ver `portfolio_stats`).
"""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import (
    JSON, Boolean, DateTime, Float, Integer, String, Text, UniqueConstraint,
    event, inspect, select, text,
)
from sqlalchemy.dialects.postgresql import insert as _pg_insert
from sqlalchemy.dialects.sqlite import insert as _sqlite_insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from persistence import AppUser, Base, PortfolioSnapshot, normalize_plan, utc_now
from secret_redaction import exc_label

logger = logging.getLogger("blackportfolio.admin")

_DT = DateTime(timezone=True)

# ── Vocabularios cerrados ─────────────────────────────────────────────────────
CRM_STAGES = ("lead", "onboarding", "active_free", "trial_beta", "paying", "at_risk", "churned", "vip")
NOTE_KINDS = ("note", "call", "email", "billing", "escalation")
MRR_KINDS = ("new", "expansion", "contraction", "churn", "reactivation")
CODE_RE = re.compile(r"^[A-Z0-9_-]{3,40}$")


# ═════════════════════════════════════════════════════════════════════════════
# Tablas nuevas
# ═════════════════════════════════════════════════════════════════════════════

class BillingSubscription(Base):
    """Espejo de las suscripciones de Stripe (lo alimentan el webhook y `sync-stripe`)."""
    __tablename__ = "billing_subscriptions"

    stripe_subscription_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    stripe_customer_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    status: Mapped[str] = mapped_column(String(30), index=True, default="unknown")
    plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    billing_cycle: Mapped[str | None] = mapped_column(String(10), nullable=True)
    price_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    currency: Mapped[str] = mapped_column(String(8), default="usd")
    unit_amount_cents: Mapped[int] = mapped_column(Integer, default=0)
    quantity: Mapped[int] = mapped_column(Integer, default=1)
    # descuento vigente (cupón / código de promoción)
    discount_kind: Mapped[str | None] = mapped_column(String(10), nullable=True)      # percent | amount
    discount_percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    discount_amount_cents: Mapped[int | None] = mapped_column(Integer, nullable=True)
    discount_duration: Mapped[str | None] = mapped_column(String(12), nullable=True)  # once | repeating | forever
    discount_ends_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    coupon_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    promo_code: Mapped[str | None] = mapped_column(String(60), nullable=True)
    gross_mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    net_mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    trial_start: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    trial_end: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    current_period_start: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    current_period_end: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    cancel_at_period_end: Mapped[bool] = mapped_column(Boolean, default=False)
    canceled_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    cancellation_reason: Mapped[str | None] = mapped_column(String(80), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(_DT, default=utc_now)
    # reloj del último evento de Stripe aplicado a esta fila: un evento viejo no pisa a uno nuevo
    last_event_at: Mapped[int | None] = mapped_column(Integer, nullable=True)


class BillingInvoice(Base):
    """Libro de facturas, reembolsos y cobros fallidos (nunca se borra por estar «stale»)."""
    __tablename__ = "billing_invoices"

    stripe_invoice_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    stripe_customer_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    stripe_subscription_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    status: Mapped[str] = mapped_column(String(20), index=True, default="open")
    billing_reason: Mapped[str | None] = mapped_column(String(40), nullable=True)
    currency: Mapped[str] = mapped_column(String(8), default="usd")
    subtotal_cents: Mapped[int] = mapped_column(Integer, default=0)
    discount_cents: Mapped[int] = mapped_column(Integer, default=0)
    tax_cents: Mapped[int] = mapped_column(Integer, default=0)
    amount_due_cents: Mapped[int] = mapped_column(Integer, default=0)
    amount_paid_cents: Mapped[int] = mapped_column(Integer, default=0)
    amount_refunded_cents: Mapped[int] = mapped_column(Integer, default=0)
    stripe_fee_cents: Mapped[int | None] = mapped_column(Integer, nullable=True)
    coupon_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    promo_code: Mapped[str | None] = mapped_column(String(60), nullable=True)
    plan_snapshot: Mapped[str | None] = mapped_column(String(80), nullable=True)
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_payment_attempt: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    failure_code: Mapped[str | None] = mapped_column(String(80), nullable=True)
    failure_message: Mapped[str | None] = mapped_column(String(300), nullable=True)
    hosted_invoice_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    period_start: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    period_end: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    paid_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    created_at: Mapped[datetime] = mapped_column(_DT, index=True, default=utc_now)
    # último intento de cobro del que ya se avisó (aviso de dunning idempotente por intento)
    dunning_notified_attempt: Mapped[int] = mapped_column(Integer, default=0)
    # Para ligar cargos (reembolsos, disputas, comisiones) con su factura cuando la API ya no trae `invoice` en el cargo.
    stripe_charge_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    payment_intent_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)


class MrrMovement(Base):
    """Libro SOLO-AGREGAR del MRR neto (Waterfall). No se actualiza ni se borra."""
    __tablename__ = "mrr_movements"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    stripe_subscription_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    kind: Mapped[str] = mapped_column(String(20), index=True)
    previous_plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    new_plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    previous_mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    new_mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    delta_mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    stripe_event_id: Mapped[str | None] = mapped_column(String(255), unique=True, nullable=True)
    occurred_at: Mapped[datetime] = mapped_column(_DT, index=True, default=utc_now)


class AiUsageEvent(Base):
    """Una fila por llamada a OpenRouter (o por acierto de caché): gasto real en USD."""
    __tablename__ = "ai_usage_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    endpoint: Mapped[str | None] = mapped_column(String(60), nullable=True)
    model_requested: Mapped[str | None] = mapped_column(String(120), nullable=True)
    model_used: Mapped[str | None] = mapped_column(String(120), nullable=True)
    fallback_depth: Mapped[int] = mapped_column(Integer, default=0)
    cache_hit: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[str] = mapped_column(String(20), default="ok")                     # ok | error | cache
    prompt_tokens: Mapped[int] = mapped_column(Integer, default=0)
    completion_tokens: Mapped[int] = mapped_column(Integer, default=0)
    total_tokens: Mapped[int] = mapped_column(Integer, default=0)
    cost_usd: Mapped[float] = mapped_column(Float, default=0.0)
    cost_source: Mapped[str] = mapped_column(String(20), default="none")              # openrouter | local_rate | none
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    openrouter_gen_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    created_at: Mapped[datetime] = mapped_column(_DT, index=True, default=utc_now)


class CrmProfile(Base):
    """Estado de relación con el cliente. Lo escribe SOLO el equipo (nunca el cliente)."""
    __tablename__ = "crm_profiles"

    firebase_uid: Mapped[str] = mapped_column(String(128), primary_key=True)
    stage: Mapped[str | None] = mapped_column(String(20), index=True, nullable=True)
    owner_uid: Mapped[str | None] = mapped_column(String(128), nullable=True)
    tags: Mapped[list | None] = mapped_column(JSON, nullable=True)
    lead_source: Mapped[str | None] = mapped_column(String(60), nullable=True)
    health_score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    next_followup_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    comp_plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    comp_expires_at: Mapped[datetime | None] = mapped_column(_DT, nullable=True)
    comp_reason: Mapped[str | None] = mapped_column(String(200), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(_DT, default=utc_now)


class CrmNote(Base):
    __tablename__ = "crm_notes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    author_uid: Mapped[str | None] = mapped_column(String(128), nullable=True)
    author_label: Mapped[str | None] = mapped_column(String(80), nullable=True)   # rol, nunca el correo del admin
    kind: Mapped[str] = mapped_column(String(20), default="note")
    body: Mapped[str] = mapped_column(Text)
    pinned: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(_DT, index=True, default=utc_now)


class BetaCodeRedemption(Base):
    """Quién canjeó cada código de beta: base del ROI de conversión a pago."""
    __tablename__ = "beta_code_redemptions"
    __table_args__ = (UniqueConstraint("code", "firebase_uid", name="uq_beta_redemption_code_uid"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(String(40), index=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    redeemed_at: Mapped[datetime] = mapped_column(_DT, default=utc_now)


class AdminAuditLog(Base):
    """Bitácora INMUTABLE de acciones administrativas. Nunca se borra (ni al purgar a un usuario)."""
    __tablename__ = "admin_audit_log"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    actor_uid: Mapped[str] = mapped_column(String(128), index=True)
    actor_role: Mapped[str | None] = mapped_column(String(20), nullable=True)
    action: Mapped[str] = mapped_column(String(80), index=True)
    target_type: Mapped[str | None] = mapped_column(String(40), nullable=True)
    target_id: Mapped[str | None] = mapped_column(String(320), nullable=True)
    reason: Mapped[str | None] = mapped_column(String(300), nullable=True)
    before_state: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    after_state: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    step_up_2fa: Mapped[bool] = mapped_column(Boolean, default=False)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    request_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(_DT, index=True, default=utc_now)


@event.listens_for(AdminAuditLog, "before_update")
def _audit_is_append_only_update(mapper, connection, target):  # noqa: ARG001
    raise RuntimeError("admin_audit_log es inmutable: no se actualiza.")


@event.listens_for(AdminAuditLog, "before_delete")
def _audit_is_append_only_delete(mapper, connection, target):  # noqa: ARG001
    raise RuntimeError("admin_audit_log es inmutable: no se borra.")


class UserDailyActivity(Base):
    """Un renglón por (usuario, día UTC): DAU/WAU/MAU y cohortes sin recorrer analytics_events."""
    __tablename__ = "user_daily_activity"

    firebase_uid: Mapped[str] = mapped_column(String(128), primary_key=True)
    activity_date: Mapped[str] = mapped_column(String(10), primary_key=True)   # YYYY-MM-DD (UTC)
    events_count: Mapped[int] = mapped_column(Integer, default=1)
    plan: Mapped[str | None] = mapped_column(String(80), nullable=True)


class DailyMetricSnapshot(Base):
    """Foto diaria de los KPIs del negocio (la calcula un scheduler diario)."""
    __tablename__ = "daily_metric_snapshots"

    day: Mapped[str] = mapped_column(String(10), primary_key=True)
    mrr_cents: Mapped[int] = mapped_column(Integer, default=0)
    arr_cents: Mapped[int] = mapped_column(Integer, default=0)
    paying: Mapped[int] = mapped_column(Integer, default=0)
    total_users: Mapped[int] = mapped_column(Integer, default=0)
    verified: Mapped[int] = mapped_column(Integer, default=0)
    dau: Mapped[int] = mapped_column(Integer, default=0)
    wau: Mapped[int] = mapped_column(Integer, default=0)
    mau: Mapped[int] = mapped_column(Integer, default=0)
    ai_cost_usd: Mapped[float] = mapped_column(Float, default=0.0)
    ai_calls: Mapped[int] = mapped_column(Integer, default=0)
    cache_hits: Mapped[int] = mapped_column(Integer, default=0)
    twofa_users: Mapped[int] = mapped_column(Integer, default=0)
    breakdown_json: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(_DT, default=utc_now)


# Tablas con datos PERSONALES de una cuenta: se borran al eliminarla o purgarla.
# `billing_*`, `mrr_movements` y `admin_audit_log` NO van aquí a propósito: son registro contable /
# de auditoría (igual que billing_events) y no guardan datos del portafolio.
USER_OWNED_MODELS = (CrmProfile, CrmNote, BetaCodeRedemption, UserDailyActivity, AiUsageEvent)

# Para backup_service.MODEL_TABLES (orden: sin llaves foráneas entre ellas).
BACKUP_TABLES = (
    ("billing_subscriptions", BillingSubscription),
    ("billing_invoices", BillingInvoice),
    ("mrr_movements", MrrMovement),
    ("ai_usage_events", AiUsageEvent),
    ("crm_profiles", CrmProfile),
    ("crm_notes", CrmNote),
    ("beta_code_redemptions", BetaCodeRedemption),
    ("admin_audit_log", AdminAuditLog),
    ("user_daily_activity", UserDailyActivity),
    ("daily_metric_snapshots", DailyMetricSnapshot),
)


# ═════════════════════════════════════════════════════════════════════════════
# Utilidades de datos
# ═════════════════════════════════════════════════════════════════════════════

_CCY_RE = re.compile(r"^[A-Z]{3}$")


def portfolio_stats(portfolios: Any) -> dict[str, Any]:
    """CONTEOS y divisas de un snapshot. Es TODO lo que el panel de administración puede saber del
    patrimonio de un cliente: nunca tickers, cantidades, precios, efectivo ni rendimientos."""
    pf_list = [p for p in (portfolios or []) if isinstance(p, dict)]
    positions = txs = 0
    currencies: set[str] = set()

    def add_ccy(value: Any) -> None:
        c = str(value or "").strip().upper()
        if _CCY_RE.match(c):
            currencies.add(c)

    for pf in pf_list:
        pos = pf.get("positions") or []
        tx = pf.get("transactions") or []
        positions += len(pos) if isinstance(pos, list) else 0
        txs += len(tx) if isinstance(tx, list) else 0
        add_ccy(pf.get("currency"))
        for row in (pos if isinstance(pos, list) else []):
            if isinstance(row, dict):
                add_ccy(row.get("currency"))
        for row in (tx if isinstance(tx, list) else []):
            if isinstance(row, dict):
                add_ccy(row.get("currency"))
    return {
        "portfolio_count": len(pf_list),
        "position_count": positions,
        "tx_count": txs,
        "currencies_json": sorted(currencies),
    }


def apply_snapshot_stats(snapshot: PortfolioSnapshot, portfolios: Any) -> None:
    for key, value in portfolio_stats(portfolios).items():
        setattr(snapshot, key, value)


def _upsert_insert(session: Session):
    dialect = session.get_bind().dialect.name
    if dialect == "postgresql":
        return _pg_insert
    if dialect == "sqlite":
        return _sqlite_insert
    return None


def touch_activity(session: Session, uid: str | None, plan: str | None = None, n: int = 1) -> None:
    """Suma actividad del día para un usuario REAL (la cuenta demo se filtra antes). Idempotente por día.
    La telemetría nunca debe tumbar la petición: ante cualquier fallo se registra y se sigue."""
    if not uid:
        return
    insert = _upsert_insert(session)
    if insert is None:
        return
    day = utc_now().strftime("%Y-%m-%d")
    try:
        stmt = insert(UserDailyActivity).values(
            firebase_uid=uid, activity_date=day, events_count=max(1, n), plan=(plan or None),
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["firebase_uid", "activity_date"],
            set_={"events_count": UserDailyActivity.events_count + max(1, n),
                  "plan": plan or UserDailyActivity.plan},
        )
        session.execute(stmt)
        session.commit()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] no se registró la actividad diaria (%s).", exc_label(exc, with_message=True))
        try:
            session.rollback()
        except Exception:  # noqa: BLE001
            pass


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value))
    except (ValueError, TypeError):
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


_PAID_LIVE = {"active", "trialing", "past_due"}


def effective_plan(user: AppUser, now: datetime | None = None) -> str:
    """Plan que el usuario DISFRUTA ahora: `normalize_plan` + caducidad de la beta/cortesía evaluada al leer
    (sin escribir: un GET del panel no muta cuentas). Así la suma por plan cuadra con el total."""
    now = now or utc_now()
    plan = normalize_plan(user.plan)
    if plan == "Explorer":
        return plan
    profile = user.profile_data or {}
    if profile.get("billingStatus") in _PAID_LIVE:
        return plan
    for key in ("compGrant", "betaGrant"):
        grant = profile.get(key)
        if not isinstance(grant, dict) or grant.get("superseded"):
            continue
        exp = _parse_iso(grant.get("expiresAt"))
        if grant.get("expired") or (exp is not None and exp < now):
            return "Explorer"
    return plan


# ═════════════════════════════════════════════════════════════════════════════
# Migraciones idempotentes (PostgreSQL en Railway + SQLite en pytest)
# ═════════════════════════════════════════════════════════════════════════════

_TS = "TIMESTAMP WITH TIME ZONE"

_ADD_COLUMNS: dict[str, list[tuple[str, str]]] = {
    "app_users": [
        ("is_demo", "BOOLEAN NOT NULL DEFAULT FALSE"),
        ("auth_provider", "VARCHAR(40)"),
        ("stripe_customer_id", "VARCHAR(64)"),
    ],
    "portfolio_snapshots": [
        ("portfolio_count", "INTEGER"), ("position_count", "INTEGER"),
        ("tx_count", "INTEGER"), ("currencies_json", "JSON"),
    ],
    "billing_events": [
        ("stripe_created_at", _TS), ("customer_id", "VARCHAR(64)"), ("subscription_id", "VARCHAR(64)"),
        ("invoice_id", "VARCHAR(64)"), ("processing_status", "VARCHAR(20)"),
        ("error_detail", "TEXT"), ("payload_summary", "JSON"),
    ],
    "feedback": [
        ("priority", "VARCHAR(10)"), ("assigned_to", "VARCHAR(128)"), ("internal_notes", "TEXT"),
        ("first_response_at", _TS), ("resolved_at", _TS), ("resolved_by", "VARCHAR(128)"),
    ],
    "ai_cache": [("hit_count", "INTEGER NOT NULL DEFAULT 0"), ("last_hit_at", _TS)],
}

# (nombre, tabla, columnas)
_INDEXES: list[tuple[str, str, str]] = [
    ("ix_app_users_plan", "app_users", "plan"),
    ("ix_app_users_created_at_desc", "app_users", "created_at DESC"),
    ("ix_app_users_last_seen_at_desc", "app_users", "last_seen_at DESC"),
    ("ix_app_users_email_lower", "app_users", "LOWER(email)"),
    ("ix_app_users_stripe_customer_id", "app_users", "stripe_customer_id"),
    ("ix_security_activity_uid_created", "security_activity", "firebase_uid, created_at DESC"),
    ("ix_feedback_status_created", "feedback", "status, created_at DESC"),
    ("ix_billing_events_created_desc", "billing_events", "created_at DESC"),
    ("ix_ai_usage_day", "ai_usage", "day"),
    ("ix_analytics_events_created_event", "analytics_events", "created_at DESC, event"),
    ("ix_analytics_events_uid_created", "analytics_events", "firebase_uid, created_at DESC"),
    ("ix_billing_invoices_status_created", "billing_invoices", "status, created_at DESC"),
    ("ix_ai_usage_events_uid_created", "ai_usage_events", "firebase_uid, created_at DESC"),
    ("ix_crm_notes_uid_created", "crm_notes", "firebase_uid, created_at DESC"),
    ("ix_admin_audit_log_created_desc", "admin_audit_log", "created_at DESC"),
    ("ix_user_daily_activity_date", "user_daily_activity", "activity_date"),
]


def _ensure_columns(engine) -> None:
    pg = engine.dialect.name == "postgresql"
    insp = inspect(engine)
    for table, cols in _ADD_COLUMNS.items():
        if not insp.has_table(table):
            continue
        existing = {c["name"] for c in insp.get_columns(table)}
        for name, ddl in cols:
            if name in existing:
                continue
            stmt = f"ALTER TABLE {table} ADD COLUMN {'IF NOT EXISTS ' if pg else ''}{name} {ddl}"
            try:
                with engine.begin() as conn:
                    conn.execute(text(stmt))
            except Exception as exc:  # noqa: BLE001
                logger.warning("[admin] migración %s.%s falló (%s).", table, name, exc_label(exc, with_message=True))


def _ensure_indexes(engine) -> None:
    insp = inspect(engine)
    for name, table, cols in _INDEXES:
        if not insp.has_table(table):
            continue
        try:
            with engine.begin() as conn:
                conn.execute(text(f"CREATE INDEX IF NOT EXISTS {name} ON {table} ({cols})"))
        except Exception as exc:  # noqa: BLE001
            logger.warning("[admin] índice %s falló (%s).", name, exc_label(exc, with_message=True))


def _demo_emails() -> set[str]:
    try:
        from persistence import DEMO_READONLY_EMAILS
        return set(DEMO_READONLY_EMAILS)
    except Exception:  # noqa: BLE001
        return {"demo@blackportfolio.ai"}


def _backfill(engine) -> None:
    """Relleno inicial, idempotente: solo toca filas que todavía no tienen el dato."""
    sqlite = engine.dialect.name == "sqlite"
    try:
        with engine.begin() as conn:
            emails = sorted(_demo_emails())
            if emails:
                marks = ", ".join(f":e{i}" for i in range(len(emails)))
                conn.execute(
                    text(f"UPDATE app_users SET is_demo = TRUE WHERE is_demo IS NOT TRUE AND LOWER(email) IN ({marks})"
                         if not sqlite else
                         f"UPDATE app_users SET is_demo = 1 WHERE COALESCE(is_demo, 0) = 0 AND LOWER(email) IN ({marks})"),
                    {f"e{i}": e for i, e in enumerate(emails)},
                )
            json_get = "json_extract(profile_data, '$.stripeCustomerId')" if sqlite else "profile_data ->> 'stripeCustomerId'"
            conn.execute(text(
                f"UPDATE app_users SET stripe_customer_id = {json_get} "
                f"WHERE stripe_customer_id IS NULL AND {json_get} IS NOT NULL AND {json_get} <> ''"   # un "" del perfil no es un cliente
            ))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] relleno de app_users falló (%s).", exc_label(exc, with_message=True))

    # Metadatos de portafolios: una lectura por lote (cada JSON puede pesar MB) y solo donde faltan.
    try:
        with Session(engine) as s:
            pending = list(s.execute(
                select(PortfolioSnapshot.firebase_uid).where(PortfolioSnapshot.portfolio_count.is_(None))
            ).scalars())
            for i in range(0, len(pending), 25):
                for snap in s.execute(
                    select(PortfolioSnapshot).where(PortfolioSnapshot.firebase_uid.in_(pending[i:i + 25]))
                ).scalars():
                    apply_snapshot_stats(snap, snap.data)
                s.commit()
            if pending:
                logger.info("[admin] metadatos de %s portafolio(s) rellenados.", len(pending))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] relleno de portfolio_snapshots falló (%s).", exc_label(exc, with_message=True))


def run_migrations(engine) -> None:
    """Se llama desde `persistence.create_tables()` después de `create_all`. Todo idempotente."""
    Base.metadata.create_all(engine)   # las tablas nuevas (create_all solo crea las que faltan)
    _ensure_columns(engine)
    _ensure_indexes(engine)
    _backfill(engine)
