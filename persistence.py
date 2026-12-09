import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import struct
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import quote

import firebase_admin
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from firebase_admin import app_check as firebase_app_check
from firebase_admin import auth as firebase_auth
from firebase_admin import credentials
from pydantic import BaseModel
from slowapi import Limiter
from slowapi.util import get_remote_address
from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text, create_engine, delete, select, update
from sqlalchemy import false as _sa_false, func
from sqlalchemy.dialects.postgresql import insert as _pg_insert
from sqlalchemy.dialects.sqlite import insert as _sqlite_insert
from sqlalchemy.engine import make_url
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

from secret_redaction import exc_label, install_log_redaction

# Idempotente: api.py también lo llama, pero este módulo se importa solo en
# pruebas y scripts, y sus logs (2FA, cifrado TOTP) no deben salir sin redactar.
install_log_redaction()
logger = logging.getLogger("blackportfolio.persistence")

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
FIREBASE_PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "portify-6467f")

# Limiter compartido entre api.py y los routers de este módulo, para que los
# endpoints sensibles de 2FA cuenten con el mismo control de tasa que el resto.
def _parse_forwarded_ip(raw: str):
    """IP de una entrada de X-Forwarded-For ("1.2.3.4", "1.2.3.4:5678", "[::1]:80"), o None."""
    value = (raw or "").strip().strip('"')
    if value.startswith("[") and "]" in value:
        value = value[1:value.index("]")]
    elif value.count(":") == 1:                      # IPv4 con puerto
        value = value.split(":", 1)[0]
    try:
        return ipaddress.ip_address(value)
    except ValueError:
        return None


def _is_production() -> bool:
    """True cuando corre en Railway. Es lo que decide los controles que fallan cerrado."""
    return bool(os.environ.get("RAILWAY_ENVIRONMENT") or os.environ.get("RAILWAY_SERVICE_ID"))


def _trusted_proxy_hops() -> int:
    """Cuántas entradas del FINAL de X-Forwarded-For agregó la infraestructura de Railway
    (proxies, balanceadores). 0 = sin configurar."""
    try:
        return max(0, int(os.environ.get("TRUSTED_PROXY_HOPS", "0") or 0))
    except ValueError:
        return 0


def _client_ip(request: Request) -> str:
    """Clave del rate limit.

    Por defecto: la IP que resuelve uvicorn (--proxy-headers --forwarded-allow-ips "*"),
    o sea la PRIMERA entrada de X-Forwarded-For. MEDIDO en producción (dic-2026): detrás
    del edge de Railway esa entrada es la IP real del cliente y NO se puede falsificar —
    60 peticiones en paralelo con un X-Forwarded-For distinto en cada una dieron 30×200 y
    30×429, igual que sin el header (el edge reescribe o antepone la cadena)—. Por eso el
    valor por defecto es el correcto.

    Lo que NO hay que hacer: tomar "la entrada más a la derecha que no sea privada". En
    Railway eso son las IPs PÚBLICAS de sus proxies (un puñado, iguales para todos los
    usuarios): todos compartían unos pocos cubos y el tráfico legítimo recibía 429
    (60 peticiones de un solo cliente dieron 58×200 y 2×429, no 30 y 30). Y la última
    entrada tampoco: es un salto de Railway que cambia por petición (auditoría sep-2026).

    TRUSTED_PROXY_HOPS=N (opt-in, N >= 1) por si el edge algún día deja pasar la cabecera
    del cliente: toma la entrada N lugares antes del final (las últimas N las puso
    Railway). Si se usa, N se mide con la prueba paralela de arriba; no se adivina."""
    hops = _trusted_proxy_hops()
    if hops:
        parts = [p.strip() for p in request.headers.get("x-forwarded-for", "").split(",") if p.strip()]
        if len(parts) > hops:
            ip = _parse_forwarded_ip(parts[-(hops + 1)])
            if ip is not None:
                return str(ip)
    return get_remote_address(request)


limiter = Limiter(key_func=_client_ip, default_limits=["200/minute"])

PLAN_ALIASES = {
    "Free": "Explorer",
    "Institutional Desk": "Wealth Desk",
}
PLAN_LIMITS = {
    "Explorer": {"max_portfolios": 1, "max_positions": 10},
    "Investor": {"max_portfolios": 3, "max_positions": 50},
    "Advisor Pro": {"max_portfolios": None, "max_positions": None},
    "Wealth Desk": {"max_portfolios": None, "max_positions": None},
}


def normalize_plan(plan: str | None) -> str:
    canonical = PLAN_ALIASES.get(str(plan or "").strip(), str(plan or "").strip())
    return canonical if canonical in PLAN_LIMITS else "Explorer"


# Cuota diaria de llamadas a IA por usuario (todas las funciones de IA comparten
# el mismo contador). El rate-limit por IP no basta para controlar el gasto de
# OpenRouter: esta cuota es por uid y es autoritativa en el servidor.
# Sobreescribible por entorno: AI_DAILY_LIMIT_EXPLORER, AI_DAILY_LIMIT_INVESTOR,
# AI_DAILY_LIMIT_ADVISOR_PRO, AI_DAILY_LIMIT_WEALTH_DESK.
AI_DAILY_LIMITS = {
    "Explorer": 5,
    "Investor": 25,
    "Advisor Pro": 60,
    "Wealth Desk": 120,
}


def ai_daily_limit(plan: str) -> int:
    plan = normalize_plan(plan)
    env_key = "AI_DAILY_LIMIT_" + plan.upper().replace(" ", "_")
    try:
        return int(os.environ.get(env_key, "") or AI_DAILY_LIMITS[plan])
    except ValueError:
        return AI_DAILY_LIMITS[plan]


# Cuentas demo de solo lectura: la contraseña del demo es pública, así que sin
# esto cualquiera podría vandalizar el portafolio que ve el siguiente visitante
# (o activarle 2FA y bloquear el acceso demo para todos).
DEMO_READONLY_EMAILS = {
    e.strip().lower()
    for e in os.environ.get("DEMO_READONLY_EMAILS", "demo@blackportfolio.ai").split(",")
    if e.strip()
}


def is_demo_account(token: dict[str, Any]) -> bool:
    # `demo: true` es un custom claim que solo el servidor puede poner (POST /api/demo/session):
    # sigue valiendo aunque el ID token no traiga el correo.
    return token.get("demo") is True or (token.get("email") or "").strip().lower() in DEMO_READONLY_EMAILS


def ensure_writable_account(token: dict[str, Any]) -> None:
    if is_demo_account(token):
        raise HTTPException(
            status_code=403,
            detail="La cuenta demo es de solo lectura. Crea tu propia cuenta para guardar cambios.",
        )


def ensure_demo_quant_universe(token: dict[str, Any], tickers: list[str]) -> None:
    """El motor cuantitativo (GARCH / HAR-RV, hasta 60 emisoras por llamada) es caro. La cuenta demo
    es pública: solo puede calcular sobre las emisoras de sus portafolios de ejemplo."""
    if is_demo_account(token) and any(t not in DEMO_QUANT_TICKERS for t in tickers):
        raise HTTPException(
            status_code=403,
            detail="La cuenta demo solo calcula sobre sus portafolios de ejemplo. Crea tu propia cuenta para usar tus emisoras.",
        )


# ── Portafolios de ejemplo de la cuenta demo ──────────────────────────────────
# La cuenta demo es de solo lectura y en Postgres no tiene portafolios: quien entraba
# veía la app vacía. El bootstrap le sirve estos dos (sin guardarlos). Los precios de
# compra salen del cierre real de Yahoo en la fecha de compra (se calculan una vez al
# día y se cachean en memoria) para que la ganancia mostrada sea verosímil; si Yahoo no
# responde se usan precios de respaldo. Las fechas son relativas a hoy para que caigan
# dentro del año de historia que dibuja la app.
_DEMO_SEED_CACHE: dict[str, Any] = {}
_DEMO_FALLBACK_PX = {
    "WALMEX.MX": 58.0, "GFNORTEO.MX": 165.0, "NAFTRAC.MX": 62.0, "AAPL": 210.0,
    "VOO": 540.0, "MSFT": 470.0, "NVDA": 160.0, "BTC-USD": 95000.0, "MXN=X": 18.6,
}
# (portafolio, ticker, días atrás, cantidad, moneda del activo)
_DEMO_LOTS = [
    ("a", "WALMEX.MX", 320, 400, "MXN"), ("a", "GFNORTEO.MX", 250, 150, "MXN"),
    ("a", "NAFTRAC.MX", 200, 500, "MXN"), ("a", "AAPL", 280, 20, "USD"),
    ("b", "VOO", 330, 12, "USD"), ("b", "MSFT", 240, 10, "USD"),
    ("b", "NVDA", 180, 25, "USD"), ("b", "BTC-USD", 150, 0.05, "USD"),
]
# Universo permitido a la cuenta demo en el motor cuantitativo: sus emisoras de ejemplo, las
# referencias de sus portafolios y el tipo de cambio.
DEMO_QUANT_TICKERS = frozenset({lot[1] for lot in _DEMO_LOTS} | {"^MXX", "^GSPC", "MXN=X"})


def _demo_closes(symbol: str) -> list[tuple[int, float]]:
    """Cierres diarios de un año (timestamp, cierre). Lista vacía si falla o está desactivado."""
    if os.environ.get("DEMO_SEED_FETCH", "1").strip() in ("0", "false", "no", "off"):
        return []
    try:
        import requests
        r = requests.get(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{quote(symbol, safe='')}?range=1y&interval=1d",
            headers={"User-Agent": "Mozilla/5.0"}, timeout=4,
        )
        res = (r.json().get("chart") or {}).get("result") or []
        if r.status_code != 200 or not res:
            return []
        ts = res[0].get("timestamp") or []
        cl = (((res[0].get("indicators") or {}).get("quote") or [{}])[0].get("close")) or []
        return [(int(t), float(c)) for t, c in zip(ts, cl) if c]
    except Exception:
        return []


def _close_on(series: list[tuple[int, float]], when: datetime, fallback: float) -> float:
    target = int(when.timestamp())
    for t, c in series:
        if t >= target:
            return round(c, 4)
    return round(series[-1][1], 4) if series else fallback


def demo_seed_portfolios(today: datetime | None = None) -> list[dict[str, Any]]:
    now = today or datetime.now(timezone.utc)
    key = now.strftime("%Y-%m-%d")
    if key in _DEMO_SEED_CACHE:
        return json.loads(json.dumps(_DEMO_SEED_CACHE[key]))
    from concurrent.futures import ThreadPoolExecutor
    syms = sorted({lot[1] for lot in _DEMO_LOTS} | {"MXN=X"})
    with ThreadPoolExecutor(max_workers=len(syms)) as ex:
        hist = dict(zip(syms, ex.map(_demo_closes, syms)))
    fetched = all(hist[s] for s in syms)

    def day(n: int) -> datetime:
        return (now - timedelta(days=n)).replace(hour=17, minute=0, second=0, microsecond=0)

    pf = {
        "a": {"id": "demo-patrimonial", "name": "Patrimonial México (ejemplo)", "currency": "MXN", "benchmark": "^MXX",
              "description": "Portafolio de ejemplo de la cuenta demo: emisoras de la BMV, un ETF del IPC y una acción en dólares.",
              "comm": 0.25, "cash": 25000.0},
        "b": {"id": "demo-global", "name": "Global en dólares (ejemplo)", "currency": "USD", "benchmark": "^GSPC",
              "description": "Portafolio de ejemplo de la cuenta demo: ETF del S&P 500, tecnológicas y algo de cripto.",
              "comm": 0.0, "cash": 3000.0},
    }
    out = []
    for k, meta in pf.items():
        lots = [lot for lot in _DEMO_LOTS if lot[0] == k]
        first = max(lot[2] for lot in lots) + 3
        positions, buys, spent = [], [], 0.0
        for _, tk, back, qty, ccy in lots:
            when = day(back)
            px = _close_on(hist[tk], when, _DEMO_FALLBACK_PX[tk])
            gross = px * qty
            comm = round(gross * meta["comm"] / 100, 4)
            iva = round(comm * 0.16, 4)
            net = round(gross + comm + iva, 4)
            fx = 1.0
            if ccy != meta["currency"]:   # acción en dólares dentro del portafolio en pesos
                fx = _close_on(hist["MXN=X"], when, _DEMO_FALLBACK_PX["MXN=X"])
            cost_pf = round(net * fx, 2)
            spent += cost_pf
            slug = tk.lower().replace(".", "-").replace("=", "")
            positions.append({
                "id": f"{meta['id']}-{slug}", "ticker": tk, "avgPrice": px, "quantity": qty,
                "commissionPercent": meta["comm"], "applyIva": comm > 0, "ivaRate": 16 if comm > 0 else 0,
                "purchaseDate": when.strftime("%Y-%m-%d"), "currency": ccy,
            })
            tx = {
                "id": f"{meta['id']}-tx-{slug}", "date": when.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "type": "COMPRA",
                "ticker": tk, "quantity": qty, "price": px, "commissionPercent": meta["comm"], "commCost": comm,
                "net": net, "currency": ccy, "cashApplied": -cost_pf,
            }
            if comm > 0:
                tx.update({"applyIva": True, "ivaRate": 16, "ivaCost": iva})
            if fx != 1.0:
                tx["fxRate"] = fx
            buys.append(tx)
        deposit = round(spent + meta["cash"], 2)
        dep = {
            "id": f"{meta['id']}-tx-aportacion", "date": day(first).strftime("%Y-%m-%dT%H:%M:%S.000Z"), "type": "DEPOSITO",
            "ticker": "CASH", "quantity": 1, "price": deposit, "commissionPercent": 0, "commCost": 0, "net": deposit,
            "currency": meta["currency"], "cashApplied": deposit,
        }
        txs = sorted(buys + [dep], key=lambda t: t["date"], reverse=True)   # como las guarda la app: la más nueva primero
        out.append({
            "id": meta["id"], "name": meta["name"], "description": meta["description"], "benchmark": meta["benchmark"],
            "currency": meta["currency"], "createdAt": day(first).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "positions": positions, "transactions": txs, "cashBalance": round(deposit - spent, 2),
        })
    if fetched:   # solo se cachea lo calculado con precios reales; el respaldo se reintenta en la siguiente petición
        _DEMO_SEED_CACHE.clear()
        _DEMO_SEED_CACHE[key] = out
    return json.loads(json.dumps(out))


class Base(DeclarativeBase):
    pass


class AppUser(Base):
    __tablename__ = "app_users"

    firebase_uid: Mapped[str] = mapped_column(String(128), primary_key=True)
    email: Mapped[str | None] = mapped_column(String(320), index=True)
    display_name: Mapped[str | None] = mapped_column(String(200))
    email_verified: Mapped[bool] = mapped_column(default=False)
    role: Mapped[str] = mapped_column(String(40), default="user")
    plan: Mapped[str] = mapped_column(String(80), default="Explorer")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    profile_data: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    # Panel de administración: la cuenta demo jamás cuenta en KPIs; el proveedor de acceso y el
    # customer de Stripe salen de profile_data/token pero aquí están indexables.
    is_demo: Mapped[bool] = mapped_column(Boolean, default=False, server_default=_sa_false())
    auth_provider: Mapped[str | None] = mapped_column(String(40), nullable=True)
    stripe_customer_id: Mapped[str | None] = mapped_column(String(64), nullable=True)


class PortfolioSnapshot(Base):
    __tablename__ = "portfolio_snapshots"

    firebase_uid: Mapped[str] = mapped_column(
        ForeignKey("app_users.firebase_uid", ondelete="CASCADE"), primary_key=True
    )
    data: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    checksum: Mapped[str] = mapped_column(String(64))
    version: Mapped[int] = mapped_column(Integer, default=1)
    source: Mapped[str] = mapped_column(String(40), default="app")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Metadatos AGREGADOS para el panel de administración (Zero-Knowledge: solo conteos y divisas,
    # nunca tickers, cantidades ni saldos). Los mantiene replace_portfolios con admin_models.portfolio_stats.
    portfolio_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    position_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    tx_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    currencies_json: Mapped[list | None] = mapped_column(JSON, nullable=True)


class SecurityActivity(Base):
    __tablename__ = "security_activity"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    event: Mapped[str] = mapped_column(String(80))
    detail: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class BillingEvent(Base):
    __tablename__ = "billing_events"

    stripe_event_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    event_type: Mapped[str] = mapped_column(String(120), index=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Libro de eventos (panel de administración): cuándo lo emitió Stripe, a qué objeto se refiere y qué se hizo con él.
    stripe_created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    customer_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    subscription_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    invoice_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    processing_status: Mapped[str | None] = mapped_column(String(20), nullable=True)   # processed|stale|orphan|error
    error_detail: Mapped[str | None] = mapped_column(Text, nullable=True)
    payload_summary: Mapped[dict | None] = mapped_column(JSON, nullable=True)


class TotpCredential(Base):
    """Secreto TOTP del 2FA. Vive SOLO en el servidor: el cliente nunca lo lee.
    Reemplaza el esquema anterior (secreto en el doc Firestore del usuario,
    legible por el navegador y verificado en JS)."""
    __tablename__ = "totp_credentials"

    firebase_uid: Mapped[str] = mapped_column(String(128), primary_key=True)
    # Cifrados en reposo (Fernet). 255 y no 64: el texto cifrado de un secreto
    # base32 de 32 caracteres ocupa ~140. Ver _totp_encrypt/_totp_decrypt.
    secret: Mapped[str | None] = mapped_column(String(255))
    pending_secret: Mapped[str | None] = mapped_column(String(255))
    enabled: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class TotpBackupCode(Base):
    """Códigos de respaldo de un solo uso para el 2FA. Se guardan SOLO como hash
    (SHA-256); el texto plano se muestra al usuario una única vez al generarlos.
    Permiten recuperar el acceso si pierde el autenticador."""
    __tablename__ = "totp_backup_codes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    code_hash: Mapped[str] = mapped_column(String(64))
    used: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Feedback(Base):
    """Feedback in-app enviado por usuarios durante la beta. El email/nombre/plan
    se capturan server-side desde app_users (no se confía en el cliente)."""
    __tablename__ = "feedback"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    email: Mapped[str | None] = mapped_column(String(320))
    display_name: Mapped[str | None] = mapped_column(String(200))
    plan: Mapped[str | None] = mapped_column(String(80))
    category: Mapped[str] = mapped_column(String(40), default="general")
    message: Mapped[str] = mapped_column(Text)
    page: Mapped[str | None] = mapped_column(String(200))
    user_agent: Mapped[str | None] = mapped_column(String(400))
    app_version: Mapped[str | None] = mapped_column(String(40))
    status: Mapped[str] = mapped_column(String(20), default="new", index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Bandeja de soporte (panel de administración): prioridad, responsable y tiempos de respuesta.
    priority: Mapped[str | None] = mapped_column(String(10), nullable=True)
    assigned_to: Mapped[str | None] = mapped_column(String(128), nullable=True)
    internal_notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    first_response_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    resolved_by: Mapped[str | None] = mapped_column(String(128), nullable=True)


class BetaAllowlist(Base):
    """Correos autorizados para la beta CERRADA. Si BETA_CLOSED está activo, solo
    estos correos (más admins y exentos) pueden usar la app. El email se guarda
    en minúsculas para comparación case-insensitive."""
    __tablename__ = "beta_allowlist"

    email: Mapped[str] = mapped_column(String(320), primary_key=True)
    added_by: Mapped[str | None] = mapped_column(String(320))
    note: Mapped[str | None] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class BetaCode(Base):
    """Códigos de invitación a la beta. El usuario los canjea al registrarse y
    obtiene un plan completo por `duration_days` (sin pagar). A diferencia de los
    promo codes de Stripe (descuento en checkout), esto otorga acceso inmediato:
    suma el correo a la allowlist y eleva el plan con caducidad. Si después el
    usuario paga por Stripe, el plan real (billingStatus="active") prevalece."""
    __tablename__ = "beta_codes"

    code: Mapped[str] = mapped_column(String(40), primary_key=True)
    plan: Mapped[str] = mapped_column(String(80), default="Advisor Pro")
    duration_days: Mapped[int] = mapped_column(Integer, default=30)
    max_redemptions: Mapped[int] = mapped_column(Integer, default=1)
    redemptions: Mapped[int] = mapped_column(Integer, default=0)
    active: Mapped[bool] = mapped_column(default=True)
    created_by: Mapped[str | None] = mapped_column(String(320))
    note: Mapped[str | None] = mapped_column(String(200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class PortfolioShare(Base):
    """Enlace público de solo lectura de un portafolio. El token es opaco y mapea
    a (uid, portfolio_id). Revocable. La vista pública sanea los datos: muestra
    asignación y desempeño, nunca credenciales ni datos de cuenta."""
    __tablename__ = "portfolio_shares"

    token: Mapped[str] = mapped_column(String(32), primary_key=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    portfolio_id: Mapped[str] = mapped_column(String(64), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class UserAlert(Base):
    """Alerta de precio definida por el usuario. Un scheduler la evalúa
    periódicamente y, al dispararse, genera una notificación in-app (y email si
    SMTP está configurado)."""
    __tablename__ = "user_alerts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    symbol: Mapped[str] = mapped_column(String(40))
    kind: Mapped[str] = mapped_column(String(20), default="price_above")  # price_above | price_below
    threshold: Mapped[float] = mapped_column(Float)
    note: Mapped[str | None] = mapped_column(String(120), nullable=True)
    active: Mapped[bool] = mapped_column(default=True)
    triggered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class UserNotification(Base):
    """Notificación in-app para el usuario (p. ej. una alerta disparada)."""
    __tablename__ = "user_notifications"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str] = mapped_column(String(128), index=True)
    title: Mapped[str] = mapped_column(String(160))
    body: Mapped[str | None] = mapped_column(String(400), nullable=True)
    kind: Mapped[str] = mapped_column(String(30), default="alert")
    read: Mapped[bool] = mapped_column(default=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AnalyticsEvent(Base):
    """Analítica de producto first-party (sin dependencias externas). Registra qué
    hacen los usuarios durante la beta (qué módulos usan, dónde abandonan). El uid y
    el plan se toman server-side; el cliente solo envía el nombre del evento y props."""
    __tablename__ = "analytics_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    event: Mapped[str] = mapped_column(String(60), index=True)
    props: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    plan: Mapped[str | None] = mapped_column(String(80), nullable=True)
    path: Mapped[str | None] = mapped_column(String(200), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class AiUsage(Base):
    """Contador diario de llamadas a IA por usuario (control de gasto OpenRouter).
    Clave compuesta (uid, día UTC); todas las funciones de IA suman aquí."""
    __tablename__ = "ai_usage"

    firebase_uid: Mapped[str] = mapped_column(String(128), primary_key=True)
    day: Mapped[str] = mapped_column(String(10), primary_key=True)  # YYYY-MM-DD (UTC)
    count: Mapped[int] = mapped_column(Integer, default=0)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AiCache(Base):
    """Respuestas de IA cacheadas por hash del payload (kind|lang|modelo|datos).
    Si el portafolio no cambió, se sirve el análisis guardado en vez de pagar
    otra llamada a OpenRouter. Un cache hit NO consume cuota diaria."""
    __tablename__ = "ai_cache"

    cache_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    model: Mapped[str | None] = mapped_column(String(120))
    text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    # De quién es la respuesta (la clave es un hash y no lo dice): sin esto no se podía borrar al eliminar la cuenta ni exportarla.
    # Las filas anteriores quedan sin dueño y caducan solas por AI_CACHE_TTL_SECONDS.
    firebase_uid: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    # Cuántas veces se sirvió esta respuesta sin pagar otra llamada (ahorro de IA en el panel de administración).
    hit_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    last_hit_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


# Hosts a los que NO se exige TLS: la propia máquina y la red privada de Railway
# (túnel cifrado entre servicios). Todo lo demás cruza internet.
_TLS_EXEMPT_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def with_postgres_tls(url: str) -> str:
    """Agrega `sslmode=require` a una URL de PostgreSQL que cruza una red pública.

    Sin sslmode, libpq prueba TLS y SI FALLA vuelve a texto plano: quien esté en medio
    puede forzar esa degradación y leer la contraseña y cada consulta. `require` no
    admite el regreso a texto plano. No toca SQLite, hosts locales ni *.railway.internal,
    y respeta un `sslmode=` explícito (así se opta por salir: `?sslmode=disable`)."""
    try:
        parsed = make_url(url)
    except Exception:
        return url
    if parsed.get_backend_name() not in ("postgresql", "postgres"):
        return url
    if "sslmode" in parsed.query:
        return url
    host = (parsed.host or "").strip().lower()
    if not host or host in _TLS_EXEMPT_HOSTS or host.endswith(".railway.internal"):
        return url  # sin host = socket Unix
    return parsed.update_query_dict({"sslmode": "require"}).render_as_string(hide_password=False)


def normalize_database_url(raw: str) -> str:
    """URL lista para SQLAlchemy: driver psycopg v3 y TLS donde corresponde."""
    if raw.startswith("postgres://"):
        raw = "postgresql+psycopg://" + raw[len("postgres://"):]
    elif raw.startswith("postgresql://"):
        raw = "postgresql+psycopg://" + raw[len("postgresql://"):]
    return with_postgres_tls(raw)


def _database_url() -> str:
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="PostgreSQL no esta configurado.")
    return normalize_database_url(DATABASE_URL)


_engine = None
_session_factory = None


def get_engine():
    global _engine, _session_factory
    if _engine is None:
        _engine = create_engine(
            _database_url(),
            pool_pre_ping=True,
            pool_size=10,
            max_overflow=20,
            pool_recycle=300,
        )
        _session_factory = sessionmaker(bind=_engine, expire_on_commit=False)
    return _engine


def create_tables() -> None:
    engine = get_engine()
    Base.metadata.create_all(engine)
    _widen_totp_secret_columns(engine)
    _add_ai_cache_owner(engine)
    admin_models.run_migrations(engine)   # columnas, índices y relleno del panel de administración (idempotente)


def _widen_totp_secret_columns(engine) -> None:
    """create_all no altera columnas existentes, y el secreto TOTP cifrado ya no
    cabe en los VARCHAR(64) originales. Idempotente; SQLite no aplica longitud."""
    if engine.dialect.name != "postgresql":
        return
    from sqlalchemy import text
    try:
        with engine.begin() as conn:
            for column in ("secret", "pending_secret"):
                conn.execute(text(
                    f"ALTER TABLE totp_credentials ALTER COLUMN {column} TYPE VARCHAR(255)"
                ))
    except Exception as exc:
        logger.warning("[2fa] no se pudo ampliar totp_credentials (%s).", exc_label(exc, with_message=True))


def _add_ai_cache_owner(engine) -> None:
    """create_all no agrega columnas a una tabla que ya existe: ai_cache.firebase_uid (idempotente; SQLite la trae de origen)."""
    if engine.dialect.name != "postgresql":
        return
    from sqlalchemy import text
    try:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE ai_cache ADD COLUMN IF NOT EXISTS firebase_uid VARCHAR(128)"))
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_ai_cache_firebase_uid ON ai_cache (firebase_uid)"))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ai] no se pudo agregar ai_cache.firebase_uid (%s).", exc_label(exc, with_message=True))


def get_session():
    if _session_factory is None:
        get_engine()
    with _session_factory() as session:
        yield session


def initialize_firebase_admin() -> None:
    if firebase_admin._apps:
        return
    service_account = os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
    if service_account:
        cred = credentials.Certificate(json.loads(service_account))
        firebase_admin.initialize_app(cred, {"projectId": FIREBASE_PROJECT_ID})
    else:
        firebase_admin.initialize_app(options={"projectId": FIREBASE_PROJECT_ID})


# Cache corto de tokens ya verificados. verify_id_token(check_revoked=True)
# hace un round-trip a la API de Firebase en CADA request autenticado; con el
# cache solo se paga una vez por minuto por usuario. TTL corto a propósito:
# una revocación de sesión tarda ≤60 s en surtir efecto.
_TOKEN_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_TOKEN_CACHE_TTL = 60
_TOKEN_CACHE_MAX = 512
# El pool atiende peticiones en ~32 hilos que mutaban este dict (get/pop/barrido/clear) sin candado:
# iterar `.items()` mientras otro hilo inserta lanza "dictionary changed size during iteration".
_token_cache_lock = threading.Lock()


def verify_firebase_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Token de autenticacion requerido.")
    raw_token = authorization[7:]
    cache_key = hashlib.sha256(raw_token.encode()).hexdigest()
    now = time.time()
    with _token_cache_lock:
        cached = _TOKEN_CACHE.get(cache_key)
    if cached and now - cached[0] < _TOKEN_CACHE_TTL:
        return cached[1]
    try:
        initialize_firebase_admin()
        decoded = firebase_auth.verify_id_token(raw_token, check_revoked=True)
    except Exception:
        with _token_cache_lock:
            _TOKEN_CACHE.pop(cache_key, None)
        raise HTTPException(status_code=401, detail="Sesion invalida o expirada.")
    with _token_cache_lock:
        if len(_TOKEN_CACHE) >= _TOKEN_CACHE_MAX:
            cutoff = now - _TOKEN_CACHE_TTL
            for k in [k for k, v in _TOKEN_CACHE.items() if v[0] < cutoff]:
                _TOKEN_CACHE.pop(k, None)
            if len(_TOKEN_CACHE) >= _TOKEN_CACHE_MAX:
                _TOKEN_CACHE.clear()
        _TOKEN_CACHE[cache_key] = (now, decoded)
    return decoded


# La demo es PÚBLICA: cualquier script puede pedir un token (POST /api/demo/session) y con él llamar a las rutas que gastan cuota
# de pago (RapidAPI, Banxico, Pexels). Todas las sesiones demo son la MISMA cuenta, así que el tope es compartido: una ventana
# de 1 h con un máximo de llamadas a esas rutas (DEMO_PAID_CALLS_PER_HOUR, por defecto 1500: de sobra para ver la demo, nada
# para drenar la cuota), y los bonos (que la demo no tiene) quedan cerrados.
DEMO_PAID_CALLS_PER_HOUR = int(os.environ.get("DEMO_PAID_CALLS_PER_HOUR", "1500") or 1500)
_demo_budget: dict[str, float] = {"t0": 0.0, "n": 0}
_demo_budget_lock = threading.Lock()


def demo_paid_budget(token: dict[str, Any] = Depends(verify_firebase_user)) -> None:
    """Dependencia de las rutas que gastan una clave de pago: cuenta las llamadas de la cuenta demo y corta al pasar el tope."""
    if not is_demo_account(token):
        return
    now = time.time()
    with _demo_budget_lock:
        if now - _demo_budget["t0"] > 3600:
            _demo_budget["t0"], _demo_budget["n"] = now, 0
        _demo_budget["n"] += 1
        over = _demo_budget["n"] > DEMO_PAID_CALLS_PER_HOUR
    if over:
        raise HTTPException(status_code=429, detail="La demo alcanzó su límite por hora. Crea tu cuenta para seguir explorando.")


def demo_no_paid_lookup(token: dict[str, Any] = Depends(verify_firebase_user)) -> None:
    """Consultas de bonos (RapidAPI / Banxico): la cuenta demo no tiene bonos, así que no las necesita."""
    if is_demo_account(token):
        raise HTTPException(status_code=403, detail="La cuenta demo no consulta bonos. Crea tu cuenta para usar esta función.")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def portfolio_checksum(portfolios: list[dict[str, Any]]) -> str:
    canonical = json.dumps(portfolios, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# Longitud maxima por campo de texto libre. Un nombre de 1 MB cabia de sobra en
# el limite de 5 MB del snapshot y reventaba el layout de quien lo abriera.
_TEXT_LIMITS = {"name": 120, "description": 500, "ticker": 40, "note": 2000, "type": 20, "household": 80}


def _strip_markup(value: Any, limit: int) -> Any:
    """Quita `<` y `>` y recorta. No rechaza ni convierte tipos."""
    if not isinstance(value, str):
        return value
    clean = value.replace("<", "").replace(">", "")
    return clean[:limit]


def sanitize_portfolios(portfolios: list[Any]) -> list[Any]:
    """Sanea EN SITIO los campos de texto que el frontend pinta como HTML.

    Por que asi y no con un esquema estricto: rechazar una escritura mal formada
    dejaria fuera de servicio a cualquier usuario cuyo snapshot ya guardado no
    cumpla el esquema nuevo — no podria volver a guardar nunca. Aqui se limpia y
    se deja pasar, que es fail-open en disponibilidad y fail-closed en inyeccion.
    Tampoco se tocan las claves desconocidas: borrarlas seria perder datos.

    El frontend ya escapa al pintar; esto cubre a cualquier otro cliente y a los
    snapshots que ya esten envenenados.
    """
    if not isinstance(portfolios, list):
        return portfolios
    for portfolio in portfolios:
        if not isinstance(portfolio, dict):
            continue
        for key in ("name", "description", "household"):  # household: cliente u hogar (agrupación en la app)
            if key in portfolio:
                portfolio[key] = _strip_markup(portfolio[key], _TEXT_LIMITS[key])
        for position in (portfolio.get("positions") or []):
            if not isinstance(position, dict):
                continue
            if "ticker" in position:
                position["ticker"] = _strip_markup(position["ticker"], _TEXT_LIMITS["ticker"])
            if "note" in position:
                position["note"] = _strip_markup(position["note"], _TEXT_LIMITS["note"])
        for tx in (portfolio.get("transactions") or []):
            if not isinstance(tx, dict):
                continue
            for key in ("ticker", "type"):
                if key in tx:
                    tx[key] = _strip_markup(tx[key], _TEXT_LIMITS[key])
    return portfolios


# ── Administradores: UNA sola fuente de verdad ────────────────────────────────
# El panel /api/admin/* y la exención de topes de cartera usaban criterios distintos
# (ADMIN_EMAILS vs. la columna app_users.role). No permitía escalar privilegios, pero
# un `role` editado a mano en la base y un correo fuera de ADMIN_EMAILS daban dos
# respuestas. Ahora la lista del entorno manda y `role` se DERIVA de ella en cada
# upsert: ningún endpoint la escribe, y un cambio manual en la base no sobrevive.
#
# La lista sale SOLO de la variable de entorno ADMIN_EMAILS (sin valor por defecto: antes el
# correo personal del dueño estaba escrito aquí, en un repositorio público). La otra vía es el
# custom claim de Firebase `admin: true`, que únicamente puede poner el servidor con el Admin SDK
# (scripts/grant_admin_claim.py) y viaja firmado dentro del ID token. Sin ninguna de las dos
# no hay administradores: el panel queda cerrado, que es el fallo seguro.
ADMIN_EMAILS = {
    e.strip().lower()
    for e in os.environ.get("ADMIN_EMAILS", "").split(",")
    if e.strip()
}


def is_admin_identity(email: str | None, email_verified: bool) -> bool:
    """Admin = correo en ADMIN_EMAILS Y verificado por Firebase (como exige require_admin)."""
    return bool(email_verified) and (email or "").strip().lower() in ADMIN_EMAILS


def is_admin_token(token: dict[str, Any]) -> bool:
    """Admin = claim `admin: true` (solo el servidor puede ponerlo) O correo verificado de ADMIN_EMAILS.
    Es el único criterio del panel /api/admin/*, de la exención de topes de cartera y de la beta."""
    return token.get("admin") is True or is_admin_identity(token.get("email"), bool(token.get("email_verified")))


# Claves de profile_data que NUNCA llegan al cliente ni salen en la exportación de datos:
# el secreto TOTP es server-only (tabla totp_credentials; estas claves son restos de la
# migración desde Firestore), los identificadores de Stripe permiten operar sobre la
# cuenta de cobro, y `pendingCheckout` es estado interno del candado anti doble cobro.
# El orden importa: api.py usa [:3] para purgar solo los restos de TOTP al guardar.
PROFILE_SECRET_KEYS = (
    "totpSecret", "totpPendingSecret", "totpEnabled",
    "stripeCustomerId", "stripeSubscriptionId", "pendingCheckout",
    "twofaRecovery",   # hash + caducidad del enlace de recuperación del 2FA (api.py): nunca sale ni se escribe desde el cliente
)


def upsert_user(session: Session, token: dict[str, Any]) -> AppUser:
    uid = token["uid"]
    current_time = utc_now()
    user = session.get(AppUser, uid)
    role = "admin" if is_admin_token(token) else "user"
    if user is None:
        user = AppUser(
            firebase_uid=uid,
            email=token.get("email"),
            display_name=token.get("name"),
            email_verified=bool(token.get("email_verified")),
            role=role,
            plan="Explorer",
            created_at=current_time,
            last_seen_at=current_time,
            profile_data={},
            is_demo=is_demo_account(token),
            auth_provider=_auth_provider(token),
        )
        session.add(user)
    else:
        user.email = token.get("email") or user.email
        user.display_name = token.get("name") or user.display_name
        user.email_verified = bool(token.get("email_verified"))
        user.role = role
        user.last_seen_at = current_time
        user.plan = normalize_plan(user.plan)
        user.is_demo = is_demo_account(token)
        user.auth_provider = _auth_provider(token) or user.auth_provider
        cust = (user.profile_data or {}).get("stripeCustomerId")
        if cust and user.stripe_customer_id != cust:
            user.stripe_customer_id = cust
        _maybe_expire_beta_grant(user)
    return user


def _auth_provider(token: dict[str, Any]) -> str | None:
    """password | google.com | custom (la cuenta demo entra por custom token). Solo informativo."""
    fb = token.get("firebase")
    prov = fb.get("sign_in_provider") if isinstance(fb, dict) else None
    return str(prov)[:40] if prov else None


def _maybe_expire_beta_grant(user: "AppUser") -> None:
    """Si el usuario tiene un acceso de beta caducado (y no pagó por Stripe),
    lo degrada a Explorer. Se evalúa de forma perezosa en cada bootstrap/escritura,
    así no hace falta un job en segundo plano."""
    profile = user.profile_data or {}
    if profile.get("billingStatus") == "active":
        return  # pagó por Stripe: el plan real manda sobre la beta y sobre la cortesía
    # Cortesía (comp) que concedió el equipo: manda sobre la beta y caduca por su propia fecha. Antes un plan
    # fijado a mano en el panel quedaba a merced del betaGrant del mismo usuario y se degradaba en silencio.
    comp = profile.get("compGrant")
    if isinstance(comp, dict) and not comp.get("expired"):
        comp_exp = comp.get("expiresAt")
        try:
            comp_expired = bool(comp_exp) and datetime.fromisoformat(comp_exp) < utc_now()
        except (ValueError, TypeError):
            comp_expired = False
        if not comp_expired:
            return   # cortesía vigente (o sin fecha): la beta no la pisa
        profile = dict(profile)
        profile["compGrant"] = dict(comp, expired=True)
        profile["billingStatus"] = "comp_expired"
        user.profile_data = profile
        user.plan = "Explorer"
        return
    grant = profile.get("betaGrant")
    if not grant or grant.get("expired") or grant.get("superseded"):
        return
    expires_at = grant.get("expiresAt")
    try:
        expired = bool(expires_at) and datetime.fromisoformat(expires_at) < utc_now()
    except (ValueError, TypeError):
        expired = False
    if not expired:
        return
    profile = dict(profile)
    grant = dict(grant)
    grant["expired"] = True
    profile["betaGrant"] = grant
    profile["billingStatus"] = "beta_expired"
    user.profile_data = profile
    user.plan = "Explorer"


def redeem_beta_code(session: Session, token: dict[str, Any], raw_code: str) -> dict[str, Any]:
    """Canjea un código de beta: eleva el plan del usuario por `duration_days`,
    lo añade a la allowlist (para pasar el gate de beta cerrada) y consume un uso
    del código. Idempotente frente a doble-canje: rechaza si ya hay beta activa.

    Sin carreras: leer "¿quedan usos?" y sumar uno en dos pasos dejaba que dos canjes
    simultáneos del último uso pasaran ambos. El uso se reclama con UN UPDATE
    condicional (la base serializa y reevalúa la condición), y quien canjea dos veces
    a la vez espera en el bloqueo de su fila y ve la beta que dejó el primero."""
    # La contraseña del demo es pública: no puede ganar plan ni entrar a la allowlist.
    ensure_writable_account(token)
    code = (raw_code or "").strip().upper()
    if not code:
        raise HTTPException(status_code=400, detail="Código requerido.")
    bc = session.get(BetaCode, code)
    if bc is None or not bc.active:
        raise HTTPException(status_code=404, detail="Código inválido o inactivo.")
    if bc.redemptions >= bc.max_redemptions:
        # Respuesta rápida; quien decide de verdad es el UPDATE atómico de más abajo.
        raise HTTPException(status_code=409, detail="Este código ya alcanzó su límite de usos.")

    user = upsert_user(session, token)
    # FOR UPDATE sobre el usuario (SQLite lo ignora) y relectura del perfil: dos canjes
    # simultáneos de la misma cuenta se ponen en fila en vez de pisarse el betaGrant.
    user = session.execute(
        select(AppUser).where(AppUser.firebase_uid == user.firebase_uid)
        .with_for_update().execution_options(populate_existing=True)
    ).scalar_one()
    profile = dict(user.profile_data or {})
    grant = profile.get("betaGrant")
    if grant and not grant.get("expired") and profile.get("billingStatus") == "beta":
        session.rollback()
        raise HTTPException(status_code=409, detail="Ya tienes un acceso de beta activo.")

    claimed = session.execute(
        update(BetaCode)
        .where(BetaCode.code == code, BetaCode.active.is_(True),
               BetaCode.redemptions < BetaCode.max_redemptions)
        .values(redemptions=BetaCode.redemptions + 1)
        .execution_options(synchronize_session=False)
    ).rowcount
    if claimed != 1:
        session.rollback()          # suelta el bloqueo del usuario
        fresh = session.get(BetaCode, code)
        if fresh is None or not fresh.active:
            raise HTTPException(status_code=404, detail="Código inválido o inactivo.")
        raise HTTPException(status_code=409, detail="Este código ya alcanzó su límite de usos.")

    plan = normalize_plan(bc.plan)
    granted_at = utc_now()
    expires_at = granted_at + timedelta(days=max(1, bc.duration_days))
    profile["betaGrant"] = {
        "code": code,
        "plan": plan,
        "grantedAt": granted_at.isoformat(),
        "expiresAt": expires_at.isoformat(),
        "expired": False,
    }
    profile["billingStatus"] = "beta"
    user.profile_data = profile
    user.plan = plan

    email = (user.email or token.get("email") or "").strip().lower()
    if email and session.get(BetaAllowlist, email) is None:
        session.add(BetaAllowlist(
            email=email,
            added_by=f"beta_code:{code}",
            note="canje de código de beta",
            created_at=granted_at,
        ))

    session.add(SecurityActivity(
        firebase_uid=user.firebase_uid,
        event="beta_code_redeemed",
        detail=f"code={code}; plan={plan}; expires={expires_at.isoformat()}",
        created_at=granted_at,
    ))
    # Quién canjeó qué código: base del ROI de cada código en el panel (conversión a pago).
    session.add(admin_models.BetaCodeRedemption(code=code, firebase_uid=user.firebase_uid, redeemed_at=granted_at))
    session.commit()
    return {"ok": True, "plan": plan, "expiresAt": expires_at.isoformat()}


# ── 2FA / TOTP (server-side, sin dependencias externas) ───────────────────────

def _b32_decode(secret: str) -> bytes | None:
    s = (secret or "").strip().upper().replace(" ", "")
    s += "=" * ((8 - len(s) % 8) % 8)
    try:
        return base64.b32decode(s)
    except Exception:
        return None


def _generate_totp_secret() -> str:
    return base64.b32encode(os.urandom(20)).decode("ascii").rstrip("=")


# ── Cifrado del secreto TOTP en reposo ───────────────────────────────────────
# El secreto TOTP es equivalente al segundo factor: quien lo lee genera códigos
# válidos para siempre. Guardarlo en claro significa que cualquier lectura de la
# base (o de un respaldo, que incluye esta tabla) clona el 2FA de todos.
#
# Clave DEDICADA, distinta de BACKUP_ENCRYPTION_KEY y de TWOFA_SECRET: filtrar
# una no debe entregar las otras.
#
# FALLA CERRADO. Antes, sin la clave el servicio arrancaba igual y guardaba los
# secretos en claro "para no romper el 2FA": un despliegue con la variable mal
# puesta degradaba la seguridad de TODOS los usuarios sin que nadie lo notara. Ahora:
#   * en producción (Railway) sin clave válida el proceso NO arranca (RuntimeError);
#   * fuera de producción tampoco, salvo TOTP_ALLOW_PLAINTEXT=1, una bandera explícita
#     de desarrollo/pruebas que en producción se ignora;
#   * leer filas heredadas en claro sigue funcionando (nadie con 2FA queda fuera) y
#     _encrypt_legacy_totp_secrets las cifra al arrancar.
_TOTP_FERNET: Any = None
_TOTP_FERNET_READY = False
_TOTP_PROBLEM: str | None = None

_TOTP_KEY_HOWTO = (
    "Genera una con: python -c \"from cryptography.fernet import Fernet; "
    "print(Fernet.generate_key().decode())\" y guárdala solo en la variable "
    "TOTP_ENCRYPTION_KEY del servicio (distinta de TWOFA_SECRET y de BACKUP_ENCRYPTION_KEY)."
)


def _totp_cipher():
    global _TOTP_FERNET, _TOTP_FERNET_READY, _TOTP_PROBLEM
    if not _TOTP_FERNET_READY:
        _TOTP_FERNET_READY = True
        _TOTP_FERNET, _TOTP_PROBLEM = None, None
        raw = os.environ.get("TOTP_ENCRYPTION_KEY", "").strip()
        if not raw:
            _TOTP_PROBLEM = "TOTP_ENCRYPTION_KEY no está configurada"
        else:
            try:
                from cryptography.fernet import Fernet
                _TOTP_FERNET = Fernet(raw.encode("ascii"))
            except Exception as exc:
                # Solo el tipo: el mensaje de Fernet/base64 puede citar la clave mal formada.
                _TOTP_PROBLEM = f"TOTP_ENCRYPTION_KEY es inválida ({exc_label(exc)})"
    return _TOTP_FERNET


def _totp_plaintext_allowed() -> bool:
    """Solo desarrollo/pruebas y solo con la bandera explícita; nunca en producción."""
    return (not _is_production()
            and os.environ.get("TOTP_ALLOW_PLAINTEXT", "").strip().lower() in ("1", "true", "yes"))


def _totp_key_error() -> RuntimeError:
    return RuntimeError(
        f"{_TOTP_PROBLEM}. Sin cifrado en reposo no se guardan secretos TOTP: quien leyera "
        f"la base o un respaldo clonaría el 2FA de todos. {_TOTP_KEY_HOWTO}"
    )


def require_totp_encryption() -> None:
    """Se llama al arrancar: sin llave válida el servicio no sube (ver arriba)."""
    if _totp_cipher() is not None:
        return
    if _totp_plaintext_allowed():
        logger.warning("[2fa] TOTP_ALLOW_PLAINTEXT activo: los secretos TOTP se guardan SIN "
                       "cifrar (solo desarrollo/pruebas; en producción se ignora).")
        return
    raise _totp_key_error()


def _totp_encrypt(secret: str | None) -> str | None:
    """Texto cifrado listo para guardar. Sin llave NUNCA devuelve el secreto en claro
    (salvo la bandera de desarrollo): lanza en vez de degradar en silencio."""
    if not secret:
        return None
    cipher = _totp_cipher()
    if cipher is None:
        if _totp_plaintext_allowed():
            return secret
        raise _totp_key_error()
    return cipher.encrypt(secret.encode("ascii")).decode("ascii")


def _totp_decrypt(stored: str | None) -> str | None:
    """Secreto en claro a partir de lo guardado.

    Tolera las filas heredadas sin cifrar para no dejar fuera a quien ya tenía
    2FA activo antes de esta migración: si no descifra, se asume que el valor ya
    era el secreto en claro. Un texto cifrado con otra clave cae en esa rama y
    falla después en _b32_decode, así que no abre ningún atajo de verificación.
    """
    if not stored:
        return None
    cipher = _totp_cipher()
    if cipher is not None:
        try:
            return cipher.decrypt(stored.encode("ascii")).decode("ascii")
        except Exception:
            pass
    return stored


def _encrypt_legacy_totp_secrets() -> None:
    """Cifra de una vez las filas que quedaron en claro. Idempotente."""
    if _totp_cipher() is None:
        return
    scope = get_session()
    session = next(scope)
    try:
        migrated = 0
        for cred in session.execute(select(TotpCredential)).scalars().all():
            changed = False
            for field in ("secret", "pending_secret"):
                value = getattr(cred, field)
                if not value:
                    continue
                # Ya cifrado si descifra limpio; si no, es una fila heredada.
                try:
                    _TOTP_FERNET.decrypt(value.encode("ascii"))
                    continue
                except Exception:
                    pass
                setattr(cred, field, _totp_encrypt(value))
                changed = True
            if changed:
                migrated += 1
        if migrated:
            session.commit()
            logger.warning("[2fa] %s credencial(es) TOTP cifradas en reposo.", migrated)
    except Exception as exc:
        session.rollback()
        logger.error("[2fa] no se pudieron cifrar los secretos heredados (%s).", exc_label(exc))
    finally:
        session.close()


# El actor de una acción administrativa (`; by=<correo>`) no debe llegar al usuario afectado: `detail`
# sale tal cual en /api/account/export. Las filas nuevas ya no lo llevan; esto cubre las que quedaron.
_ACTOR_RE = re.compile(r";\s*by=[^;]*")


def _public_activity_detail(detail: str | None) -> str | None:
    """`detail` de SecurityActivity sin el actor, para mostrarlo al propio usuario."""
    return _ACTOR_RE.sub("", detail) if detail else detail


def _scrub_actor_from_activity() -> None:
    """Reescribe una vez las filas históricas con el correo del administrador en `detail`. Idempotente."""
    scope = get_session()
    session = next(scope)
    try:
        cambiadas = 0
        for row in session.execute(
            select(SecurityActivity).where(SecurityActivity.detail.like("%by=%"))
        ).scalars().all():
            limpio = _public_activity_detail(row.detail)
            if limpio != row.detail:
                row.detail = limpio
                cambiadas += 1
        if cambiadas:
            session.commit()
            logger.warning("[admin] %s registro(s) de actividad sin el correo del administrador.", cambiadas)
    except Exception as exc:  # noqa: BLE001
        session.rollback()
        logger.error("[admin] no se pudo limpiar el actor del historial (%s).", exc_label(exc))
    finally:
        session.close()


def _hotp(secret: str, counter: int) -> str | None:
    key = _b32_decode(secret)
    if not key:
        return None
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (
        (digest[offset] & 0x7F) << 24
        | (digest[offset + 1] & 0xFF) << 16
        | (digest[offset + 2] & 0xFF) << 8
        | (digest[offset + 3] & 0xFF)
    ) % 1_000_000
    return f"{code:06d}"


# Anti-replay del TOTP: un código ya usado no vale otra vez dentro de su ventana de ~90 s (±1 paso de
# 30 s). Sin esto, quien viera el código en un hombro/captura/log podía reutilizarlo. Guarda el último
# paso aceptado por cuenta y propósito, EN MEMORIA (una sola instancia en Railway): un reinicio reabre
# la ventana de 90 s. Persistirlo en Postgres (columna last_step) lo haría resistente a reinicios y a
# varias instancias; queda como siguiente paso.
_totp_last_step: dict[str, int] = {}
_totp_state_lock = threading.Lock()
_TOTP_LAST_STEP_MAX = 20_000


def _verify_totp(secret: str, token: str, uid: str | None = None, purpose: str = "main") -> bool:
    token = (token or "").strip()
    if len(token) != 6 or not token.isdigit():
        return False
    counter = int(time.time() // 30)
    for drift in (-1, 0, 1):  # tolera reloj desfasado ±30 s
        step = counter + drift
        expected = _hotp(secret, step)
        if expected and hmac.compare_digest(expected, token):
            if uid is None:
                return True
            # La clave incluye una huella del SECRETO: dar de alta un autenticador nuevo (otro secreto) en
            # el mismo paso de 30 s que el anterior no es un replay y no debe rechazarse.
            key = f"{uid}|{purpose}|{hashlib.sha256(secret.encode()).hexdigest()[:12]}"
            with _totp_state_lock:
                if step <= _totp_last_step.get(key, -1):
                    return False  # replay: este paso (o uno posterior) ya se aceptó
                _totp_last_step.pop(key, None)
                _totp_last_step[key] = step
                while len(_totp_last_step) > _TOTP_LAST_STEP_MAX:  # cota de memoria: sale el más antiguo
                    _totp_last_step.pop(next(iter(_totp_last_step)))
            return True
    return False


# Los códigos de respaldo descargables se retiraron: quien pierde el autenticador lo recupera por correo (api.py, /api/2fa/recovery/*).
# La tabla totp_backup_codes queda solo con filas heredadas, que ya no se aceptan en ningún sitio y se borran al desactivar el 2FA.


# Token de sesión "2FA verificado": prueba que el usuario pasó el segundo factor.
# Se exige en los endpoints de datos cuando la cuenta tiene 2FA activo, de modo
# que tener solo la contraseña (token Firebase) NO basta para leer/escribir datos.
# 7 días fijos desde que se verifica el código en ese dispositivo: el usuario solo
# lo re-escribe una vez por semana y por dispositivo. Mantener alineado con
# TRUSTED_DEVICE_TTL_MS (login.js) y el atajo de confianza de main.js.
_TWOFA_TTL_SECONDS = 7 * 24 * 3600


def _twofa_signing_key() -> bytes:
    # Falla cerrado y SIN fallback: los tokens de sesión 2FA se firman SOLO con
    # TWOFA_SECRET. Antes caía a FIREBASE_SERVICE_ACCOUNT_JSON, y entonces filtrar la
    # llave de la cuenta de servicio (que ya da control total de Firebase) además
    # permitía falsificar tokens 2FA de cualquier usuario. Una llave, un propósito.
    raw = os.environ.get("TWOFA_SECRET", "").strip()
    if not raw:
        raise RuntimeError(
            "TWOFA_SECRET no está configurada: es la clave que firma los tokens de sesión 2FA "
            "y debe ser un valor propio (por ejemplo: python -c \"import secrets; "
            "print(secrets.token_urlsafe(48))\"), distinto de cualquier otra credencial."
        )
    return hashlib.sha256(raw.encode("utf-8")).digest()


def require_twofa_secret() -> None:
    """Se llama al arrancar: sin TWOFA_SECRET fallaría cada verificación 2FA en tiempo
    de ejecución (usuarios fuera en pleno login); mejor que el despliegue no suba."""
    _twofa_signing_key()


def issue_2fa_token(uid: str) -> str:
    exp = int(time.time()) + _TWOFA_TTL_SECONDS
    payload = f"{uid}:{exp}"
    sig = hmac.new(_twofa_signing_key(), payload.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{payload}:{sig}".encode()).decode("ascii")


def verify_2fa_token(raw_token: str, uid: str) -> bool:
    if not raw_token:
        return False
    try:
        decoded = base64.urlsafe_b64decode(raw_token.encode()).decode("utf-8")
        token_uid, exp_str, sig = decoded.rsplit(":", 2)
        if token_uid != uid or int(exp_str) < int(time.time()):
            return False
        expected = hmac.new(
            _twofa_signing_key(), f"{token_uid}:{exp_str}".encode(), hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, sig)
    except Exception:
        return False


# ── Beta cerrada (allowlist) ──────────────────────────────────────────────────
# Mientras BETA_CLOSED esté activo (def. cerrada), solo los correos en la tabla
# beta_allowlist —más admins y exentos— pueden usar la app. Para abrir a GA basta
# definir BETA_CLOSED=0 en el entorno; no requiere cambios de código.
BETA_CLOSED = os.environ.get("BETA_CLOSED", "1").strip().lower() not in ("0", "false", "no", "off")

# Admins y la cuenta demo nunca quedan fuera de la beta.
_BETA_EXEMPT_EMAILS = {
    e.strip().lower()
    for e in (
        os.environ.get("ADMIN_EMAILS", "")
        + "," + os.environ.get("EMAIL_VERIFY_EXEMPT_EMAILS", "demo@blackportfolio.ai")
    ).split(",")
    if e.strip()
}


# Estados de suscripción con derecho vivo al producto (los mismos que _LIVE_SUBSCRIPTION_STATES de la API).
_PAID_BILLING_STATES = {"active", "trialing", "past_due"}


def has_paid_entitlement(user: "AppUser | None") -> bool:
    """¿Tiene un plan de pago VIVO? El plan manda en Postgres (lo escribe /confirm o el webhook firmado de Stripe, nunca el
    cliente) y un acceso de beta con caducidad (billingStatus="beta") no cuenta: ese entra por la allowlist."""
    if user is None or normalize_plan(user.plan) == "Explorer":
        return False
    return (user.profile_data or {}).get("billingStatus") in _PAID_BILLING_STATES


def is_beta_allowed(session: Session, email: str | None, is_admin: bool = False, uid: str | None = None) -> bool:
    if not BETA_CLOSED or is_admin:   # un administrador (claim o correo de ADMIN_EMAILS) nunca queda fuera
        return True
    em = (email or "").strip().lower()
    if em:
        if em in _BETA_EXEMPT_EMAILS:
            return True
        if session.get(BetaAllowlist, em) is not None:
            return True
    # Quien PAGA es cliente, no invitado: cobrarle y luego devolverle 403 beta_closed al entrar (BLK-1 de la auditoría) era
    # peor que no cobrar. El correo no basta para encontrarlo (puede cambiar en Firebase); la cuenta sí.
    return bool(uid) and has_paid_entitlement(session.get(AppUser, uid))


def allow_paying_customer(session: Session, email: str | None, plan: str | None = None) -> None:
    """Da de alta a un cliente de pago en la allowlist (idempotente, sin commit: lo hace quien llama). Complementa a
    has_paid_entitlement: si la suscripción termina, el cliente conserva el acceso a SU portafolio (exportar, borrar la
    cuenta) en vez de quedar fuera de la app con sus datos adentro."""
    em = (email or "").strip().lower()
    if not em or em in _BETA_EXEMPT_EMAILS:
        return
    values = {
        "email": em, "added_by": "stripe", "created_at": utc_now(),
        "note": f"cliente de pago ({plan})"[:200] if plan else "cliente de pago",
    }
    dialect = session.get_bind().dialect.name
    if dialect in ("postgresql", "sqlite"):
        # ON CONFLICT DO NOTHING: /confirm y el webhook llegan casi a la vez y ambos insertarían la misma clave.
        insert = _pg_insert if dialect == "postgresql" else _sqlite_insert
        session.execute(insert(BetaAllowlist).values(**values).on_conflict_do_nothing(index_elements=["email"]))
    elif session.get(BetaAllowlist, em) is None:
        session.add(BetaAllowlist(**values))


def _release_connection(session: Session) -> None:
    """Las dependencias de autenticación solo LEEN (allowlist, credencial TOTP). Un Session.get abre una transacción y la
    sesión se queda con la conexión del pool hasta cerrarse, o sea hasta que TERMINA la respuesta: en una ruta de mercado de
    10-20 s, 30 peticiones lentas dejaban el pool de 30 conexiones «idle in transaction» y bloqueaban login, Stripe y 2FA.
    rollback() la devuelve al pool ya; la sesión sigue usable (la siguiente consulta abre otra transacción)."""
    try:
        session.rollback()
    except Exception:  # noqa: BLE001 — soltar la conexión es una mejora, nunca debe tumbar la petición
        pass


def _enforce_2fa(session: Session, token: dict[str, Any], x_2fa_token: str | None) -> None:
    """Si la cuenta tiene 2FA activo, exige un token de sesión 2FA válido.
    Las cuentas sin 2FA pasan sin fricción."""
    cred = session.get(TotpCredential, token["uid"])
    if cred and cred.enabled:
        if not verify_2fa_token(x_2fa_token or "", token["uid"]):
            raise HTTPException(status_code=403, detail="2fa_required")


def require_2fa(
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
    x_2fa_token: str | None = Header(default=None, alias="X-2FA-Token"),
) -> dict[str, Any]:
    """Como verify_firebase_user, pero si la cuenta tiene 2FA activo exige además
    un token de sesión 2FA válido. Cuentas sin 2FA pasan sin fricción. Además, si
    la beta está cerrada, exige que el correo esté en la allowlist."""
    _enforce_2fa(session, token, x_2fa_token)
    allowed = is_beta_allowed(session, token.get("email"), is_admin_token(token), token.get("uid"))
    _release_connection(session)
    if not allowed:
        raise HTTPException(status_code=403, detail="beta_closed")
    return token


def require_2fa_billing(
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
    x_2fa_token: str | None = Header(default=None, alias="X-2FA-Token"),
) -> dict[str, Any]:
    """El segundo factor SIN el gate de beta cerrada, para las rutas de cobro.

    Contratar es una vía de entrada legítima, así que no puede depender de estar
    ya en la allowlist. Y al revés importa todavía más: quien perdiera el acceso
    a la beta con una suscripción viva tiene que poder entrar al portal de Stripe
    a cancelarla; bloquearlo ahí lo dejaría pagando sin forma de parar.
    """
    _enforce_2fa(session, token, x_2fa_token)
    _release_connection(session)   # el resto de la ruta habla con Stripe: sin conexión retenida mientras tanto
    return token


# Cuentas exentas de la verificación de email (cuenta demo, soporte). Los inicios
# con Google ya llegan con email_verified=True; esto solo cubre email/contraseña.
_VERIFY_EXEMPT_EMAILS = {
    e.strip().lower()
    for e in os.environ.get("EMAIL_VERIFY_EXEMPT_EMAILS", "demo@blackportfolio.ai").split(",")
    if e.strip()
}


def has_verified_email(token: dict[str, Any]) -> bool:
    """¿El correo está verificado (o es una cuenta exenta: demo, soporte)? Sin lanzar nada."""
    return bool(token.get("email_verified")) or (token.get("email") or "").lower() in _VERIFY_EXEMPT_EMAILS


def require_verified_email(token: dict[str, Any] = Depends(require_2fa)) -> dict[str, Any]:
    """Como require_2fa, pero además exige que el correo esté verificado. Bloquea
    las escrituras y funciones premium hasta confirmar el email (anti-spam/abuso)."""
    if token.get("email_verified") or (token.get("email") or "").lower() in _VERIFY_EXEMPT_EMAILS:
        return token
    raise HTTPException(status_code=403, detail="email_verification_required")


def require_verified_session(
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Sesión de Firebase + correo verificado + beta abierta (o correo en la allowlist).

    Es el guardia de las rutas de datos de mercado (_REQUIRE_LOGIN en la API), varias de las
    cuales gastan cuota de proveedores de pago (RapidAPI, Pexels, Banxico). Con la API key
    pública de Firebase cualquiera crea cuentas desechables en segundos; sin este guardia
    cada una podía consumir esas cuotas sin verificar siquiera su correo ni estar en la beta.

    NO exige el segundo factor, a propósito: el 2FA protege los datos de la cuenta y estas
    rutas devuelven datos públicos de mercado; Campo las llama solo con el Bearer de Firebase
    (sin X-2FA-Token) y exigírselo las apagaría para todo usuario con 2FA."""
    if not (token.get("email_verified") or (token.get("email") or "").lower() in _VERIFY_EXEMPT_EMAILS):
        raise HTTPException(status_code=403, detail="email_verification_required")
    allowed = is_beta_allowed(session, token.get("email"), is_admin_token(token), token.get("uid"))
    _release_connection(session)   # las rutas de mercado esperan a Yahoo/RapidAPI: no se retiene la conexión durante la espera
    if not allowed:
        raise HTTPException(status_code=403, detail="beta_closed")
    return token


def require_plan(*allowed_plans: str) -> Callable:
    allowed = {normalize_plan(plan) for plan in allowed_plans}

    def dependency(
        token: dict[str, Any] = Depends(require_verified_email),
        session: Session = Depends(get_session),
    ) -> dict[str, Any]:
        user = upsert_user(session, token)
        session.commit()
        if normalize_plan(user.plan) not in allowed:
            raise HTTPException(status_code=403, detail="Tu plan no incluye esta funcion.")
        return token

    return dependency


def current_plan(
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
) -> str:
    """Dependencia de IA: exige email verificado (cualquier plan) y devuelve el
    plan normalizado del usuario, para elegir el modelo de OpenRouter por plan.
    La cuenta demo es pública: no puede gastar crédito de IA (ensure_writable_account)."""
    ensure_writable_account(token)
    user = upsert_user(session, token)
    session.commit()
    return normalize_plan(user.plan)


def current_ai_user(
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Dependencia de IA: usuario con email verificado + plan normalizado.
    Devuelve uid y plan para aplicar cuota diaria y elegir modelo por plan.
    La cuenta demo (contraseña/uso públicos) no puede consumir crédito de OpenRouter
    ni contaminar la caché de IA: 403 antes de tocar cuota o proveedor."""
    ensure_writable_account(token)
    user = upsert_user(session, token)
    session.commit()
    admin_models.touch_activity(session, token["uid"], normalize_plan(user.plan))   # actividad del día para el panel (no es demo: ya se rechazó)
    return {"uid": token["uid"], "plan": normalize_plan(user.plan)}


def _claim_ai_usage(session: Session, uid: str, day: str, now: datetime, limit: int) -> bool:
    """Suma 1 al contador del día SOLO si aún está por debajo del tope, en una sola
    sentencia. Leer el contador, compararlo y escribirlo en pasos separados dejaba que
    N peticiones simultáneas vieran todas "quedan usos" y pasaran todas: el límite
    diario (que existe para acotar el gasto en OpenRouter) se excedía a voluntad.

    PostgreSQL y SQLite: INSERT … ON CONFLICT DO UPDATE … WHERE count < tope. La base
    serializa los conflictos sobre la fila y reevalúa el WHERE tras el bloqueo; si no
    se cumple no toca nada (rowcount 0). Otros motores: SELECT … FOR UPDATE."""
    dialect = session.get_bind().dialect.name
    if dialect in ("postgresql", "sqlite"):
        insert = _pg_insert if dialect == "postgresql" else _sqlite_insert
        stmt = insert(AiUsage).values(firebase_uid=uid, day=day, count=1, updated_at=now)
        stmt = stmt.on_conflict_do_update(
            index_elements=["firebase_uid", "day"],
            set_={"count": AiUsage.count + 1, "updated_at": now},
            where=AiUsage.count < limit,
        )
        return session.execute(stmt).rowcount == 1
    row = session.execute(
        select(AiUsage).where(AiUsage.firebase_uid == uid, AiUsage.day == day).with_for_update()
    ).scalar_one_or_none()
    if row is None:
        session.add(AiUsage(firebase_uid=uid, day=day, count=1, updated_at=now))
        session.flush()
        return True
    if row.count >= limit:
        return False
    row.count += 1
    row.updated_at = now
    return True


def consume_ai_quota(session: Session, uid: str, plan: str) -> int:
    """Consume 1 llamada de la cuota diaria de IA del usuario. Devuelve cuántas
    le quedan; lanza 429 si la cuota del día está agotada. Atómica: ver _claim_ai_usage."""
    limit = ai_daily_limit(plan)
    now = utc_now()
    day = now.strftime("%Y-%m-%d")
    if limit <= 0 or not _claim_ai_usage(session, uid, day, now, limit):
        session.rollback()  # suelta el bloqueo de la fila
        raise HTTPException(
            status_code=429,
            detail=(
                f"Alcanzaste el límite diario de análisis con IA de tu plan ({limit}/día). "
                "Vuelve mañana o mejora tu plan para ampliar la cuota."
            ),
        )
    used = session.execute(
        select(AiUsage.count).where(AiUsage.firebase_uid == uid, AiUsage.day == day)
    ).scalar_one()
    session.commit()
    return limit - used


AI_CACHE_TTL_SECONDS = int(os.environ.get("AI_CACHE_TTL_SECONDS", str(24 * 3600)))


def ai_cache_get(session: Session, cache_key: str) -> dict[str, Any] | None:
    row = session.get(AiCache, cache_key)
    if row is None:
        return None
    created = row.created_at
    if created is not None and created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    if created is None or (utc_now() - created).total_seconds() > AI_CACHE_TTL_SECONDS:
        session.delete(row)
        session.commit()
        return None
    # Ahorro de IA: cada acierto se cuenta (el panel lo multiplica por el costo medio de una llamada).
    row.hit_count = (row.hit_count or 0) + 1
    row.last_hit_at = utc_now()
    session.commit()
    return {"text": row.text, "model": row.model}


def ai_cache_put(session: Session, cache_key: str, model: str | None, text: str, uid: str | None = None) -> None:
    now = utc_now()
    row = session.get(AiCache, cache_key)
    if row is None:
        session.add(AiCache(cache_key=cache_key, model=(model or "")[:120], text=text, created_at=now, firebase_uid=uid))
    else:
        row.model = (model or "")[:120]
        row.text = text
        row.created_at = now
        if uid:
            row.firebase_uid = uid
    session.commit()


class TotpCodeBody(BaseModel):
    code: str = ""


class TotpMigrateBody(BaseModel):
    secret: str = ""


# Freno de fuerza bruta por CUENTA para códigos TOTP/backup. El rate limit por IP
# no basta: un atacante distribuido (o falsificando X-Forwarded-For) lo evade.
# Ventana deslizante en memoria (una sola instancia en Railway): tras
# _TOTP_MAX_FAILURES fallos en _TOTP_WINDOW_SECONDS se responde 429 hasta que la
# ventana expira. Un código correcto resetea el contador, así que un usuario
# legítimo con typos nunca queda bloqueado de forma permanente.
_TOTP_MAX_FAILURES = 8
_TOTP_WINDOW_SECONDS = 10 * 60
_totp_failures: dict[str, list[float]] = {}


def _totp_guard(uid: str) -> None:
    now = time.time()
    with _totp_state_lock:
        fails = [t for t in _totp_failures.get(uid, []) if now - t < _TOTP_WINDOW_SECONDS]
        if fails:
            _totp_failures[uid] = fails
        else:
            _totp_failures.pop(uid, None)
    if len(fails) >= _TOTP_MAX_FAILURES:
        raise HTTPException(
            status_code=429,
            detail="Demasiados intentos fallidos. Espera unos minutos e intenta de nuevo.",
        )


_TOTP_FAILURES_MAX_ENTRIES = 10_000


def _totp_fail(uid: str) -> None:
    now = time.time()
    with _totp_state_lock:
        if len(_totp_failures) >= _TOTP_FAILURES_MAX_ENTRIES:  # cota de memoria ante abuso masivo
            # Antes se hacía `.clear()`: bastaba llenar la tabla con 10 000 cuentas para BORRAR los
            # bloqueos activos de todas (incluida la víctima de un ataque en curso). Ahora salen primero
            # las entradas cuya ventana ya expiró y, si hace falta, las de menos fallos y más antiguas;
            # los bloqueos vigentes (>= _TOTP_MAX_FAILURES) son lo último que se expulsa.
            for k in [k for k, v in _totp_failures.items() if not v or now - v[-1] >= _TOTP_WINDOW_SECONDS]:
                _totp_failures.pop(k, None)
            if len(_totp_failures) >= _TOTP_FAILURES_MAX_ENTRIES:
                order = sorted(
                    _totp_failures,
                    key=lambda k: (len(_totp_failures[k]) >= _TOTP_MAX_FAILURES, _totp_failures[k][-1]),
                )
                for k in order[: max(1, _TOTP_FAILURES_MAX_ENTRIES // 10)]:
                    _totp_failures.pop(k, None)
        _totp_failures.setdefault(uid, []).append(now)


def _totp_ok(uid: str) -> None:
    with _totp_state_lock:
        _totp_failures.pop(uid, None)


twofa_router = APIRouter(prefix="/api/2fa", tags=["2fa"])


@twofa_router.get("/status")
def twofa_status(
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    cred = session.get(TotpCredential, token["uid"])
    return {"enabled": bool(cred and cred.enabled)}


_TWOFA_ALREADY_ON = "El 2FA ya está activo en esta cuenta. Para cambiar de autenticador, desactívalo primero con un código."


@twofa_router.post("/setup")
@limiter.limit("10/minute")
def twofa_setup(
    request: Request,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    uid = token["uid"]
    cred = session.get(TotpCredential, uid)
    # Con 2FA ya activo NO se puede iniciar otro alta: /setup + /verify-setup solo piden la sesión de
    # Firebase, así que con solo la contraseña se reemplazaba el autenticador del dueño y se obtenía un
    # token 2FA nuevo (bypass total, auditoría nov-2026). Para cambiar de autenticador: /disable (pide
    # código o código del autenticador, o el enlace por correo si lo perdió) y luego alta nueva.
    if cred is not None and cred.enabled:
        raise HTTPException(status_code=409, detail=_TWOFA_ALREADY_ON)
    secret = _generate_totp_secret()
    now = utc_now()
    if cred is None:
        cred = TotpCredential(
            firebase_uid=uid, secret=None, pending_secret=_totp_encrypt(secret),
            enabled=False, created_at=now, updated_at=now,
        )
        session.add(cred)
    else:
        cred.pending_secret = _totp_encrypt(secret)
        cred.updated_at = now
    session.commit()
    label = token.get("email") or uid
    uri = (
        f"otpauth://totp/Portify:{quote(label)}?secret={secret}"
        f"&issuer=Portify&algorithm=SHA1&digits=6&period=30"
    )
    manual = " ".join(secret[i:i + 4] for i in range(0, len(secret), 4))
    return {"otpauthUri": uri, "manualKey": manual}


@twofa_router.post("/verify-setup")
@limiter.limit("5/minute")
def twofa_verify_setup(
    request: Request,
    body: TotpCodeBody,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    uid = token["uid"]
    _totp_guard(uid)
    cred = session.get(TotpCredential, uid)
    if cred is not None and cred.enabled:
        raise HTTPException(status_code=409, detail=_TWOFA_ALREADY_ON)  # defensa en profundidad: nunca reemplaza un secreto activo
    if not cred or not cred.pending_secret:
        raise HTTPException(status_code=400, detail="Sin proceso de activación pendiente. Reinícialo.")
    if not _verify_totp(_totp_decrypt(cred.pending_secret), body.code, uid, "setup"):
        _totp_fail(uid)
        raise HTTPException(status_code=400, detail="Código incorrecto. Intenta de nuevo.")
    _totp_ok(uid)
    cred.secret = cred.pending_secret
    cred.pending_secret = None
    cred.enabled = True
    cred.updated_at = utc_now()
    session.add(SecurityActivity(
        firebase_uid=uid, event="2fa_enabled", detail="totp", created_at=utc_now(),
    ))
    session.execute(delete(TotpBackupCode).where(TotpBackupCode.firebase_uid == uid))   # restos de la época de los códigos
    session.commit()
    return {"ok": True, "token": issue_2fa_token(uid)}


@twofa_router.post("/verify")
@limiter.limit("5/minute")
def twofa_verify(
    request: Request,
    body: TotpCodeBody,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    uid = token["uid"]
    _totp_guard(uid)
    cred = session.get(TotpCredential, uid)
    if not cred or not cred.enabled or not cred.secret:
        raise HTTPException(status_code=400, detail="2FA no está activo en esta cuenta.")
    if _verify_totp(_totp_decrypt(cred.secret), body.code, uid):
        _totp_ok(uid)
        return {"valid": True, "token": issue_2fa_token(uid)}
    _totp_fail(uid)
    return {"valid": False}


@twofa_router.post("/disable")
@limiter.limit("5/minute")
def twofa_disable(
    request: Request,
    body: TotpCodeBody,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    uid = token["uid"]
    _totp_guard(uid)
    cred = session.get(TotpCredential, uid)
    if not cred or not cred.enabled or not cred.secret:
        raise HTTPException(status_code=400, detail="No hay 2FA activo.")
    if not _verify_totp(_totp_decrypt(cred.secret), body.code, uid):
        _totp_fail(uid)
        raise HTTPException(status_code=400, detail="Código incorrecto. Intenta de nuevo.")
    _totp_ok(uid)
    cred.secret = None
    cred.pending_secret = None
    cred.enabled = False
    cred.updated_at = utc_now()
    session.execute(delete(TotpBackupCode).where(TotpBackupCode.firebase_uid == uid))
    session.add(SecurityActivity(
        firebase_uid=uid, event="2fa_disabled", detail="totp", created_at=utc_now(),
    ))
    session.commit()
    return {"ok": True}


@twofa_router.post("/migrate")
@limiter.limit("5/minute")
def twofa_migrate(
    request: Request,
    body: TotpMigrateBody,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    """Importa el secreto TOTP heredado del doc Firestore al servidor, una sola vez.
    El cliente envía el secreto que ya tenía (y luego lo borra de Firestore)."""
    ensure_writable_account(token)
    uid = token["uid"]
    cred = session.get(TotpCredential, uid)
    if cred and cred.enabled:
        return {"ok": True, "enabled": True}  # ya migrado
    secret = (body.secret or "").strip().upper().replace(" ", "")
    if not secret or _b32_decode(secret) is None:
        raise HTTPException(status_code=400, detail="Secreto inválido.")
    now = utc_now()
    if cred is None:
        cred = TotpCredential(
            firebase_uid=uid, secret=_totp_encrypt(secret), pending_secret=None,
            enabled=True, created_at=now, updated_at=now,
        )
        session.add(cred)
    else:
        cred.secret = _totp_encrypt(secret)
        cred.pending_secret = None
        cred.enabled = True
        cred.updated_at = now
    session.add(SecurityActivity(
        firebase_uid=uid, event="2fa_migrated", detail="from_firestore", created_at=now,
    ))
    session.commit()
    return {"ok": True, "enabled": True}


class PortfolioWrite(BaseModel):
    portfolios: list[dict[str, Any]]
    source: str = "app"
    # Version del snapshot que el cliente leyo en su bootstrap. Si el servidor ya
    # avanzo (otra pestana/dispositivo guardo despues), la escritura se rechaza con
    # 409 en vez de sobreescribir lo nuevo con una copia vieja. Las migraciones la
    # omiten a proposito (sobreescriben de forma deliberada).
    baseVersion: int | None = None


router = APIRouter(prefix="/api/account", tags=["account"])


@router.get("/bootstrap")
def account_bootstrap(
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    user = upsert_user(session, token)
    snapshot = session.get(PortfolioSnapshot, token["uid"])
    session.commit()
    demo = is_demo_account(token)
    if not demo:
        # Actividad real del día (DAU/WAU/MAU y cohortes del panel): una fila por usuario y día, sin eventos ni montos.
        admin_models.touch_activity(session, user.firebase_uid, normalize_plan(user.plan))
    portfolios = snapshot.data if snapshot else None
    seeded = False
    if demo and not portfolios:   # demo sin datos guardados: portafolios de ejemplo (no se guardan; la cuenta es de solo lectura)
        portfolios, seeded = demo_seed_portfolios(), True
    profile = user.profile_data or {}
    return {
        "user": {
            "id": user.firebase_uid,
            "email": user.email,
            "displayName": user.display_name,
            "emailVerified": user.email_verified,
            "role": user.role,
            "plan": user.plan,
            # Estado de cobro para Ajustes → Plan y facturación: decide si se ofrece contratar
            # (Checkout) o gestionar/cambiar (portal de Stripe). Sin ids de Stripe: solo banderas.
            "billing": {
                "status": profile.get("billingStatus"),
                "cycle": profile.get("billingCycle"),
                "currentPeriodEnd": profile.get("billingCurrentPeriodEnd"),
                "cancelAtPeriodEnd": bool(profile.get("cancelAtPeriodEnd")),
                "hasCustomer": bool(profile.get("stripeCustomerId")),
                "hasSubscription": bool(profile.get("stripeSubscriptionId"))
                                   and profile.get("billingStatus") in ("active", "trialing", "past_due"),
            },
            # el cliente ya no adivina si es la cuenta demo (antes dependía de un dato en localStorage que solo
            # existía si ESTE navegador había creado la cuenta): solo lectura y sin alta obligatoria de 2FA
            "isDemo": demo,
            # el servidor es la fuente de verdad de los avisos por correo (opt-in): Ajustes lo mostraba desde localStorage y
            # en otro navegador o tras limpiar datos aparecía «Apagados» aunque estuvieran activos
            "commsOptIn": profile.get("commsOptIn") is True,
        },
        "portfolios": portfolios,
        "portfolioChecksum": None if seeded else (snapshot.checksum if snapshot else None),
        "portfolioVersion": 0 if seeded else (snapshot.version if snapshot else 0),
        "portfolioSource": "demo-seed" if seeded else (snapshot.source if snapshot else None),
    }


# Forma máxima de un snapshot de portafolios. `sanitize_portfolios` es fail-open a propósito (no rechaza
# esquemas viejos), así que sin esto un cliente podía guardar JSON de 12 000 niveles de profundidad o
# millones de nodos dentro del tope de bytes, y cada lectura/escritura posterior lo recorría entero.
_PF_MAX_PORTFOLIOS = 200
_PF_MAX_POSITIONS = 5000        # por portafolio
_PF_MAX_TRANSACTIONS = 20000    # por portafolio
_PF_MAX_DEPTH = 12
_PF_MAX_NODES = 200_000


def _check_portfolio_shape(portfolios: list[Any]) -> None:
    def too_complex():
        return HTTPException(status_code=413, detail="El portafolio es demasiado grande o complejo para guardarse.")

    if len(portfolios) > _PF_MAX_PORTFOLIOS:
        raise too_complex()
    for p in portfolios:
        if isinstance(p, dict):
            if len(p.get("positions") or []) > _PF_MAX_POSITIONS or len(p.get("transactions") or []) > _PF_MAX_TRANSACTIONS:
                raise too_complex()
    # Recorrido iterativo (no recursivo: la profundidad es justo lo que se limita).
    stack: list[tuple[Any, int]] = [(portfolios, 0)]
    nodes = 0
    while stack:
        node, depth = stack.pop()
        nodes += 1
        if nodes > _PF_MAX_NODES or depth > _PF_MAX_DEPTH:
            raise too_complex()
        if isinstance(node, dict):
            stack.extend((v, depth + 1) for v in node.values())
        elif isinstance(node, list):
            stack.extend((v, depth + 1) for v in node)


@router.put("/portfolios")
@limiter.limit("60/minute")
def replace_portfolios(
    request: Request,
    payload: PortfolioWrite,
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    _check_portfolio_shape(payload.portfolios)
    encoded_size = len(json.dumps(payload.portfolios, ensure_ascii=False).encode("utf-8"))
    if encoded_size > 5 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="El portafolio excede el limite de 5 MB.")

    uid = token["uid"]
    current_time = utc_now()
    user = upsert_user(session, token)
    # Saneado ANTES del checksum: lo que se guarda y lo que se firma tienen que
    # ser lo mismo, o el 409 por version se dispararia solo (P0.1).
    sanitize_portfolios(payload.portfolios)
    checksum = portfolio_checksum(payload.portfolios)
    snapshot = session.get(PortfolioSnapshot, uid)

    # Control de concurrencia: sin esto, la ultima escritura gana a ciegas y una
    # pestana con datos viejos borra posiciones que el usuario nunca elimino.
    # Si el checksum coincide la escritura es un no-op, asi que no hay conflicto.
    if (
        snapshot is not None
        and payload.baseVersion is not None
        and snapshot.checksum != checksum
        and snapshot.version != payload.baseVersion
    ):
        raise HTTPException(status_code=409, detail="portfolio_version_conflict")

    # Fail-closed: un cliente que no manda version no puede demostrar que su copia
    # esta al dia, y escribir a ciegas es justo lo que borro posiciones. Se permite
    # sin version solo cuando no hay nada que pisar (primer guardado), cuando la
    # migracion sobreescribe a proposito, o cuando el guardado no cambia nada.
    if (
        snapshot is not None
        and payload.baseVersion is None
        and snapshot.checksum != checksum
        and not payload.source.startswith("migration")
    ):
        raise HTTPException(status_code=409, detail="portfolio_version_required")

    # La cuenta de administrador (cuenta maestra) no tiene tope de portafolios ni de
    # posiciones, sea cual sea el plan guardado: el plan es para clientes.
    if str(getattr(user, "role", "") or "").strip().lower() == "admin":
        limits = {"max_portfolios": None, "max_positions": None}
    else:
        limits = PLAN_LIMITS[normalize_plan(user.plan)]
    existing_portfolios = snapshot.data if snapshot and isinstance(snapshot.data, list) else []
    existing_count = len(existing_portfolios)
    incoming_count = len(payload.portfolios)
    max_portfolios = limits["max_portfolios"]
    if max_portfolios is not None and incoming_count > max(max_portfolios, existing_count):
        raise HTTPException(status_code=403, detail=f"Tu plan permite hasta {max_portfolios} portafolio(s).")

    max_positions = limits["max_positions"]
    if max_positions is not None:
        existing_by_id = {
            str(portfolio.get("id", "")): len(portfolio.get("positions") or [])
            for portfolio in existing_portfolios
        }
        for portfolio in payload.portfolios:
            position_count = len(portfolio.get("positions") or [])
            grandfathered = existing_by_id.get(str(portfolio.get("id", "")), 0)
            if position_count > max(max_positions, grandfathered):
                raise HTTPException(
                    status_code=403,
                    detail=f"Tu plan permite hasta {max_positions} posiciones por portafolio.",
                )
    if snapshot is None:
        snapshot = PortfolioSnapshot(
            firebase_uid=uid,
            data=payload.portfolios,
            checksum=checksum,
            version=1,
            source=payload.source[:40],
            created_at=current_time,
            updated_at=current_time,
        )
        admin_models.apply_snapshot_stats(snapshot, payload.portfolios)
        session.add(snapshot)
        event = "portfolio_migrated" if payload.source.startswith("migration") else "portfolio_created"
    elif snapshot.checksum == checksum:
        if snapshot.portfolio_count is None:   # fila anterior al panel: se rellena sin esperar a un cambio real
            admin_models.apply_snapshot_stats(snapshot, snapshot.data)
        session.commit()
        return {"ok": True, "checksum": checksum, "version": snapshot.version, "unchanged": True}
    else:
        snapshot.data = payload.portfolios
        admin_models.apply_snapshot_stats(snapshot, payload.portfolios)
        snapshot.checksum = checksum
        snapshot.version += 1
        snapshot.source = payload.source[:40]
        snapshot.updated_at = current_time
        event = "portfolio_updated"

    session.add(SecurityActivity(
        firebase_uid=uid,
        event=event,
        detail=f"source={payload.source[:40]}; portfolios={len(payload.portfolios)}; checksum={checksum}",
        created_at=current_time,
    ))
    session.commit()
    return {"ok": True, "checksum": checksum, "version": snapshot.version, "unchanged": False}


# ── Compartir portafolio (#12) ─────────────────────────────────────────────
def _find_portfolio(session: Session, uid: str, portfolio_id: str):
    snapshot = session.get(PortfolioSnapshot, uid)
    portfolios = snapshot.data if snapshot and isinstance(snapshot.data, list) else []
    return next((p for p in portfolios if str(p.get("id")) == str(portfolio_id)), None)


@router.post("/portfolios/{portfolio_id}/share")
@limiter.limit("30/minute")
def create_share(
    request: Request,
    portfolio_id: str,
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    uid = token["uid"]
    if _find_portfolio(session, uid, portfolio_id) is None:
        raise HTTPException(status_code=404, detail="Portafolio no encontrado.")
    existing = session.execute(
        select(PortfolioShare).where(
            PortfolioShare.firebase_uid == uid,
            PortfolioShare.portfolio_id == str(portfolio_id),
        )
    ).scalar_one_or_none()
    if existing:
        return {"token": existing.token}
    tok = secrets.token_urlsafe(16)[:22]
    session.add(PortfolioShare(
        token=tok, firebase_uid=uid, portfolio_id=str(portfolio_id), created_at=utc_now(),
    ))
    session.commit()
    return {"token": tok}


@router.get("/portfolios/{portfolio_id}/share")
def get_share(
    portfolio_id: str,
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    existing = session.execute(
        select(PortfolioShare).where(
            PortfolioShare.firebase_uid == token["uid"],
            PortfolioShare.portfolio_id == str(portfolio_id),
        )
    ).scalar_one_or_none()
    return {"token": existing.token if existing else None}


@router.delete("/portfolios/{portfolio_id}/share")
def revoke_share(
    portfolio_id: str,
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    session.execute(delete(PortfolioShare).where(
        PortfolioShare.firebase_uid == token["uid"],
        PortfolioShare.portfolio_id == str(portfolio_id),
    ))
    session.commit()
    return {"ok": True}


# ── Alertas de precio (#5) ─────────────────────────────────────────────────
class AlertCreate(BaseModel):
    symbol: str
    kind: str = "price_above"  # price_above | price_below
    threshold: float
    note: str | None = None


def _alert_to_dict(a: "UserAlert") -> dict[str, Any]:
    return {
        "id": a.id,
        "symbol": a.symbol,
        "kind": a.kind,
        "threshold": a.threshold,
        "note": a.note,
        "active": a.active,
        "triggeredAt": a.triggered_at.isoformat() if a.triggered_at else None,
        "createdAt": a.created_at.isoformat() if a.created_at else None,
    }


@router.get("/alerts")
def list_alerts(
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    rows = session.execute(
        select(UserAlert).where(UserAlert.firebase_uid == token["uid"]).order_by(UserAlert.created_at.desc())
    ).scalars().all()
    return {"alerts": [_alert_to_dict(a) for a in rows]}


@router.post("/alerts")
@limiter.limit("30/minute")
def create_alert(
    request: Request,
    body: AlertCreate,
    token: dict[str, Any] = Depends(require_verified_email),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    symbol = (body.symbol or "").strip().upper()[:40]
    if not symbol:
        raise HTTPException(status_code=400, detail="Símbolo requerido.")
    if body.kind not in ("price_above", "price_below"):
        raise HTTPException(status_code=400, detail="Tipo de alerta no válido.")
    if not (body.threshold and body.threshold > 0):
        raise HTTPException(status_code=400, detail="El umbral debe ser mayor a 0.")
    count = session.execute(
        select(UserAlert).where(UserAlert.firebase_uid == token["uid"], UserAlert.active == True)  # noqa: E712
    ).scalars().all()
    if len(count) >= 50:
        raise HTTPException(status_code=403, detail="Límite de 50 alertas activas alcanzado.")
    alert = UserAlert(
        firebase_uid=token["uid"], symbol=symbol, kind=body.kind,
        threshold=float(body.threshold), note=(body.note or "")[:120] or None,
        active=True, created_at=utc_now(),
    )
    session.add(alert)
    session.commit()
    return {"alert": _alert_to_dict(alert)}


@router.delete("/alerts/{alert_id}")
def delete_alert(
    alert_id: int,
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    session.execute(delete(UserAlert).where(
        UserAlert.id == alert_id, UserAlert.firebase_uid == token["uid"],
    ))
    session.commit()
    return {"ok": True}


# ── Notificaciones in-app (#5) ──────────────────────────────────────────────
@router.get("/notifications")
def list_notifications(
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    rows = session.execute(
        select(UserNotification).where(UserNotification.firebase_uid == token["uid"])
        .order_by(UserNotification.created_at.desc()).limit(50)
    ).scalars().all()
    unread = sum(1 for n in rows if not n.read)
    return {
        "unread": unread,
        "notifications": [
            {
                "id": n.id, "title": n.title, "body": n.body, "kind": n.kind,
                "read": n.read, "createdAt": n.created_at.isoformat() if n.created_at else None,
            }
            for n in rows
        ],
    }


@router.post("/notifications/read")
def mark_notifications_read(
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    ensure_writable_account(token)
    rows = session.execute(
        select(UserNotification).where(
            UserNotification.firebase_uid == token["uid"], UserNotification.read == False,  # noqa: E712
        )
    ).scalars().all()
    for n in rows:
        n.read = True
    session.commit()
    return {"ok": True, "marked": len(rows)}


# Tablas con datos DEL usuario, todas con columna firebase_uid. Antes borrar la cuenta (o
# purgarla) dejaba huérfanos los enlaces públicos de sus portafolios (siguían sirviendo su
# cartera por token), sus alertas, notificaciones, analítica y contador de IA.
# `billing_events` NO está aquí a propósito: es el registro contable de cobros (y lo que
# hace idempotente al webhook de Stripe); no guarda datos del portafolio.
_USER_OWNED_MODELS = (
    PortfolioSnapshot, SecurityActivity, Feedback, TotpCredential, TotpBackupCode,
    PortfolioShare, UserAlert, UserNotification, AnalyticsEvent, AiUsage, AiCache,
)


def _forget_cached_tokens(uid: str) -> None:
    """Saca de la caché de tokens verificados (60 s) los de esta cuenta: tras borrarla, un token aún vivo no debe seguir pasando."""
    with _token_cache_lock:
        for k in [k for k, v in _TOKEN_CACHE.items() if (v[1] or {}).get("uid") == uid]:
            _TOKEN_CACHE.pop(k, None)


# El aviso de privacidad (§9) promete que los eventos de analítica de uso se eliminan a los 12 meses. Sin esta purga la promesa era falsa.
ANALYTICS_RETENTION_DAYS = max(30, int(os.environ.get("ANALYTICS_RETENTION_DAYS", "365") or 365))


def purge_old_analytics(session: Session, days: int | None = None) -> int:
    """Borra los eventos de analítica más viejos que `days` (def. ANALYTICS_RETENTION_DAYS). Devuelve cuántos."""
    cutoff = utc_now() - timedelta(days=days or ANALYTICS_RETENTION_DAYS)
    removed = session.execute(delete(AnalyticsEvent).where(AnalyticsEvent.created_at < cutoff)).rowcount or 0
    session.commit()
    return removed


# ── Restos en Firestore ───────────────────────────────────────────────────────────────────────────────────────────────
# Antes de PostgreSQL la app vivía en Firestore y quedaron documentos por uid: users/{uid} (con su subcolección secrets/*, los
# secretos TOTP heredados), portfolios/{uid}, hubState/{uid} y analyzerState/{uid}. Las reglas prohíben borrar desde el navegador
# (`allow create, delete: if false`), así que el borrado de cuenta solo puede hacerlo el servidor con el Admin SDK; el intento del
# cliente fallaba siempre en silencio y los documentos (nombre, correo, perfil de inversionista, cartera vieja) sobrevivían.
_FIRESTORE_USER_COLLECTIONS = ("users", "portfolios", "hubState", "analyzerState")
_FIRESTORE_ERASE_TIMEOUT = float(os.environ.get("FIRESTORE_ERASE_TIMEOUT", "15") or 15)


def _erase_firestore_user_docs(uid: str) -> bool:
    """Borra los documentos de Firestore de `uid` (y sus subcolecciones). Mejor esfuerzo: si Firestore no está habilitado o la cuenta
    de servicio no tiene permiso, queda en el log y NO frena el borrado de la cuenta. Acotado en tiempo: el cliente de Google
    reintenta con esperas largas y no se le puede dejar colgada la petición del usuario. True si todo se borró."""
    if not uid or os.environ.get("FIRESTORE_ERASE", "1").strip().lower() in ("0", "false", "no", "off"):
        return False
    result = {"ok": False}

    def work() -> None:
        try:
            from firebase_admin import firestore as fb_firestore
            initialize_firebase_admin()
            client = fb_firestore.client()
            for name in _FIRESTORE_USER_COLLECTIONS:
                ref = client.collection(name).document(uid)
                if hasattr(client, "recursive_delete"):
                    client.recursive_delete(ref)        # el documento y todo lo que cuelga de él (users/{uid}/secrets/*)
                else:  # google-cloud-firestore antiguo: la única subcolección conocida es users/{uid}/secrets
                    if name == "users":
                        for sub in ref.collection("secrets").stream():
                            sub.reference.delete()
                    ref.delete()
            result["ok"] = True
        except Exception as exc:  # noqa: BLE001
            logger.error("[delete] no se pudieron borrar los documentos de Firestore de %s (%s): revísalos a mano.",
                         uid, exc_label(exc, with_message=True))

    t = threading.Thread(target=work, name="firestore-erase", daemon=True)
    t.start()
    t.join(_FIRESTORE_ERASE_TIMEOUT)
    if t.is_alive():
        logger.error("[delete] el borrado en Firestore de %s excedió %.0f s: revísalo a mano.", uid, _FIRESTORE_ERASE_TIMEOUT)
    return result["ok"]


def _erase_user_rows(session: Session, uid: str, email: str | None = None) -> None:
    for model in _USER_OWNED_MODELS + admin_models.USER_OWNED_MODELS:   # + CRM, canjes, actividad diaria, uso de IA
        session.execute(delete(model).where(model.firebase_uid == uid))
    em = (email or "").strip().lower()
    if em:   # el correo en la lista de la beta también es un dato personal que se queda
        session.execute(delete(BetaAllowlist).where(func.lower(BetaAllowlist.email) == em))
    _forget_cached_tokens(uid)


# Estados de Stripe en los que la suscripción todavía puede cobrar.
_STRIPE_CHARGING_STATES = {"active", "trialing", "past_due", "unpaid", "incomplete"}


def cancel_stripe_subscriptions(profile: dict[str, Any]) -> int:
    """Cancela en Stripe toda suscripción que aún pueda cobrar a esta cuenta.

    Busca por el id guardado en el perfil Y por customer (el perfil puede ir por detrás de
    Stripe si un webhook se perdió). Sin STRIPE_SECRET_KEY no hay nada que cancelar.
    Devuelve cuántas canceló; deja pasar la excepción si Stripe falla, para que quien
    llama decida (borrar cuenta: abortar; purga administrativa: seguir y registrar)."""
    import stripe

    if not getattr(stripe, "api_key", None):
        return 0
    ids: set[str] = set()
    sub_id = profile.get("stripeSubscriptionId")
    if sub_id:
        sub = stripe.Subscription.retrieve(sub_id)
        if sub["status"] in _STRIPE_CHARGING_STATES:
            ids.add(sub_id)
    customer_id = profile.get("stripeCustomerId")
    if customer_id:
        listing = stripe.Subscription.list(customer=customer_id, status="all", limit=100)
        for s in listing["data"]:
            if s["status"] in _STRIPE_CHARGING_STATES:
                ids.add(s["id"])
    for sid in sorted(ids):
        stripe.Subscription.cancel(sid)
    return len(ids)


@router.get("/export")
@limiter.limit("5/minute")
def account_export(
    request: Request,
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    """Exporta TODOS los datos personales del usuario (portabilidad / GDPR).
    No incluye el secreto TOTP. Requiere 2FA si la cuenta lo tiene activo."""
    uid = token["uid"]
    user = session.get(AppUser, uid)
    if user is None:
        raise HTTPException(status_code=404, detail="Cuenta no encontrada.")
    snapshot = session.get(PortfolioSnapshot, uid)
    activity = session.execute(
        select(SecurityActivity).where(SecurityActivity.firebase_uid == uid)
        .order_by(SecurityActivity.created_at.desc())
    ).scalars().all()
    feedback = session.execute(
        select(Feedback).where(Feedback.firebase_uid == uid)
        .order_by(Feedback.created_at.desc())
    ).scalars().all()
    # Lo demás que se guarda de la persona (portabilidad: debe salir TODO lo que el borrado se lleva)
    alerts = session.execute(select(UserAlert).where(UserAlert.firebase_uid == uid).order_by(UserAlert.created_at.desc())).scalars().all()
    notes = session.execute(select(UserNotification).where(UserNotification.firebase_uid == uid).order_by(UserNotification.created_at.desc())).scalars().all()
    shares = session.execute(select(PortfolioShare).where(PortfolioShare.firebase_uid == uid)).scalars().all()
    usage = session.execute(select(AiUsage).where(AiUsage.firebase_uid == uid).order_by(AiUsage.day.desc())).scalars().all()
    analytics = session.execute(select(AnalyticsEvent).where(AnalyticsEvent.firebase_uid == uid).order_by(AnalyticsEvent.created_at.desc()).limit(5000)).scalars().all()
    ai_answers = session.execute(select(AiCache).where(AiCache.firebase_uid == uid).order_by(AiCache.created_at.desc())).scalars().all()
    return {
        "exportedAt": utc_now().isoformat(),
        "account": {
            "id": user.firebase_uid,
            "email": user.email,
            "displayName": user.display_name,
            "emailVerified": user.email_verified,
            "role": user.role,
            "plan": user.plan,
            "createdAt": user.created_at.isoformat() if user.created_at else None,
            "lastSeenAt": user.last_seen_at.isoformat() if user.last_seen_at else None,
            # Sin PROFILE_SECRET_KEYS: ni restos del secreto TOTP ni los ids de Stripe
            # (con ellos se opera sobre la cuenta de cobro) salen en un archivo que el
            # usuario descarga, guarda en la nube o le pasa a otra persona.
            "profile": {k: v for k, v in (user.profile_data or {}).items() if k not in PROFILE_SECRET_KEYS},
        },
        "portfolios": snapshot.data if snapshot else [],
        "securityActivity": [
            {
                "event": a.event,
                "detail": _public_activity_detail(a.detail),
                "createdAt": a.created_at.isoformat() if a.created_at else None,
            }
            for a in activity
        ],
        "feedback": [
            {
                "category": f.category,
                "message": f.message,
                "status": f.status,
                "createdAt": f.created_at.isoformat() if f.created_at else None,
            }
            for f in feedback
        ],
        "priceAlerts": [_alert_to_dict(a) for a in alerts],
        "notifications": [
            {"title": n.title, "body": n.body, "kind": n.kind, "read": n.read,
             "createdAt": n.created_at.isoformat() if n.created_at else None}
            for n in notes
        ],
        # el token de un enlace público es una credencial: se informa QUÉ portafolio se comparte y desde cuándo, no el enlace
        "sharedPortfolios": [
            {"portfolioId": s.portfolio_id, "sharedAt": s.created_at.isoformat() if s.created_at else None}
            for s in shares
        ],
        "aiUsage": [{"day": u.day, "calls": u.count} for u in usage],
        "aiAnswers": [
            {"model": a.model, "text": a.text, "createdAt": a.created_at.isoformat() if a.created_at else None}
            for a in ai_answers
        ],
        "productAnalytics": [
            {"event": e.event, "path": e.path, "plan": e.plan, "props": e.props,
             "createdAt": e.created_at.isoformat() if e.created_at else None}
            for e in analytics
        ],
    }


DELETE_REAUTH_SECONDS = int(os.environ.get("DELETE_REAUTH_SECONDS", "600") or 600)


@router.delete("")
@limiter.limit("3/minute")
def account_delete(
    request: Request,
    token: dict[str, Any] = Depends(require_2fa),
    session: Session = Depends(get_session),
):
    """Borra permanentemente la cuenta: datos en PostgreSQL + cuenta de Firebase Auth.
    Requiere 2FA si la cuenta lo tiene activo. Acción irreversible."""
    ensure_writable_account(token)
    uid = token["uid"]
    # Acción irreversible: el ID token dura 1 h y la sesión de la app semanas. Exige un inicio de sesión reciente (auth_time),
    # no solo un token válido: así un token robado o una pestaña olvidada en un equipo compartido no borran la cuenta.
    auth_time = token.get("auth_time")
    if not isinstance(auth_time, (int, float)) or time.time() - float(auth_time) > DELETE_REAUTH_SECONDS:
        raise HTTPException(status_code=403, detail="reauth_required")
    user = session.get(AppUser, uid)
    # PRIMERO el cobro: borrar la cuenta sin cancelar la suscripción dejaba a Stripe
    # cobrando cada mes a alguien que ya no tiene cuenta ni forma de entrar al portal.
    # Si Stripe no contesta, la cuenta NO se borra: es preferible que el usuario
    # reintente a que quede pagando sin cuenta.
    if user is not None:
        profile_copy = dict(user.profile_data or {})
        _release_connection(session)   # la cancelación es HTTP a Stripe: sin conexión del pool retenida mientras tanto
        try:
            cancel_stripe_subscriptions(profile_copy)
        except Exception as exc:  # noqa: BLE001
            logger.error("No se pudo cancelar la suscripción de %s al borrar la cuenta: %s", uid, exc_label(exc))
            raise HTTPException(
                status_code=502,
                detail="No pudimos cancelar tu suscripción de pago, así que tu cuenta sigue intacta. "
                       "Inténtalo de nuevo en unos minutos o cancela desde Ajustes → Plan y facturación.",
            )
        user = session.get(AppUser, uid)   # tras el rollback la instancia anterior quedó expirada
    _erase_user_rows(session, uid, (user.email if user is not None else None) or token.get("email"))
    if user is not None:
        session.delete(user)
    session.commit()
    _forget_cached_tokens(uid)
    _erase_firestore_user_docs(uid)   # restos de antes de PostgreSQL; best-effort, el servidor es el único que puede (reglas: delete false)
    # La cuenta de autenticación se borra al final: los datos ya no existen. Si Firebase falla, la identidad queda viva y alguien
    # tiene que saberlo (antes el error se tragaba en silencio).
    try:
        initialize_firebase_admin()
        firebase_auth.delete_user(uid)
    except Exception as exc:  # noqa: BLE001
        logger.error("[delete] datos de %s borrados pero Firebase Auth no eliminó la identidad (%s): bórrala a mano.",
                     uid, exc_label(exc, with_message=True))
    return {"ok": True}


def purge_user(session: Session, uid: str | None = None, email: str | None = None) -> dict[str, Any]:
    """Borra un usuario POR COMPLETO: filas en PostgreSQL + cuenta de Firebase Auth
    + entrada en la allowlist. Acepta uid y/o email. Pensado para limpieza
    administrativa (p.ej. cuentas de prueba). Resuelve el uid desde Firebase cuando
    solo se da el correo, de modo que limpia identidades cuya fila ya no existe en
    Postgres. Best-effort en Firebase: continúa aunque la cuenta ya no exista allí."""
    email_l = (email or "").strip().lower() or None
    uids: set[str] = set()
    if uid:
        uids.add(uid)

    # Resuelve el uid de Firebase a partir del correo (caso típico: la fila de
    # Postgres ya se borró a mano, pero la identidad sigue viva en Firebase Auth).
    _release_connection(session)   # sin conexión del pool retenida mientras se habla con Firebase
    try:
        initialize_firebase_admin()
        if email_l:
            try:
                uids.add(firebase_auth.get_user_by_email(email_l).uid)
            except Exception:
                pass
    except Exception:
        pass

    # Añade uids que coincidan por correo en Postgres. SIN distinguir mayúsculas: Firebase conserva el correo tal como se
    # escribió al registrarse ("Ana@Mail.com") y la comparación exacta dejaba la fila viva tras la «purga».
    if email_l:
        for u in session.query(AppUser).filter(func.lower(AppUser.email) == email_l).all():
            uids.add(u.firebase_uid)

    # Fase 1 — SOLO lectura y HTTP: se recogen los perfiles (en memoria) y se cancelan las suscripciones de Stripe con la conexión
    # soltada. Antes esto ocurría DENTRO del bucle de borrado: el `_release_connection` (un rollback) de la segunda cuenta
    # deshacía los DELETE aún sin confirmar de la primera, y una purga de varias identidades (mismo correo con dos uids) dejaba
    # filas vivas mientras Firebase ya las había borrado.
    profiles: dict[str, dict[str, Any]] = {}
    for u in uids:
        app_user = session.get(AppUser, u)
        if app_user is None:
            continue
        profiles[u] = dict(app_user.profile_data or {})
        if not email_l:
            email_l = (app_user.email or "").strip().lower() or None
    _release_connection(session)   # la cancelación es HTTP: sin conexión del pool retenida mientras se habla con Stripe
    for u, profile_copy in profiles.items():
        # Limpieza administrativa (cuentas de prueba): si la cuenta tuviera una suscripción viva, también se cancela.
        # Best-effort: un fallo de Stripe no frena la limpieza, pero queda en el log para cancelarla a mano.
        try:
            cancel_stripe_subscriptions(profile_copy)
        except Exception as exc:  # noqa: BLE001
            logger.error("purge_user: no se pudo cancelar la suscripción de %s: %s", u, exc_label(exc))

    # Fase 2 — todos los uids y la allowlist se borran en UNA transacción, confirmada antes de tocar Firestore/Firebase Auth.
    for u in uids:
        app_user = session.get(AppUser, u)
        _erase_user_rows(session, u)
        if app_user is not None:
            session.delete(app_user)

    # Quita el correo de la allowlist para que no quede autorizado tras el borrado.
    if email_l:
        session.execute(delete(BetaAllowlist).where(func.lower(BetaAllowlist.email) == email_l))
    session.commit()

    # Borra cada identidad de Firebase Auth (best-effort, ya sin datos en Postgres).
    fb_deleted: list[str] = []
    for u in uids:
        _erase_firestore_user_docs(u)
        try:
            initialize_firebase_admin()
            firebase_auth.delete_user(u)
            fb_deleted.append(u)
        except Exception:
            pass

    return {
        "ok": True,
        "email": email_l,
        "uidsRemoved": sorted(uids),
        "firebaseDeleted": fb_deleted,
    }


class FeedbackBody(BaseModel):
    category: str = "general"
    message: str = ""
    page: str = ""
    userAgent: str = ""
    appVersion: str = ""


feedback_router = APIRouter(prefix="/api", tags=["feedback"])


@feedback_router.post("/feedback")
@limiter.limit("10/minute")
def submit_feedback(
    request: Request,
    body: FeedbackBody,
    token: dict[str, Any] = Depends(verify_firebase_user),
    session: Session = Depends(get_session),
):
    """Recibe feedback in-app. Solo exige autenticación Firebase (no 2FA) para que
    cualquier usuario logueado pueda enviarlo sin fricción. Los datos de identidad
    se toman del registro server-side, no del cliente.
    La cuenta demo es pública: no puede llenar la bandeja de feedback del administrador."""
    ensure_writable_account(token)
    message = (body.message or "").strip()
    if not message:
        raise HTTPException(status_code=400, detail="El mensaje no puede estar vacío.")
    user = upsert_user(session, token)
    fb = Feedback(
        firebase_uid=token["uid"],
        email=user.email,
        display_name=user.display_name,
        plan=normalize_plan(user.plan),
        category=(body.category or "general")[:40],
        message=message[:4000],
        page=((body.page or "")[:200] or None),
        user_agent=((body.userAgent or "")[:400] or None),
        app_version=((body.appVersion or "")[:40] or None),
        status="new",
        created_at=utc_now(),
    )
    session.add(fb)
    # Telemetría de producto del lado del servidor: el formulario de Ajustes (campo/settings-account.js) no emite eventos por sí solo.
    session.add(AnalyticsEvent(firebase_uid=token["uid"], event="feedback_sent", props={"category": fb.category[:40]},
                               plan=fb.plan, path=None, created_at=utc_now()))
    session.commit()
    admin_models.touch_activity(session, token["uid"], fb.plan)
    return {"ok": True, "id": fb.id}


# ── Vista pública de portafolio compartido (#12) ────────────────────────────
public_router = APIRouter(prefix="/api/public", tags=["public"])

# El nombre del portafolio, el del dueño y los tickers los escribe un usuario y
# los lee cualquier visitante del enlace. Defensa en profundidad frente a XSS:
# aunque p.html ya escapa al pintar, la API no publica marcado en bruto.
_SAFE_TEXT = str.maketrans({"<": "", ">": "", '"': "", "'": ""})


def _clean(value: Any, limit: int = 80) -> str:
    return str(value or "").translate(_SAFE_TEXT)[:limit]


@public_router.get("/portfolio/{token}")
@limiter.limit("60/minute")
def public_portfolio(request: Request, token: str, session: Session = Depends(get_session)):
    share = session.get(PortfolioShare, token)
    if not share:
        raise HTTPException(status_code=404, detail="Enlace no válido o revocado.")
    p = _find_portfolio(session, share.firebase_uid, share.portfolio_id)
    if not p:
        raise HTTPException(status_code=404, detail="El portafolio ya no está disponible.")
    owner = session.get(AppUser, share.firebase_uid)
    # P1.13: el modal de compartir promete "no se muestran datos de tu cuenta" y
    # esta respuesta traía `quantity` y `avgPrice` de cada posición, con los que
    # p.html pintaba un KPI "Valor estimado". Quien recibiera el enlace sabía
    # cuánto dinero tienes y en qué, para siempre, hasta revocarlo.
    #
    # Por omisión ya no se publica ningún importe: sólo proporciones. El dueño
    # puede activar "incluir montos" desde el Tracker, y entonces la copia del
    # modal dice exactamente eso. La preferencia viaja dentro del portafolio
    # (`shareIncludeAmounts`), así que apagarla afecta al enlace ya repartido.
    include_amounts = bool(p.get("shareIncludeAmounts"))
    raw = []
    cost_total = 0.0
    qty_total = 0.0
    for pos in (p.get("positions") or []):
        try:
            qty = float(pos.get("quantity") or 0)
            avg = float(pos.get("avgPrice") or 0)
        except (TypeError, ValueError):
            qty, avg = 0, 0
        if qty <= 0:
            continue
        raw.append((
            _clean(pos.get("ticker"), 40),
            qty,
            max(avg, 0.0),
            _clean(pos.get("currency") or p.get("currency") or "USD", 10),
        ))
        cost_total += qty * max(avg, 0.0)
        qty_total += qty

    # `relQty` es la cantidad NORMALIZADA por la base de costo: sirve para que la
    # vista pública valore con precios en vivo y saque pesos de mercado exactos,
    # y de ella no se puede despejar ni la cantidad ni el precio. `costWeight` es
    # el respaldo cuando algún precio no llega. Ninguno de los dos es dinero.
    divisor = cost_total if cost_total > 0 else (qty_total or 1.0)
    positions = []
    for ticker, qty, avg, cur in raw:
        item = {"ticker": ticker, "currency": cur}
        if include_amounts:
            item["quantity"] = qty
            item["avgPrice"] = avg
        else:
            item["relQty"] = qty / divisor
            item["costWeight"] = (qty * avg / cost_total * 100) if cost_total > 0 else (qty / (qty_total or 1.0) * 100)
        positions.append(item)

    return {
        "name": _clean(p.get("name")) or "Portafolio",
        "currency": _clean(p.get("currency", "USD"), 10),
        "ownerName": _clean(owner.display_name if owner else None) or "Un inversor",
        "positions": positions,
        "includesAmounts": include_amounts,
        "sharedAt": share.created_at.isoformat() if share.created_at else None,
    }


# ── Sesión de la cuenta demo (custom token) ──────────────────────────────────
# Antes la demo era un usuario normal de correo/contraseña con la contraseña publicada en el
# JS del cliente: cualquier visitante podía llamar a Identity Toolkit, cambiarle la contraseña,
# borrar la cuenta o pedir un reset y tumbar la demo para todos. Ahora el servidor emite un
# custom token con el claim `demo: true` y la contraseña real es un valor aleatorio que
# nadie conoce (se rota solo tras emitir el primer token, ver _rotate_demo_password).
demo_router = APIRouter(prefix="/api/demo", tags=["demo"])

DEMO_LOGIN_EMAIL = "demo@blackportfolio.ai"
DEMO_READONLY_EMAILS.add(DEMO_LOGIN_EMAIL)
# Si en Railway se personaliza EMAIL_VERIFY_EXEMPT_EMAILS sin incluirla, la demo (creada con email_verified=False) dejaba de poder
# entrar: la exención de verificación y de beta de la demo no depende de esa variable.
_VERIFY_EXEMPT_EMAILS.add(DEMO_LOGIN_EMAIL)
_BETA_EXEMPT_EMAILS.add(DEMO_LOGIN_EMAIL)
_demo_state: dict[str, Any] = {"uid": None, "rotated": False}
_demo_lock = threading.Lock()   # varias peticiones simultáneas no crean ni rotan la cuenta dos veces


def _demo_firebase_user():
    """(registro de Firebase de la cuenta demo, ¿se creó ahora?). Si no existe se crea con una
    contraseña aleatoria que nadie conoce."""
    try:
        return firebase_auth.get_user_by_email(DEMO_LOGIN_EMAIL), False
    except firebase_auth.UserNotFoundError:
        return firebase_auth.create_user(
            email=DEMO_LOGIN_EMAIL, password=secrets.token_urlsafe(32),
            display_name="Demo Investor", email_verified=False,
        ), True


def _rotate_demo_password(uid: str) -> None:
    """Sustituye la contraseña publicada por una aleatoria, UNA sola vez en la vida de la cuenta
    (queda marcado con el claim `pwRotated` en Firebase, así un reinicio del servidor no la rota
    otra vez ni revoca las sesiones demo abiertas), y SOLO después de haber emitido un token con
    éxito: si la firma fallara, la demo seguiría entrando por contraseña en vez de quedar rota.
    DEMO_ROTATE_PASSWORD=0 lo desactiva."""
    if _demo_state["rotated"] or os.environ.get("DEMO_ROTATE_PASSWORD", "1").strip().lower() in ("0", "false", "no", "off"):
        return
    try:
        firebase_auth.update_user(uid, password=secrets.token_urlsafe(32))
        _demo_state["rotated"] = True
        firebase_auth.set_custom_user_claims(uid, {"pwRotated": True})
        logger.info("[demo] contraseña de la cuenta demo rotada (ya no es la publicada).")
    except Exception as exc:  # noqa: BLE001
        logger.warning("[demo] no se pudo rotar la contraseña de la cuenta demo (%s).", exc_label(exc))


# ── Firebase App Check ───────────────────────────────────────────────────────
# App Check prueba que la petición sale de la app legítima y no de un script que usa la API key pública
# de Firebase (que es pública por diseño). La protección de Identity Toolkit y Firestore se activa en la
# consola de Firebase ("aplicar"); aquí solo se verifica el token en NUESTRA API, y por ahora en la ruta
# pública que emite tokens de sesión (/api/demo/session).
#   APPCHECK_MODE=off      (por defecto) no verifica nada.
#   APPCHECK_MODE=monitor  verifica y deja un aviso en el log si falta o no es válido, pero deja pasar.
#   APPCHECK_MODE=enforce  rechaza con 401 `app_check_required` lo que no traiga un token válido.
APPCHECK_MODE = os.environ.get("APPCHECK_MODE", "off").strip().lower()
_appcheck_misses = {"n": 0}


def verify_app_check(
    request: Request,
    x_firebase_appcheck: str | None = Header(default=None, alias="X-Firebase-AppCheck"),
) -> None:
    mode = APPCHECK_MODE
    if mode not in ("monitor", "enforce"):
        return
    if x_firebase_appcheck:
        try:
            initialize_firebase_admin()
            firebase_app_check.verify_token(x_firebase_appcheck)
            return
        except Exception:  # noqa: BLE001 — token caducado, de otra app o mal firmado
            pass
    _appcheck_misses["n"] += 1
    if _appcheck_misses["n"] == 1 or _appcheck_misses["n"] % 100 == 0:   # sin inundar el log
        logger.warning("[appcheck] %s sin token válido en %s (%s en total, modo %s).",
                       "petición", request.url.path, _appcheck_misses["n"], mode)
    if mode == "enforce":
        raise HTTPException(status_code=401, detail="app_check_required")


@demo_router.post("/session", dependencies=[Depends(verify_app_check)])
@limiter.limit("10/minute")
def demo_session(request: Request):
    """Custom token de Firebase para la cuenta demo. Sin autenticación (es la puerta de entrada),
    con tope de tasa por IP. El token vive 1 h y la cuenta sigue siendo de solo lectura."""
    try:
        initialize_firebase_admin()
        with _demo_lock:
            uid = _demo_state["uid"]
            if not uid:
                rec, created = _demo_firebase_user()
                uid = _demo_state["uid"] = rec.uid
                # ya rotada antes (claim en Firebase) o recién creada con contraseña aleatoria: no hay nada que rotar
                if created or (getattr(rec, "custom_claims", None) or {}).get("pwRotated"):
                    _demo_state["rotated"] = True
        custom = firebase_auth.create_custom_token(uid, {"demo": True})
    except Exception as exc:  # noqa: BLE001
        logger.warning("[demo] no se pudo emitir el token de la demo (%s).", exc_label(exc))
        raise HTTPException(status_code=503, detail="La demo no está disponible por ahora. Intenta de nuevo en un momento.")
    with _demo_lock:
        _rotate_demo_password(uid)
    return {"token": custom.decode() if isinstance(custom, bytes) else custom}


def install_persistence(app) -> None:
    app.include_router(demo_router)
    app.include_router(router)
    app.include_router(twofa_router)
    app.include_router(feedback_router)
    app.include_router(public_router)

    @app.on_event("startup")
    def initialize_persistence_tables():
        # Configuración de seguridad obligatoria: si falta, el proceso muere AQUÍ (el
        # healthcheck de Railway deja viva la versión anterior) en vez de servir tráfico
        # con 2FA en claro o sin poder firmar sus tokens.
        if DATABASE_URL or _is_production():
            require_totp_encryption()
            require_twofa_secret()
        if not ADMIN_EMAILS:
            # Sin correo en ADMIN_EMAILS el panel solo se abre con el claim `admin: true` de Firebase
            # (scripts/grant_admin_claim.py). No es un error: es el fallo seguro, pero conviene saberlo.
            logger.warning("[admin] ADMIN_EMAILS está vacío: solo entran como administrador las cuentas con el claim admin.")
        if DATABASE_URL:
            create_tables()
            _encrypt_legacy_totp_secrets()
            _scrub_actor_from_activity()


# Tablas y migraciones del panel de administración. AL FINAL a propósito: admin_models toma `Base` y otros nombres de
# este módulo, y así Base.metadata.create_all (también el de las pruebas) ve las tablas nuevas.
import admin_models  # noqa: E402,F401
