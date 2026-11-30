"""Calibraciones del motor cuantitativo con datos sintéticos de parámetros conocidos (sin red)."""
import math

import numpy as np

import quant_engine as qe


def test_hmm_recupera_tres_regimenes_y_los_ordena():
    rng = np.random.default_rng(1)
    A = np.array([[0.97, 0.025, 0.005], [0.06, 0.90, 0.04], [0.02, 0.08, 0.90]])
    mus = np.array([[-1.0, -1.0], [0.3, 0.2], [2.0, 2.2]])
    s, Y, S = 0, [], []
    for _ in range(1500):
        s = rng.choice(3, p=A[s]); S.append(s); Y.append(mus[s] + 0.35 * rng.standard_normal(2))
    fit = qe.hmm_fit(np.array(Y), restarts=3)
    assert np.all(np.diff(fit["mu"][:, 0]) > 0)                      # 0 = calma … 2 = estrés
    acc = np.mean(np.argmax(fit["gamma"], 1) == np.array(S))
    assert acc > 0.95
    assert np.allclose(fit["A"].sum(1), 1) and np.abs(np.diag(fit["A"]) - np.diag(A)).max() < 0.05
    assert abs(fit["xi_T"].sum() - 1) < 1e-9


def test_transicion_mensual_estocastica_y_estacionaria():
    Aw = np.array([[0.97, 0.025, 0.005], [0.06, 0.90, 0.04], [0.02, 0.08, 0.90]])
    Pm = qe.monthly_transition(Aw)
    assert np.allclose(Pm.sum(1), 1) and (Pm >= 0).all()
    pi = qe.stationary(Pm)
    assert np.allclose(pi @ Pm, pi, atol=1e-10)


def test_multiplicadores_conservan_varianza_y_deriva_de_largo_plazo():
    rng = np.random.default_rng(2)
    T = 3000
    g = np.zeros((T, 3)); st = rng.choice(3, T, p=[0.6, 0.3, 0.1]); g[np.arange(T), st] = 1
    vol = np.array([0.01, 0.02, 0.05])[st]; r = 0.001 + vol * rng.standard_normal(T) - 0.01 * (st == 2)
    pi = g.mean(0)
    m, dmu, ku = qe.regime_class_stats(g, r, pi)
    assert abs(float(np.dot(pi, m ** 2)) - 1) < 1e-9                 # Σπ·m² = 1
    assert abs(float(np.dot(pi, dmu))) < 1e-12                       # Σπ·δ = 0
    assert m[0] < m[1] < m[2] and dmu[2] < 0


def test_gjr_garch_recupera_apalancamiento():
    rng = np.random.default_rng(3)
    a, g, b, vbar = 0.05, 0.12, 0.80, 0.0004
    om = vbar * (1 - a - g / 2 - b); h = vbar; e = 0.0; r = []
    for _ in range(3000):
        h = om + (a + (g if e < 0 else 0)) * e * e + b * h
        e = math.sqrt(h) * rng.standard_normal(); r.append(e)
    fit = qe.gjr_fit(np.array(r))
    assert abs(fit["alpha"] - a) < 0.04 and abs(fit["gamma"] - g) < 0.07 and abs(fit["beta"] - b) < 0.08
    assert fit["persistence"] < 0.985 and fit["hRatio"] > 0
    assert qe.gjr_fit(np.array(r[:50])) is None


def test_ou_de_inflacion():
    rng = np.random.default_rng(4)
    pi = [0.04]
    for _ in range(200):
        pi.append(pi[-1] + 0.5 * (0.035 - pi[-1]) / 12 + 0.006 / math.sqrt(12) * rng.standard_normal())
    o = qe.ou_fit(pi)
    assert 0.1 < o["kappa"] < 2.0 and abs(o["sigma"] - 0.006) < 0.002
    assert qe.ou_fit(pi[:20]) is None


def test_endpoints_quant_no_esperan_la_calibracion_y_validan_emisoras(monkeypatch):
    import api
    import persistence
    from fastapi.testclient import TestClient
    from conftest import FakeAuth
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth()
    try:
        monkeypatch.setattr(api, "_quant_refresh", lambda: None)
        api._QUANT_STATE.update({"regime": None, "busy": False, "err": None})
        c = TestClient(api.app)
        r = c.get("/api/quant/regime")
        assert r.status_code == 200 and r.json()["ready"] is False
        api._QUANT_STATE.update({"regime": {"asOf": "2026-11-27", "regime": {"current": 0}}, "at": __import__("time").time()})
        assert c.get("/api/quant/regime").json()["ready"] is True
        seen = {}
        monkeypatch.setattr(qe, "portfolio_inputs", lambda s, t: seen.setdefault("t", t) and {"assets": {}})
        assert c.post("/api/quant/portfolio-inputs", json={"tickers": ["<script>", ""]}).status_code == 400
        r = c.post("/api/quant/portfolio-inputs", json={"tickers": ["aapl", "AAPL", "walmex.mx"]})
        assert r.status_code == 200 and seen["t"] == ["AAPL", "WALMEX.MX"]
    finally:
        api.app.dependency_overrides.clear()
        api._QUANT_STATE.update({"regime": None, "at": 0.0})


def test_regresion_cuantilica_lp_recupera_cuantiles():
    rng = np.random.default_rng(5)
    x = rng.uniform(0, 1, 400)
    y = 1 + 2 * x + (0.5 + x) * rng.standard_normal(400)
    b50 = qe.quantile_lp(x[:, None], y, 0.5)
    b90 = qe.quantile_lp(x[:, None], y, 0.9)
    assert abs(b50[0] - 1) < 0.3 and abs(b50[1] - 2) < 0.5
    assert b90[1] > b50[1]                                            # heterocedástica: el p90 crece más rápido
    assert abs(np.mean(y <= b90[0] + b90[1] * x) - 0.9) < 0.02         # cobertura del 90 %


def test_modelo_tactico_con_agrupamiento_de_volatilidad_tiene_habilidad():
    rng = np.random.default_rng(6)
    h, e, r = 1e-4, 0.0, []
    for _ in range(3200):
        h = 2e-6 + (0.05 + (0.12 if e < 0 else 0)) * e * e + 0.86 * h
        e = math.sqrt(h) * rng.standard_normal()
        r.append(e)
    m = qe.tactical_model(np.array(r))
    assert m and m["qlike"]["gain"] > 0                               # HAR mejor que la volatilidad de 63 días
    q = m["ddQuantiles"]
    assert q["0.5"] <= q["0.75"] <= q["0.9"] <= q["0.95"]
    assert "10" in m["pDrawdown"] and 0 <= m["pDrawdown"]["10"]["p"] <= 1
