"""Endurecimiento de la base: cifrado TOTP que falla cerrado, llaves separadas,
TLS hacia PostgreSQL y operaciones atómicas (código de beta y cuota de IA).

Las pruebas de concurrencia usan hilos con sesiones propias sobre el SQLite temporal
de conftest: SQLite serializa las escrituras, así que prueban que la LÓGICA no depende
de un "leer y luego escribir" (la que se rompía), no el bloqueo de filas de PostgreSQL.
"""
import importlib.util
import pathlib
import threading

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy.engine import make_url

import api
import persistence
from conftest import FakeAuth

ROOT = pathlib.Path(__file__).resolve().parents[1]


@pytest.fixture
def sin_cache_totp():
    """El cifrador se resuelve una vez y se cachea: cada prueba lo reinicia al entrar y al salir."""
    persistence._TOTP_FERNET, persistence._TOTP_FERNET_READY = None, False
    yield
    persistence._TOTP_FERNET, persistence._TOTP_FERNET_READY = None, False


@pytest.fixture
def produccion(monkeypatch):
    monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")


# ── 1. El cifrado TOTP falla cerrado ─────────────────────────────────────────
def test_produccion_sin_llave_no_arranca_ni_guarda_en_claro(monkeypatch, produccion, sin_cache_totp):
    monkeypatch.delenv("TOTP_ENCRYPTION_KEY", raising=False)
    with pytest.raises(RuntimeError, match="TOTP_ENCRYPTION_KEY no está configurada"):
        persistence.require_totp_encryption()
    with pytest.raises(RuntimeError):
        persistence._totp_encrypt("JBSWY3DPEHPK3PXP")          # jamás devuelve el secreto tal cual


def test_produccion_ignora_la_bandera_de_texto_plano(monkeypatch, produccion, sin_cache_totp):
    monkeypatch.delenv("TOTP_ENCRYPTION_KEY", raising=False)
    monkeypatch.setenv("TOTP_ALLOW_PLAINTEXT", "1")
    with pytest.raises(RuntimeError):
        persistence.require_totp_encryption()
    with pytest.raises(RuntimeError):
        persistence._totp_encrypt("JBSWY3DPEHPK3PXP")


def test_produccion_con_llave_invalida_no_arranca_y_no_la_cita(monkeypatch, produccion, sin_cache_totp):
    invalida = "esto-no-es-una-llave-fernet-" + "x" * 20
    monkeypatch.setenv("TOTP_ENCRYPTION_KEY", invalida)
    with pytest.raises(RuntimeError, match="es inválida") as e:
        persistence.require_totp_encryption()
    assert invalida not in str(e.value)                          # el error no filtra lo que hay en la variable


def test_fuera_de_produccion_sin_llave_tambien_falla_salvo_bandera(monkeypatch, sin_cache_totp):
    monkeypatch.delenv("TOTP_ENCRYPTION_KEY", raising=False)
    monkeypatch.delenv("TOTP_ALLOW_PLAINTEXT", raising=False)
    with pytest.raises(RuntimeError):
        persistence.require_totp_encryption()
    persistence._TOTP_FERNET_READY = False
    monkeypatch.setenv("TOTP_ALLOW_PLAINTEXT", "1")
    persistence.require_totp_encryption()                        # con la bandera: arranca (y avisa)
    assert persistence._totp_encrypt("ABC") == "ABC"


def test_con_llave_valida_cifra_en_cualquier_entorno(monkeypatch, produccion, sin_cache_totp):
    monkeypatch.setenv("TOTP_ENCRYPTION_KEY", Fernet.generate_key().decode())
    persistence.require_totp_encryption()
    secreto = persistence._generate_totp_secret()
    guardado = persistence._totp_encrypt(secreto)
    assert guardado != secreto and persistence._totp_decrypt(guardado) == secreto


def test_el_servicio_no_sube_en_produccion_sin_llave_totp(monkeypatch, produccion, sin_cache_totp):
    """El arranque real (startup de FastAPI), no solo la función suelta."""
    monkeypatch.delenv("TOTP_ENCRYPTION_KEY", raising=False)
    with pytest.raises(RuntimeError, match="TOTP_ENCRYPTION_KEY"):
        with TestClient(api.app):
            pass


def test_el_servicio_sube_con_la_configuracion_completa(produccion, sin_cache_totp):
    with TestClient(api.app) as c:                               # conftest trae llave efímera y TWOFA_SECRET
        assert c.get("/health").status_code == 200


# ── 2. Una llave, un propósito ───────────────────────────────────────────────
def test_twofa_no_cae_a_la_llave_de_la_cuenta_de_servicio(monkeypatch):
    monkeypatch.delenv("TWOFA_SECRET", raising=False)
    monkeypatch.setenv("FIREBASE_SERVICE_ACCOUNT_JSON", '{"private_key": "otra-credencial-que-no-es-del-2fa"}')
    with pytest.raises(RuntimeError, match="TWOFA_SECRET"):
        persistence._twofa_signing_key()
    with pytest.raises(RuntimeError):
        persistence.issue_2fa_token("uid1")
    with pytest.raises(RuntimeError):
        persistence.require_twofa_secret()


def test_twofa_firma_solo_con_twofa_secret(monkeypatch):
    monkeypatch.setenv("TWOFA_SECRET", "una-clave-de-prueba-propia-del-2fa-123")
    monkeypatch.setenv("FIREBASE_SERVICE_ACCOUNT_JSON", '{"private_key": "otra"}')
    tok = persistence.issue_2fa_token("uid1")
    assert persistence.verify_2fa_token(tok, "uid1") is True
    monkeypatch.setenv("TWOFA_SECRET", "otra-clave-distinta-de-prueba-del-2fa-456")
    assert persistence.verify_2fa_token(tok, "uid1") is False    # cambiar la clave invalida lo firmado con la vieja


def test_el_servicio_no_sube_sin_twofa_secret(monkeypatch):
    monkeypatch.delenv("TWOFA_SECRET", raising=False)
    monkeypatch.setenv("FIREBASE_SERVICE_ACCOUNT_JSON", '{"private_key": "otra"}')
    with pytest.raises(RuntimeError, match="TWOFA_SECRET"):
        with TestClient(api.app):
            pass


# ── 3. TLS hacia PostgreSQL ──────────────────────────────────────────────────
@pytest.mark.parametrize("url,espera_tls", [
    ("postgresql://u:p@db.example.com:5432/app", True),
    ("postgres://u:p@db.example.com:5432/app", True),
    ("postgresql+psycopg://u:p@roundhouse.proxy.rlwy.net:12345/railway", True),
    ("postgresql://u:p@postgres.railway.internal:5432/railway", False),
    ("postgresql://u:p@localhost:5432/app", False),
    ("postgresql://u:p@127.0.0.1:5432/app", False),
    ("postgresql://u:p@db.example.com/app?sslmode=disable", False),       # elección explícita: se respeta
    ("postgresql://u:p@db.example.com/app?sslmode=verify-full", False),
    ("sqlite:///x.db", False),
])
def test_tls_se_exige_solo_donde_la_conexion_cruza_internet(url, espera_tls):
    out = persistence.normalize_database_url(url)
    sslmode = make_url(out).query.get("sslmode")
    assert (sslmode == "require") is espera_tls, out
    if not url.startswith("sqlite"):
        assert out.startswith("postgresql+psycopg://")


def test_tls_conserva_credenciales_con_caracteres_especiales_y_otros_parametros():
    out = persistence.normalize_database_url("postgresql://us%40er:p%40ss%2Fw%3Ard@db.example.com:5432/app?connect_timeout=5")
    parsed = make_url(out)
    assert parsed.username == "us@er" and parsed.password == "p@ss/w:rd"
    assert dict(parsed.query) == {"connect_timeout": "5", "sslmode": "require"}


def test_database_url_aplica_tls(monkeypatch):
    monkeypatch.setattr(persistence, "DATABASE_URL", "postgres://u:p@db.example.com:5432/app")
    assert make_url(persistence._database_url()).query.get("sslmode") == "require"
    monkeypatch.setattr(persistence, "DATABASE_URL", "postgresql://u:p@postgres.railway.internal:5432/app")
    assert "sslmode" not in make_url(persistence._database_url()).query


def test_el_script_de_restauracion_usa_la_misma_regla():
    spec = importlib.util.spec_from_file_location("restore_pg_script", ROOT / "scripts" / "restore_postgres_backup.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert make_url(mod.database_url("postgres://u:p@db.example.com/app")).query.get("sslmode") == "require"
    assert "sslmode" not in make_url(mod.database_url("postgres://u:p@postgres.railway.internal/app")).query


# ── 4. Atomicidad ────────────────────────────────────────────────────────────
def _correr_en_paralelo(n, tarea):
    """Lanza n hilos a la vez (barrera) y devuelve [(ok, status_o_excepcion)]."""
    persistence.get_engine()
    barrera = threading.Barrier(n)
    out = [None] * n

    def worker(i):
        with persistence._session_factory() as s:
            barrera.wait()
            try:
                tarea(s, i)
                out[i] = (True, 200)
            except HTTPException as e:
                out[i] = (False, e.status_code)
            except Exception as e:  # noqa: BLE001 - un 500 también es un hallazgo
                out[i] = (False, repr(e))

    hilos = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    [h.start() for h in hilos]
    [h.join(timeout=60) for h in hilos]
    return out


def test_cuota_de_ia_no_se_excede_con_peticiones_simultaneas(monkeypatch):
    monkeypatch.setenv("AI_DAILY_LIMIT_EXPLORER", "5")
    res = _correr_en_paralelo(16, lambda s, i: persistence.consume_ai_quota(s, "uid_race", "Explorer"))
    assert [r for r in res if r[0] is False and r[1] != 429] == [], res          # ningún 500
    assert sum(1 for ok, _ in res if ok) == 5
    assert sum(1 for ok, code in res if not ok and code == 429) == 11
    with persistence._session_factory() as s:
        fila = s.execute(persistence.select(persistence.AiUsage)).scalar_one()
        assert fila.count == 5                                                    # y el contador no perdió ninguna suma


def test_cuota_de_ia_cero_bloquea_sin_crear_uso(monkeypatch):
    monkeypatch.setenv("AI_DAILY_LIMIT_EXPLORER", "0")
    with persistence._session_factory() as s:
        with pytest.raises(HTTPException) as e:
            persistence.consume_ai_quota(s, "uid_cero", "Explorer")
        assert e.value.status_code == 429
        assert s.execute(persistence.select(persistence.AiUsage)).first() is None


def test_cuota_de_ia_sigue_devolviendo_cuantas_quedan(monkeypatch):
    monkeypatch.setenv("AI_DAILY_LIMIT_EXPLORER", "3")
    with persistence._session_factory() as s:
        assert [persistence.consume_ai_quota(s, "uid_resta", "Explorer") for _ in range(3)] == [2, 1, 0]
        with pytest.raises(HTTPException):
            persistence.consume_ai_quota(s, "uid_resta", "Explorer")


def _crear_codigo(code="BETA-RACE", max_redemptions=1):
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.add(persistence.BetaCode(code=code, plan="Advisor Pro", duration_days=30,
                                   max_redemptions=max_redemptions, redemptions=0, active=True,
                                   created_at=persistence.utc_now()))
        s.commit()


def _token(i):
    return {"uid": f"u{i}", "email": f"user{i}@example.com", "email_verified": True, "name": f"U{i}"}


def test_el_ultimo_uso_de_un_codigo_solo_lo_gana_uno():
    _crear_codigo(max_redemptions=1)
    res = _correr_en_paralelo(12, lambda s, i: persistence.redeem_beta_code(s, _token(i), "BETA-RACE"))
    assert [r for r in res if r[0] is False and r[1] != 409] == [], res          # ningún 500
    assert sum(1 for ok, _ in res if ok) == 1
    with persistence._session_factory() as s:
        assert s.get(persistence.BetaCode, "BETA-RACE").redemptions == 1
        elevados = s.execute(persistence.select(persistence.AppUser).where(
            persistence.AppUser.plan == "Advisor Pro")).scalars().all()
        assert len(elevados) == 1
        assert len(s.execute(persistence.select(persistence.BetaAllowlist)).scalars().all()) == 1


def test_un_codigo_con_varios_usos_se_reparte_sin_pasarse():
    _crear_codigo(code="BETA-VARIOS", max_redemptions=3)
    res = _correr_en_paralelo(12, lambda s, i: persistence.redeem_beta_code(s, _token(i), "BETA-VARIOS"))
    assert sum(1 for ok, _ in res if ok) == 3
    with persistence._session_factory() as s:
        assert s.get(persistence.BetaCode, "BETA-VARIOS").redemptions == 3


def test_canje_rechazado_no_consume_un_uso():
    """Quien ya tiene beta activa no debe gastar un uso del código al ser rechazado."""
    _crear_codigo(code="BETA-UNO", max_redemptions=5)
    with persistence._session_factory() as s:
        persistence.redeem_beta_code(s, _token(1), "BETA-UNO")
    with persistence._session_factory() as s, pytest.raises(HTTPException) as e:
        persistence.redeem_beta_code(s, _token(1), "BETA-UNO")
    assert e.value.status_code == 409
    with persistence._session_factory() as s:
        assert s.get(persistence.BetaCode, "BETA-UNO").redemptions == 1


def test_codigo_desactivado_entre_medias_da_404_y_no_se_consume():
    _crear_codigo(code="BETA-OFF", max_redemptions=2)
    with persistence._session_factory() as s:
        s.get(persistence.BetaCode, "BETA-OFF").active = False
        s.commit()
    with persistence._session_factory() as s, pytest.raises(HTTPException) as e:
        persistence.redeem_beta_code(s, _token(1), "BETA-OFF")
    assert e.value.status_code == 404


def test_la_cuenta_demo_no_puede_canjear_codigos():
    _crear_codigo(code="BETA-DEMO", max_redemptions=5)
    demo = {"uid": "demo_uid", "email": "demo@blackportfolio.ai", "email_verified": True}
    with persistence._session_factory() as s, pytest.raises(HTTPException) as e:
        persistence.redeem_beta_code(s, demo, "BETA-DEMO")
    assert e.value.status_code == 403
    with persistence._session_factory() as s:
        assert s.get(persistence.BetaCode, "BETA-DEMO").redemptions == 0
        assert s.get(persistence.AppUser, "demo_uid") is None            # ni siquiera se crea el usuario
        assert s.get(persistence.BetaAllowlist, "demo@blackportfolio.ai") is None


def test_el_endpoint_de_canje_rechaza_al_demo():
    _crear_codigo(code="BETA-API", max_redemptions=5)
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth(
        uid="demo_uid", email="demo@blackportfolio.ai")
    try:
        with TestClient(api.app) as c:
            r = c.post("/api/beta/redeem", json={"code": "BETA-API"})
    finally:
        api.app.dependency_overrides.pop(persistence.verify_firebase_user, None)
    assert r.status_code == 403
