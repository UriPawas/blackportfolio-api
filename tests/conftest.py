"""Configuración compartida de las pruebas.

Las pruebas corren contra una base SQLite temporal y aislada — NUNCA tocan
PostgreSQL de producción. La autenticación de Firebase se sustituye por un token
falso (dependency override) y las llamadas a Stripe se simulan, de modo que la
suite corre sin DATABASE_URL, sin credenciales de Firebase y sin Stripe CLI.

    pip install -r requirements-dev.txt
    pytest -q
"""
import os
import pathlib
import tempfile

# ── Entorno de prueba: debe fijarse ANTES de importar persistence/api ──────────
_TEST_DB = pathlib.Path(tempfile.gettempdir()) / "blackportfolio_test.db"
os.environ["DATABASE_URL"] = f"sqlite:///{_TEST_DB.as_posix()}"
os.environ["TWOFA_SECRET"] = "test-2fa-signing-key-not-for-prod"
# Llave EFÍMERA (distinta en cada corrida) para el cifrado de los secretos TOTP: las
# pruebas ejercitan el mismo camino cifrado que producción. Producción falla cerrado
# sin ella; las pruebas que quieran probar "sin llave" la quitan con monkeypatch.
from cryptography.fernet import Fernet  # noqa: E402
os.environ["TOTP_ENCRYPTION_KEY"] = Fernet.generate_key().decode()
# Las pruebas nunca corren "en producción", aunque se lancen con `railway run`.
for _var in ("RAILWAY_ENVIRONMENT", "RAILWAY_SERVICE_ID", "TOTP_ALLOW_PLAINTEXT"):
    os.environ.pop(_var, None)
os.environ.setdefault("STRIPE_WEBHOOK_SECRET", "whsec_test_dummy_secret")
# Por defecto la beta corre ABIERTA en las pruebas; el test del gate la cierra
# explícitamente vía monkeypatch (persistence.BETA_CLOSED).
os.environ.setdefault("BETA_CLOSED", "0")
# Panel de administración: las pruebas anteriores al CRM usan un admin sin 2FA. Esta bandera (ignorada en Railway) relaja el
# 2FA obligatorio y el Step-Up; tests/test_admin_crm.py la apaga para probar el cierre real.
os.environ.setdefault("ADMIN_2FA_OPTIONAL", "1")
# La semilla de la cuenta demo no sale a Yahoo en las pruebas: usa sus precios de respaldo.
os.environ.setdefault("DEMO_SEED_FETCH", "0")
os.environ.setdefault("ANALYTICS_PURGE", "0")  # la purga diaria de analitica corre en un hilo: en pruebas, no
os.environ.setdefault("FIRESTORE_ERASE", "0")  # el borrado de Firestore sale a la red: las pruebas que lo cubren lo encienden y simulan el cliente
os.environ.setdefault("QUANT_SCHEDULER", "0")  # la calibración del régimen sale a Yahoo: en pruebas, no
# Sin SENTRY_DSN / BACKUP_* / STRIPE_SECRET_KEY: todo eso queda en no-op.

import pytest  # noqa: E402
import persistence  # noqa: E402

# Desactiva el rate-limiting durante las pruebas (si no, llamadas repetidas a los
# endpoints 2FA agotarían el límite entre tests y devolverían 429).
try:
    persistence.limiter.enabled = False
except Exception:
    pass


@pytest.fixture(autouse=True)
def fresh_db():
    """Base limpia por prueba: aislamiento total entre casos."""
    engine = persistence.get_engine()
    persistence.Base.metadata.drop_all(engine)
    persistence.Base.metadata.create_all(engine)
    yield
    persistence.Base.metadata.drop_all(engine)


@pytest.fixture(autouse=True)
def sin_cambio_reciente_de_contrasena(monkeypatch):
    """Sin Firebase real: por defecto la contraseña nunca se ha cambiado (la recuperación del 2FA no queda bloqueada).
    Las pruebas del bloqueo lo sobrescriben."""
    try:
        import api
        monkeypatch.setattr(api, "_password_changed_at", lambda uid: 0.0)
    except Exception:  # pragma: no cover — algunas suites se saltan si api.py no importa
        pass


class FakeAuth:
    """Token de Firebase simulado y mutable: las pruebas ajustan uid/email/verified."""

    def __init__(self, uid="user_test", email="tester@example.com",
                 email_verified=True, name="Tester"):
        self.token = {
            "uid": uid,
            "email": email,
            "email_verified": email_verified,
            "name": name,
        }

    def __call__(self):
        d = dict(self.token)
        d.setdefault("auth_time", int(__import__("time").time()))   # un ID token real siempre lo trae (último inicio de sesión)
        return d


@pytest.fixture
def logged_in():
    """Sesión de Firebase simulada para los endpoints que exigen login (los del
    dashboard y los que gastan una clave de pago). Sin esta fixture devuelven 401:
    eso lo comprueba tests/test_endpoints_con_sesion.py."""
    import api
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth()
    yield
    api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)


def totp_now(secret: str) -> str:
    """Código TOTP válido para 'ahora', usando la misma lógica que el servidor."""
    import time
    return persistence._hotp(secret, int(time.time() // 30))
