"""Autenticación y autorización del panel de administración de Portify.

  · `require_admin`  — administrador reconocido (claim `admin: true` o correo verificado de ADMIN_EMAILS) con 2FA
    ACTIVO. Falla cerrado: sin TOTP activo responde 403 `admin_2fa_setup_required`.
  · `require_perm`   — RBAC de 4 roles (superadmin · finance · support · analyst) con matriz explícita.
  · `require_step_up`— token HMAC de 10 minutos (`X-Admin-StepUp`) que solo se obtiene con un código TOTP FRESCO.
  · `log_admin_action` — bitácora inmutable (`admin_audit_log`): quién, qué, sobre quién, antes/después, IP y request.

`ADMIN_2FA_OPTIONAL=1` relaja el 2FA y el Step-Up SOLO fuera de producción (Railway), igual que
`TOTP_ALLOW_PLAINTEXT`: sirve a las pruebas y al desarrollo local sin tocar el dispositivo de nadie. En
producción la variable se ignora.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import time
import uuid
from typing import Any

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy.orm import Session

import persistence
from admin_models import AdminAuditLog
from persistence import (
    TotpCredential, _release_connection, get_session, is_admin_token, is_demo_account, require_2fa, utc_now,
)
from secret_redaction import mask_email

ROLES = ("superadmin", "finance", "support", "analyst")
STEPUP_TTL_SECONDS = 10 * 60

# ── Matriz de permisos ────────────────────────────────────────────────────────
# Cada permiso es un verbo sobre un recurso. `*` = todo. Solo lectura por omisión: lo que muta se concede a propósito.
_READ_ALL = {
    "overview.read", "clients.read", "billing.read", "product.read", "ai.read", "growth.read",
    "support.read", "system.read",
}
ROLE_PERMS: dict[str, set[str]] = {
    "superadmin": {"*"},
    # Dinero: facturación, Stripe, IA, cortesías (comp), cupones y exportes.
    "finance": {
        "overview.read", "clients.read", "clients.read_pii", "billing.read", "billing.write", "product.read",
        "ai.read", "growth.read", "clients.plan", "promo.write", "exports.read", "system.read",
    },
    # Atención al cliente: clientes, soporte, beta, notas y cierre de sesiones.
    "support": {
        "overview.read", "clients.read", "clients.read_pii", "clients.crm_write", "clients.notify",
        "clients.revoke_sessions", "support.read", "support.write", "growth.read", "beta.write",
        "product.read", "system.read",
    },
    # Solo lectura, correos enmascarados.
    "analyst": set(_READ_ALL),
}


def has_perm(role: str | None, perm: str) -> bool:
    perms = ROLE_PERMS.get(role or "")
    return bool(perms) and ("*" in perms or perm in perms)


def resolve_admin_role(token: dict[str, Any]) -> str | None:
    """Rol efectivo del token, o None si no es administrador.

    `adminRole` es un custom claim que, como `admin`, solo el servidor puede poner (scripts/grant_admin_claim.py).
    Sin `adminRole` (claim `admin: true` viejo o correo de ADMIN_EMAILS) el rol es superadmin: así no se les quita
    nada a quienes ya administran. Un `adminRole` desconocido NO escala: cae al de menos privilegios."""
    if not is_admin_token(token):
        return None
    claim = token.get("adminRole")
    if claim is None:
        return "superadmin"
    return claim if isinstance(claim, str) and claim in ROLES else "analyst"


def _admin_2fa_optional() -> bool:
    return (
        os.environ.get("ADMIN_2FA_OPTIONAL", "").strip().lower() in ("1", "true", "yes", "on")
        and not persistence._is_production()
    )


# ── Guardia principal ─────────────────────────────────────────────────────────
def require_admin(
    request: Request,
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Administrador con 2FA. NOMBRE FIJO (`require_admin`): la prueba de rutas públicas reconoce los guardias por
    nombre, y `api.require_admin` es este mismo objeto (las pruebas lo sobrescriben por identidad)."""
    role = resolve_admin_role(token)
    if role is None:
        raise HTTPException(status_code=403, detail="Acceso restringido a administradores.")
    if is_demo_account(token):
        raise HTTPException(status_code=403, detail="Acceso restringido a administradores.")
    if not _admin_2fa_optional():
        cred = session.get(TotpCredential, token["uid"])
        if not (cred and cred.enabled):
            _release_connection(session)
            raise HTTPException(status_code=403, detail="admin_2fa_setup_required")
    _release_connection(session)
    request.state.request_id = request_id_of(request)
    return {**token, "adminRole": role}


def require_perm(perm: str):
    """Dependencia: administrador con 2FA Y el permiso `perm` según su rol."""
    def require_admin_perm(token: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
        role = token.get("adminRole") or resolve_admin_role(token)
        if not has_perm(role, perm):
            raise HTTPException(status_code=403, detail="admin_forbidden")
        return token
    return require_admin_perm


# ── Step-Up (TOTP fresco → token de 10 min) ───────────────────────────────────
def _stepup_key() -> bytes:
    """Clave propia del Step-Up. ADMIN_STEPUP_SECRET si existe; si no, se DERIVA de TWOFA_SECRET con una etiqueta de
    dominio, de modo que un token de sesión 2FA nunca sirve como Step-Up ni al revés. Falla cerrado sin ninguna."""
    raw = os.environ.get("ADMIN_STEPUP_SECRET", "").strip() or os.environ.get("TWOFA_SECRET", "").strip()
    if not raw:
        raise RuntimeError("Falta TWOFA_SECRET (o ADMIN_STEPUP_SECRET): firma los tokens de Step-Up del panel.")
    return hashlib.sha256(b"portify-admin-stepup-v1|" + raw.encode("utf-8")).digest()


def issue_step_up_token(uid: str) -> tuple[str, int]:
    exp = int(time.time()) + STEPUP_TTL_SECONDS
    payload = f"{uid}:{exp}"
    sig = hmac.new(_stepup_key(), f"stepup|{payload}".encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{payload}:{sig}".encode()).decode("ascii"), exp


def verify_step_up_token(raw: str | None, uid: str) -> bool:
    if not raw:
        return False
    try:
        decoded = base64.urlsafe_b64decode(raw.encode()).decode("utf-8")
        token_uid, exp_str, sig = decoded.rsplit(":", 2)
        if token_uid != uid or int(exp_str) < int(time.time()):
            return False
        expected = hmac.new(_stepup_key(), f"stepup|{token_uid}:{exp_str}".encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, sig)
    except Exception:  # noqa: BLE001
        return False


def require_step_up(perm: str):
    """Como `require_perm`, y además exige `X-Admin-StepUp` vigente (TOTP fresco de los últimos 10 min).
    El token devuelto lleva `stepUp: True` para que la bitácora lo registre."""
    def require_admin_step_up(
        token: dict[str, Any] = Depends(require_perm(perm)),
        x_admin_stepup: str | None = Header(default=None, alias="X-Admin-StepUp"),
    ) -> dict[str, Any]:
        if _admin_2fa_optional():
            return {**token, "stepUp": False}
        if not verify_step_up_token(x_admin_stepup, token["uid"]):
            raise HTTPException(status_code=403, detail="step_up_required")
        return {**token, "stepUp": True}
    return require_admin_step_up


# ── Bitácora inmutable ────────────────────────────────────────────────────────
_REQ_ID_RE = re.compile(r"^[A-Za-z0-9._-]{8,64}$")


def request_id_of(request: Request | None) -> str:
    """Id de la petición: el que mande el cliente si es sensato (correlación con el front), si no uno nuevo."""
    if request is None:
        return uuid.uuid4().hex
    rid = getattr(request.state, "request_id", None)
    if rid:
        return rid
    hdr = request.headers.get("x-request-id", "")
    return hdr if _REQ_ID_RE.match(hdr) else uuid.uuid4().hex


def _safe_state(state: Any) -> Any:
    """Estado antes/después para la bitácora: solo primitivos y textos cortos (nunca blobs ni secretos)."""
    if state is None:
        return None
    if isinstance(state, dict):
        return {str(k)[:60]: _safe_state(v) for k, v in list(state.items())[:40]}
    if isinstance(state, (list, tuple)):
        return [_safe_state(v) for v in list(state)[:40]]
    if isinstance(state, (bool, int, float)) or state is None:
        return state
    return str(state)[:200]


def log_admin_action(
    session: Session,
    token: dict[str, Any],
    action: str,
    *,
    request: Request | None = None,
    target_type: str | None = None,
    target_id: str | None = None,
    reason: str | None = None,
    before: Any = None,
    after: Any = None,
    commit: bool = False,
) -> AdminAuditLog:
    """Agrega una fila a la bitácora. El ACTOR se identifica por uid y rol, JAMÁS por su correo (el detalle de varias
    tablas llega al usuario afectado en su exportación de datos). Por omisión no hace commit: va en la misma
    transacción que la mutación, así o ocurren las dos o ninguna."""
    row = AdminAuditLog(
        actor_uid=str(token.get("uid"))[:128],
        actor_role=token.get("adminRole"),
        action=action[:80],
        target_type=target_type,
        target_id=(str(target_id)[:320] if target_id is not None else None),
        reason=(reason or "")[:300] or None,
        before_state=_safe_state(before),
        after_state=_safe_state(after),
        step_up_2fa=bool(token.get("stepUp")),
        ip_address=(persistence._client_ip(request)[:64] if request is not None else None),
        request_id=request_id_of(request),
        created_at=utc_now(),
    )
    session.add(row)
    if commit:
        session.commit()
    return row


def display_email(token: dict[str, Any], email: str | None) -> str | None:
    """El correo tal cual, o enmascarado si el rol no puede ver datos personales (analyst)."""
    if not email:
        return email
    return email if has_perm(token.get("adminRole"), "clients.read_pii") else mask_email(email)
