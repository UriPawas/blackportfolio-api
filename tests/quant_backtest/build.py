"""Backtest fuera de muestra del motor cuantitativo (blueprint §5) — paso 1: datos y calibraciones SIN mirar el futuro.

Descarga 16 años diarios de Yahoo, y en cada origen trimestral (2016-2025) calibra el régimen (quant_engine.calibrate_from)
y los GJR-GARCH de 5 años semanales usando SOLO datos hasta ese día. Escribe tests/quant_backtest/data.json (no se versiona).
El paso 2 (run.js) corre el MISMO núcleo del navegador (campo/quant-core.js) con v1 y con el motor de regímenes.

    uv run python tests/quant_backtest/build.py
"""
import json
import math
import os
import sys
import time

import numpy as np
import requests

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
import quant_engine as qe  # noqa: E402

ASSETS = ["VOO", "EWW", "FUNO11.MX", "QQQ", "TLT", "GLD", "AGG", "BTC-USD", "ETH-USD", "SHY", "IEF"]
CCY = {"FUNO11.MX": "MXN"}
CLASS = {"VOO": "eq-us", "QQQ": "eq-us", "EWW": "eq-mx", "FUNO11.MX": "fibra", "TLT": "bond", "AGG": "bond", "SHY": "bond", "IEF": "bond",
         "BTC-USD": "crypto", "ETH-USD": "crypto", "GLD": None}


def main():
    s = requests.Session()
    s.headers.update({"User-Agent": "backtest-client/1.0"})
    t0 = time.time()
    raw = {sym: qe.yahoo_daily(s, sym, 16) for sym in sorted(set(qe.MACRO_SYMBOLS + ASSETS))}
    print("descarga", round(time.time() - t0, 1), "s", {k: len(v[0]) for k, v in raw.items()})
    origins = [f"{y}-{m:02d}-28" for y in range(2016, 2026) for m in (1, 4, 7, 10)]
    cal = []
    for o in origins:
        t1 = time.time()
        c = qe.calibrate_from(raw, until=o, restarts=3)
        if c is None:
            continue
        g = {}
        for a in ASSETS:  # GJR-GARCH con 5 años semanales hasta el origen
            d, v = raw[a]
            dd = [x for x in d if x <= o]
            if len(dd) < 600:
                continue
            wd, wv = qe.weekly(dd[-1300:], v[:len(dd)][-1300:])
            r = np.diff(np.log(wv))
            fit = qe.gjr_fit(r)
            g[a] = {"sigma": float(np.std(r) * math.sqrt(52)), "garch": fit}
        fx = raw["MXN=X"]
        fd = [x for x in fx[0] if x <= o]
        wd, wv = qe.weekly(fd[-1300:], fx[1][:len(fd)][-1300:])
        rf = np.diff(np.log(wv))
        g["MXN=X"] = {"sigma": float(np.std(rf) * math.sqrt(52)), "garch": qe.gjr_fit(rf)}
        cal.append({"origin": o, "regime": c["regime"], "assets": g})
        print(o, "estado", c["regime"]["current"], [round(p, 2) for p in c["regime"]["probs"]], round(time.time() - t1, 1), "s")
    prices = {k: {"d": v[0], "v": [round(float(x), 6) for x in v[1]]} for k, v in raw.items() if k in ASSETS + ["MXN=X", "^GSPC"]}
    out = {"built": time.strftime("%Y-%m-%d"), "classes": CLASS, "ccy": CCY, "prices": prices, "calibrations": cal}
    path = os.path.join(os.path.dirname(__file__), "data.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f)
    print("listo:", path, len(cal), "calibraciones", round(time.time() - t0, 1), "s")


if __name__ == "__main__":
    main()
