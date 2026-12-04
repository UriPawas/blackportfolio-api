"""Tasas e inflación reales y crisis reproducidas (lista 1.3 de la auditoría matemática, nov-2026).

- /api/risk-free-rate?currency=MXN responde con Cetes 28 (SF60633) y cae a la TIIE si la serie no es la esperada;
  sin parámetro sigue respondiendo la TIIE (clientes viejos que la rotulan así).
- /api/inflation: UDIS (MXN), FRED T10YIE (USD), meta del banco central (resto).
- /api/stress-replay: lo que hizo cada emisora en cada crisis, o null si aún no cotizaba.
Ninguna prueba sale a internet."""
import calendar
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import api


def _bmx(titulo, datos):
    return {"bmx": {"series": [{"idSerie": "X", "titulo": titulo, "datos": [{"fecha": f, "dato": d} for f, d in datos]}]}}


def _ts(iso):
    return calendar.timegm(time.strptime(iso, "%Y-%m-%d"))


@pytest.fixture
def red(monkeypatch):
    """`rutas`: lista de (subcadena de la URL, respuesta). La primera que coincide contesta."""
    estado = SimpleNamespace(rutas=[], llamadas=[])

    def get(url, params=None, headers=None, timeout=None):
        clave = url + "?" + "&".join(f"{k}={v}" for k, v in (params or {}).items())
        estado.llamadas.append(clave)
        for frag, resp in estado.rutas:
            if frag in clave:
                if isinstance(resp, int):
                    return SimpleNamespace(status_code=resp, json=lambda: {}, text="")
                if isinstance(resp, str):
                    return SimpleNamespace(status_code=200, text=resp, json=lambda: {})
                return SimpleNamespace(status_code=200, json=lambda r=resp: r, text="")
        return SimpleNamespace(status_code=500, json=lambda: {}, text="")

    monkeypatch.setattr(api._HTTP_SESSION, "get", get)
    for c in (api._RFR_CACHE, api._RFR_FAIL_CACHE, api._INFL_CACHE, api._INFL_FAIL_CACHE, api._REPLAY_CACHE, api._TIIE_CACHE_V2):
        c._store.clear()
    return estado


@pytest.fixture
def client(logged_in):
    return TestClient(api.app)


def test_mxn_usa_cetes_28(client, red):
    red.rutas = [("SF60633", _bmx("Cetes a 28 días, tasa de rendimiento", [("19/11/2026", "6.19"), ("26/11/2026", "6.20")]))]
    j = client.get("/api/risk-free-rate?currency=MXN").json()
    assert j["rate"] == 6.20 and j["label"].startswith("Cetes 28") and j["date"] == "2026-11-26"


def test_serie_equivocada_cae_a_tiie(client, red):
    red.rutas = [("SF60633", _bmx("Reservas internacionales", [("26/11/2026", "6.5")])),
                 ("SF43783", _bmx("TIIE 28", [("27/11/2026", "6.6353")]))]
    j = client.get("/api/risk-free-rate?currency=MXN").json()
    assert j["rate"] == 6.6353 and "TIIE" in j["label"]


def test_sin_parametro_sigue_siendo_tiie(client, red):
    red.rutas = [("SF43783", _bmx("TIIE 28", [("27/11/2026", "6.6353")]))]
    j = client.get("/api/risk-free-rate").json()
    assert "TIIE" in j["label"] and not any("SF60633" in u for u in red.llamadas)


def test_historia_de_cetes(client, red):
    red.rutas = [("SF60633/datos/oportuno", _bmx("Cetes a 28 días", [("26/11/2026", "6.20")])),
                 ("SF60633/datos/", _bmx("Cetes a 28 días", [("05/12/2025", "7.10"), ("N/E", "N/E"), ("26/11/2026", "6.20")]))]
    j = client.get("/api/risk-free-rate?currency=MXN&history=1").json()
    assert j["rate"] == 6.20 and j["history"] == [["2025-12-05", 7.10], ["2026-11-26", 6.20]]


def test_inflacion_mxn_por_udis(client, red):
    dias = [time.strftime("%d/%m/%Y", time.gmtime(_ts("2025-10-20") + k * 86400)) for k in range(400)]
    # UDI que crece 4 % anual compuesto día a día
    red.rutas = [("SP68257", _bmx("Valor de UDIS", [(d, str(8.0 * 1.04 ** (k / 365))) for k, d in enumerate(dias)]))]
    j = client.get("/api/inflation?currency=MXN").json()
    assert j["source"] == "banxico" and abs(j["rate"] - 4.0) < 0.02


def test_inflacion_usd_breakeven_fred(client, red):
    red.rutas = [("fredgraph", "observation_date,T10YIE\n2026-11-25,2.12\n2026-11-26,\n2026-11-27,2.15\n")]
    j = client.get("/api/inflation?currency=USD").json()
    assert j["rate"] == 2.15 and "T10YIE" in j["label"]


def test_inflacion_usd_del_tesoro_nominal_menos_real(client, red):
    red.rutas = [("type=daily_treasury_real_yield_curve", 'Date,"5 YR","7 YR","10 YR","20 YR","30 YR"\n11/27/2026,2.58,2.68,2.79,3.05,3.19\n11/25/2026,2.52,2.61,2.73,2.98,3.13\n'),
                 ("type=daily_treasury_yield_curve", 'Date,"1 Mo","10 Yr","30 Yr"\n11/27/2026,4.27,4.94,5.33\n11/25/2026,4.25,4.90,5.30\n'),
                 ("fredgraph", "observation_date,T10YIE\n2026-11-27,9.99\n")]
    j = client.get("/api/inflation?currency=USD").json()
    assert j["rate"] == 2.15 and j["source"] == "treasury" and j["date"] == "2026-11-27"
    assert not any("fredgraph" in u for u in red.llamadas)  # con el Tesoro no hace falta FRED


def test_fuentes_caidas_se_recuerdan_una_hora(client, red):
    red.rutas = []  # todo responde 500
    assert client.get("/api/inflation?currency=USD").json()["source"] == "fallback"
    assert client.get("/api/risk-free-rate?currency=MXN").json()["source"] == "fallback"
    antes = len(red.llamadas)
    assert client.get("/api/inflation?currency=USD").json()["source"] == "fallback"
    assert client.get("/api/risk-free-rate?currency=MXN").json()["source"] == "fallback"
    assert len(red.llamadas) == antes  # la segunda vez no salió a la red


def test_inflacion_otras_monedas_es_referencia(client, red):
    j = client.get("/api/inflation?currency=EUR").json()
    assert j["rate"] == 2.0 and j["source"] == "reference"


def _chart(fechas_valores):
    return {"chart": {"result": [{"meta": {"gmtoffset": 0}, "timestamp": [_ts(d) for d, _ in fechas_valores],
                                  "indicators": {"quote": [{"close": [v for _, v in fechas_valores]}],
                                                 "adjclose": [{"adjclose": [v for _, v in fechas_valores]}]}}]}}


def test_replay_por_emisora_y_null_si_no_cotizaba(client, red):
    viejo = [("2008-08-29", 100.0), ("2009-03-09", 53.0), ("2020-02-19", 300.0), ("2020-03-23", 200.0), ("2021-12-31", 400.0), ("2022-12-30", 320.0)]
    nuevo = [("2014-09-17", 10.0), ("2020-02-19", 9.0), ("2020-03-23", 6.0), ("2021-12-31", 40.0), ("2022-12-30", 16.0)]
    red.rutas = [("VIEJO", _chart(viejo)), ("NUEVO", _chart(nuevo)), ("NOEXISTE", 404)]
    j = client.get("/api/stress-replay?symbols=VIEJO,NUEVO,NOEXISTE,<script>").json()
    s = j["symbols"]
    assert set(s) == {"VIEJO", "NUEVO", "NOEXISTE"}  # el símbolo con caracteres raros se descarta
    assert {k: s["VIEJO"]["r"][k] for k in ("gfc", "covid", "y2022")} == {"gfc": -0.47, "covid": round(200 / 300 - 1, 5), "y2022": -0.2}
    assert s["VIEJO"]["r"]["y2015"] is None  # sin cierres dentro de la ventana
    assert s["NUEVO"]["r"]["gfc"] is None and s["NUEVO"]["r"]["y2022"] == -0.6
    assert s["NOEXISTE"]["first"] is None and j["windows"]["covid"] == {"start": "2020-02-19", "end": "2020-03-23"}


def test_indice_de_precios_usd_de_la_bls(client, red):
    datos = [{"year": "2026", "period": f"M{m:02d}", "value": str(320 + m)} for m in range(1, 11)] + \
            [{"year": "2025", "period": f"M{m:02d}", "value": str(310 + m)} for m in range(1, 13)] + [{"year": "2025", "period": "M13", "value": "999"}]
    red.rutas = [("api.bls.gov", {"status": "REQUEST_SUCCEEDED", "Results": {"series": [{"data": datos}]}})]
    j = client.get("/api/price-index?currency=USD").json()
    assert j["source"] == "bls" and j["freq"] == "M" and len(j["points"]) == 22
    assert j["points"][0] == ["2025-01-15", 311.0] and j["points"][-1] == ["2026-10-15", 330.0]  # M13 (promedio anual) fuera


def test_inpc_oficial_y_respaldo_udis(client, red):
    meses = [(f"01/{m:02d}/{y}", str(100 + i)) for i, (y, m) in enumerate([(y, m) for y in range(2016, 2027) for m in range(1, 13)])]
    red.rutas = [("SP1/datos/", _bmx("Índice Nacional de Precios al Consumidor", meses))]
    j = client.get("/api/price-index?currency=MXN&kind=inpc").json()
    assert j["source"] == "banxico-inpc" and j["freq"] == "M" and j["points"][0][0] == "2016-01-01"
    api._PI_CACHE._store.clear(); api._PI_FAIL_CACHE._store.clear()
    dias = [time.strftime("%d/%m/%Y", time.gmtime(_ts("2025-01-01") + k * 86400)) for k in range(400)]
    red.rutas = [("SP1/datos/", _bmx("Otra serie", meses)), ("SP68257", _bmx("Valor de UDIS", [(d, "8.5") for d in dias]))]
    j = client.get("/api/price-index?currency=MXN&kind=inpc").json()
    assert j["source"] == "banxico-udis" and j["freq"] == "D"


def test_historia_mensual_y_cetes(client, red):
    red.rutas = [("VIEJO", _chart([("2024-01-31", 100.0), ("2024-02-29", 110.0), ("2024-02-29", 111.0)])),
                 ("SF60633/datos/", _bmx("Cetes a 28 días", [("04/01/2024", "11.2"), ("25/01/2024", "11.3"), ("01/02/2024", "11.1")]))]
    j = client.get("/api/history-monthly?symbols=VIEJO,CETES28").json()["symbols"]
    assert j["VIEJO"]["points"] == [["2024-01", 100.0], ["2024-02", 111.0]]
    assert j["CETES28"]["rate"] is True and j["CETES28"]["points"] == [["2024-01", 11.3], ["2024-02", 11.1]]
