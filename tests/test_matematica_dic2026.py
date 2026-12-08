"""Correcciones matemáticas de dic-2026 en el backend: TTM de estados financieros, dividendos (yield y frecuencia) y la
volatilidad táctica de 90 días con cripto. Ninguna prueba sale a internet."""
import datetime as dt
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

import api
import quant_engine as qe


@pytest.fixture
def client(logged_in):
    return TestClient(api.app)


@pytest.fixture(autouse=True)
def cache_limpia():
    caches = (api._FINANCIALS_CACHE, api._DIVIDENDS_CACHE)
    for c in caches:
        c._store.clear()
    yield
    for c in caches:
        c._store.clear()


def _cols(n, start="2025-12-31"):
    # trimestres del más reciente al más viejo, como los entrega yfinance
    d = pd.Timestamp(start)
    return [d - pd.DateOffset(months=3 * i) for i in range(n)]


def _ticker_financiero(q_income, a_income=None):
    cols_q = _cols(len(next(iter(q_income.values()))))
    q = pd.DataFrame(q_income, index=cols_q).T
    a = pd.DataFrame(a_income or {}, index=_cols(1)).T if a_income else pd.DataFrame()
    vacio = pd.DataFrame()
    return SimpleNamespace(financials=a, quarterly_financials=q, balance_sheet=vacio, quarterly_balance_sheet=vacio,
                           cashflow=vacio, quarterly_cashflow=vacio)


def test_ttm_de_eps_es_la_suma_de_cuatro_trimestres_y_las_acciones_van_en_millones(client, monkeypatch):
    t = _ticker_financiero(
        {"Basic EPS": [1.80, 1.70, 1.60, 1.50, 1.40], "Total Revenue": [400e6, 300e6, 200e6, 100e6, 50e6],
         "Basic Average Shares": [15e9, 15.1e9, 15.2e9, 15.3e9, 15.4e9]},
        {"Basic EPS": [6.0], "Total Revenue": [1e9], "Basic Average Shares": [15.2e9]})
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t))
    inc = client.get("/api/financials/TTTM1").json()["income"]
    fila = {r["label"]: r for r in inc["rows"]}
    assert inc["dates"][0] == "TTM"
    assert fila["EPS Básico"]["values"][0] == 6.60                       # 1.50+1.60+1.70+1.80, no el promedio 1.65
    assert fila["Ingresos Totales"]["values"][0] == int(1000e6 / 1000)   # suma de 4 trimestres, en miles
    assert fila["Acciones Básicas (M)"]["kind"] == "shares"
    assert fila["Acciones Básicas (M)"]["values"][0] == 15000.0          # último trimestre en MILLONES, no 4× ni en miles
    assert fila["Acciones Básicas (M)"]["values"][1] == 15200.0          # la columna anual, también en millones


def test_ttm_con_menos_de_cuatro_trimestres_no_se_etiqueta_ttm(client, monkeypatch):
    t = _ticker_financiero({"Basic EPS": [1.8, 1.7, 1.6, np.nan], "Total Revenue": [4e6, 3e6, 2e6, np.nan]},
                           {"Basic EPS": [6.0], "Total Revenue": [1e7]})
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t))
    inc = client.get("/api/financials/TTTM2").json()["income"]
    fila = {r["label"]: r for r in inc["rows"]}
    assert fila["EPS Básico"]["values"][0] is None and fila["Ingresos Totales"]["values"][0] is None


def _ticker_dividendos(info, pagos):
    idx = pd.DatetimeIndex([pd.Timestamp(d, tz="America/New_York") for d, _ in pagos])
    serie = pd.Series([a for _, a in pagos], index=idx, dtype=float)
    return SimpleNamespace(info=info, dividends=serie)


def _fechas(n, cada_dias, termina_hace=20):
    fin = dt.date.today() - dt.timedelta(days=termina_hace)
    return [(fin - dt.timedelta(days=cada_dias * i)).isoformat() for i in range(n)][::-1]


@pytest.mark.parametrize("cada,esperada", [(30, "Mensual"), (91, "Trimestral"), (182, "Semestral"), (365, "Anual")])
def test_frecuencia_sale_de_los_pagos_reales(client, monkeypatch, cada, esperada):
    pagos = [(f, 0.25) for f in _fechas(6, cada)]
    t = _ticker_dividendos({"dividendRate": 1.0, "regularMarketPrice": 200.0, "dividendYield": 0.5}, pagos)
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t))
    assert client.get(f"/api/dividends/TFRQ{cada}").json()["summary"]["frequency"] == esperada


def test_yield_se_deriva_de_tasa_entre_precio_en_porcentaje(client, monkeypatch):
    # AAPL: $1.00 sobre $200 = 0.50 %. dividendYield de Yahoo viene en % (0.5) y trailingAnnual en decimal (0.005): antes se
    # tomaba uno u otro y la frecuencia salía de round(0.01) = 0
    pagos = [(f, 0.25) for f in _fechas(5, 91)]
    t = _ticker_dividendos({"dividendRate": 1.0, "regularMarketPrice": 200.0, "dividendYield": 0.5, "trailingAnnualDividendYield": 0.005}, pagos)
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t))
    s = client.get("/api/dividends/TYLD1").json()["summary"]
    assert s["yield"] == 0.5 and s["frequency"] == "Trimestral"
    # sin tasa ni precio: solo el decimal trailingAnnualDividendYield → se convierte a %, no queda 0.03 % por 3.20 %
    t2 = _ticker_dividendos({"trailingAnnualDividendYield": 0.032}, pagos)
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t2))
    assert client.get("/api/dividends/TYLD2").json()["summary"]["yield"] == pytest.approx(3.2)


def test_sin_pagos_recientes_no_hay_frecuencia(client, monkeypatch):
    pagos = [(f, 0.25) for f in _fechas(4, 91, termina_hace=900)]
    t = _ticker_dividendos({"dividendRate": 1.0, "regularMarketPrice": 200.0}, pagos)
    monkeypatch.setattr(api, "yf", SimpleNamespace(Ticker=lambda s: t))
    assert client.get("/api/dividends/TVIEJO").json()["summary"]["frequency"] is None


# ───────────────────────────── volatilidad táctica con cripto ─────────────────────────────
def test_vol_tactica_con_365_barras_al_anio_no_se_subestima():
    rng = np.random.default_rng(3)
    sd_dia = 0.60 / np.sqrt(365)                       # cripto: 60 % anual con 365 barras por año
    r = rng.standard_normal(365 * 6) * sd_dia
    m = qe.tactical_model(r, None, ppy=365.0)
    assert m is not None
    assert abs(m["horizonDays"] - 90) <= 1             # 90 días naturales ≈ 90 barras (91 por redondeo), no 63
    assert 0.55 < m["volHistMedian"] < 0.65            # con 252 salía 0.60·√(252/365) ≈ 0.50
    ant = qe.tactical_model(r)                         # convención bursátil por defecto, para comparar
    assert ant["horizonDays"] == 63 and ant["volHistMedian"] < 0.52


def test_vol_forecast_mide_barras_por_anio_de_la_malla_y_reporta_anios_reales(monkeypatch):
    n = 365 * 4
    fechas = [(dt.date(2021, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(n)]
    rng = np.random.default_rng(5)
    px = 100 * np.exp(np.cumsum(0.60 / np.sqrt(365) * rng.standard_normal(n)))
    monkeypatch.setattr(qe, "yahoo_daily", lambda s, sym, y, i: (fechas, px) if sym == "BTC-USD" else ([], np.array([])))
    cap = {}
    monkeypatch.setattr(qe, "tactical_model", lambda r, vix, ppy=252.0: cap.update(ppy=ppy, n=len(r)) or {"modelo": 1})
    out = qe.vol_forecast(None, ["BTC-USD"], [1.0], ["USD"], "USD")
    assert 360 < cap["ppy"] <= 370                      # malla con sábados y domingos
    assert out["years"] == pytest.approx(n / cap["ppy"], abs=0.1) and 3.9 < out["years"] < 4.1   # no 5.8 años


def test_portafolio_suma_rendimientos_simples_no_logaritmicos(monkeypatch):
    # dos activos: uno +10 % y otro −10 % el mismo día, 50/50: la cartera rinde (0.1 − 0.1)/2 = 0 %, no (ln1.1 + ln0.9)/2 = −0.5 %
    n = 900
    fechas = [(dt.date(2020, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(n)]
    a = np.full(n, 100.0); b = np.full(n, 100.0)
    a[500:] = 110.0; b[500:] = 90.0
    datos = {"AAA": a, "BBB": b}
    monkeypatch.setattr(qe, "yahoo_daily", lambda s, sym, y, i: (fechas, datos[sym]) if sym in datos else ([], np.array([])))
    cap = {}
    monkeypatch.setattr(qe, "tactical_model", lambda r, vix, ppy=252.0: cap.setdefault("r", np.array(r)) is not None and {})
    qe.vol_forecast(None, ["AAA", "BBB"], [0.5, 0.5], ["USD", "USD"], "USD")
    assert cap["r"][499] == pytest.approx(np.log1p(0.5 * 0.10 + 0.5 * -0.10), abs=1e-9)
