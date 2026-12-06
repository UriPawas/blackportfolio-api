"""Intervalos y rango "all" de /api/chart/{symbol}, sin red.

Yahoo y Binance.US van simulados sobre `api._HTTP_SESSION.get`. El simulador de
Binance pagina como la API real: sin `endTime` devuelve las últimas velas, con
`endTime` devuelve las velas con openTime ≤ endTime (límite 1000).
"""
import pytest
from fastapi.testclient import TestClient

import api

BINANCE_URL = "https://api.binance.us/api/v3/klines"
YAHOO_PREFIX = "https://query1.finance.yahoo.com/v8/finance/chart/"
T0 = 1_600_000_000_000  # ms


class _FakeResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def _serie(n, step_ms):
    """n velas [openTime, O, H, L, C, volume] con cierres que varían."""
    return [[T0 + i * step_ms, 100.0 + i, 101.0 + i, 99.0 + i, 100.5 + i, 1.0]
            for i in range(n)]


def _yahoo_payload(n=10):
    return {"chart": {"result": [{
        "meta": {"symbol": "AAPL"},
        "timestamp": list(range(n)),
        "indicators": {"quote": [{"close": [100.0 + i for i in range(n)]}]},
    }], "error": None}}


@pytest.fixture(autouse=True)
def cachés_limpias():
    """Sin esto, un caso contamina al siguiente por las cachés de chart."""
    api._CHART_CACHE._store.clear()
    api._CHART_ALL_CACHE._store.clear()
    yield
    api._CHART_CACHE._store.clear()
    api._CHART_ALL_CACHE._store.clear()


@pytest.fixture
def http(monkeypatch):
    """Doble de _HTTP_SESSION.get: registra cada llamada y responde Yahoo/Binance."""
    class _Doble:
        def __init__(self):
            self.llamadas = []   # (url, params, kwargs)
            self.binance_series = []  # velas ascendentes que "tiene" Binance
            self.yahoo_payload = _yahoo_payload()
            self.binance_fail = False

        def binance_llamadas(self):
            return [(u, p) for u, p, _ in self.llamadas if u == BINANCE_URL]

        def yahoo_llamadas(self):
            return [u for u, _, _ in self.llamadas if u.startswith(YAHOO_PREFIX)]

        def __call__(self, url, params=None, **kwargs):
            self.llamadas.append((url, dict(params or {}), kwargs))
            if url == BINANCE_URL:
                if self.binance_fail:
                    return _FakeResponse({"code": -1}, status_code=500)
                limit = (params or {}).get("limit", 500)
                end = (params or {}).get("endTime")
                cand = [k for k in self.binance_series if end is None or k[0] <= end]
                return _FakeResponse(cand[-limit:])
            if url.startswith(YAHOO_PREFIX):
                return _FakeResponse(self.yahoo_payload)
            raise AssertionError(f"URL inesperada en la prueba: {url}")

    doble = _Doble()
    monkeypatch.setattr(api._HTTP_SESSION, "get", doble)
    return doble


@pytest.fixture
def client():
    return TestClient(api.app)


# ── Acciones: range=all ────────────────────────────────────────────────────────

def test_range_all_en_acciones_pide_desde_1970(client, http):
    r = client.get("/api/chart/AAPL", params={"range": "all", "interval": "1d"})
    assert r.status_code == 200
    url = http.yahoo_llamadas()[0]
    assert "period1=-2208994789" in url
    assert "period2=" in url
    assert "interval=1d" in url
    assert "range=" not in url


def test_range_all_usa_su_propia_cache(client, http):
    client.get("/api/chart/AAPL", params={"range": "all", "interval": "1d"})
    client.get("/api/chart/AAPL", params={"range": "all", "interval": "1d"})
    assert len(http.yahoo_llamadas()) == 1  # segunda vez sale de caché
    assert "AAPL:all:1d" in api._CHART_ALL_CACHE._store
    assert "AAPL:all:1d" not in api._CHART_CACHE._store


def test_range_distinto_de_all_sigue_en_la_cache_normal(client, http):
    client.get("/api/chart/AAPL", params={"range": "1mo", "interval": "1d"})
    assert "AAPL:1mo:1d" in api._CHART_CACHE._store
    assert "AAPL:1mo:1d" not in api._CHART_ALL_CACHE._store
    assert "period1=-2208994789" not in http.yahoo_llamadas()[0]


def test_horarias_a_2y_no_tocan_el_borde_de_730_dias(client, http):
    import re
    client.get("/api/chart/AAPL", params={"range": "2y", "interval": "60m", "exact": 1})
    url = http.yahoo_llamadas()[0]
    p1 = int(re.search(r"period1=(-?\d+)", url).group(1))
    p2 = int(re.search(r"period2=(\d+)", url).group(1))
    assert p2 - p1 <= 729 * 86400


def test_diarias_a_2y_conservan_el_rango_completo(client, http):
    import re
    client.get("/api/chart/AAPL", params={"range": "2y", "interval": "1d"})
    url = http.yahoo_llamadas()[0]
    p1 = int(re.search(r"period1=(-?\d+)", url).group(1))
    p2 = int(re.search(r"period2=(\d+)", url).group(1))
    assert p2 - p1 == 63072000


# ── Cripto con exact=1 ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("yahoo_iv, binance_iv", [
    ("5m", "5m"), ("60m", "1h"), ("1d", "1d"), ("1wk", "1w"),
    ("15m", "15m"), ("1mo", "1M"), ("2m", "1m"), ("90m", "1h"),
])
def test_exact_respeta_el_intervalo_de_binance(client, http, yahoo_iv, binance_iv):
    http.binance_series = _serie(5, 60_000)
    r = client.get("/api/chart/BTC-USD",
                   params={"range": "all", "interval": yahoo_iv, "exact": 1})
    assert r.status_code == 200
    (_, params), = http.binance_llamadas()
    assert params["interval"] == binance_iv
    assert params["symbol"] == "BTCUSDT"


def test_exact_intervalo_desconocido_se_rechaza(client, http):
    """Antes caía a 1d; ahora la validación global de parámetros lo corta con 400 y no sale a ningún proveedor.
    El respaldo a 1d de _binanceus_klines_exact queda como defensa en profundidad."""
    http.binance_series = _serie(5, 86_400_000)
    r = client.get("/api/chart/BTC-USD", params={"range": "1y", "interval": "7x", "exact": 1})
    assert r.status_code == 400
    assert http.binance_llamadas() == []


def test_todos_los_intervalos_del_mapa_cripto_pasan_la_validacion():
    assert set(api._YAHOO_IV_TO_BINANCE) <= api._CHART_INTERVALS


def test_exact_recorta_a_las_velas_del_rango(client, http):
    # 1y con 1d → 365 + 2 velas necesarias. Binance devuelve 1000: se queda con las últimas 367.
    http.binance_series = _serie(1000, 86_400_000)
    r = client.get("/api/chart/BTC-USD", params={"range": "1y", "interval": "1d", "exact": 1})
    assert len(r.json()["chart"]["result"][0]["timestamp"]) == 367
    assert len(http.binance_llamadas()) == 1


# ── Paginación ─────────────────────────────────────────────────────────────────

def test_paginacion_1000_1000_400_da_2400_ordenadas_sin_duplicados(client, http):
    http.binance_series = _serie(2400, 3_600_000)
    r = client.get("/api/chart/BTC-USD", params={"range": "all", "interval": "60m", "exact": 1})
    ts = r.json()["chart"]["result"][0]["timestamp"]
    assert len(ts) == 2400
    assert ts == sorted(ts)
    assert len(set(ts)) == 2400

    llamadas = http.binance_llamadas()
    assert len(llamadas) == 3
    assert "endTime" not in llamadas[0][1]
    # endTime de cada página = openTime más viejo de la anterior − 1
    assert llamadas[1][1]["endTime"] == T0 + 1400 * 3_600_000 - 1
    assert llamadas[2][1]["endTime"] == T0 + 400 * 3_600_000 - 1
    assert all(p["limit"] == 1000 for _, p in llamadas)


def test_paginacion_se_detiene_al_juntar_las_velas_necesarias(client, http):
    # 5d con 1h → 120 + 2 velas; la primera página ya basta.
    http.binance_series = _serie(3000, 3_600_000)
    client.get("/api/chart/BTC-USD", params={"range": "5d", "interval": "60m", "exact": 1})
    assert len(http.binance_llamadas()) == 1


def test_tope_de_6_paginas(client, http):
    http.binance_series = _serie(10_000, 3_600_000)
    r = client.get("/api/chart/BTC-USD", params={"range": "all", "interval": "60m", "exact": 1})
    assert len(http.binance_llamadas()) == 6
    assert len(r.json()["chart"]["result"][0]["timestamp"]) == 6000


def test_exact_con_binance_caido_usa_el_respaldo_como_antes(client, http, monkeypatch):
    http.binance_fail = True
    monkeypatch.setattr(api, "_coingecko_ohlc", lambda s, r: [])
    r = client.get("/api/chart/BTC-USD", params={"range": "1mo", "interval": "1h", "exact": 1})
    assert r.status_code == 200
    # Sin velas de Binance ni de CoinGecko, el último recurso es Yahoo (no cacheado).
    assert any(YAHOO_PREFIX in u for u in http.yahoo_llamadas())
    assert "crypto:x:BTC-USD:1mo:1h" not in api._CHART_CACHE._store


# ── Sin exact: comportamiento actual ───────────────────────────────────────────

def test_sin_exact_cripto_sigue_eligiendo_intervalo_por_rango(client, http):
    http.binance_series = _serie(5, 86_400_000)
    r = client.get("/api/chart/BTC-USD", params={"range": "1y", "interval": "5m"})
    assert r.status_code == 200
    (_, params), = http.binance_llamadas()
    assert params == {"symbol": "BTCUSDT", "interval": "1d", "limit": 365}


def test_sin_exact_usa_la_clave_de_cache_vieja(client, http):
    http.binance_series = _serie(5, 86_400_000)
    client.get("/api/chart/BTC-USD", params={"range": "1y", "interval": "5m"})
    assert "crypto:BTC-USD:1y" in api._CHART_CACHE._store
    assert not any(k.startswith("crypto:x:") for k in api._CHART_CACHE._store)


def test_exact_0_es_igual_que_no_mandar_exact(client, http):
    http.binance_series = _serie(5, 86_400_000)
    client.get("/api/chart/BTC-USD", params={"range": "1y", "interval": "5m", "exact": 0})
    (_, params), = http.binance_llamadas()
    assert params == {"symbol": "BTCUSDT", "interval": "1d", "limit": 365}
    assert "crypto:BTC-USD:1y" in api._CHART_CACHE._store


# ── La caché distingue intervalos ──────────────────────────────────────────────

def test_cache_exact_distingue_intervalos(client, http):
    http.binance_series = _serie(5, 300_000)
    client.get("/api/chart/BTC-USD", params={"range": "1d", "interval": "5m", "exact": 1})
    client.get("/api/chart/BTC-USD", params={"range": "1d", "interval": "60m", "exact": 1})
    client.get("/api/chart/BTC-USD", params={"range": "1d", "interval": "5m", "exact": 1})
    ivs = [p["interval"] for _, p in http.binance_llamadas()]
    assert ivs == ["5m", "1h"]  # la tercera sale de caché
    assert "crypto:x:BTC-USD:1d:5m" in api._CHART_CACHE._store
    assert "crypto:x:BTC-USD:1d:60m" in api._CHART_CACHE._store


def test_cache_exact_all_va_a_la_cache_propia(client, http):
    http.binance_series = _serie(5, 86_400_000)
    client.get("/api/chart/BTC-USD", params={"range": "all", "interval": "1d", "exact": 1})
    assert "crypto:x:BTC-USD:all:1d" in api._CHART_ALL_CACHE._store
    assert "crypto:x:BTC-USD:all:1d" not in api._CHART_CACHE._store
