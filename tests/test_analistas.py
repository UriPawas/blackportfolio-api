"""/api/analysts/{symbol}: consenso de analistas de la tarjeta de Mercados.

Es contenido accesorio (como las noticias): sin cobertura o con Yahoo caído la respuesta es 200 con
`available: false`, nunca un 404/503 que ensucie la consola. Ninguna prueba sale a internet."""
from types import SimpleNamespace

import pandas as pd
import pytest
from fastapi.testclient import TestClient

import api

INFO_AAPL = {"quoteType": "EQUITY", "currency": "USD", "currentPrice": 345.52, "targetMeanPrice": 347.36,
             "targetMedianPrice": 356.5, "targetHighPrice": 425.0, "targetLowPrice": 250.0, "numberOfAnalystOpinions": 38}
RESUMEN = pd.DataFrame([
    {"period": "0m", "strongBuy": 6, "buy": 20, "hold": 12, "sell": 3, "strongSell": 3},
    {"period": "-3m", "strongBuy": 6, "buy": 19, "hold": 13, "sell": 3, "strongSell": 3},
    {"period": "-1m", "strongBuy": 6, "buy": 20, "hold": 12, "sell": 3, "strongSell": 3},
    {"period": "-12m", "strongBuy": 1, "buy": 1, "hold": 1, "sell": 1, "strongSell": 1},  # fuera de la ventana: se ignora
])


@pytest.fixture(autouse=True)
def cache_limpia():
    for c in (api._ANALYSTS_CACHE, api._ANALYSTS_FAIL_CACHE, api._INFO_CACHE):
        c._store.clear()
    yield
    for c in (api._ANALYSTS_CACHE, api._ANALYSTS_FAIL_CACHE, api._INFO_CACHE):
        c._store.clear()


@pytest.fixture
def yahoo(monkeypatch):
    """`info` y `resumen` son lo que contestará Yahoo; si `info` es una excepción, se lanza. `pedidos` cuenta Tickers creados."""
    est = SimpleNamespace(info=dict(INFO_AAPL), resumen=RESUMEN, pedidos=[])

    class _Ticker:
        @property
        def info(self):
            if isinstance(est.info, Exception):
                raise est.info
            return est.info

        @property
        def recommendations_summary(self):
            if isinstance(est.resumen, Exception):
                raise est.resumen
            return est.resumen

    def Ticker(sym):
        est.pedidos.append(sym)
        return _Ticker()

    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=Ticker))
    return est


@pytest.fixture
def client(logged_in):
    return TestClient(api.app)


def test_accion_con_cobertura(client, yahoo):
    j = client.get("/api/analysts/TAAPL").json()
    assert j["available"] is True and j["currency"] == "USD" and j["price"] == 345.52
    assert j["target"] == {"mean": 347.36, "median": 356.5, "high": 425.0, "low": 250.0, "n": 38}
    assert j["ratings"] == {"strongBuy": 6, "buy": 20, "hold": 12, "sell": 3, "strongSell": 3, "total": 44}
    assert [x["period"] for x in j["trend"]] == ["0m", "-1m", "-3m"]  # del más reciente al más viejo, sin "-12m"


def test_se_cachea_seis_horas(client, yahoo):
    a = client.get("/api/analysts/TCACHE").json()
    assert client.get("/api/analysts/TCACHE").json() == a
    assert yahoo.pedidos == ["TCACHE"]


@pytest.mark.parametrize("tipo", ["ETF", "CRYPTOCURRENCY", "INDEX", "CURRENCY", "MUTUALFUND"])
def test_lo_que_no_es_accion_no_tiene_tarjeta(client, yahoo, tipo):
    yahoo.info = {"quoteType": tipo, "currency": "USD", "regularMarketPrice": 100.0}
    assert client.get("/api/analysts/TNOEQ").json() == {"available": False}


def test_accion_sin_analistas(client, yahoo):
    yahoo.info = {"quoteType": "EQUITY", "currency": "MXN", "currentPrice": 12.0}
    yahoo.resumen = pd.DataFrame()
    assert client.get("/api/analysts/TSINAN").json() == {"available": False}


def test_solo_ratings_sin_precio_objetivo(client, yahoo):
    yahoo.info = {"quoteType": "EQUITY", "currency": "USD", "currentPrice": 20.0}
    j = client.get("/api/analysts/TSOLORT").json()
    assert j["available"] is True and j["target"] is None and j["ratings"]["total"] == 44


def test_solo_precio_objetivo_si_falla_el_desglose(client, yahoo):
    yahoo.resumen = RuntimeError("404")
    j = client.get("/api/analysts/TSOLOTG").json()
    assert j["available"] is True and j["ratings"] is None and j["target"]["mean"] == 347.36 and j["trend"] == []


def test_objetivo_en_otra_divisa_se_descarta_pero_quedan_las_recomendaciones(client, yahoo):
    yahoo.info = dict(INFO_AAPL, currentPrice=3.0)  # objetivo 347 contra precio 3: error de unidades, no una opinión
    j = client.get("/api/analysts/TUNID").json()
    assert j["available"] is True and j["target"] is None and j["ratings"]["total"] == 44


def test_yahoo_caido_responde_200_y_se_recuerda_un_minuto(client, yahoo):
    yahoo.info = TimeoutError("sin red")
    r = client.get("/api/analysts/TCAIDO")
    assert r.status_code == 200 and r.json() == {"available": False, "unavailable": True}
    yahoo.info = dict(INFO_AAPL)
    assert client.get("/api/analysts/TCAIDO").json() == {"available": False, "unavailable": True}
    assert yahoo.pedidos == ["TCAIDO"]  # la segunda salió de la memoria del fallo


@pytest.mark.parametrize("sym", ["A" * 21, "A$B", "A%20B"])
def test_simbolo_invalido_no_llega_a_yahoo(client, yahoo, sym):
    r = client.get(f"/api/analysts/{sym}")
    assert r.status_code == 200 and r.json() == {"available": False} and yahoo.pedidos == []
