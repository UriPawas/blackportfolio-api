"""Motor cuantitativo del servidor (Capa 2): calibración, no simulación.

El Monte Carlo corre en el navegador (campo/quant-core.js, en un Worker). Aquí solo se calibra lo que
necesita historia larga y se manda un paquete compacto:

* Régimen de mercado: HMM gaussiano de 3 estados (Calma / Transición / Estrés) por Baum-Welch sobre 15
  años de observables semanales (ln VIX, ln volatilidad realizada del S&P, caída a 63 días, ln volatilidad
  del USD/MXN y momento de crédito HYG/IEF), con filtro de Hamilton para el estado de HOY. De la
  probabilidad suavizada por semana salen, por clase de activo y régimen, multiplicadores de volatilidad,
  desplazamientos de deriva (con conservación de la media de largo plazo), correlaciones entre clases y
  grados de libertad de la t.
* Tipo de cambio: correlaciones y volatilidad del USD/MXN por régimen. La paridad descubierta amortiguada y la
  reversión a la paridad de poder de compra se arman en el cliente con las tasas e inflaciones vivas (sin
  estimar un "nivel justo" del peso: la tendencia de 10 años contradice la PPP y metería una apuesta).
* Inflación en pesos: AR(1) mensual de la inflación anual de las UDIS (Banxico) → Ornstein-Uhlenbeck.
* Por emisora: GJR-GARCH(1,1) por cuasi-máxima verosimilitud gaussiana con objetivo de varianza, sobre 5
  años de rendimientos semanales en su moneda, más volatilidad y correlaciones de 5 años (con el USD/MXN).

Solo numpy (ya instalado); scipy se importa perezosamente para el L-BFGS-B del GARCH. Las funciones de
cálculo son puras (reciben arreglos) y se prueban con datos sintéticos en tests/test_quant_engine.py.
"""
from __future__ import annotations

import importlib
import math
import time
from typing import Callable, Optional
from urllib.parse import quote

np = importlib.import_module("numpy")

STATE_NAMES = ["Calma", "Transición", "Estrés"]
CLASSES = ["eq-us", "eq-mx", "fibra", "debt", "bond", "crypto", "fx"]
# proxies por clase (rendimiento semanal en su moneda); FIBRAs: el IPC (no hay índice de FIBRAs con 15 años en Yahoo)
CLASS_PROXY = {"eq-us": "^GSPC", "eq-mx": "^MXX", "fibra": "^MXX", "bond": "TLT", "crypto": "BTC-USD", "fx": "MXN=X", "tech": "^NDX"}
MACRO_SYMBOLS = ["^GSPC", "^VIX", "MXN=X", "HYG", "IEF", "^MXX", "TLT", "BTC-USD", "^TNX", "^IRX", "^NDX"]
# paridad descubierta amortiguada y prima de carry: supuestos de la literatura del "forward premium puzzle"
# (el peso no se deprecia 1:1 con el diferencial de tasas a 1–5 años). Se rotulan como supuestos en la interfaz.
UIP_LAMBDA, CARRY_PREMIUM = 0.45, 0.015
# vida media de las desviaciones de la PPP de 3 a 5 años (Rogoff, 1996, "The Purchasing Power Parity Puzzle"): κ = ln 2 / 3.5
PPP_KAPPA = round(math.log(2) / 3.5, 4)


# ───────────────────────────── utilidades ─────────────────────────────
def _logsumexp(a, axis=None):
    m = np.max(a, axis=axis, keepdims=True)
    out = m + np.log(np.sum(np.exp(a - m), axis=axis, keepdims=True))
    return np.squeeze(out, axis=axis) if axis is not None else float(out.ravel()[0])


def _mvn_logpdf(Y, mu, S):
    d = Y.shape[1]
    L = np.linalg.cholesky(S)
    Z = np.linalg.solve(L, (Y - mu).T)
    return -0.5 * np.sum(Z * Z, axis=0) - np.log(np.diag(L)).sum() - 0.5 * d * math.log(2 * math.pi)


def weekly(dates, values):
    """Último dato de cada semana ISO: (fechas, valores). dates: 'YYYY-MM-DD'."""
    import datetime as _dt
    out_d, out_v, last = [], [], None
    for d, v in zip(dates, values):
        iso = _dt.date.fromisoformat(d).isocalendar()
        key = (iso[0], iso[1])
        if key != last:
            out_d.append(d); out_v.append(v); last = key
        else:
            out_d[-1] = d; out_v[-1] = v
    return out_d, np.asarray(out_v, dtype=float)


# ───────────────────────────── HMM gaussiano ─────────────────────────────
def hmm_fit(Y, K=3, iters=300, restarts=5, seed=7, ridge=1e-4):
    """Baum-Welch en espacio log con covarianzas completas (+ridge) y arranques por k-medias.
    Devuelve el mejor ajuste: {mu, cov, A, pi0, gamma (T×K suavizada), xi_T (filtrada hoy), ll}, con los estados
    ordenados por la media de la primera columna (ln VIX): 0 = Calma … K−1 = Estrés."""
    Y = np.asarray(Y, float)
    T, d = Y.shape
    rng = np.random.default_rng(seed)
    best = None
    for r in range(restarts):
        mu = Y[rng.choice(T, K, replace=False)].copy()
        for _ in range(40):  # k-medias
            lab = np.argmin(((Y[:, None, :] - mu[None]) ** 2).sum(-1), axis=1)
            for k in range(K):
                if np.any(lab == k):
                    mu[k] = Y[lab == k].mean(0)
        cov = np.array([np.cov(Y[lab == k].T) + ridge * np.eye(d) if np.sum(lab == k) > d + 1 else np.cov(Y.T) + ridge * np.eye(d) for k in range(K)])
        A = np.full((K, K), 0.05 / (K - 1)); np.fill_diagonal(A, 0.95)
        pi0 = np.full(K, 1.0 / K)
        prev = -np.inf
        for it in range(iters):
            logB = np.column_stack([_mvn_logpdf(Y, mu[k], cov[k]) for k in range(K)])
            logA = np.log(A + 1e-300)
            la = np.empty((T, K)); lb = np.zeros((T, K))
            la[0] = np.log(pi0 + 1e-300) + logB[0]
            for t in range(1, T):
                la[t] = logB[t] + _logsumexp(la[t - 1][:, None] + logA, axis=0)
            for t in range(T - 2, -1, -1):
                lb[t] = _logsumexp(logA + (logB[t + 1] + lb[t + 1])[None, :], axis=1)
            ll = _logsumexp(la[-1], axis=0)
            lg = la + lb - ll
            g = np.exp(lg)
            lxi = la[:-1, :, None] + logA[None] + (logB[1:] + lb[1:])[:, None, :] - ll
            xi = np.exp(lxi).sum(0)
            pi0 = g[0] / g[0].sum()
            A = xi / xi.sum(1, keepdims=True)
            for k in range(K):
                w = g[:, k]; sw = w.sum() + 1e-12
                mu[k] = (w[:, None] * Y).sum(0) / sw
                D = Y - mu[k]
                cov[k] = (w[:, None] * D).T @ D / sw + ridge * np.eye(d)
            if ll - prev < 1e-7 * abs(ll):
                break
            prev = ll
        if best is None or ll > best["ll"]:
            filt = np.exp(la[-1] - _logsumexp(la[-1], axis=0))
            best = {"mu": mu.copy(), "cov": cov.copy(), "A": A.copy(), "pi0": pi0.copy(), "gamma": g.copy(), "xi_T": filt, "ll": float(ll)}
    o = np.argsort(best["mu"][:, 0])
    best["mu"], best["cov"], best["pi0"], best["gamma"], best["xi_T"] = best["mu"][o], best["cov"][o], best["pi0"][o], best["gamma"][:, o], best["xi_T"][o]
    best["A"] = best["A"][np.ix_(o, o)]
    return best


def monthly_transition(Aw):
    """De semanal a mensual (4.33 semanas): P⁴·(I + ⅓(P − I)), que sigue siendo estocástica."""
    Aw = np.asarray(Aw, float)
    P4 = np.linalg.matrix_power(Aw, 4)
    Pm = P4 @ (np.eye(len(Aw)) + (Aw - np.eye(len(Aw))) / 3.0)
    Pm = np.clip(Pm, 0, None)
    return Pm / Pm.sum(1, keepdims=True)


def stationary(P):
    w, v = np.linalg.eig(np.asarray(P, float).T)
    i = int(np.argmin(np.abs(w - 1)))
    s = np.real(v[:, i]); s = np.abs(s) / np.abs(s).sum()
    return s


def regime_class_stats(gamma, rets, pi_star, shrink_drift=0.5):
    """Por clase: multiplicadores de volatilidad por régimen (Σπ·m² = 1, así la varianza de largo plazo es la de la
    clase), desplazamiento anual de la deriva (encogido a la mitad: el estrés se define en parte POR la caída, y su
    media condicional está sesgada por esa selección) con conservación Σπ·δ = 0, y curtosis por régimen."""
    g = np.asarray(gamma, float); r = np.asarray(rets, float)
    ok = np.isfinite(r)
    g, r = g[ok], r[ok]
    K = g.shape[1]
    w = g / (g.sum(0, keepdims=True) + 1e-12)
    m_all = r.mean()
    mk = (w * r[:, None]).sum(0)
    vk = (w * (r[:, None] - m_all) ** 2).sum(0)
    mult = np.sqrt(vk / max(float(np.dot(pi_star, vk)), 1e-18))
    dmu = shrink_drift * (mk - m_all) * 52.0
    dmu = dmu - float(np.dot(pi_star, dmu))
    kurt = []
    for k in range(K):
        z = (r - mk[k]) / math.sqrt(max(vk[k], 1e-18))
        m4 = float((w[:, k] * z ** 4).sum()); kurt.append(m4 - 3.0)
    return mult, dmu, np.array(kurt)


def nu_from_kurt(k_excess, lo=4.5, hi=30.0):
    return float(np.clip(4.0 + 6.0 / k_excess, lo, hi)) if k_excess > 6.0 / (hi - 4.0) else hi


def weighted_corr(X, w):
    """Correlación ponderada (pesos por fila) de columnas con NaN: por pares, con las filas que tienen ambos datos."""
    X = np.asarray(X, float); w = np.asarray(w, float); n = X.shape[1]
    C = np.eye(n)
    for i in range(n):
        for j in range(i + 1, n):
            ok = np.isfinite(X[:, i]) & np.isfinite(X[:, j]) & (w > 0)
            if ok.sum() < 20:
                C[i, j] = C[j, i] = np.nan; continue
            ww = w[ok] / w[ok].sum(); a = X[ok, i]; b = X[ok, j]
            ma, mb = (ww * a).sum(), (ww * b).sum()
            ca = (ww * (a - ma) * (b - mb)).sum(); va = (ww * (a - ma) ** 2).sum(); vb = (ww * (b - mb) ** 2).sum()
            C[i, j] = C[j, i] = ca / math.sqrt(max(va * vb, 1e-300))
    return C


# ───────────────────────────── GJR-GARCH(1,1) ─────────────────────────────
def gjr_filter(r, a, g, b, vbar):
    r = np.asarray(r, float); h = np.empty(len(r)); h[0] = vbar
    om = vbar * (1 - a - g / 2 - b)
    for t in range(1, len(r)):
        e = r[t - 1]
        h[t] = om + (a + (g if e < 0 else 0.0)) * e * e + b * h[t - 1]
    return h


def gjr_fit(r):
    """QML gaussiana con objetivo de varianza (ω = v̄(1 − α − γ/2 − β)) sobre rendimientos sin media.
    Devuelve {alpha, gamma, beta, persistence, hRatio (varianza condicional de hoy ÷ v̄), n} o None con <100 obs."""
    r = np.asarray(r, float); r = r[np.isfinite(r)]
    if len(r) < 100:
        return None
    r = r - r.mean(); vbar = float(np.mean(r * r))
    if vbar <= 0:
        return None
    opt = importlib.import_module("scipy.optimize")

    def nll(p):
        a, g, b = p
        if a + g / 2 + b >= 0.985:
            return 1e10 + 1e8 * (a + g / 2 + b)
        h = gjr_filter(r, a, g, b, vbar)
        h = np.maximum(h, 1e-12)
        return 0.5 * float(np.sum(np.log(h) + r * r / h))

    best = None
    for x0 in ([0.05, 0.08, 0.85], [0.08, 0.02, 0.88], [0.03, 0.12, 0.80]):
        res = opt.minimize(nll, x0, method="L-BFGS-B", bounds=[(0, 0.3), (0, 0.5), (0.3, 0.98)])
        if best is None or res.fun < best.fun:
            best = res
    a, g, b = (float(x) for x in best.x)
    h = gjr_filter(r, a, g, b, vbar)
    e = r[-1]; hT1 = vbar * (1 - a - g / 2 - b) + (a + (g if e < 0 else 0.0)) * e * e + b * h[-1]
    return {"alpha": round(a, 4), "gamma": round(g, 4), "beta": round(b, 4), "persistence": round(a + g / 2 + b, 4),
            "hRatio": round(float(hT1 / vbar), 4), "n": int(len(r))}


# ───────────────────────────── tipo de cambio e inflación ─────────────────────────────
def ou_fit(infl_monthly):
    """AR(1) mensual de la inflación anual → Ornstein-Uhlenbeck: κ = −12·ln φ, σ = sd(ε)·√12, π̄ = c/(1 − φ)."""
    p = np.asarray(infl_monthly, float); p = p[np.isfinite(p)]
    if len(p) < 36:
        return None
    X = np.column_stack([np.ones(len(p) - 1), p[:-1]])
    (c, phi), *_ = np.linalg.lstsq(X, p[1:], rcond=None)
    phi = float(min(max(phi, 0.5), 0.995))
    resid = p[1:] - (c + phi * p[:-1])
    return {"kappa": round(-12.0 * math.log(phi), 4), "sigma": round(float(np.std(resid, ddof=2) * math.sqrt(12)), 5),
            "bar": round(float(c / (1 - phi)), 5), "pi0": round(float(p[-1]), 5), "n": int(len(p))}


# ───────────────────────────── datos (Yahoo / Banxico) ─────────────────────────────
_YF = "https://query1.finance.yahoo.com/v8/finance/chart/"


def yahoo_daily(session, sym: str, years: int = 15, interval: str = "1d"):
    """(fechas ISO, cierres ajustados) de Yahoo; listas vacías si falla."""
    try:
        res = session.get(_YF + quote(sym, safe=""), timeout=(3, 20),
                          params={"range": f"{years}y", "interval": interval, "events": "div,splits"})
        if res.status_code != 200:
            return [], np.array([])
        r = ((res.json().get("chart") or {}).get("result") or [None])[0] or {}
        ind = r.get("indicators") or {}
        adj = ((ind.get("adjclose") or [{}])[0] or {}).get("adjclose") or ((ind.get("quote") or [{}])[0] or {}).get("close") or []
        d, v = [], []
        for t, x in zip(r.get("timestamp") or [], adj):
            if isinstance(x, (int, float)) and x > 0:
                d.append(time.strftime("%Y-%m-%d", time.gmtime(t + 43200))); v.append(float(x))
        return d, np.asarray(v, float)
    except Exception:
        return [], np.array([])


def _align(series: dict, dates):
    """Serie → arreglo alineado a `dates` con arrastre del último valor (NaN antes del primero)."""
    out = {}
    for k, (d, v) in series.items():
        idx = {x: i for i, x in enumerate(d)}
        a = np.full(len(dates), np.nan); last = np.nan
        for j, x in enumerate(dates):
            i = idx.get(x)
            if i is not None:
                last = v[i]
            a[j] = last
        out[k] = a
    return out


def _rv(logret, h=21):
    r2 = np.where(np.isfinite(logret), logret ** 2, np.nan)
    out = np.full(len(r2), np.nan)
    for t in range(h, len(r2)):
        w = r2[t - h + 1:t + 1]
        if np.isfinite(w).sum() >= h * 0.7:
            out[t] = math.sqrt(252 * np.nanmean(w))
    return out


def calibrate_regime(session, banxico: Optional[Callable] = None):
    """Paquete global del régimen (lo que sirve GET /api/quant/regime). Pesado (~10 descargas de 15 años):
    se cachea 6 h en el servidor."""
    raw = {s: yahoo_daily(session, s, 15) for s in MACRO_SYMBOLS}
    out = calibrate_from(raw)
    if out is None:
        return None
    return _calibrate_extras(out, session, banxico)


def calibrate_from(raw: dict, until: Optional[str] = None, restarts: int = 5):
    """La calibración del régimen con series ya descargadas {símbolo: (fechas, valores)}, usando SOLO datos hasta `until`
    (inclusive). Es lo que permite validar fuera de muestra: en cada origen del backtest se calibra con el pasado."""
    if until:
        raw = {k: ([d for d in v[0] if d <= until], v[1][:sum(1 for d in v[0] if d <= until)]) for k, v in raw.items()}
    if len(raw["^GSPC"][0]) < 1000 or len(raw["^VIX"][0]) < 1000:
        return None
    dates = raw["^GSPC"][0]
    al = _align({k: v for k, v in raw.items() if len(v[0])}, dates)
    spx = al["^GSPC"]; lr = np.diff(np.log(spx), prepend=np.nan)
    fx = al.get("MXN=X"); lfx = np.diff(np.log(fx), prepend=np.nan) if fx is not None else np.full(len(dates), np.nan)
    rv_spx, rv_fx = _rv(lr), _rv(lfx)
    dd63 = np.array([1 - spx[t] / np.nanmax(spx[max(0, t - 62):t + 1]) if t >= 62 else np.nan for t in range(len(spx))])
    cr = np.log(al["HYG"] / al["IEF"]) if "HYG" in al and "IEF" in al else np.full(len(dates), np.nan)
    crm = np.concatenate([np.full(21, np.nan), -(cr[21:] - cr[:-21])])
    obs = np.column_stack([np.log(al["^VIX"]), np.log(rv_spx), dd63, np.log(rv_fx), crm])
    wd, _ = weekly(dates, np.arange(len(dates)))
    wi = np.array([dates.index(d) for d in wd])
    Yw = obs[wi]
    ok = np.all(np.isfinite(Yw), axis=1)
    Yw, wi_ok = Yw[ok], wi[ok]
    if len(Yw) < 300:
        return None
    mu0, sd0 = Yw.mean(0), Yw.std(0)
    fit = hmm_fit((Yw - mu0) / sd0, restarts=restarts)
    Pm = monthly_transition(fit["A"]); pis = stationary(Pm)
    gamma = fit["gamma"]
    # rendimientos semanales de los proxies, en las mismas semanas
    def wret(sym):
        a = al.get(sym)
        if a is None:
            return np.full(len(wi_ok), np.nan)
        lv = np.log(a[wi_ok])
        return np.concatenate([[np.nan], np.diff(lv)])
    proxies = {c: wret(s) for c, s in CLASS_PROXY.items()}
    mult, dmu, nus = {}, {}, None
    for c, r in proxies.items():
        if np.isfinite(r).sum() < 150:
            continue
        m, dm, ku = regime_class_stats(gamma, r, pis)
        mult[c] = [round(float(x), 4) for x in m]; dmu[c] = [round(float(x), 5) for x in dm]
        if c == "eq-us":
            nus = [nu_from_kurt(float(x)) for x in ku]
    mult["debt"] = [1.0, 1.0, 1.0]; dmu["debt"] = [0.0, 0.0, 0.0]
    # volatilidad anual incondicional de cada proxy (semanal × √52): con los multiplicadores da la covarianza de cada régimen,
    # que usa el estrés condicional de Escenarios (propagación de choques y distancia de Mahalanobis)
    cvol = {c: round(float(np.nanstd(r) * math.sqrt(52)), 5) for c, r in proxies.items() if np.isfinite(r).sum() >= 150}
    names = [c for c in CLASS_PROXY if c in mult]
    Xc = np.column_stack([proxies[c] for c in names])
    by = [weighted_corr(Xc, gamma[:, k]) for k in range(3)]
    allc = weighted_corr(Xc, np.ones(len(Xc)))
    last = len(dates) - 1
    vix = float(al["^VIX"][last])
    vix_hist = al["^VIX"][np.isfinite(al["^VIX"])]

    def nn(x, nd=4):
        return None if x is None or not np.isfinite(x) else round(float(x), nd)
    out = {
        "asOf": dates[last],
        "regime": {
            "labels": STATE_NAMES,
            "current": int(np.argmax(fit["xi_T"])), "probs": [round(float(x), 4) for x in fit["xi_T"]],
            "transitionMonthly": [[round(float(x), 5) for x in row] for row in Pm],
            "stationary": [round(float(x), 4) for x in pis],
            "nuWeekly": [round(x, 2) for x in (nus or [12.0, 7.0, 4.5])], "nuSource": "curtosis del S&P por régimen" if nus else "referencia",
            "classVolMult": mult, "classDriftShift": dmu, "classVol": cvol,
            "classCorr": {"names": names, "all": [[nn(x) for x in row] for row in allc], "byRegime": [[[nn(x) for x in row] for row in M] for M in by]},
            "stateMeans": {"lnVix": [round(float(x), 3) for x in fit["mu"][:, 0] * sd0[0] + mu0[0]]},
            "weeks": int(len(Yw)), "from": wd[int(np.argmax(ok))],
            "indicators": {"vix": nn(vix, 2), "vixPct15y": nn(float((vix_hist <= vix).mean()), 3), "spxDd63d": nn(-dd63[last]),
                           "usdmxnVol21d": nn(rv_fx[last]), "creditMom21d": nn(-crm[last]),
                           "yieldCurveUs": nn((al["^TNX"][last] - al["^IRX"][last]) / 100) if "^TNX" in al and "^IRX" in al else None},
        },
        "rates": {"usd10y": nn(al["^TNX"][last] / 100) if "^TNX" in al else None, "usdRf": nn(al["^IRX"][last] / 100) if "^IRX" in al else None},
        "uip": {"lambda": UIP_LAMBDA, "carryPremium": CARRY_PREMIUM, "pppKappa": PPP_KAPPA, "source": "supuestos de literatura: forward premium puzzle y vida media de la PPP de 3.5 años"},
    }
    return out


def _calibrate_extras(out, session, banxico):
    """Lo que no sale de las series de Yahoo: Bono M a 10 años e inflación de las UDIS (Banxico)."""
    if banxico:
        hoy = time.strftime("%Y-%m-%d", time.gmtime()); ini = time.strftime("%Y-%m-%d", time.gmtime(time.time() - 15 * 365.25 * 86400))
        for sid in ("SF43886", "SF60643"):  # Bono M a 10 años; el título se comprueba (un ID equivocado no pasa)
            try:
                b = banxico(sid)
                tl = (b[0] if b else "").lower()
                if b and b[1] and "bono" in tl and "10 a" in tl and 0 < b[1][-1][1] < 40:
                    out["rates"]["mxn10y"] = round(b[1][-1][1] / 100, 5); out["rates"]["mxn10yLabel"] = b[0][:120]; break
            except Exception:
                continue
        try:
            u = banxico("SP68257", ini, hoy)
            if u and u[1] and len(u[1]) > 800:
                ud = {}
                for d, v in u[1]:
                    ud[d[:7]] = v
                ms = sorted(ud)
                yoy = [math.log(ud[ms[i]] / ud[ms[i - 12]]) for i in range(12, len(ms))]
                o = ou_fit(yoy)
                if o:
                    out["inflOU"] = {"MXN": dict(o, source="UDIS de Banxico (inflación anual, mensual)")}
        except Exception:
            pass
    return out


def portfolio_inputs(session, tickers, years: int = 5):
    """Por emisora: GJR-GARCH semanal, volatilidad de 5 años (anual) y correlación de 5 años en su moneda, más el USD/MXN."""
    syms = [t for t in dict.fromkeys(tickers)][:60] + ["MXN=X"]
    raw = {s: yahoo_daily(session, s, years, "1wk") for s in syms}
    allw = sorted({d for s in syms for d in raw[s][0]})
    al = _align({s: raw[s] for s in syms if len(raw[s][0])}, allw)
    R = {}
    out = {"asOf": allw[-1] if allw else None, "assets": {}, "corr": None, "names": []}
    for s in syms:
        a = al.get(s)
        if a is None:
            continue
        r = np.diff(np.log(a)); R[s] = r
        rr = r[np.isfinite(r)]
        info = {"weeks": int(len(rr)), "sigma": round(float(np.std(rr) * math.sqrt(52)), 5) if len(rr) > 30 else None}
        g = gjr_fit(rr) if len(rr) >= 100 else None
        if g:
            info["garch"] = g
        out["assets"][s] = info
    names = [s for s in syms if s in R and np.isfinite(R[s]).sum() > 30]
    if names:
        X = np.column_stack([R[s] for s in names])
        C = weighted_corr(X, np.ones(len(X)))
        out["names"] = names
        out["corr"] = [[None if not np.isfinite(x) else round(float(x), 4) for x in row] for row in C]
    return out


# ───────────────────────────── Capa 3: riesgo táctico a 90 días ─────────────────────────────
# Lo que SÍ se puede pronosticar: la volatilidad (memoria larga) y la distribución de la caída próxima condicionada a ella.
# No se pronostica el precio. Validación temporal: entrenamiento en el 70 % más viejo, prueba en el 30 % más reciente con un
# embargo de H días (los objetivos se traslapan); las métricas fuera de muestra se REPORTAN junto al pronóstico.
H_TAC = 63  # ~90 días naturales


def _ridge(X, y, lam):
    Xc = np.column_stack([np.ones(len(X)), X])
    P = lam * np.eye(Xc.shape[1]); P[0, 0] = 0.0
    return np.linalg.solve(Xc.T @ Xc + P, Xc.T @ y)


def _pred(b, X):
    return b[0] + X @ b[1:]


def quantile_lp(X, y, tau, lam=0.0):
    """Regresión cuantílica con penalización L1 como programa lineal exacto (HiGHS):
    mín Σ τ·u + (1−τ)·v + λ‖β‖₁  s.a.  b0 + Xβ + u − v = y,  u, v ≥ 0  (β = β⁺ − β⁻; el intercepto sin penalizar)."""
    opt = importlib.import_module("scipy.optimize")
    n, p = X.shape
    c = np.concatenate([[0.0, 0.0], np.full(p, lam), np.full(p, lam), np.full(n, tau), np.full(n, 1 - tau)])
    A = np.hstack([np.ones((n, 1)), -np.ones((n, 1)), X, -X, np.eye(n), -np.eye(n)])
    res = opt.linprog(c, A_eq=A, b_eq=y, bounds=[(0, None)] * len(c), method="highs")
    if res.status != 0:
        return None
    z = res.x
    return np.concatenate([[z[0] - z[1]], z[2:2 + p] - z[2 + p:2 + 2 * p]])


def _logit_fit(X, y, lam=1.0):
    opt = importlib.import_module("scipy.optimize")
    Xc = np.column_stack([np.ones(len(X)), X])

    def f(b):
        z = Xc @ b
        ll = np.sum(np.logaddexp(0, z) - y * z) + 0.5 * lam * np.sum(b[1:] ** 2)
        g = Xc.T @ (1 / (1 + np.exp(-z)) - y)
        g[1:] += lam * b[1:]
        return ll, g
    return opt.minimize(f, np.zeros(Xc.shape[1]), jac=True, method="L-BFGS-B").x


def _sig(z):
    return 1 / (1 + np.exp(-z))


def tactical_features(r, vix=None):
    """Variables causales diarias de los rendimientos log del portafolio (solo información hasta t)."""
    r = np.asarray(r, float)
    n = len(r)

    def rv(h):
        c = np.concatenate([[0], np.cumsum(r * r)])
        o = np.full(n, np.nan)
        o[h - 1:] = np.sqrt(252 * (c[h:] - c[:-h]) / h)
        return o
    neg = np.where(r < 0, r * r, 0.0)
    cn = np.concatenate([[0], np.cumsum(neg)])
    rs = np.full(n, np.nan)
    rs[21:] = np.sqrt(252 * (cn[22:] - cn[:-22]) / 22)
    lv = np.cumsum(r)
    dd = np.full(n, np.nan)
    for t in range(62, n):
        dd[t] = 1 - math.exp(lv[t] - lv[t - 62:t + 1].max())
    lg = lambda a: np.log(np.maximum(a, 1e-4))  # noqa: E731
    cols = [lg(rv(1)), lg(rv(5)), lg(rv(22)), lg(rv(63)), lg(rs), dd]
    names = ["lnRV1", "lnRV5", "lnRV22", "lnRV63", "lnRS22neg", "dd63"]
    if vix is not None:
        cols.append(np.log(np.maximum(np.asarray(vix, float), 1)))
        names.append("lnVIX")
    return np.column_stack(cols), names


def tactical_targets(r, H=H_TAC):
    """Objetivos futuros: volatilidad realizada anual de (t, t+H] y caída máxima dentro de (t, t+H]."""
    r = np.asarray(r, float)
    n = len(r)
    c = np.concatenate([[0], np.cumsum(r * r)])
    lv = np.concatenate([[0], np.cumsum(r)])
    vol = np.full(n, np.nan)
    dd = np.full(n, np.nan)
    for t in range(n - H):
        vol[t] = math.sqrt(252 * (c[t + 1 + H] - c[t + 1]) / H)
        path = lv[t + 1:t + 2 + H]
        dd[t] = float(np.max(1 - np.exp(path - np.maximum.accumulate(path))))
    return vol, dd


def tactical_model(r, vix=None, H=H_TAC, step=5):
    X, names = tactical_features(r, vix)
    vol, dd = tactical_targets(r, H)
    ok = np.all(np.isfinite(X), 1) & np.isfinite(vol) & np.isfinite(dd)
    idx = np.where(ok)[0][::step]
    if len(idx) < 250:
        return None
    Xs = X[idx]
    mu, sd = Xs.mean(0), Xs.std(0) + 1e-12
    Z = (Xs - mu) / sd
    yv, yd = np.log(vol[idx]), dd[idx]
    cut = int(len(idx) * 0.7)
    emb = int(math.ceil(H / step))
    tr, te = np.arange(cut - emb), np.arange(cut, len(idx))
    # 1) volatilidad: HAR log con Ridge (λ elegido en la prueba) frente a la volatilidad de 63 días como pronóstico ingenuo
    best = None
    for lam in (0.1, 1.0, 10.0, 100.0):
        b = _ridge(Z[tr], yv[tr], lam)
        mse = float(np.mean((yv[te] - _pred(b, Z[te])) ** 2))
        if best is None or mse < best[0]:
            best = (mse, lam)
    lam = best[1]
    bt = _ridge(Z[tr], yv[tr], lam)
    s2 = float(np.var(yv[tr] - _pred(bt, Z[tr])))
    f_te = np.exp(_pred(bt, Z[te]) + s2 / 2)
    naive = np.exp(Xs[te, names.index("lnRV63")])
    real = vol[idx][te]

    def qlike(s, f):
        return float(np.mean((s * s) / (f * f) - np.log((s * s) / (f * f)) - 1))
    q_har, q_naive = qlike(real, f_te), qlike(real, naive)
    b_all = _ridge(Z, yv, lam)
    s2a = float(np.var(yv - _pred(b_all, Z)))
    znow = (X[-1] - mu) / sd
    fin = bool(np.all(np.isfinite(znow)))
    vol_now = float(math.exp(_pred(b_all, znow[None])[0] + s2a / 2)) if fin else None
    # 2) caída máxima de los próximos H días: cuantiles por regresión cuantílica L1 (programa lineal), sin cruzarse
    qs = {}
    for tau in (0.5, 0.75, 0.9, 0.95):
        bq = quantile_lp(Z, yd, tau, lam=0.5)
        if bq is not None and fin:
            qs[str(tau)] = float(np.clip(bq[0] + znow @ bq[1:], 0, 0.95))
    keys = ["0.5", "0.75", "0.9", "0.95"]
    for i in range(1, len(keys)):
        if keys[i] in qs and keys[i - 1] in qs:
            qs[keys[i]] = max(qs[keys[i]], qs[keys[i - 1]])
    # 3) probabilidad de una caída mayor a θ: logística L2 con su habilidad de Brier y su ECE fuera de muestra
    probs = {}
    for th in (0.05, 0.10, 0.15, 0.20):
        yb = (yd > th).astype(float)
        if yb[tr].sum() < 10 or yb[tr].sum() > len(tr) - 10:
            continue
        bl = _logit_fit(Z[tr], yb[tr])
        p_te = _sig(bl[0] + Z[te] @ bl[1:])
        base = float(yb[tr].mean())
        bs, bs0 = float(np.mean((p_te - yb[te]) ** 2)), float(np.mean((base - yb[te]) ** 2))
        bss = 1 - bs / bs0 if bs0 > 0 else 0.0
        bins = np.clip((p_te * 5).astype(int), 0, 4)
        ece = float(sum(abs(p_te[bins == k].mean() - yb[te][bins == k].mean()) * (bins == k).mean() for k in range(5) if (bins == k).any()))
        ba = _logit_fit(Z, yb)
        pnow = float(_sig(ba[0] + znow @ ba[1:])) if fin else None
        probs[str(int(round(th * 100)))] = {"p": None if pnow is None else round(pnow, 4), "base": round(float(yb.mean()), 4),
                                            "brierSkill": round(bss, 3), "ece": round(ece, 3),
                                            # solo se presenta como pronóstico si supera con claridad a la tasa histórica y está calibrado
                                            "useful": bool(bss >= 0.05 and ece <= 0.10)}
    hist = vol[np.isfinite(vol)]
    return {"horizonDays": H, "volForecast": None if vol_now is None else round(vol_now, 4), "volHistMedian": round(float(np.median(hist)), 4),
            "volPercentile": None if vol_now is None else round(float((hist <= vol_now).mean()), 3),
            "volNow63": round(float(math.exp(X[-1, names.index("lnRV63")])), 4),
            "qlike": {"har": round(q_har, 4), "naive63": round(q_naive, 4), "gain": round(1 - q_har / q_naive, 3) if q_naive > 0 else None},
            "ddQuantiles": {k: round(v, 4) for k, v in qs.items()}, "pDrawdown": probs, "ridgeLambda": lam,
            "nTrain": int(len(tr)), "nTest": int(len(te)), "features": names}


def vol_forecast(session, tickers, weights, ccys, base="MXN", years=12):
    """Serie diaria del portafolio con los pesos de hoy (en la moneda base para USD↔MXN) y su modelo táctico.
    Un día en que una emisora aún no cotizaba, los pesos se reparten entre las que sí (se informa cuántos años hay)."""
    syms = list(dict.fromkeys(tickers))[:40]
    # pesos de la parte con riesgo SIN normalizar: si el resto es deuda a tasa fija o efectivo (sin historia en Yahoo y casi
    # sin volatilidad), la serie se escala por esa parte
    w = np.array([float(x) for x in weights[:len(syms)]], float)
    tot = float(w.sum())
    raw = {s: yahoo_daily(session, s, years, "1d") for s in syms + ["^VIX", "MXN=X"]}
    dates = sorted({d for s in syms for d in raw[s][0]})
    if len(dates) < 800:
        return None
    al = _align({s: raw[s] for s in raw if len(raw[s][0])}, dates)
    fx = al.get("MXN=X")
    lfx = np.nan_to_num(np.diff(np.log(fx))) if fx is not None else np.zeros(len(dates) - 1)
    R, W = np.zeros(len(dates) - 1), np.zeros(len(dates) - 1)
    for i, s in enumerate(syms):
        a = al.get(s)
        if a is None:
            continue
        r = np.diff(np.log(a))
        c = (ccys[i] if i < len(ccys) else base) or base
        if base == "MXN" and c == "USD":
            r = r + lfx
        elif base == "USD" and c == "MXN":
            r = r - lfx
        ok = np.isfinite(r)
        R[ok] += w[i] * r[ok]
        W[ok] += w[i]
    good = W > 0.5 * tot
    first = int(np.argmax(good))
    r = np.where(good, R / np.maximum(W, 1e-12) * tot, 0.0)[first:]
    vix = al["^VIX"][1:][first:] if "^VIX" in al else None
    if vix is not None and not np.all(np.isfinite(vix)):
        vix = None
    m = tactical_model(r, vix)
    if m:
        m["years"] = round(len(r) / 252, 1)
        m["asOf"] = dates[-1]
    return m


# ───────────────────────────── Capa 3: hipótesis en lenguaje natural → vistas de Black-Litterman ─────────────────────────────
# Regla de hierro: el modelo de lenguaje SOLO traduce la hipótesis a una lista de vistas (qué, cuánto, con qué confianza). No
# calcula rendimientos, volatilidades ni trayectorias: el posterior de Black-Litterman y el Monte Carlo los hace el código, y
# el usuario ve y puede editar cada vista antes de aplicarla. Aquí se valida y se acota todo lo que regrese el modelo.
VIEW_DELTA_MAX, VIEW_CONF = 0.35, (0.1, 0.9)


def views_prompt(hypothesis: str, universe: list[dict], base: str) -> list[dict]:
    cat = "\n".join(f"- {u['id']}: {u['label']}" for u in universe)
    sys = ("Eres un traductor de hipótesis de mercado a vistas cuantitativas para un modelo Black-Litterman. NO calculas "
           "rendimientos ni das recomendaciones: solo extraes, de la hipótesis del usuario, qué objetivos del catálogo se verían "
           "afectados y cuánto cambiaría su rendimiento anual esperado respecto a lo normal.\n"
           "Responde ÚNICAMENTE con un objeto JSON, sin texto alrededor, con esta forma exacta:\n"
           '{"views": [{"target": "<id del catálogo>", "kind": "absolute" | "relative", "benchmark": "<id del catálogo o null>", '
           '"annual_return_delta": <número entre -0.35 y 0.35, p. ej. -0.06 = 6 puntos menos al año>, "confidence": <0.1 a 0.9>, '
           '"rationale": "<máximo 120 caracteres, en español>"}], "horizon_months": <entero 1 a 60>, '
           '"note": "<una frase en español que resuma la traducción>"}\n'
           "Usa solo ids del catálogo. 'relative' significa el objetivo frente a 'benchmark'. Máximo 6 vistas. Si la hipótesis no "
           "toca nada del catálogo, devuelve {\"views\": [], \"horizon_months\": 12, \"note\": \"...\"}.")
    usr = f"Moneda base del portafolio: {base}.\nCatálogo:\n{cat}\n\nHipótesis del usuario:\n{hypothesis.strip()[:600]}"
    return [{"role": "system", "content": sys}, {"role": "user", "content": usr}]


def parse_views(text: str, universe_ids: set):
    """Valida con Pydantic, acota a rangos admisibles y descarta lo que no esté en el catálogo. Nunca lanza: devuelve
    {"views": [...], "horizon_months", "note", "dropped": n} o None si no hay JSON utilizable."""
    pyd = importlib.import_module("pydantic")

    class View(pyd.BaseModel):
        target: str
        kind: str = "absolute"
        benchmark: Optional[str] = None
        annual_return_delta: float
        confidence: float = 0.5
        rationale: str = ""

    class Out(pyd.BaseModel):
        views: list[View] = []
        horizon_months: int = 12
        note: str = ""
    import json as _json
    import re as _re
    m = _re.search(r"\{.*\}", text or "", _re.S)
    if not m:
        return None
    try:
        raw = _json.loads(m.group(0))
        out = Out.model_validate(raw)
    except Exception:
        return None
    views, dropped = [], 0
    for v in out.views[:6]:
        kind = "relative" if v.kind == "relative" else "absolute"
        if v.target not in universe_ids or (kind == "relative" and (v.benchmark not in universe_ids or v.benchmark == v.target)) \
                or not math.isfinite(v.annual_return_delta) or not math.isfinite(v.confidence):
            dropped += 1
            continue
        views.append({"target": v.target, "kind": kind, "benchmark": v.benchmark if kind == "relative" else None,
                      "delta": round(float(np.clip(v.annual_return_delta, -VIEW_DELTA_MAX, VIEW_DELTA_MAX)), 4),
                      "confidence": round(float(np.clip(v.confidence, *VIEW_CONF)), 2),
                      "rationale": str(v.rationale)[:140]})
    return {"views": views, "horizon_months": int(np.clip(out.horizon_months, 1, 60)), "note": str(out.note)[:200], "dropped": dropped}


def bl_posterior(Pi, Sigma, P, Qv, conf, tau):
    """Black-Litterman en forma de Woodbury (solo invierte K×K): μ = Π + τΣPᵀ(τPΣPᵀ + Ω)⁻¹(Q − PΠ), con
    Ω_jj = (1 − c_j)/c_j · τ(PΣPᵀ)_jj (Idzorek). Igual que el espejo en JS (CampoQuant.blWoodbury); aquí para probarlo."""
    Pi, S, P, Qv, c = (np.asarray(x, float) for x in (Pi, Sigma, P, Qv, conf))
    PS = P @ S
    A = tau * PS @ P.T
    Om = np.diag((1 - c) / c * np.diag(A))
    return Pi + tau * S @ P.T @ np.linalg.solve(A + Om, Qv - P @ Pi)
