"""Regresiones de la revisión de capacidad (dic-2026).

Cubre lo que se corrigió (caché sin candado, llamadas sin tiempo límite, endpoints `async def` que
bloqueaban el event loop, descargas secuenciales) y deja demostrado lo que el informe afirmaba y
NO era cierto: que las llamadas lentas a OpenRouter/Yahoo mantienen abierta una conexión de PostgreSQL.
"""
import asyncio
import inspect
import threading
import time

import pytest
import requests
from fastapi.testclient import TestClient
from sqlalchemy import event

import persistence
import quant_engine as qe
from conftest import FakeAuth

try:
    import api
except Exception as e:  # pragma: no cover
    pytest.skip(f"no se pudo importar api.py: {e}", allow_module_level=True)


@pytest.fixture
def auth():
    return FakeAuth(uid="user_cap", email="cap@example.com")


@pytest.fixture
def client(auth):
    api.app.dependency_overrides[persistence.verify_firebase_user] = auth
    with TestClient(api.app) as c:
        yield c
    api.app.dependency_overrides.clear()


def _set_plan(uid, plan):
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.get(persistence.AppUser, uid).plan = plan
        s.commit()


# ── Caché compartida entre hilos ─────────────────────────────────────────────────

def test_la_cache_ttl_aguanta_hilos_concurrentes():
    """Sin candado, purge_expired() recorriendo el diccionario mientras otro hilo hace set()
    lanzaba `RuntimeError: OrderedDict mutated during iteration`."""
    cache = api._TTLCache(maxsize=20, ttl=0.001)       # TTL mínimo: todo caduca y se purga sin parar
    errores = []

    def trabajo(n):
        try:
            for i in range(3000):
                k = (n * 7 + i) % 60
                cache.set(k, i)
                cache.get(k)
                if i % 5 == 0:
                    cache.purge_expired()
        except Exception as exc:  # noqa: BLE001
            errores.append(repr(exc))

    hilos = [threading.Thread(target=trabajo, args=(n,)) for n in range(8)]
    [h.start() for h in hilos]
    [h.join() for h in hilos]
    assert errores == []
    assert len(cache._store) <= 20


def test_la_cache_ttl_sigue_siendo_lru_con_tope():
    cache = api._TTLCache(maxsize=2, ttl=60)
    cache.set("a", 1); cache.set("b", 2)
    assert cache.get("a") == 1                         # "a" pasa a ser la más reciente
    cache.set("c", 3)                                  # expulsa la menos reciente: "b"
    assert cache.get("b") is None and cache.get("a") == 1 and cache.get("c") == 3


# ── Tiempo límite por defecto y pool de conexiones ────────────────────────────────

def test_el_adaptador_pone_un_tiempo_limite_por_defecto_y_respeta_el_explicito(monkeypatch):
    vistos = []
    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", lambda self, request, **kw: vistos.append(kw) or "ok")
    ad = api._TimeoutAdapter()
    ad.send(object())                                  # requests pasa timeout=None cuando no se indica
    ad.send(object(), timeout=None)
    ad.send(object(), timeout=(3, 20))
    assert vistos[0]["timeout"] == (3, 12) and vistos[1]["timeout"] == (3, 12)
    assert vistos[2]["timeout"] == (3, 20)


def test_la_sesion_http_usa_el_adaptador_y_el_pool_ampliado():
    for url in ("https://query1.finance.yahoo.com/x", "http://example.com/x"):
        ad = api._HTTP_SESSION.get_adapter(url)
        assert isinstance(ad, api._TimeoutAdapter)
        assert ad._pool_maxsize == 64 and ad._pool_connections == 32


# ── Event loop libre ──────────────────────────────────────────────────────────────

def test_crear_el_checkout_ya_no_corre_en_el_event_loop():
    """`async def` con consultas y llamadas a Stripe síncronas congelaba a las demás peticiones."""
    assert not inspect.iscoroutinefunction(api.stripe_create_session)


def test_el_webhook_hace_su_trabajo_sincrono_fuera_del_event_loop(client, monkeypatch):
    donde = {}

    def trabajo(payload, sig, session):
        try:
            asyncio.get_running_loop()
            donde["en_el_loop"] = True
        except RuntimeError:
            donde["en_el_loop"] = False                # un hilo del pool no tiene loop corriendo
        return {"received": True}

    monkeypatch.setattr(api, "_process_stripe_webhook", trabajo)
    r = client.post("/api/billing/stripe/webhook", content=b"{}", headers={"stripe-signature": "x"})
    assert r.status_code == 200 and r.json() == {"received": True}
    assert donde["en_el_loop"] is False


def test_el_webhook_sin_secreto_sigue_respondiendo_503(client, monkeypatch):
    monkeypatch.setattr(api, "STRIPE_WEBHOOK_SECRET", "")
    assert client.post("/api/billing/stripe/webhook", content=b"{}").status_code == 503


# ── Descargas de Yahoo en paralelo ────────────────────────────────────────────────

def test_las_emisoras_se_descargan_en_paralelo_y_en_el_mismo_orden(monkeypatch):
    activas = {"ahora": 0, "max": 0}
    lock = threading.Lock()

    def falso(session, sym, years=15, interval="1d"):
        with lock:
            activas["ahora"] += 1
            activas["max"] = max(activas["max"], activas["ahora"])
        time.sleep(0.15)
        with lock:
            activas["ahora"] -= 1
        return [f"d-{sym}"], [len(sym)]

    monkeypatch.setattr(qe, "yahoo_daily", falso)
    syms = ["AAPL", "MSFT", "VOO", "WALMEX.MX", "BTC-USD", "^VIX", "MXN=X", "EURMXN=X"]
    t0 = time.perf_counter()
    out = qe.yahoo_many(object(), syms, 5, "1wk")
    dt = time.perf_counter() - t0
    assert list(out) == syms                           # mismo orden que se pidió
    assert out["VOO"] == (["d-VOO"], [3])
    assert 2 <= activas["max"] <= 6                    # en paralelo, con tope de 6
    assert dt < 8 * 0.15 * 0.6                         # bastante menos que las 8 descargas en fila (1.2 s)


def test_una_emisora_que_falla_no_tumba_a_las_demas(monkeypatch):
    def falso(session, sym, years=15, interval="1d"):
        if sym == "MALA":
            raise RuntimeError("yahoo caído")           # yahoo_daily real lo captura; aquí se prueba que no se propaga distinto
        return ["d"], [1]

    # yahoo_daily real atrapa sus excepciones; se simula esa conducta
    def seguro(session, sym, years=15, interval="1d"):
        try:
            return falso(session, sym, years, interval)
        except Exception:
            return [], []
    monkeypatch.setattr(qe, "yahoo_daily", seguro)
    out = qe.yahoo_many(object(), ["A", "MALA", "B"], 5, "1d")
    assert out["MALA"] == ([], []) and out["A"] == (["d"], [1]) and out["B"] == (["d"], [1])


def test_portfolio_inputs_usa_la_descarga_en_paralelo(monkeypatch):
    llamadas = []
    monkeypatch.setattr(qe, "yahoo_many", lambda s, syms, years, iv, workers=6: llamadas.append((list(syms), iv)) or {x: ([], []) for x in syms})
    qe.portfolio_inputs(object(), ["AAPL", "MSFT", "AAPL"])
    assert llamadas == [(["AAPL", "MSFT", "MXN=X"], "1wk")]


# ── Lo que el informe afirmaba y NO ocurre: conexiones retenidas durante las llamadas lentas ──

@pytest.fixture
def conexiones():
    """Cuenta las conexiones del pool que están sacadas (checkout - checkin) en cada momento."""
    engine = persistence.get_engine()
    estado = {"abiertas": 0}

    def salida(*a):
        estado["abiertas"] += 1

    def entrada(*a):
        estado["abiertas"] -= 1
    event.listen(engine, "checkout", salida)
    event.listen(engine, "checkin", entrada)
    yield estado
    event.remove(engine, "checkout", salida)
    event.remove(engine, "checkin", entrada)


def test_la_ia_no_retiene_una_conexion_de_postgres_mientras_espera_a_openrouter(client, auth, monkeypatch, conexiones):
    """El informe decía que 30 usuarios en IA agotaban el pool. Cada endpoint hace commit (cuota)
    ANTES de llamar al proveedor, y SQLAlchemy devuelve la conexión al pool al hacer commit."""
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "clave-de-prueba-123456")
    abiertas_durante = []

    def lenta(models, messages, temperature=0.4, max_tokens=2200):
        abiertas_durante.append(conexiones["abiertas"])
        return "Texto del análisis", "modelo-x"
    monkeypatch.setattr(api, "_openrouter_chat", lenta)

    r = client.post("/api/ai/insights", json={"metrics": {"a": 1}})
    assert r.status_code == 200, r.text
    assert abiertas_durante == [0], f"conexiones sacadas durante la llamada lenta: {abiertas_durante}"


def test_las_vistas_bl_no_retienen_conexion_durante_openrouter(client, auth, monkeypatch, conexiones):
    client.get("/api/account/bootstrap")
    _set_plan("user_cap", "Advisor Pro")
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "clave-de-prueba-123456")
    abiertas_durante = []

    def lenta(models, messages, temperature=0.4, max_tokens=2200):
        abiertas_durante.append(conexiones["abiertas"])
        return ('{"views": [{"target": "asset:AAPL", "annual_return_delta": -0.06, "confidence": 0.65, "rationale": "x"}],'
                ' "horizon_months": 18, "note": "ok"}'), "modelo-x"
    monkeypatch.setattr(api, "_openrouter_chat", lenta)
    body = {"prompt": "Si la tecnología de EE. UU. corrige 18 meses", "universe": [{"id": "asset:AAPL", "label": "Apple"}], "base": "MXN"}
    r = client.post("/api/quant/bl-views", json=body)
    assert r.status_code == 200, r.text
    assert abiertas_durante == [0]


def test_los_endpoints_quant_no_retienen_conexion_durante_la_descarga_de_yahoo(client, auth, monkeypatch, conexiones):
    client.get("/api/account/bootstrap")
    _set_plan("user_cap", "Investor")
    api._QUANT_PI_CACHE._store.clear()
    api._QUANT_VOL_CACHE._store.clear()
    abiertas_durante = []

    monkeypatch.setattr(qe, "portfolio_inputs", lambda s, t: abiertas_durante.append(conexiones["abiertas"]) or {"assets": {}})
    monkeypatch.setattr(qe, "vol_forecast", lambda s, t, w, c, b="MXN": abiertas_durante.append(conexiones["abiertas"]) or {"vol": 0.2})
    assert client.post("/api/quant/portfolio-inputs", json={"tickers": ["AAPL"]}).status_code == 200
    assert client.post("/api/quant/vol-forecast", json={"tickers": ["VOO"], "weights": [1.0], "ccys": ["USD"]}).status_code == 200
    assert abiertas_durante == [0, 0], f"conexiones sacadas durante la descarga: {abiertas_durante}"


def test_el_contador_de_conexiones_si_detecta_una_conexion_retenida(conexiones):
    """Control de las pruebas anteriores: un SELECT sin commit SÍ deja la conexión sacada del pool,
    así que un 0 en ellas significa algo y no un contador que nunca se mueve."""
    from sqlalchemy import select
    persistence.get_engine()
    with persistence._session_factory() as s:
        s.execute(select(persistence.AppUser).limit(1)).all()
        assert conexiones["abiertas"] == 1
        s.commit()
        assert conexiones["abiertas"] == 0
