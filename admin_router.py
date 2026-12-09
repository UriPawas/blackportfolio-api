"""Rutas `/api/admin/*` del Panel de Administración & CRM de Portify.

Principios (ver también admin_auth / admin_billing / admin_metrics):
  · Todo requiere administrador CON 2FA (`require_admin`) y un permiso por rol (`require_perm`). Lo sensible
    además exige Step-Up (`X-Admin-StepUp`, TOTP fresco, 10 min).
  · Ninguna ruta devuelve tickers, cantidades, precios, efectivo ni rendimientos de un cliente (Zero-Knowledge).
  · Nada de PII en URLs: búsquedas y bajas viajan en el cuerpo JSON.
  · CERO conexión retenida: antes de hablar con Stripe, Firebase o SMTP se suelta la conexión del pool.
  · Toda mutación escribe `admin_audit_log` en la misma transacción que el cambio.
No importa `api.py`: lo que necesita de él llega por `admin_billing.configure(...)`.
"""
from __future__ import annotations

import csv
import io
import logging
import re
import secrets
import string
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator

import stripe
from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

import admin_auth
import admin_billing
import admin_metrics
import persistence
from admin_auth import (
    has_perm, log_admin_action, require_admin, require_perm, require_step_up, verify_step_up_token,
)
from admin_models import (
    CODE_RE, CRM_STAGES, NOTE_KINDS, AdminAuditLog, AiUsageEvent, BillingInvoice, BillingSubscription, CrmNote,
    CrmProfile, effective_plan,
)
from persistence import (
    AnalyticsEvent, AppUser, BetaAllowlist, BetaCode, BillingEvent, Feedback, SecurityActivity, TotpCredential,
    UserNotification, _release_connection, get_session, limiter, normalize_plan, utc_now,
)
from secret_redaction import exc_label, mask_email, redact_secrets

logger = logging.getLogger("blackportfolio.admin.router")

admin_router = APIRouter(prefix="/api/admin", tags=["admin"], dependencies=[Depends(require_admin)])

READ, CRM, SENSITIVE, DANGER, HEAVY = "60/minute", "30/minute", "10/minute", "5/minute", "2/minute"

_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,}$")
_PLANS = ("Explorer", "Investor", "Advisor Pro", "Wealth Desk")


# ── utilidades ────────────────────────────────────────────────────────────────
def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).isoformat()


def _can_pii(token: dict) -> bool:
    return has_perm(token.get("adminRole"), "clients.read_pii")


def _email(token: dict, value: str | None) -> str | None:
    return admin_auth.display_email(token, value)


def _http_err(exc: Exception, status: int = 400) -> HTTPException:
    hook = admin_billing.HOOKS.get("stripe_public_error")
    if hook:
        return hook(exc, status)
    logger.warning("Stripe: %s", exc_label(exc))
    return HTTPException(status_code=status, detail="No se pudo completar la operación con el proveedor de pagos.")


def _need_stripe() -> None:
    if not stripe.api_key:
        raise HTTPException(status_code=503, detail="Stripe no esta configurado.")


def _user_or_404(session: Session, uid: str) -> AppUser:
    user = session.get(AppUser, uid)
    if user is None:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")
    return user


def _real_user_or_404(session: Session, uid: str) -> AppUser:
    user = _user_or_404(session, uid)
    if user.is_demo:
        raise HTTPException(status_code=400, detail="La cuenta demo no se modifica desde el panel.")
    return user


def _send_mail(to: str | None, subject: str, text: str) -> bool:
    """Correo transaccional DESPUÉS de soltar la conexión. Texto plano, nunca bloquea ni rompe la respuesta."""
    send = admin_billing.HOOKS.get("send_email")
    if not send or not to:
        return False
    try:
        return bool(send(to, subject, text, None))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] correo no enviado (%s).", exc_label(exc))
        return False


_TTL_LOCK = threading.Lock()
_PROMO_CACHE: dict[str, Any] = {"at": 0.0, "value": None}
_PROMO_TTL = 60.0


# ═════════════════════════════════════════════════════════════════════════════
# Sesión de administrador
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/me")
@limiter.limit(READ)
def admin_me(request: Request, token: dict = Depends(require_admin)):
    """El front lo consulta ANTES de pintar el panel: si falla o no es admin con 2FA, el panel no se muestra."""
    role = token.get("adminRole")
    perms = sorted(p for p in {
        "overview.read", "clients.read", "clients.read_pii", "clients.crm_write", "clients.notify", "clients.revoke_sessions",
        "clients.plan", "clients.reset_2fa", "clients.delete", "billing.read", "billing.write", "product.read", "ai.read",
        "growth.read", "beta.write", "promo.write", "support.read", "support.write", "system.read", "audit.read",
        "exports.read"} if has_perm(role, p))
    return {
        "uid": token["uid"], "role": role, "permissions": perms, "twofa": True,
        "stepUpTtlSeconds": admin_auth.STEPUP_TTL_SECONDS, "serverTime": utc_now().isoformat(),
        "piiVisible": _can_pii(token), "betaClosed": persistence.BETA_CLOSED,
    }


class StepUpBody(BaseModel):
    code: str = Field(default="", max_length=12)


@admin_router.post("/step-up")
@limiter.limit(DANGER)
def admin_step_up(request: Request, body: StepUpBody, token: dict = Depends(require_admin),
                  session: Session = Depends(get_session)):
    """TOTP fresco de 6 dígitos → token `X-Admin-StepUp` de 10 minutos. Propósito propio (`admin_stepup`): un código
    ya gastado en el inicio de sesión no vale y este tampoco vale para iniciar sesión."""
    uid = token["uid"]
    persistence._totp_guard(uid)
    cred = session.get(TotpCredential, uid)
    if not (cred and cred.enabled and cred.secret):
        if admin_auth._admin_2fa_optional():
            tok, exp = admin_auth.issue_step_up_token(uid)
            return {"stepUp": tok, "expiresAt": exp, "verified": False}
        raise HTTPException(status_code=403, detail="admin_2fa_setup_required")
    secret = persistence._totp_decrypt(cred.secret)
    _release_connection(session)
    if not persistence._verify_totp(secret, body.code, uid, "admin_stepup"):
        persistence._totp_fail(uid)
        log_admin_action(session, token, "admin.step_up_failed", request=request, target_type="admin", target_id=uid,
                         commit=True)
        raise HTTPException(status_code=400, detail="Código incorrecto. Usa uno nuevo del autenticador.")
    persistence._totp_ok(uid)
    tok, exp = admin_auth.issue_step_up_token(uid)
    log_admin_action(session, {**token, "stepUp": True}, "admin.step_up", request=request, target_type="admin",
                     target_id=uid, commit=True)
    return {"stepUp": tok, "expiresAt": exp, "verified": True}


# ═════════════════════════════════════════════════════════════════════════════
# Resumen ejecutivo
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/overview")
@limiter.limit(READ)
def admin_overview(request: Request, range: str = "30d", token: dict = Depends(require_perm("overview.read")),
                   session: Session = Depends(get_session)):
    if range not in admin_metrics.RANGE_DAYS:
        raise HTTPException(status_code=400, detail="Rango no válido (30d, 90d o 12m).")
    return admin_metrics.overview(session, range)


# ═════════════════════════════════════════════════════════════════════════════
# Clientes y CRM 360°
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.post("/clients/query")
@limiter.limit(CRM)
def clients_query(request: Request, body: dict = Body(default={}), token: dict = Depends(require_perm("clients.read")),
                  session: Session = Depends(get_session)):
    return admin_metrics.clients_query(session, body if isinstance(body, dict) else {}, can_see_email=_can_pii(token))


@admin_router.get("/clients/{uid}")
@limiter.limit(READ)
def client_detail(request: Request, uid: str, token: dict = Depends(require_perm("clients.read")),
                  session: Session = Depends(get_session)):
    data = admin_metrics.client_detail(session, uid, can_see_email=_can_pii(token))
    if data is None:
        raise HTTPException(status_code=404, detail="Usuario no encontrado.")
    return data


class CrmPatch(BaseModel):
    stage: str | None = None
    ownerUid: str | None = Field(default=None, max_length=128)
    tags: list[str] | None = None
    leadSource: str | None = Field(default=None, max_length=60)
    healthScore: int | None = Field(default=None, ge=0, le=100)
    nextFollowupAt: str | None = None
    clearFollowup: bool = False


def _crm_state(c: CrmProfile | None) -> dict:
    return {} if c is None else {"stage": c.stage, "owner": c.owner_uid, "tags": c.tags, "leadSource": c.lead_source,
                                  "health": c.health_score, "followup": _iso(c.next_followup_at)}


@admin_router.patch("/clients/{uid}/crm")
@limiter.limit(CRM)
def client_crm_patch(request: Request, uid: str, body: CrmPatch, token: dict = Depends(require_perm("clients.crm_write")),
                     session: Session = Depends(get_session)):
    _real_user_or_404(session, uid)
    crm = session.get(CrmProfile, uid)
    before = _crm_state(crm)
    if crm is None:
        crm = CrmProfile(firebase_uid=uid)
        session.add(crm)
    fields = body.model_fields_set
    if "stage" in fields:
        if body.stage is not None and body.stage not in CRM_STAGES:
            raise HTTPException(status_code=400, detail="Etapa no válida.")
        crm.stage = body.stage
    if "ownerUid" in fields:
        crm.owner_uid = body.ownerUid
    if "tags" in fields:
        crm.tags = [t.strip()[:30] for t in (body.tags or []) if t and t.strip()][:12]
    if "leadSource" in fields:
        crm.lead_source = body.leadSource
    if "healthScore" in fields:
        crm.health_score = body.healthScore
    if body.clearFollowup:
        crm.next_followup_at = None
    elif "nextFollowupAt" in fields and body.nextFollowupAt:
        try:
            when = datetime.fromisoformat(body.nextFollowupAt.replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(status_code=400, detail="Fecha de seguimiento no válida.")
        crm.next_followup_at = when if when.tzinfo else when.replace(tzinfo=timezone.utc)
    crm.updated_at = utc_now()
    log_admin_action(session, token, "crm.update", request=request, target_type="user", target_id=uid,
                     before=before, after=_crm_state(crm))
    session.commit()
    return {"ok": True, "crm": _crm_state(crm)}


class NoteBody(BaseModel):
    body: str = Field(min_length=1, max_length=4000)
    kind: str = "note"
    pinned: bool = False


@admin_router.post("/clients/{uid}/notes")
@limiter.limit(CRM)
def client_add_note(request: Request, uid: str, body: NoteBody, token: dict = Depends(require_perm("clients.crm_write")),
                    session: Session = Depends(get_session)):
    _real_user_or_404(session, uid)
    if body.kind not in NOTE_KINDS:
        raise HTTPException(status_code=400, detail="Tipo de nota no válido.")
    note = CrmNote(firebase_uid=uid, author_uid=token["uid"], author_label=token.get("adminRole"), kind=body.kind,
                   body=body.body.strip(), pinned=body.pinned, created_at=utc_now())
    session.add(note)
    log_admin_action(session, token, "crm.note_add", request=request, target_type="user", target_id=uid,
                     after={"kind": body.kind, "length": len(body.body)})
    session.commit()
    return {"ok": True, "id": note.id}


class PlanBody(BaseModel):
    plan: str = ""
    reason: str = Field(default="", max_length=200)
    expiresAt: str | None = None
    acknowledgeStripeConflict: bool = False


def _has_live_stripe_sub(session: Session, user: AppUser) -> bool:
    live = session.execute(select(func.count()).select_from(BillingSubscription).where(
        BillingSubscription.firebase_uid == user.firebase_uid,
        BillingSubscription.status.in_(admin_billing._ENTITLED_STATES))).scalar() or 0
    profile = user.profile_data or {}
    return bool(live) or (bool(profile.get("stripeSubscriptionId")) and profile.get("billingStatus") in admin_billing._ENTITLED_STATES)


def set_client_plan(session: Session, request: Request, token: dict, uid: str, body: PlanBody) -> dict:
    plan = normalize_plan(body.plan)
    if plan not in _PLANS or (body.plan or "").strip() not in _PLANS + tuple(persistence.PLAN_ALIASES):
        raise HTTPException(status_code=400, detail="Plan no válido.")
    user = _real_user_or_404(session, uid)
    expires = None
    if body.expiresAt:
        try:
            expires = datetime.fromisoformat(body.expiresAt.replace("Z", "+00:00"))
            expires = expires if expires.tzinfo else expires.replace(tzinfo=timezone.utc)
        except ValueError:
            raise HTTPException(status_code=400, detail="Fecha de vencimiento no válida.")
        if expires <= utc_now():
            raise HTTPException(status_code=400, detail="La fecha de vencimiento debe estar en el futuro.")
    live_sub = _has_live_stripe_sub(session, user)
    if live_sub and not body.acknowledgeStripeConflict:
        raise HTTPException(status_code=409, detail="stripe_subscription_active")
    profile = dict(user.profile_data or {})
    before = {"plan": normalize_plan(user.plan), "billingStatus": profile.get("billingStatus"),
              "comp": bool(profile.get("compGrant"))}
    user.plan = plan
    crm = session.get(CrmProfile, uid)
    if crm is None:
        crm = CrmProfile(firebase_uid=uid)
        session.add(crm)
    if not live_sub:
        beta = profile.get("betaGrant")
        if isinstance(beta, dict) and not beta.get("expired"):
            profile["betaGrant"] = {**beta, "superseded": True}   # la beta ya no puede degradar la cortesía en silencio
        if plan == "Explorer":
            profile.pop("compGrant", None)
            if profile.get("billingStatus") in ("comp", "comp_expired", "beta", "beta_expired"):
                profile.pop("billingStatus", None)
            crm.comp_plan = crm.comp_expires_at = crm.comp_reason = None
        else:
            profile["compGrant"] = {"plan": plan, "grantedAt": utc_now().isoformat(),
                                    "expiresAt": expires.isoformat() if expires else None, "expired": False}
            profile["billingStatus"] = "comp"
            crm.comp_plan, crm.comp_expires_at = plan, expires
            crm.comp_reason = (body.reason or "").strip()[:200] or None
            email = (user.email or "").strip().lower()
            if email and session.get(BetaAllowlist, email) is None:   # que la cortesía no choque con la beta cerrada
                session.add(BetaAllowlist(email=email, added_by="admin_comp", note="cortesía del equipo", created_at=utc_now()))
        crm.updated_at = utc_now()
        user.profile_data = profile
    session.add(SecurityActivity(
        # Formato fijo y SIN actor: `detail` llega a la exportación de datos del usuario afectado.
        firebase_uid=uid, event="plan_changed_by_admin", detail=f"plan={plan}; by=admin", created_at=utc_now()))
    log_admin_action(session, token, "client.plan_set", request=request, target_type="user", target_id=uid,
                     reason=body.reason, before=before,
                     after={"plan": plan, "comp": not live_sub and plan != "Explorer",
                            "expiresAt": expires.isoformat() if expires else None,
                            "overrodeStripe": bool(live_sub)})
    session.commit()
    return {"ok": True, "plan": plan, "comp": (not live_sub and plan != "Explorer"),
            "expiresAt": expires.isoformat() if expires else None}


@admin_router.put("/clients/{uid}/plan")
@limiter.limit(SENSITIVE)
def client_set_plan(request: Request, uid: str, body: PlanBody, token: dict = Depends(require_step_up("clients.plan")),
                    session: Session = Depends(get_session)):
    return set_client_plan(session, request, token, uid, body)


class NotifyBody(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    body: str = Field(default="", max_length=400)
    email: bool = False


@admin_router.post("/clients/{uid}/notify")
@limiter.limit(SENSITIVE)
def client_notify(request: Request, uid: str, body: NotifyBody, token: dict = Depends(require_perm("clients.notify")),
                  session: Session = Depends(get_session)):
    user = _real_user_or_404(session, uid)
    to = user.email
    session.add(UserNotification(firebase_uid=uid, title=body.title.strip(), body=body.body.strip() or None,
                                 kind="admin", read=False, created_at=utc_now()))
    log_admin_action(session, token, "client.notify", request=request, target_type="user", target_id=uid,
                     after={"email": bool(body.email), "titleLength": len(body.title)})
    session.commit()
    sent = False
    if body.email:
        _release_connection(session)
        sent = _send_mail(to, body.title.strip(), (body.body or body.title).strip())
    return {"ok": True, "emailSent": sent}


def _revoke_firebase(uid: str) -> None:
    persistence.initialize_firebase_admin()
    persistence.firebase_auth.revoke_refresh_tokens(uid)
    persistence._forget_cached_tokens(uid)


class ReasonBody(BaseModel):
    reason: str = Field(default="", max_length=200)


@admin_router.post("/clients/{uid}/revoke-sessions")
@limiter.limit(DANGER)
def client_revoke_sessions(request: Request, uid: str, body: ReasonBody = Body(default=ReasonBody()),
                           token: dict = Depends(require_step_up("clients.revoke_sessions")),
                           session: Session = Depends(get_session)):
    _real_user_or_404(session, uid)
    _release_connection(session)
    try:
        _revoke_firebase(uid)
    except Exception as exc:  # noqa: BLE001
        log_admin_action(session, token, "client.revoke_sessions_failed", request=request, target_type="user",
                         target_id=uid, reason=body.reason, after={"error": exc_label(exc)}, commit=True)
        raise HTTPException(status_code=502, detail="No se pudieron cerrar las sesiones en Firebase.")
    session.add(SecurityActivity(firebase_uid=uid, event="sessions_revoked_by_admin", detail="by=admin", created_at=utc_now()))
    log_admin_action(session, token, "client.revoke_sessions", request=request, target_type="user", target_id=uid,
                     reason=body.reason)
    session.commit()
    return {"ok": True}


class Reason5Body(BaseModel):
    reason: str = Field(min_length=5, max_length=200)


@admin_router.post("/clients/{uid}/reset-2fa")
@limiter.limit(DANGER)
def client_reset_2fa(request: Request, uid: str, body: Reason5Body,
                     token: dict = Depends(require_step_up("clients.reset_2fa")), session: Session = Depends(get_session)):
    """Quita el segundo factor de la cuenta (la persona perdió el autenticador y el correo de recuperación no le sirve).
    Debe volver a activarlo. Se cierran sus sesiones para que ningún token anterior siga valiendo."""
    user = _real_user_or_404(session, uid)
    if uid == token["uid"]:
        raise HTTPException(status_code=400, detail="No puedes reiniciar tu propio 2FA desde el panel.")
    cred = session.get(TotpCredential, uid)
    had = bool(cred and cred.enabled)
    if cred is not None:
        cred.secret = cred.pending_secret = None
        cred.enabled = False
        cred.updated_at = utc_now()
    session.add(SecurityActivity(firebase_uid=uid, event="2fa_reset_by_admin", detail="by=admin", created_at=utc_now()))
    log_admin_action(session, token, "client.reset_2fa", request=request, target_type="user", target_id=uid,
                     reason=body.reason, before={"twofa": had}, after={"twofa": False})
    session.commit()
    _release_connection(session)
    revoked = True
    try:
        _revoke_firebase(uid)
    except Exception as exc:  # noqa: BLE001
        revoked = False
        logger.warning("[admin] reset-2fa sin cerrar sesiones (%s).", exc_label(exc))
    return {"ok": True, "hadTwofa": had, "sessionsRevoked": revoked}


class DeleteBody(BaseModel):
    confirmEmail: str = Field(min_length=3, max_length=320)
    reason: str = Field(min_length=5, max_length=200)


class PurgeBody(DeleteBody):
    email: str = Field(min_length=3, max_length=320)


def _run_purge(session: Session, request: Request, token: dict, *, uid: str | None, email: str | None,
               target_email: str | None, confirm: str, reason: str) -> dict:
    """Borra por completo. Exige que el correo de confirmación sea el del objetivo; deja DOS filas en la bitácora
    (intento y resultado) que sobreviven a la purga: `admin_audit_log` no pertenece al usuario."""
    if (confirm or "").strip().lower() != (target_email or "").strip().lower() or not target_email:
        raise HTTPException(status_code=400, detail="El correo de confirmación no coincide con el del objetivo.")
    # La bitácora sobrevive a la purga: un correo en claro seguiría ahí DESPUÉS de borrar a la persona. Se guarda enmascarado.
    target_id = uid or mask_email(email)
    log_admin_action(session, token, "client.purge_requested", request=request, target_type="user", target_id=target_id,
                     reason=reason, commit=True)
    result = persistence.purge_user(session, uid=uid, email=(email or None))
    log_admin_action(session, token, "client.purged", request=request, target_type="user", target_id=target_id, reason=reason,
                     after={"uidsRemoved": len(result.get("uidsRemoved") or []), "firebaseDeleted": len(result.get("firebaseDeleted") or [])},
                     commit=True)
    return {"ok": True, "uidsRemoved": result.get("uidsRemoved"), "firebaseDeleted": result.get("firebaseDeleted")}


@admin_router.delete("/clients/{uid}")
@limiter.limit(DANGER)
def client_delete(request: Request, uid: str, body: DeleteBody, token: dict = Depends(require_step_up("clients.delete")),
                  session: Session = Depends(get_session)):
    if uid == token["uid"]:
        raise HTTPException(status_code=400, detail="No puedes eliminar tu propia cuenta de admin desde aquí.")
    user = _real_user_or_404(session, uid)       # la demo no se elimina
    return _run_purge(session, request, token, uid=uid, email=None, target_email=user.email, confirm=body.confirmEmail,
                      reason=body.reason)


@admin_router.post("/clients/purge-by-email")
@limiter.limit(DANGER)
def client_purge_by_email(request: Request, body: PurgeBody, token: dict = Depends(require_step_up("clients.delete")),
                          session: Session = Depends(get_session)):
    em = body.email.strip().lower()
    if not _EMAIL_RE.match(em):
        raise HTTPException(status_code=400, detail="Correo no válido.")
    if em in persistence.DEMO_READONLY_EMAILS:
        raise HTTPException(status_code=400, detail="La cuenta demo no se elimina.")
    if em == (token.get("email") or "").strip().lower():
        raise HTTPException(status_code=400, detail="No puedes purgar tu propia cuenta de admin.")
    return _run_purge(session, request, token, uid=None, email=em, target_email=em, confirm=body.confirmEmail, reason=body.reason)


# ═════════════════════════════════════════════════════════════════════════════
# Facturación y Stripe
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/billing/summary")
@limiter.limit(READ)
def billing_summary(request: Request, range: str = "30d", token: dict = Depends(require_perm("billing.read")),
                    session: Session = Depends(get_session)):
    days = admin_metrics.RANGE_DAYS.get(range)
    if not days:
        raise HTTPException(status_code=400, detail="Rango no válido (30d, 90d o 12m).")
    now = utc_now()
    since = now - timedelta(days=days)
    return {
        "range": range, "generatedAt": now.isoformat(),
        "mrr": admin_billing.mrr_summary(session), "cash": admin_billing.cash_summary(session, since),
        "waterfall": admin_billing.waterfall(session, since, now),
        "series": admin_billing.waterfall_series(session, since, "week" if days <= 90 else "month"),
        "ledger": {"subscriptions": session.execute(select(func.count()).select_from(BillingSubscription)).scalar() or 0,
                   "invoices": session.execute(select(func.count()).select_from(BillingInvoice)).scalar() or 0},
    }


def _page(page: int, size: int) -> tuple[int, int]:
    return max(1, page), min(100, max(1, size))


@admin_router.get("/billing/subscriptions")
@limiter.limit(READ)
def billing_subscriptions(request: Request, status: str | None = None, page: int = 1, pageSize: int = 25,
                          token: dict = Depends(require_perm("billing.read")), session: Session = Depends(get_session)):
    page, size = _page(page, pageSize)
    q = (select(BillingSubscription, AppUser.email)
         .outerjoin(AppUser, AppUser.firebase_uid == BillingSubscription.firebase_uid)
         .where(or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False))))
    if status:
        q = q.where(BillingSubscription.status == status)
    total = session.execute(select(func.count()).select_from(q.order_by(None).subquery())).scalar() or 0
    rows = session.execute(q.order_by(BillingSubscription.updated_at.desc()).limit(size).offset((page - 1) * size)).all()
    return {"total": total, "page": page, "pageSize": size, "subscriptions": [
        {**admin_metrics._sub_row(s), "uid": s.firebase_uid, "email": _email(token, e)} for s, e in rows]}


@admin_router.get("/billing/invoices")
@limiter.limit(READ)
def billing_invoices(request: Request, status: str | None = None, refunded: bool = False, page: int = 1, pageSize: int = 25,
                     token: dict = Depends(require_perm("billing.read")), session: Session = Depends(get_session)):
    page, size = _page(page, pageSize)
    q = (select(BillingInvoice, AppUser.email).outerjoin(AppUser, AppUser.firebase_uid == BillingInvoice.firebase_uid)
         .where(or_(AppUser.firebase_uid.is_(None), AppUser.is_demo.is_(False))))
    if status:
        q = q.where(BillingInvoice.status == status)
    if refunded:
        q = q.where(BillingInvoice.amount_refunded_cents > 0)
    total = session.execute(select(func.count()).select_from(q.order_by(None).subquery())).scalar() or 0
    rows = session.execute(q.order_by(BillingInvoice.created_at.desc()).limit(size).offset((page - 1) * size)).all()
    return {"total": total, "page": page, "pageSize": size, "invoices": [
        {**admin_metrics._inv_row(i), "uid": i.firebase_uid, "email": _email(token, e),
         "feeCents": i.stripe_fee_cents if i.stripe_fee_cents is not None else admin_billing.estimate_fee(i.amount_paid_cents),
         "feeEstimated": i.stripe_fee_cents is None and i.amount_paid_cents > 0} for i, e in rows]}


@admin_router.get("/billing/dunning")
@limiter.limit(READ)
def billing_dunning(request: Request, token: dict = Depends(require_perm("billing.read")), session: Session = Depends(get_session)):
    queue = admin_billing.dunning_queue(session)
    for item in queue:
        item["email"] = _email(token, item["email"])
        item["name"] = item["name"] if _can_pii(token) else None
    return {"queue": queue, "totalDueCents": sum(i["amountDueCents"] for i in queue)}


@admin_router.post("/billing/dunning/{invoice_id}/remind")
@limiter.limit(SENSITIVE)
def billing_dunning_remind(request: Request, invoice_id: str, token: dict = Depends(require_perm("billing.write")),
                           session: Session = Depends(get_session)):
    inv = session.get(BillingInvoice, invoice_id)
    if inv is None or inv.status != "open":
        raise HTTPException(status_code=404, detail="Factura abierta no encontrada.")
    user = session.get(AppUser, inv.firebase_uid) if inv.firebase_uid else None
    if user is None or user.is_demo:
        raise HTTPException(status_code=404, detail="La factura no tiene una cuenta a quien avisar.")
    to, url, amount, ccy = user.email, inv.hosted_invoice_url, inv.amount_due_cents, inv.currency.upper()
    session.add(UserNotification(firebase_uid=user.firebase_uid, title="Tu pago está pendiente",
                                 body="Actualiza tu método de pago en Ajustes → Plan y facturación para conservar tu plan.",
                                 kind="billing", read=False, created_at=utc_now()))
    log_admin_action(session, token, "billing.dunning_remind", request=request, target_type="invoice", target_id=invoice_id,
                     after={"uid": user.firebase_uid, "amountDueCents": amount})
    session.commit()
    _release_connection(session)
    text = (f"Hola,\n\nNo pudimos cobrar tu suscripción de Portify (${amount / 100:,.2f} {ccy}). "
            "Para conservar tu plan, actualiza tu método de pago en Ajustes → Plan y facturación"
            + (f" o paga esta factura aquí:\n{url}\n" if url else ".\n") + "\nSi ya lo hiciste, ignora este mensaje.\n\nEl equipo de Portify")
    return {"ok": True, "emailSent": _send_mail(to, "Tu pago de Portify está pendiente", text)}


@admin_router.get("/billing/webhooks")
@limiter.limit(READ)
def billing_webhooks(request: Request, status: str | None = None, token: dict = Depends(require_perm("billing.read")),
                     session: Session = Depends(get_session)):
    q = select(BillingEvent).order_by(BillingEvent.created_at.desc()).limit(100)
    if status:
        q = q.where(BillingEvent.processing_status == status)
    d7 = utc_now() - timedelta(days=7)
    counts = dict(session.execute(select(BillingEvent.processing_status, func.count()).where(BillingEvent.created_at >= d7)
                                  .group_by(BillingEvent.processing_status)).all())
    return {"counts7d": {(k or "legacy"): int(v) for k, v in counts.items()}, "events": [
        {"id": e.stripe_event_id, "type": e.event_type, "uid": e.firebase_uid, "status": e.processing_status or "legacy",
         "error": e.error_detail, "invoiceId": e.invoice_id, "subscriptionId": e.subscription_id,
         "stripeCreatedAt": _iso(e.stripe_created_at), "receivedAt": _iso(e.created_at), "summary": e.payload_summary}
        for e in session.execute(q).scalars()]}


class SyncBody(BaseModel):
    dryRun: bool = True
    sinceDays: int = Field(default=90, ge=1, le=730)
    fixPlans: bool = False


@admin_router.post("/billing/sync-stripe")
@limiter.limit(HEAVY)
def billing_sync_stripe(request: Request, body: SyncBody, token: dict = Depends(require_perm("billing.write")),
                        session: Session = Depends(get_session),
                        x_admin_stepup: str | None = Header(default=None, alias="X-Admin-StepUp")):
    """Backfill y conciliación. `dryRun` solo informa; escribir exige Step-Up."""
    _need_stripe()
    if not body.dryRun and not admin_auth._admin_2fa_optional():
        if not verify_step_up_token(x_admin_stepup, token["uid"]):
            raise HTTPException(status_code=403, detail="step_up_required")
        token = {**token, "stepUp": True}
    try:
        report = admin_billing.sync_stripe(session, since_days=body.sinceDays, dry_run=body.dryRun, fix_plans=body.fixPlans)
    except stripe.StripeError as exc:
        raise _http_err(exc)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    log_admin_action(session, token, "billing.sync_dry_run" if body.dryRun else "billing.sync_apply", request=request,
                     target_type="stripe", after={"sinceDays": body.sinceDays, "fixPlans": body.fixPlans,
                                                  **{k: report[k] for k in ("subscriptions", "invoices", "planDrift", "feesFilled")}},
                     commit=True)
    return report


# ═════════════════════════════════════════════════════════════════════════════
# Producto, retención e IA
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/product/funnel")
@limiter.limit(READ)
def product_funnel(request: Request, token: dict = Depends(require_perm("product.read")), session: Session = Depends(get_session)):
    return admin_metrics.funnel(session)


@admin_router.get("/product/cohorts")
@limiter.limit(READ)
def product_cohorts(request: Request, weeks: int = 12, token: dict = Depends(require_perm("product.read")),
                    session: Session = Depends(get_session)):
    return admin_metrics.cohorts(session, min(26, max(2, weeks)))


@admin_router.get("/product/features")
@limiter.limit(READ)
def product_features(request: Request, days: int = 30, token: dict = Depends(require_perm("product.read")),
                     session: Session = Depends(get_session)):
    return admin_metrics.features(session, min(365, max(1, days)))


@admin_router.get("/ai-economics")
@limiter.limit(READ)
def ai_economics(request: Request, days: int = 30, token: dict = Depends(require_perm("ai.read")),
                 session: Session = Depends(get_session)):
    out = admin_metrics.ai_economics(session, min(365, max(1, days)))
    if not _can_pii(token):
        out["negativeMarginUsers"] = [{k: v for k, v in r.items() if k != "uid"} for r in out["negativeMarginUsers"]]
    return out


# ═════════════════════════════════════════════════════════════════════════════
# Crecimiento: beta, códigos y cupones
# ═════════════════════════════════════════════════════════════════════════════

class AllowlistBody(BaseModel):
    email: str = ""
    emails: list[str] | None = None
    note: str = Field(default="", max_length=200)


class AllowlistRemoveBody(BaseModel):
    email: str = Field(min_length=3, max_length=320)


@admin_router.get("/beta-allowlist")
@limiter.limit(READ)
def allowlist_list(request: Request, token: dict = Depends(require_perm("growth.read")), session: Session = Depends(get_session)):
    rows = admin_metrics.allowlist_rows(session, utc_now())
    if not _can_pii(token):
        for r in rows:
            r["email"] = mask_email(r["email"])
    return {"betaClosed": persistence.BETA_CLOSED, "total": len(rows),
            "registered": sum(1 for r in rows if r["registered"]), "active": sum(1 for r in rows if r["active"]), "emails": rows}


@admin_router.post("/beta-allowlist")
@limiter.limit(SENSITIVE)
def allowlist_add(request: Request, body: AllowlistBody, token: dict = Depends(require_perm("beta.write")),
                  session: Session = Depends(get_session)):
    """Alta individual (`email`) o masiva (`emails`, hasta 200). Quien da de alta se guarda como `admin:<rol>`, nunca su correo."""
    raw = list(body.emails or []) + ([body.email] if body.email else [])
    emails = list(dict.fromkeys(e.strip().lower() for e in raw if e and e.strip()))[:200]
    if not emails:
        raise HTTPException(status_code=400, detail="Escribe al menos un correo.")
    added, skipped, invalid = [], [], []
    for em in emails:
        if not _EMAIL_RE.match(em) or len(em) > 320:
            invalid.append(em[:80])
        elif session.get(BetaAllowlist, em) is not None:
            skipped.append(em)
        else:
            session.add(BetaAllowlist(email=em, added_by=f"admin:{token.get('adminRole')}", note=(body.note or "").strip()[:200] or None,
                                      created_at=utc_now()))
            added.append(em)
    log_admin_action(session, token, "beta.allowlist_add", request=request, target_type="allowlist",
                     after={"added": len(added), "skipped": len(skipped), "invalid": len(invalid)})
    session.commit()
    return {"ok": True, "added": added, "skipped": skipped, "invalid": invalid}


def _allowlist_remove(session: Session, request: Request, token: dict, email: str) -> dict:
    em = (email or "").strip().lower()
    entry = session.get(BetaAllowlist, em)
    if entry is None:
        raise HTTPException(status_code=404, detail="Correo no encontrado en la allowlist.")
    session.delete(entry)
    log_admin_action(session, token, "beta.allowlist_remove", request=request, target_type="allowlist",
                     target_id=mask_email(em))
    session.commit()
    return {"ok": True}


@admin_router.post("/beta-allowlist/remove")
@limiter.limit(SENSITIVE)
def allowlist_remove(request: Request, body: AllowlistRemoveBody, token: dict = Depends(require_perm("beta.write")),
                     session: Session = Depends(get_session)):
    return _allowlist_remove(session, request, token, body.email)


@admin_router.delete("/beta-allowlist/{email}", deprecated=True)
@limiter.limit(SENSITIVE)
def allowlist_remove_legacy(request: Request, email: str, token: dict = Depends(require_perm("beta.write")),
                            session: Session = Depends(get_session)):
    """OBSOLETA: el correo viaja en la URL (queda en logs de acceso). Usa POST /beta-allowlist/remove."""
    return _allowlist_remove(session, request, token, email)


@admin_router.get("/beta-waitlist")
@limiter.limit(READ)
def beta_waitlist(request: Request, token: dict = Depends(require_perm("growth.read")), session: Session = Depends(get_session)):
    rows = admin_metrics.waitlist_rows(session, utc_now())
    if not _can_pii(token):
        for r in rows:
            r["email"] = mask_email(r["email"])
    return {"total": len(rows), "waitlist": rows}


def _gen_beta_code() -> str:
    alphabet = "".join(c for c in (string.ascii_uppercase + string.digits) if c not in "O0I1")
    return "BETA-" + "".join(secrets.choice(alphabet) for _ in range(8))


class BetaCodeBody(BaseModel):
    code: str = ""
    plan: str = "Advisor Pro"
    durationDays: int = Field(default=30, ge=1, le=365)
    maxRedemptions: int = Field(default=1, ge=1, le=10000)
    note: str = Field(default="", max_length=200)


@admin_router.get("/beta-codes")
@limiter.limit(READ)
def beta_codes_list(request: Request, token: dict = Depends(require_perm("growth.read")), session: Session = Depends(get_session)):
    return {"codes": admin_metrics.beta_code_roi(session, utc_now())}


@admin_router.post("/beta-codes")
@limiter.limit(SENSITIVE)
def beta_code_create(request: Request, body: BetaCodeBody, token: dict = Depends(require_perm("beta.write")),
                     session: Session = Depends(get_session)):
    code = (body.code or "").strip().upper() or _gen_beta_code()
    if not CODE_RE.match(code):
        raise HTTPException(status_code=400, detail="El código debe tener 3 a 40 caracteres: letras, números, guion o guion bajo.")
    if session.get(BetaCode, code) is not None:
        raise HTTPException(status_code=409, detail="Ese código ya existe.")
    bc = BetaCode(code=code, plan=normalize_plan(body.plan), duration_days=body.durationDays, max_redemptions=body.maxRedemptions,
                  redemptions=0, active=True, created_by=f"admin:{token.get('adminRole')}", note=(body.note or "").strip()[:200] or None,
                  created_at=utc_now())
    session.add(bc)
    log_admin_action(session, token, "beta.code_create", request=request, target_type="beta_code", target_id=code,
                     after={"plan": bc.plan, "days": bc.duration_days, "max": bc.max_redemptions})
    session.commit()
    return {"code": bc.code, "plan": bc.plan, "durationDays": bc.duration_days, "maxRedemptions": bc.max_redemptions}


@admin_router.post("/beta-codes/{code}/deactivate")
@limiter.limit(SENSITIVE)
def beta_code_deactivate(request: Request, code: str, token: dict = Depends(require_step_up("beta.write")),
                         session: Session = Depends(get_session)):
    code = (code or "").strip().upper()
    if not CODE_RE.match(code):
        raise HTTPException(status_code=400, detail="Código no válido.")
    bc = session.get(BetaCode, code)
    if bc is None:
        raise HTTPException(status_code=404, detail="Código no encontrado.")
    before = bc.active
    bc.active = False
    log_admin_action(session, token, "beta.code_deactivate", request=request, target_type="beta_code", target_id=code,
                     before={"active": before}, after={"active": False})
    session.commit()
    return {"ok": True, "code": code, "active": False}


# ── Cupones de Stripe ─────────────────────────────────────────────────────────
def _coupon_id(kind: str, value: int, months: int) -> str:
    dur = f"{months}m" if months > 0 else "forever"
    return f"bp_amt{value}_usd_{dur}" if kind == "amount" else f"bp_pct{value}_{dur}"


def _get_or_create_coupon(kind: str, value: int, months: int) -> str:
    coupon_id = _coupon_id(kind, value, months)
    try:
        stripe.Coupon.retrieve(coupon_id)
    except stripe.StripeError:
        params: dict[str, Any] = (dict(id=coupon_id, amount_off=value, currency="usd", name=f"Portify -${value / 100:.2f} USD")
                                  if kind == "amount" else dict(id=coupon_id, percent_off=value, name=f"Portify -{value}%"))
        params.update(duration="repeating", duration_in_months=months) if months > 0 else params.update(duration="forever")
        stripe.Coupon.create(**params)
    return coupon_id


def _gen_promo_code() -> str:
    alphabet = "".join(c for c in (string.ascii_uppercase + string.digits) if c not in "O0I1")
    return "PORTIFY-" + "".join(secrets.choice(alphabet) for _ in range(8))


def _promo_dict(pc: Any) -> dict:
    pc = admin_billing.to_plain(pc)
    cpn = (pc.get("promotion") or {}).get("coupon")
    cpn = {"id": cpn} if isinstance(cpn, str) else (cpn or {})
    return {"id": pc.get("id"), "code": pc.get("code"), "active": pc.get("active"), "timesRedeemed": pc.get("times_redeemed", 0),
            "maxRedemptions": pc.get("max_redemptions"), "createdAt": pc.get("created"), "couponId": cpn.get("id"),
            "duration": cpn.get("duration"), "durationInMonths": cpn.get("duration_in_months"),
            "percentOff": cpn.get("percent_off"), "amountOff": cpn.get("amount_off"), "currency": cpn.get("currency")}


class PromoBody(BaseModel):
    code: str = ""
    discountType: str = "percent"
    percentOff: int = Field(default=100, ge=1, le=100)
    amountOff: float = Field(default=0, ge=0, le=100000)
    durationMonths: int = Field(default=0, ge=0, le=36)
    maxRedemptions: int = Field(default=1, ge=1, le=100000)


def _list_promos() -> list[dict]:
    """TODOS los códigos de promoción de Stripe (no solo los creados aquí), con caché de 60 s."""
    now = time.monotonic()
    with _TTL_LOCK:
        if _PROMO_CACHE["value"] is not None and now - _PROMO_CACHE["at"] < _PROMO_TTL:
            return _PROMO_CACHE["value"]
    out = [_promo_dict(pc) for pc in stripe.PromotionCode.list(limit=100, expand=["data.promotion.coupon"]).auto_paging_iter()]
    with _TTL_LOCK:
        _PROMO_CACHE.update(at=now, value=out)
    return out


def _bust_promos() -> None:
    with _TTL_LOCK:
        _PROMO_CACHE.update(at=0.0, value=None)


@admin_router.get("/promo-codes")
@limiter.limit(READ)
def promo_list(request: Request, token: dict = Depends(require_perm("growth.read")), session: Session = Depends(get_session)):
    _need_stripe()
    _release_connection(session)
    try:
        codes = _list_promos()
    except stripe.StripeError as exc:
        raise _http_err(exc)
    roi = admin_metrics.promo_roi(session, [c["id"] for c in codes if c.get("id")])
    return {"codes": [{**c, "roi": roi.get(c["id"])} for c in codes], "cachedForSeconds": int(_PROMO_TTL)}


@admin_router.post("/promo-codes")
@limiter.limit(SENSITIVE)
def promo_create(request: Request, body: PromoBody, token: dict = Depends(require_perm("promo.write")),
                 session: Session = Depends(get_session)):
    _need_stripe()
    dtype = "amount" if body.discountType == "amount" else "percent"
    if dtype == "amount":
        value = int(round(float(body.amountOff) * 100))
        if value <= 0:
            raise HTTPException(status_code=400, detail="El monto de descuento debe ser mayor a 0.")
    else:
        value = int(body.percentOff)
    code = (body.code or "").strip().upper() or _gen_promo_code()
    if not CODE_RE.match(code):
        raise HTTPException(status_code=400, detail="El código debe tener 3 a 40 caracteres: letras, números, guion o guion bajo.")
    _release_connection(session)
    try:
        coupon_id = _get_or_create_coupon(dtype, value, body.durationMonths)
        promo = stripe.PromotionCode.create(
            promotion={"type": "coupon", "coupon": coupon_id}, code=code, max_redemptions=body.maxRedemptions,
            # El actor se identifica por uid: el correo del administrador no viaja a Stripe.
            metadata={"beta": "true", "by_uid": token["uid"]}, expand=["promotion.coupon"])
    except stripe.StripeError as exc:
        raise _http_err(exc)
    _bust_promos()
    log_admin_action(session, token, "promo.create", request=request, target_type="promo_code", target_id=code,
                     after={"type": dtype, "value": value, "months": body.durationMonths, "max": body.maxRedemptions}, commit=True)
    return _promo_dict(promo)


@admin_router.post("/promo-codes/{promo_id}/deactivate")
@limiter.limit(SENSITIVE)
def promo_deactivate(request: Request, promo_id: str, token: dict = Depends(require_step_up("promo.write")),
                     session: Session = Depends(get_session)):
    _need_stripe()
    if not re.match(r"^promo_[A-Za-z0-9]{6,60}$", promo_id or ""):
        raise HTTPException(status_code=400, detail="Identificador de código no válido.")
    _release_connection(session)
    try:
        promo = stripe.PromotionCode.modify(promo_id, active=False, expand=["promotion.coupon"])
    except stripe.StripeError as exc:
        raise _http_err(exc)
    _bust_promos()
    log_admin_action(session, token, "promo.deactivate", request=request, target_type="promo_code", target_id=promo_id, commit=True)
    return _promo_dict(promo)


# ═════════════════════════════════════════════════════════════════════════════
# Soporte y feedback
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/feedback")
@limiter.limit(READ)
def feedback_list(request: Request, status: str | None = None, token: dict = Depends(require_perm("support.read")),
                  session: Session = Depends(get_session)):
    return admin_metrics.feedback_rows(session, utc_now(), status=status, can_see_email=_can_pii(token))


class FeedbackPatch(BaseModel):
    status: str | None = None
    priority: str | None = None
    assignedTo: str | None = Field(default=None, max_length=128)
    internalNotes: str | None = Field(default=None, max_length=4000)


@admin_router.patch("/feedback/{feedback_id}")
@limiter.limit(CRM)
def feedback_patch(request: Request, feedback_id: int, body: FeedbackPatch, token: dict = Depends(require_perm("support.write")),
                   session: Session = Depends(get_session)):
    fb = session.get(Feedback, feedback_id)
    if fb is None:
        raise HTTPException(status_code=404, detail="Feedback no encontrado.")
    fields = body.model_fields_set
    before = {"status": fb.status, "priority": fb.priority, "assignedTo": fb.assigned_to}
    if "status" in fields:
        if body.status not in ("new", "read", "resolved"):
            raise HTTPException(status_code=400, detail="Estado no válido.")
        fb.status = body.status
        if body.status == "resolved":
            fb.resolved_at, fb.resolved_by = utc_now(), token["uid"]
        else:
            fb.resolved_at = fb.resolved_by = None
    if "priority" in fields:
        if body.priority not in ("low", "normal", "high", "urgent", None):
            raise HTTPException(status_code=400, detail="Prioridad no válida.")
        fb.priority = body.priority
    if "assignedTo" in fields:
        fb.assigned_to = body.assignedTo
    if "internalNotes" in fields:
        fb.internal_notes = body.internalNotes
    log_admin_action(session, token, "feedback.update", request=request, target_type="feedback", target_id=str(feedback_id),
                     before=before, after={"status": fb.status, "priority": fb.priority, "assignedTo": fb.assigned_to})
    session.commit()
    return {"ok": True, "id": fb.id, "status": fb.status, "priority": fb.priority}


class ReplyBody(BaseModel):
    message: str = Field(min_length=2, max_length=2000)
    channel: str = "both"       # email | inapp | both


@admin_router.post("/feedback/{feedback_id}/reply")
@limiter.limit(SENSITIVE)
def feedback_reply(request: Request, feedback_id: int, body: ReplyBody, token: dict = Depends(require_perm("support.write")),
                   session: Session = Depends(get_session)):
    if body.channel not in ("email", "inapp", "both"):
        raise HTTPException(status_code=400, detail="Canal no válido.")
    fb = session.get(Feedback, feedback_id)
    if fb is None:
        raise HTTPException(status_code=404, detail="Feedback no encontrado.")
    to = fb.email
    message = body.message.strip()
    if body.channel in ("inapp", "both"):
        session.add(UserNotification(firebase_uid=fb.firebase_uid, title="Respuesta de Portify a tu mensaje", body=message[:400],
                                     kind="support", read=False, created_at=utc_now()))
    if fb.first_response_at is None:
        fb.first_response_at = utc_now()
    if fb.status == "new":
        fb.status = "read"
    log_admin_action(session, token, "feedback.reply", request=request, target_type="feedback", target_id=str(feedback_id),
                     after={"channel": body.channel, "length": len(message)})
    session.commit()
    sent = False
    if body.channel in ("email", "both"):
        _release_connection(session)
        sent = _send_mail(to, "Respuesta de Portify a tu mensaje", f"{message}\n\n— El equipo de Portify")
    return {"ok": True, "emailSent": sent}


# ═════════════════════════════════════════════════════════════════════════════
# Sistema, bitácora y exportes
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/system/health")
@limiter.limit(READ)
def system_health(request: Request, token: dict = Depends(require_perm("system.read")), session: Session = Depends(get_session)):
    return admin_metrics.system_health(session)


@admin_router.get("/audit-log")
@limiter.limit(READ)
def audit_log(request: Request, action: str | None = None, actor: str | None = None, target: str | None = None,
              page: int = 1, pageSize: int = 50, token: dict = Depends(require_perm("audit.read")),
              session: Session = Depends(get_session)):
    page, size = _page(page, pageSize)
    q = select(AdminAuditLog)
    if action:
        q = q.where(AdminAuditLog.action.like(action[:60] + "%"))
    if actor:
        q = q.where(AdminAuditLog.actor_uid == actor[:128])
    if target:
        q = q.where(AdminAuditLog.target_id == target[:320])
    total = session.execute(select(func.count()).select_from(q.order_by(None).subquery())).scalar() or 0
    rows = session.execute(q.order_by(AdminAuditLog.created_at.desc(), AdminAuditLog.id.desc()).limit(size).offset((page - 1) * size)).scalars().all()
    return {"total": total, "page": page, "pageSize": size, "entries": [
        {"id": r.id, "actorUid": r.actor_uid, "actorRole": r.actor_role, "action": r.action, "targetType": r.target_type,
         "targetId": r.target_id, "reason": r.reason, "before": r.before_state, "after": r.after_state, "stepUp": r.step_up_2fa,
         "ip": r.ip_address, "requestId": r.request_id, "createdAt": _iso(r.created_at)} for r in rows]}


# ── Exportes CSV ──────────────────────────────────────────────────────────────
_CSV_DANGEROUS = ("=", "+", "-", "@", "\t", "\r")
_EXPORT_MAX_ROWS = 50_000


def _cell(v: Any) -> Any:
    if isinstance(v, datetime):
        return _iso(v)
    if isinstance(v, (dict, list)):
        return str(v)
    if isinstance(v, str) and v.startswith(_CSV_DANGEROUS):
        return "'" + v          # inyección de fórmulas al abrir el CSV en Excel/Sheets
    return v


def _export_rows(dataset: str) -> tuple[list[str], Iterator[list[Any]]]:
    """(columnas, filas). Cada lote usa su PROPIA sesión corta: el generador vive más que la petición."""
    persistence.get_engine()

    def batches(model, order_col, cols, where=None, outer=None):
        last = None
        sent = 0
        while sent < _EXPORT_MAX_ROWS:
            with persistence._session_factory() as s:
                q = outer(select(*cols)) if outer else select(*cols)
                if where is not None:
                    q = q.where(where)
                if last is not None:
                    q = q.where(order_col > last)
                rows = s.execute(q.order_by(order_col).limit(1000)).all()
            if not rows:
                return
            for r in rows:
                yield list(r)
            sent += len(rows)
            last = rows[-1][0]

    if dataset == "clients":
        cols = ["uid", "email", "plan", "role", "verified", "created_at", "last_seen_at", "auth_provider"]
        return cols, batches(AppUser, AppUser.firebase_uid,
                             [AppUser.firebase_uid, AppUser.email, AppUser.plan, AppUser.role, AppUser.email_verified,
                              AppUser.created_at, AppUser.last_seen_at, AppUser.auth_provider], where=AppUser.is_demo.is_(False))
    if dataset == "invoices":
        cols = ["invoice_id", "uid", "status", "reason", "currency", "subtotal_cents", "discount_cents", "amount_paid_cents",
                "amount_refunded_cents", "fee_cents", "plan", "created_at"]
        return cols, batches(BillingInvoice, BillingInvoice.stripe_invoice_id,
                             [BillingInvoice.stripe_invoice_id, BillingInvoice.firebase_uid, BillingInvoice.status,
                              BillingInvoice.billing_reason, BillingInvoice.currency, BillingInvoice.subtotal_cents,
                              BillingInvoice.discount_cents, BillingInvoice.amount_paid_cents,
                              BillingInvoice.amount_refunded_cents, BillingInvoice.stripe_fee_cents,
                              BillingInvoice.plan_snapshot, BillingInvoice.created_at])
    if dataset == "subscriptions":
        cols = ["subscription_id", "uid", "status", "plan", "cycle", "gross_mrr_cents", "net_mrr_cents", "coupon", "started_at"]
        return cols, batches(BillingSubscription, BillingSubscription.stripe_subscription_id,
                             [BillingSubscription.stripe_subscription_id, BillingSubscription.firebase_uid,
                              BillingSubscription.status, BillingSubscription.plan, BillingSubscription.billing_cycle,
                              BillingSubscription.gross_mrr_cents, BillingSubscription.net_mrr_cents,
                              BillingSubscription.coupon_id, BillingSubscription.started_at])
    if dataset == "ai-usage":
        cols = ["id", "uid", "plan", "endpoint", "model", "cache_hit", "tokens", "cost_usd", "cost_source", "created_at"]
        return cols, batches(AiUsageEvent, AiUsageEvent.id,
                             [AiUsageEvent.id, AiUsageEvent.firebase_uid, AiUsageEvent.plan, AiUsageEvent.endpoint,
                              AiUsageEvent.model_used, AiUsageEvent.cache_hit, AiUsageEvent.total_tokens,
                              AiUsageEvent.cost_usd, AiUsageEvent.cost_source, AiUsageEvent.created_at])
    if dataset == "audit-log":
        cols = ["id", "actor_uid", "role", "action", "target_type", "target_id", "reason", "step_up", "ip", "request_id", "created_at"]
        return cols, batches(AdminAuditLog, AdminAuditLog.id,
                             [AdminAuditLog.id, AdminAuditLog.actor_uid, AdminAuditLog.actor_role, AdminAuditLog.action,
                              AdminAuditLog.target_type, AdminAuditLog.target_id, AdminAuditLog.reason,
                              AdminAuditLog.step_up_2fa, AdminAuditLog.ip_address, AdminAuditLog.request_id,
                              AdminAuditLog.created_at])
    raise HTTPException(status_code=404, detail="Conjunto de datos no encontrado.")


EXPORT_DATASETS = ("clients", "invoices", "subscriptions", "ai-usage", "audit-log")


@admin_router.get("/exports/{dataset}.csv")
@limiter.limit(HEAVY)
def export_csv(request: Request, dataset: str, token: dict = Depends(require_step_up("exports.read")),
               session: Session = Depends(get_session)):
    if dataset not in EXPORT_DATASETS:
        raise HTTPException(status_code=404, detail="Conjunto de datos no encontrado.")
    if dataset == "audit-log" and not has_perm(token.get("adminRole"), "audit.read"):
        raise HTTPException(status_code=403, detail="admin_forbidden")
    cols, rows = _export_rows(dataset)
    # La bitácora se escribe ANTES de entregar el primer byte: un exporte sin rastro no existe.
    log_admin_action(session, token, "export.csv", request=request, target_type="dataset", target_id=dataset, commit=True)

    def stream() -> Iterator[str]:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(cols)
        yield buf.getvalue()
        for row in rows:
            buf.seek(0)
            buf.truncate()
            writer.writerow([_cell(c) for c in row])
            yield buf.getvalue()

    return StreamingResponse(stream(), media_type="text/csv; charset=utf-8", headers={
        "Content-Disposition": f'attachment; filename="portify-{dataset}-{utc_now().strftime("%Y%m%d")}.csv"',
        "Cache-Control": "no-store"})


# ═════════════════════════════════════════════════════════════════════════════
# Rutas heredadas (la UI anterior y las pruebas existentes las usan): se mantienen, ya con 2FA, rol y bitácora.
# ═════════════════════════════════════════════════════════════════════════════

@admin_router.get("/users", deprecated=True)
@limiter.limit(READ)
def legacy_users(request: Request, token: dict = Depends(require_admin), session: Session = Depends(get_session)):
    """OBSOLETA: usa POST /clients/query. Fechas del SERVIDOR (no las editables del perfil) y sin la cuenta demo."""
    now = utc_now()
    rows = session.execute(select(AppUser).where(AppUser.is_demo.is_(False)).order_by(AppUser.created_at.desc()).limit(2000)).scalars()
    return {"users": [{
        "uid": u.firebase_uid, "fullName": u.display_name if _can_pii(token) else None, "email": _email(token, u.email),
        "selectedPlan": effective_plan(u, now),
        "isDemo": bool(u.is_demo), "createdAt": _iso(u.created_at), "lastSeen": _iso(u.last_seen_at)} for u in rows]}


class LegacyPlanBody(BaseModel):
    plan: str = ""


@admin_router.put("/users/{uid}/plan", deprecated=True)
@limiter.limit(SENSITIVE)
def legacy_set_plan(request: Request, uid: str, body: LegacyPlanBody, token: dict = Depends(require_step_up("clients.plan")),
                    session: Session = Depends(get_session)):
    """OBSOLETA: usa PUT /clients/{uid}/plan (misma lógica: guarda de Stripe, cortesía con vencimiento y bitácora)."""
    return set_client_plan(session, request, token, uid, PlanBody(plan=body.plan))


@admin_router.get("/analytics")
@limiter.limit(READ)
def legacy_analytics(request: Request, token: dict = Depends(require_admin), session: Session = Depends(get_session)):
    """Analítica de producto agregada (conteos de eventos, sin montos). Se conserva para el panel anterior."""
    total = session.execute(select(func.count(AnalyticsEvent.id))).scalar() or 0
    active_users = session.execute(select(func.count(func.distinct(AnalyticsEvent.firebase_uid)))).scalar() or 0
    by_event = [{"event": e, "count": c, "users": u} for e, c, u in session.execute(
        select(AnalyticsEvent.event, func.count(AnalyticsEvent.id), func.count(func.distinct(AnalyticsEvent.firebase_uid)))
        .group_by(AnalyticsEvent.event).order_by(func.count(AnalyticsEvent.id).desc())).all()]
    since = utc_now() - timedelta(days=7)
    day_col = func.date(AnalyticsEvent.created_at)
    last7 = [{"day": str(d), "count": c} for d, c in session.execute(
        select(day_col, func.count(AnalyticsEvent.id)).where(AnalyticsEvent.created_at >= since).group_by(day_col).order_by(day_col)).all()
        if d is not None]
    recent = [{"event": e, "uid": u, "plan": p, "path": pa, "createdAt": _iso(ca)} for e, u, p, pa, ca in session.execute(
        select(AnalyticsEvent.event, AnalyticsEvent.firebase_uid, AnalyticsEvent.plan, AnalyticsEvent.path, AnalyticsEvent.created_at)
        .where(AnalyticsEvent.created_at >= since).order_by(AnalyticsEvent.created_at.desc()).limit(40)).all()]
    return {"total": total, "activeUsers": active_users, "byEvent": by_event, "last7Days": last7, "recent": recent}
