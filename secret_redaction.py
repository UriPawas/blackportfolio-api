"""Redacción central de secretos para logs, Sentry y mensajes de error.

Un solo lugar decide qué es un secreto, y api.py, persistence.py y
backup_service.py lo usan: así una clave nueva se cubre agregando un patrón
aquí y no en veinte `print`.

Qué se enmascara:
  * patrones con forma de credencial (Firebase/Google, Stripe, OpenRouter,
    Anthropic, JWT de Firebase, claves PEM, `Bearer …`, usuario:clave de una URL
    de base de datos, `?api_key=…` en una URL);
  * el VALOR literal (>= 12 caracteres) de cualquier variable de entorno
    secreta, por lista explícita y por nombre (KEY/SECRET/TOKEN/PASS/…): cubre
    el caso en que la clave aparece pegada en una excepción de `requests`, en
    un repr de headers o en una URL, sin que ningún patrón la reconozca.

Qué NO hace: no es un cifrado ni sustituye no loguear el dato. Es la red de
seguridad para el que se escapa.
"""
from __future__ import annotations

import logging
import os
import re
from typing import Any

MASK = "[REDACTED]"

# Variables de entorno cuyo valor jamás debe aparecer en una salida.
SECRET_ENV_NAMES: tuple[str, ...] = (
    "OPENROUTER_API_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
    "RAPIDAPI_KEY", "BANXICO_TOKEN", "PEXELS_API_KEY", "TOTP_ENCRYPTION_KEY",
    "TWOFA_SECRET", "BACKUP_ENCRYPTION_KEY", "SMTP_PASS", "DATABASE_URL",
    "FIREBASE_SERVICE_ACCOUNT_JSON", "SENTRY_DSN",
)
# Además de la lista: cualquier variable cuyo NOMBRE delate un secreto.
_SECRET_NAME_RE = re.compile(r"(KEY|SECRET|TOKEN|PASS|CREDENTIAL|DSN)", re.I)
_MIN_SECRET_LEN = 12

_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # Claves PEM completas (cuenta de servicio de Firebase, incluso con \n literales).
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S), MASK),
    (re.compile(r"AIza[0-9A-Za-z_\-]{35}"), MASK),
    # El `*` cubre la forma enmascarada de Stripe ("sk_live_****abcd"): aun así delata los últimos 4.
    (re.compile(r"\b[sr]k_(?:live|test)_[0-9A-Za-z*]+"), MASK),
    (re.compile(r"\bwhsec_[0-9A-Za-z]+"), MASK),
    (re.compile(r"\bsk-or-v1-[0-9a-fA-F]+"), MASK),
    (re.compile(r"\bsk-ant-[0-9A-Za-z_\-]+"), MASK),
    # JWT (ID tokens de Firebase, tokens 2FA): tres segmentos base64url.
    (re.compile(r"\beyJ[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]{8,}"), MASK),
    (re.compile(r"\bBearer\s+\S+", re.I), "Bearer " + MASK),
    # postgres://usuario:clave@host, postgresql+psycopg://…
    (re.compile(r"(postgres(?:ql)?(?:\+\w+)?://)[^:@\s/]+:[^@\s]+@", re.I), r"\1" + MASK + "@"),
    # URI de alta de un autenticador (otpauth://totp/Portify:correo?secret=BASE32…): trae el secreto TOTP completo y el correo.
    (re.compile(r"otpauth://\S+", re.I), "otpauth://" + MASK),
    # Un secreto TOTP suelto (base32 de 16+ caracteres tras «secret=» / «secret»: «…»), como aparece en reprs de variables.
    (re.compile(r"(secret['\"]?\s*[:=]\s*['\"]?)[A-Z2-7]{16,}", re.I), r"\1" + MASK),
    # Tokens de sesión 2FA, de App Check y de Step-Up del panel admin cuando llegan como texto («X-2FA-Token: abc…», «x-firebase-appcheck=…»).
    (re.compile(r"(x-2fa-token|x-firebase-appcheck|x-admin-stepup)(['\"]?\s*[:=]\s*['\"]?)[^\s'\",;]+", re.I), r"\1\2" + MASK),
    # Tokens de enlaces públicos y sesiones de pago que viajan en la URL (p.html?t=…, success?session_id=cs_…).
    (re.compile(r"([?&]t=)[A-Za-z0-9_\-]{16,}"), r"\1" + MASK),
    (re.compile(r"\bcs_(?:live|test)_[0-9A-Za-z]{10,}"), MASK),
    # Enlaces de correo con el secreto en el fragmento o la query: contraseña nueva (#codigo=) y recuperación del 2FA (#recover=).
    (re.compile(r"([#?&](?:codigo|recover)=)[A-Za-z0-9_\-]{16,}"), r"\1" + MASK),
    # Correos: son datos personales y no hacen falta para depurar.
    (re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"), "[correo]"),
    # …?api_key=XXXX&token=YYYY en cualquier URL.
    (re.compile(r"([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|secret|password)=)[^&\s\"']+", re.I),
     r"\1" + MASK),
)

_env_cache: tuple[tuple[str, ...], re.Pattern[str] | None] = ((), None)


def _env_secret_values() -> tuple[str, ...]:
    values: set[str] = set()
    for name, value in os.environ.items():
        if name in SECRET_ENV_NAMES or _SECRET_NAME_RE.search(name):
            value = (value or "").strip()
            if len(value) >= _MIN_SECRET_LEN:
                values.add(value)
    # Las más largas primero: DATABASE_URL antes que la clave que contiene.
    return tuple(sorted(values, key=len, reverse=True))


def _literal_regex() -> re.Pattern[str] | None:
    global _env_cache
    values = _env_secret_values()
    if values != _env_cache[0]:
        rx = re.compile("|".join(re.escape(v) for v in values)) if values else None
        _env_cache = (values, rx)
    return _env_cache[1]


def redact_secrets(text: Any) -> str:
    """`text` con toda credencial reconocible reemplazada por [REDACTED]."""
    if text is None:
        return ""
    if not isinstance(text, str):
        try:
            text = str(text)
        except Exception:
            return MASK
    if not text:
        return text
    rx = _literal_regex()
    if rx is not None:
        text = rx.sub(MASK, text)
    for pattern, repl in _PATTERNS:
        text = pattern.sub(repl, text)
    return text


def exc_label(exc: BaseException, *, with_message: bool = False, limit: int = 160) -> str:
    """Etiqueta segura de una excepción para un log.

    Por defecto solo el tipo (`ConnectionError`): el mensaje de una excepción de
    `requests`/`smtplib`/psycopg puede traer la URL, el usuario o la clave."""
    name = type(exc).__name__
    if not with_message:
        return name
    return f"{name}: {redact_secrets(str(exc))[:limit]}"


def mask_email(address: Any) -> str:
    """`ana.perez@gmail.com` -> `a***@g***.com`. Para logs: nunca el correo en claro."""
    text = str(address or "")
    local, sep, domain = text.partition("@")
    if not sep or not local or not domain:
        return "***"
    host, dot, tld = domain.rpartition(".")
    host_mask = (host[:1] + "***") if host else "***"
    return f"{local[:1]}***@{host_mask}{dot}{tld}"


# ── logging ──────────────────────────────────────────────────────────────────
def _redact_record(record: logging.LogRecord) -> None:
    try:
        message = record.getMessage()
    except Exception:
        message = str(record.msg)
    redacted = redact_secrets(message)
    if redacted != message:
        args = record.args
        if record.name == "uvicorn.access" and isinstance(args, tuple) and len(args) == 5:
            # el formateador de uvicorn desempaca EXACTAMENTE 5 argumentos (cliente, método, ruta, versión, estado): aplanar el mensaje
            # con args=() lo rompía («expected 5, got 0») en cada petición cuyo URL se redactaba (enlaces públicos ?t=…) y llenaba
            # el log de trazas. Se redacta cada argumento y se conserva su forma.
            record.args = tuple(redact_secrets(a) if isinstance(a, str) else a for a in args)
        else:
            record.msg, record.args = redacted, ()
    if record.exc_info and not record.exc_text:
        try:
            record.exc_text = logging.Formatter().formatException(record.exc_info)
        except Exception:
            record.exc_text = None
    if record.exc_text:
        record.exc_text = redact_secrets(record.exc_text)
    if record.stack_info:
        record.stack_info = redact_secrets(record.stack_info)


class SecretRedactionFilter(logging.Filter):
    """Filtro de logging: enmascara secretos en mensaje, argumentos y traza."""

    def filter(self, record: logging.LogRecord) -> bool:
        _redact_record(record)
        return True


_installed = False


def install_log_redaction() -> None:
    """Idempotente. Dos capas, porque un filtro de logger no ve a los hijos y un
    filtro de handler no ve a los handlers que se crean después (uvicorn, Sentry):

      1. fábrica de LogRecord: redacta al crear el registro, antes de que llegue
         a CUALQUIER handler (incluidos los de uvicorn y los de Sentry);
      2. el filtro en todos los handlers ya existentes.
    """
    global _installed
    if _installed:
        return
    _installed = True

    previous = logging.getLogRecordFactory()

    def factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
        record = previous(*args, **kwargs)
        _redact_record(record)
        return record

    logging.setLogRecordFactory(factory)

    flt = SecretRedactionFilter()
    seen: set[int] = set()
    loggers = [logging.getLogger()] + [
        lg for lg in logging.Logger.manager.loggerDict.values() if isinstance(lg, logging.Logger)
    ]
    for lg in loggers:
        for handler in lg.handlers:
            if id(handler) not in seen:
                seen.add(id(handler))
                handler.addFilter(flt)


# ── Sentry ───────────────────────────────────────────────────────────────────
# Cabeceras que nunca deben salir hacia Sentry (comparación sin mayúsculas).
SENSITIVE_HEADERS = frozenset({
    "authorization", "x-2fa-token", "cookie", "set-cookie", "bmx-token",
    "x-rapidapi-key", "x-api-key", "proxy-authorization", "x-firebase-appcheck", "x-admin-stepup",
})


def _scrub(value: Any, depth: int = 0) -> Any:
    if depth > 12:
        return MASK
    if isinstance(value, str):
        return redact_secrets(value)
    if isinstance(value, dict):
        out: dict[Any, Any] = {}
        for key, item in value.items():
            if isinstance(key, str) and key.lower() in SENSITIVE_HEADERS:
                continue
            out[key] = _scrub(item, depth + 1)
        return out
    if isinstance(value, list):
        return [_scrub(item, depth + 1) for item in value]
    if isinstance(value, tuple):
        return tuple(_scrub(item, depth + 1) for item in value)
    return value


def sentry_before_send(event: dict[str, Any], hint: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """`before_send` de sentry_sdk: sin cabeceras sensibles, sin cuerpo ni cookies
    de la petición (traen códigos 2FA, secretos TOTP y datos de portafolio), y
    con todo texto restante pasado por redact_secrets."""
    try:
        request = event.get("request")
        if isinstance(request, dict):
            request.pop("data", None)
            request.pop("cookies", None)
        return _scrub(event)
    except Exception:
        # Ante la duda, mejor perder el evento que filtrar un secreto.
        return None
