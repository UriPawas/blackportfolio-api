"""Calibraciones del motor cuantitativo con datos sintéticos de parámetros conocidos (sin red)."""
import math
import time

import numpy as np
import pytest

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
    # el plan se prueba aparte (tests/test_auditoria_roles_stripe_dic2026.py); aquí, el comportamiento del endpoint
    api.app.dependency_overrides[api.require_quant_access] = lambda: {"uid": "user_test"}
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


def test_modelo_tactico_con_serie_plana_o_tramos_sin_variacion_no_produce_nan():
    # deuda a tasa fija: varianza 0 → ln 0 = −∞ → NaN/inf en la respuesta → Starlette lanzaba ValueError (HTTP 500)
    assert qe.tactical_model(np.zeros(1500)) is None
    rng = np.random.default_rng(11)
    r = rng.normal(0, 0.01, 2500)
    r[400:700] = 0.0                                                   # emisora ilíquida: 300 días sin movimiento
    m = qe.tactical_model(r)
    assert m is not None
    import json
    json.dumps(m, allow_nan=False)                                     # JSON estricto, como el que arma Starlette
    assert m["volForecast"] is not None and math.isfinite(m["qlike"]["har"]) and math.isfinite(m["qlike"]["naive63"])


def test_hmm_no_colapsa_con_choque_en_la_ultima_semana_ni_con_entradas_invalidas():
    import pytest
    rng = np.random.default_rng(3)
    Y = np.column_stack([rng.normal(0, 1, 300), rng.normal(0, 1, 300)])
    Y[-1] = [40.0, 40.0]                                               # el estado de estrés solo se ve en la última semana
    fit = qe.hmm_fit(Y, K=3, restarts=3)
    assert np.isfinite(fit["A"]).all() and np.isfinite(fit["xi_T"]).all() and np.isfinite(fit["ll"])
    assert np.allclose(fit["A"].sum(1), 1) and abs(fit["xi_T"].sum() - 1) < 1e-9
    bad_nan = Y.copy(); bad_nan[5, 0] = np.nan
    for args in ((Y[:2], 3), (Y, 1), (bad_nan, 3)):
        with pytest.raises(ValueError):
            qe.hmm_fit(args[0], K=args[1], restarts=2)


def test_vol_forecast_no_comparte_cache_entre_pesos_distintos_y_rechaza_no_finitos(monkeypatch):
    import api
    import persistence
    from fastapi.testclient import TestClient
    from conftest import FakeAuth
    api.app.dependency_overrides[persistence.verify_firebase_user] = FakeAuth()
    api.app.dependency_overrides[api.require_quant_access] = lambda: {"uid": "user_test"}   # el plan se prueba aparte
    calls = []
    # el motor escala la serie por la SUMA de pesos: 10 % de VOO (resto deuda) y 100 % de VOO no son el mismo pronóstico
    monkeypatch.setattr(qe, "vol_forecast", lambda s, t, w, c, b="MXN": calls.append(list(w)) or {"vol": round(sum(w) * 0.2215, 6)})
    api._QUANT_VOL_CACHE._store.clear()
    try:
        c = TestClient(api.app)
        a = c.post("/api/quant/vol-forecast", json={"tickers": ["VOO"], "weights": [0.10], "ccys": ["USD"], "base": "MXN"}).json()
        b = c.post("/api/quant/vol-forecast", json={"tickers": ["VOO"], "weights": [1.0], "ccys": ["USD"], "base": "MXN"}).json()
        assert a["vol"] != b["vol"] and calls == [[0.10], [1.0]]
        again = c.post("/api/quant/vol-forecast", json={"tickers": ["VOO"], "weights": [0.10], "ccys": ["USD"], "base": "MXN"}).json()
        assert again == a and len(calls) == 2                          # el mismo portafolio sí reutiliza la caché
        for w in ("Infinity", "NaN", "-Infinity", "1e999"):            # json.loads los acepta; antes: HTTP 500 al normalizar
            r = c.post("/api/quant/vol-forecast", content='{"tickers": ["VOO"], "weights": [%s]}' % w, headers={"content-type": "application/json"})
            assert r.status_code == 400, (w, r.status_code)
    finally:
        api.app.dependency_overrides.clear()
        api._QUANT_VOL_CACHE._store.clear()


def test_multiplicadores_de_regimen_con_estados_gaussianos_y_estado_sin_masa():
    rng = np.random.default_rng(5)
    T = 6000
    st = rng.choice(3, T, p=[0.6, 0.3, 0.1])
    r = np.array([0.002, 0.0, -0.012])[st] + np.array([0.008, 0.015, 0.03])[st] * rng.standard_normal(T)
    g = np.zeros((T, 3)); g[np.arange(T), st] = 1.0
    pi = g.mean(0)
    m, dmu, ku = qe.regime_class_stats(g, r, pi)
    # varianza DENTRO del estado: una gaussiana pura tiene curtosis en exceso ~0 en todos (antes el estrés daba −0.69 por centrar en la media global)
    assert np.all(np.abs(ku) < 0.4), ku
    # un activo joven que no vivió el estrés: sin masa en el estado 2 el multiplicador salía 0 (volatilidad nula en estrés)
    g2 = g.copy(); g2[:, 0] += g2[:, 2]; g2[:, 2] = 0
    pi2 = np.array([0.6, 0.3, 0.1])
    m2, d2, k2 = qe.regime_class_stats(g2, r, pi2)
    assert m2[2] == 1.0 and d2[2] == 0.0 and k2[2] == 0.0
    assert abs(float(np.dot(pi2, m2 ** 2)) - 1) < 1e-9 and abs(float(np.dot(pi2, d2))) < 1e-12


def test_correlaciones_por_pares_con_fechas_escalonadas_se_reparan_a_psd():
    rng = np.random.default_rng(9)
    n = 300

    def par(rho, k):
        z = rng.standard_normal((k, 2)); return z[:, 0], rho * z[:, 0] + math.sqrt(1 - rho ** 2) * z[:, 1]
    A, B, C = np.full(n, np.nan), np.full(n, np.nan), np.full(n, np.nan)
    a1, b1 = par(0.9, 100); A[:100], B[:100] = a1, b1                  # A–B en las primeras 100 semanas
    b2, c2 = par(0.9, 100); B[100:200], C[100:200] = b2, c2            # B–C en las siguientes 100
    a3, c3 = par(-0.9, 100); A[200:], C[200:] = a3, c3                 # A–C (opuesta) en las últimas 100
    raw = qe.weighted_corr(np.column_stack([A, B, C]), np.ones(n))
    assert np.linalg.eigvalsh(raw).min() < -0.3                        # no es una correlación
    fix = qe.nearest_corr(raw)
    assert np.linalg.eigvalsh(fix).min() >= -1e-12 and np.allclose(np.diag(fix), 1) and np.allclose(fix, fix.T)
    nan = raw.copy(); nan[0, 2] = nan[2, 0] = np.nan
    assert np.isnan(qe.nearest_corr(nan)[0, 2])                        # lo que no tiene datos sigue sin tenerlos


def test_probabilidades_de_caida_no_crecen_con_el_umbral():
    assert qe._pav_nonincreasing([0.7425, 0.8468, 0.3, 0.1]) == pytest.approx([0.79465, 0.79465, 0.3, 0.1])
    assert qe._pav_nonincreasing([0.5, 0.4, 0.4, 0.1]) == pytest.approx([0.5, 0.4, 0.4, 0.1])
    assert qe._pav_nonincreasing([0.1, 0.2, 0.3]) == pytest.approx([0.2, 0.2, 0.2])
    rg = np.random.default_rng(300)
    h, e, x = 1e-4, 0.0, []
    for _ in range(3200):
        h = 2e-6 + (0.05 + (0.12 if e < 0 else 0)) * e * e + 0.86 * h
        e = math.sqrt(h) * rg.standard_normal(); x.append(e)
    p = [v["p"] for k, v in sorted(qe.tactical_model(np.array(x))["pDrawdown"].items(), key=lambda kv: int(kv[0])) if v["p"] is not None]
    assert all(p[i] >= p[i + 1] for i in range(len(p) - 1)), p


def test_black_litterman_con_vistas_contradictorias_y_con_un_activo_sin_varianza():
    S = np.diag([0.04, 0.09, 0.0]); Pi = np.array([0.08, 0.1, 0.05])
    # dos vistas sobre el mismo activo que se contradicen, confianza 1.0 (Ω = 0): antes LinAlgError: Singular matrix
    mu = qe.bl_posterior(Pi, S, np.array([[1, 0, 0], [1, 0, 0.0]]), np.array([0.05, -0.05]), np.array([1.0, 1.0]), 0.03)
    assert np.isfinite(mu).all()
    # una vista sobre el activo sin varianza no borra la válida
    dos = qe.bl_posterior(Pi, S, np.array([[1, 0, 0], [0, 0, 1.0]]), np.array([0.02, 0.2]), np.array([0.6, 0.6]), 0.03)
    sola = qe.bl_posterior(Pi, S, np.array([[1, 0, 0.0]]), np.array([0.02]), np.array([0.6]), 0.03)
    assert abs(sola[0] - Pi[0]) > 1e-4 and np.allclose(dos[:2], sola[:2], atol=1e-9)


def test_vistas_se_validan_y_acotan_sin_aritmetica_del_modelo():
    uni = {"asset:AAPL", "class:eq-mx", "factor:USDMXN"}
    txt = ('Claro, aquí va: {"views": [{"target": "asset:AAPL", "kind": "absolute", "annual_return_delta": -0.9, "confidence": 1.4, "rationale": "x"},'
           '{"target": "asset:NVDA", "annual_return_delta": 0.1, "confidence": 0.5},'
           '{"target": "class:eq-mx", "kind": "relative", "benchmark": "asset:AAPL", "annual_return_delta": 0.03, "confidence": 0.6},'
           '{"target": "factor:USDMXN", "annual_return_delta": "NaN", "confidence": 0.5}], "horizon_months": 200, "note": "ok"} fin')
    o = qe.parse_views(txt, uni)
    assert [v["target"] for v in o["views"]] == ["asset:AAPL", "class:eq-mx"]
    assert o["views"][0]["delta"] == -0.35 and o["views"][0]["confidence"] == 0.9 and o["dropped"] == 2
    assert o["views"][1]["benchmark"] == "asset:AAPL" and o["horizon_months"] == 60
    assert qe.parse_views("sin json", uni) is None and qe.parse_views('{"views": "no"}', uni) is None


def test_black_litterman_woodbury_igual_a_la_forma_directa():
    rng = np.random.default_rng(8)
    A = rng.standard_normal((5, 5)); S = A @ A.T / 25 + 0.01 * np.eye(5)
    Pi = rng.uniform(0.03, 0.1, 5); P = np.array([[1, 0, 0, 0, 0], [0, 1, -1, 0, 0.0]]); Qv = np.array([0.02, 0.03]); c = np.array([0.6, 0.3]); tau = 0.03
    mu = qe.bl_posterior(Pi, S, P, Qv, c, tau)
    Om = np.diag((1 - c) / c * np.diag(tau * P @ S @ P.T))
    direct = np.linalg.solve(np.linalg.inv(tau * S) + P.T @ np.linalg.inv(Om) @ P, np.linalg.inv(tau * S) @ Pi + P.T @ np.linalg.inv(Om) @ Qv)
    assert np.allclose(mu, direct, atol=1e-10)
    lo = qe.bl_posterior(Pi, S, P, Qv, np.array([0.1, 0.1]), tau); hi = qe.bl_posterior(Pi, S, P, Qv, np.array([0.9, 0.9]), tau)
    assert abs(hi[0] - 0.02) < abs(lo[0] - 0.02)                    # más confianza, más cerca de la vista


def test_endpoint_de_vistas_bl_valida_plan_catalogo_y_cachea(monkeypatch):
    import api
    import persistence
    from fastapi.testclient import TestClient
    plan = {"v": "Explorer"}
    api.app.dependency_overrides[persistence.current_ai_user] = lambda: {"uid": "u_bl", "plan": plan["v"]}
    calls = []

    def fake_chat(models, messages, temperature=0.4, max_tokens=2200):
        calls.append(temperature)
        return ('{"views": [{"target": "asset:AAPL", "annual_return_delta": -0.06, "confidence": 0.65, "rationale": "corrección"},'
                '{"target": "asset:TSLA", "annual_return_delta": 0.2}], "horizon_months": 18, "note": "ok"}', "modelo-x")
    monkeypatch.setattr(api, "_openrouter_chat", fake_chat)
    monkeypatch.setattr(api, "OPENROUTER_API_KEY", "k")
    try:
        c = TestClient(api.app)
        body = {"prompt": "Si la tecnología de EE. UU. corrige 18 meses", "universe": [{"id": "asset:AAPL", "label": "Apple"}, {"id": "bad id", "label": "x"}], "base": "MXN"}
        assert c.post("/api/quant/bl-views", json=body).status_code == 403
        plan["v"] = "Advisor Pro"
        r = c.post("/api/quant/bl-views", json=body)
        assert r.status_code == 200, r.text
        j = r.json()
        assert [v["target"] for v in j["views"]] == ["asset:AAPL"] and j["dropped"] == 1 and j["cached"] is False
        assert calls == [0.1]
        j2 = c.post("/api/quant/bl-views", json=body).json()
        assert j2["cached"] is True and len(calls) == 1                     # la caché no vuelve a llamar ni cobra
        assert c.post("/api/quant/bl-views", json=dict(body, prompt="hola")).status_code == 400
    finally:
        api.app.dependency_overrides.clear()


# ───────────── P2 del motor cuantitativo (dic-2026) ─────────────
def test_ou_con_phi_recortado_no_infla_el_nivel_de_largo_plazo():
    # inflación sin persistencia alrededor de 4 %: φ̂ ≈ 0 se recorta a 0.5, y con el intercepto de la regresión libre
    # (c ≈ 0.04) π̄ = c/(1 − 0.5) salía 8 %. Re-estimando c con φ fijo sale 4 %
    rng = np.random.default_rng(11)
    pi = 0.04 + 0.003 * rng.standard_normal(240)
    o = qe.ou_fit(list(pi))
    assert abs(o["bar"] - 0.04) < 0.004, o
    assert abs(o["kappa"] - (-12.0 * math.log(0.5))) < 1e-3          # φ sí quedó recortado en 0.5
    # sin recorte nada cambia: la serie persistente del test anterior conserva su π̄
    pers = [0.04]
    for _ in range(300):
        pers.append(pers[-1] + 0.5 * (0.035 - pers[-1]) / 12 + 0.006 / math.sqrt(12) * rng.standard_normal())
    assert abs(qe.ou_fit(pers)["bar"] - 0.035) < 0.01


def test_gjr_corta_el_polvo_de_punto_flotante_antes_de_filtrar(monkeypatch):
    import importlib
    opt = importlib.import_module("scipy.optimize")
    fake = type("Res", (), {"x": np.array([1e-38, 3e-9, 0.9]), "fun": 1.0})()
    monkeypatch.setattr(opt, "minimize", lambda *a, **k: fake)
    vistos = []
    orig = qe.gjr_filter
    monkeypatch.setattr(qe, "gjr_filter", lambda r, a, g, b, v: vistos.append((a, g, b)) or orig(r, a, g, b, v))
    rng = np.random.default_rng(3)
    out = qe.gjr_fit(rng.standard_normal(500) * 0.01)
    assert vistos[-1] == (0.0, 0.0, 0.9), vistos[-1]                  # antes: (1e-38, 3e-9, 0.9)
    assert out["alpha"] == 0.0 and out["gamma"] == 0.0 and out["persistence"] == 0.9


def test_parse_views_con_texto_y_otras_llaves_alrededor():
    uni = {"asset:AAPL", "factor:USDMXN"}
    real = '{"views": [{"target": "asset:AAPL", "annual_return_delta": -0.05, "confidence": 0.6}], "horizon_months": 12, "note": "ok"}'
    # un \{.*\} codicioso abarcaba de la primera llave a la última y no era JSON
    for txt in (f"Aquí va {real} y como nota {{no es json}}", f'Ejemplo de forma: {{"a": 1}}\n{real}\nFin {{x}}', f"```json\n{real}\n```"):
        o = qe.parse_views(txt, uni)
        assert o is not None and [v["target"] for v in o["views"]] == ["asset:AAPL"], txt
    assert qe.parse_views('Solo {"a": 1} sin vistas {y} nada', uni) is None
    assert qe.parse_views("{roto", uni) is None


def _fx_mundo(monkeypatch, base, ccy):
    """Un activo y los cruces a pesos sintéticos; captura la serie que llega al modelo táctico."""
    rng = np.random.default_rng(8)
    n = 900
    fechas = [time.strftime("%Y-%m-%d", time.gmtime(1.6e9 + 86400 * i)) for i in range(n)]
    camino = lambda sd, p0: p0 * np.exp(np.cumsum(sd * rng.standard_normal(n)))
    datos = {"AAA": camino(0.01, 100), "MXN=X": camino(0.005, 18), "EURMXN=X": camino(0.006, 20)}
    monkeypatch.setattr(qe, "yahoo_daily", lambda s, sym, y, i: (fechas, datos[sym]) if sym in datos else ([], np.array([])))
    cap = {}
    monkeypatch.setattr(qe, "tactical_model", lambda r, vix, ppy=252.0: cap.setdefault("r", np.array(r)) is not None and {})
    qe.vol_forecast(None, ["AAA"], [1.0], [ccy], base)
    return cap["r"], {k: np.diff(np.log(v)) for k, v in datos.items()}


def test_vol_forecast_convierte_cualquier_divisa_a_la_base(monkeypatch):
    r, d = _fx_mundo(monkeypatch, "EUR", "USD")
    assert np.allclose(r, d["AAA"] + d["MXN=X"] - d["EURMXN=X"])      # USD → EUR vía pesos; antes: sin convertir
    r, d = _fx_mundo(monkeypatch, "EUR", "EUR")
    assert np.allclose(r, d["AAA"])                                    # ya está en la base
    r, d = _fx_mundo(monkeypatch, "MXN", "EUR")
    assert np.allclose(r, d["AAA"] + d["EURMXN=X"])                    # euros en base pesos
    # los casos de siempre no cambian
    r, d = _fx_mundo(monkeypatch, "MXN", "USD")
    assert np.allclose(r, d["AAA"] + d["MXN=X"])
    r, d = _fx_mundo(monkeypatch, "USD", "MXN")
    assert np.allclose(r, d["AAA"] - d["MXN=X"])
