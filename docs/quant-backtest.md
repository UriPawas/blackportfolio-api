# Backtest fuera de muestra del motor cuantitativo

Generado por `tests/quant_backtest/run.js` el 2026-12-02 con datos de Yahoo al 2026-12-01 (calibraciones de `build.py` del 2026-11-30). 36 orígenes trimestrales (2017-01-28 a 2025-10-28), 4 portafolios en pesos, 2000 trayectorias por pronóstico, 136 pares origen-portafolio. Mismo núcleo que el navegador (`campo/quant-core.js`). Todos los motores con la MISMA deriva (prior por clase): se compara el modelo de riesgo. Cada calibración usa solo datos hasta su origen (HMM, multiplicadores, correlaciones por régimen y GJR-GARCH de 5 años).

**Motores.** `v1`: choques normales con la covarianza del último año (lo que hacía la app). `v1-5y`: igual, con 5 años de historia — es la línea base del motor de regímenes, que usa volatilidad de 5 años. `regime`: réplica simplificada del motor de regímenes (GJR-GARCH, t, activos nativos + USD/MXN, paridad descubierta completa). `prod`: el `pf-model.js` real (toRegime/mcBundle): paridad descubierta amortiguada, reversión a la paridad de poder de compra, incertidumbre de la deriva y volatilidades/correlaciones de 5 años semanales.

**Metodología.** Los 4 portafolios comparten las mismas fechas y están muy correlacionados: no son 136 observaciones independientes. Las pruebas de calibración se hacen **por portafolio** (n ≈ 34; umbral de Bonferroni 0.05/4 = 0.0125); la cobertura del VaR 95 % también por **conglomerados de origen** (la tasa de violación de cada origen es el promedio de sus portafolios; z con la dispersión entre orígenes). Las comparaciones de pérdida (CRPS, pinball de colas) son **Diebold-Mariano** sobre el diferencial promedio por origen, con varianza HAC (Newey-West; a 12 meses se traslapan 3 orígenes previos).

**Límites.** Cetes como tasa fija de 6.5 % (sin token de Banxico al construir: no hay historia de tasas ni de inflación); `prod` corre sin inflación de Ornstein-Uhlenbeck (necesita Banxico) y con la covarianza muestral de un año en lugar de la encogida del libro de movimientos; el oro no tiene clase de régimen.

## Pérdidas (promedio de todos los pares; puntos porcentuales, menor es mejor)

| Horizonte | Motor | n | Pinball τ=5 % | τ=10 % | τ=50 % | τ=90 % | τ=95 % | CRPS |
|---|---|---|---|---|---|---|---|---|
| 1 M | v1 | 136 | 0.436 | 0.738 | 1.710 | 0.830 | 0.542 | 2.434 |
| 1 M | v1-5y | 136 | 0.433 | 0.728 | 1.712 | 0.764 | 0.458 | 2.402 |
| 1 M | regime | 136 | 0.424 | 0.708 | 1.708 | 0.817 | 0.492 | 2.431 |
| 1 M | prod | 136 | 0.420 | 0.698 | 1.718 | 0.840 | 0.514 | 2.459 |
| 3 M | v1 | 136 | 0.695 | 1.215 | 2.925 | 1.684 | 1.137 | 4.361 |
| 3 M | v1-5y | 136 | 0.694 | 1.189 | 2.936 | 1.575 | 1.081 | 4.313 |
| 3 M | regime | 136 | 0.664 | 1.141 | 2.991 | 1.640 | 1.083 | 4.331 |
| 3 M | prod | 136 | 0.658 | 1.132 | 3.002 | 1.660 | 1.064 | 4.352 |
| 12 M | v1 | 136 | 1.916 | 3.279 | 8.480 | 6.091 | 4.310 | 12.864 |
| 12 M | v1-5y | 136 | 1.691 | 3.086 | 8.496 | 5.806 | 3.849 | 12.653 |
| 12 M | regime | 136 | 1.706 | 3.013 | 8.371 | 5.843 | 4.088 | 12.530 |
| 12 M | prod | 136 | 1.711 | 3.042 | 8.655 | 6.269 | 4.704 | 13.006 |

## Calibración por portafolio

Cada celda lista los 4 portafolios en este orden: MX balanceado · Crecimiento tech · Mixto con cripto · Conservador / retiro. Violaciones = tasa de pérdidas peores que el VaR 95 % del motor (meta 5 %). «Conglomerados» = tasa por origen y p (z).

| Horizonte | Motor | Violaciones VaR 95 % | Conglomerados (p) | PIT KS p | Kupiec p | Christoffersen p |
|---|---|---|---|---|---|---|
| 1 M | v1 | 5.6 % · 0.0 % · 7.1 % · 5.6 % | 4.2 % (0.597) | 0.42 · 0.45 · 0.23 · 0.94 | 0.88 · 0.05 · 0.62 · 0.88 | 0.62 · 1.00 · 0.57 · 0.62 |
| 1 M | v1-5y | 0.0 % · 0.0 % · 3.6 % · 2.8 % | 1.4 % (0.000) | 0.36 · 0.41 · 0.47 · 0.91 | 0.05 · 0.05 · 0.72 · 0.51 | 1.00 · 1.00 · 0.78 · 0.81 |
| 1 M | regime | 5.6 % · 0.0 % · 3.6 % · 5.6 % | 3.5 % (0.296) | 0.95 · 0.68 · 0.15 · 0.99 | 0.88 · 0.05 · 0.72 · 0.88 | 0.62 · 1.00 · 0.78 · 0.62 |
| 1 M | prod | 5.6 % · 0.0 % · 3.6 % · 5.6 % | 3.5 % (0.296) | 0.83 · 0.35 · 0.11 · 1.00 | 0.88 · 0.05 · 0.72 · 0.88 | 0.62 · 1.00 · 0.78 · 0.62 |
| 3 M | v1 | 0.0 % · 0.0 % · 3.6 % · 2.8 % | 1.4 % (0.000) | 0.15 · 0.64 · 0.04 · 0.18 | 0.05 · 0.05 · 0.72 · 0.51 | 1.00 · 1.00 · 0.78 · 0.81 |
| 3 M | v1-5y | 0.0 % · 0.0 % · 3.6 % · 0.0 % | 0.7 % (0.000) | 0.11 · 0.63 · 0.16 · 0.17 | 0.05 · 0.05 · 0.72 · 0.05 | 1.00 · 1.00 · 0.78 · 1.00 |
| 3 M | regime | 0.0 % · 0.0 % · 7.1 % · 0.0 % | 1.4 % (0.000) | 0.51 · 0.97 · 0.09 · 0.25 | 0.05 · 0.05 · 0.62 · 0.05 | 1.00 · 1.00 · 0.69 · 1.00 |
| 3 M | prod | 0.0 % · 0.0 % · 3.6 % · 0.0 % | 0.7 % (0.000) | 0.58 · 0.49 · 0.03 · 0.73 | 0.05 · 0.05 · 0.72 · 0.05 | 1.00 · 1.00 · 0.78 · 1.00 |
| 12 M | v1 | 0.0 % · 5.6 % · 7.1 % · 11.1 % | 5.6 % (0.853) | 0.10 · 0.01 · 0.01 · 0.30 | 0.05 · 0.88 · 0.62 · 0.14 | n/a (traslape) |
| 12 M | v1-5y | 0.0 % · 2.8 % · 3.6 % · 5.6 % | 2.8 % (0.181) | 0.12 · 0.01 · 0.01 · 0.22 | 0.05 · 0.51 · 0.72 · 0.88 | n/a (traslape) |
| 12 M | regime | 0.0 % · 2.8 % · 3.6 % · 8.3 % | 3.5 % (0.499) | 0.49 · 0.04 · 0.03 · 0.12 | 0.05 · 0.51 · 0.72 · 0.40 | n/a (traslape) |
| 12 M | prod | 0.0 % · 2.8 % · 3.6 % · 5.6 % | 2.8 % (0.307) | 0.25 · 0.00 · 0.00 · 0.54 | 0.05 · 0.51 · 0.72 · 0.88 | n/a (traslape) |

## Comparaciones Diebold-Mariano (mejora relativa de la pérdida; p HAC de dos colas)

| Horizonte | Motor vs línea base | CRPS | p | Colas (pinball τ 5 + 10 %) | p |
|---|---|---|---|---|---|
| 1 M | regime vs v1-5y | -1.1 % | 0.483 | 2.6 % | 0.488 |
| 1 M | regime vs v1 | 0.3 % | 0.835 | 3.9 % | 0.256 |
| 1 M | prod vs v1-5y | -2.2 % | 0.245 | 4.0 % | 0.319 |
| 1 M | prod vs v1 | -0.7 % | 0.708 | 5.4 % | 0.160 |
| 3 M | regime vs v1-5y | -0.4 % | 0.783 | 4.1 % | 0.083 |
| 3 M | regime vs v1 | 0.6 % | 0.625 | 5.5 % | 0.042 |
| 3 M | prod vs v1-5y | -0.6 % | 0.752 | 5.2 % | 0.023 |
| 3 M | prod vs v1 | 0.4 % | 0.828 | 6.6 % | 0.019 |
| 12 M | regime vs v1-5y | 1.0 % | 0.394 | 1.3 % | 0.573 |
| 12 M | regime vs v1 | 2.6 % | 0.021 | 9.1 % | 0.103 |
| 12 M | prod vs v1-5y | -2.4 % | 0.503 | 0.6 % | 0.608 |
| 12 M | prod vs v1 | -0.7 % | 0.851 | 8.4 % | 0.242 |

## Criterios del blueprint (línea base: `v1-5y`)

| Criterio | Meta | regime | prod |
|---|---|---|---|
| CRPS 1 M | mejora > 0 con p < 0.10 | -1.1 % (p 0.48) ✘ | -2.2 % (p 0.24) ✘ |
| Pinball en colas 1 M | reducción ≥ 10 % | 2.6 % (p 0.49) ✘ | 4.0 % (p 0.32) ✘ |
| Cobertura VaR 95 % 1 M | conglomerados p > 0.05 y error < v1-5y | p 0.30; error 1.5 % vs 3.6 % ✔ | p 0.30; error 1.5 % vs 3.6 % ✔ |
| PIT uniforme 1 M | KS p > 0.0125 en cada portafolio | mín p 0.146 ✔ | mín p 0.109 ✔ |
| Christoffersen 1 M | p > 0.0125 en cada portafolio | mín p 0.622 ✔ | mín p 0.622 ✔ |
| CRPS 3 M | mejora > 0 con p < 0.10 | -0.4 % (p 0.78) ✘ | -0.6 % (p 0.75) ✘ |
| Pinball en colas 3 M | reducción ≥ 10 % | 4.1 % (p 0.08) ✘ | 5.2 % (p 0.02) ✘ |
| Cobertura VaR 95 % 3 M | conglomerados p > 0.05 y error < v1-5y | p 0.00; error 3.6 % vs 4.3 % ✘ | p 0.00; error 4.3 % vs 4.3 % ✘ |
| PIT uniforme 3 M | KS p > 0.0125 en cada portafolio | mín p 0.086 ✔ | mín p 0.034 ✔ |
| Christoffersen 3 M | p > 0.0125 en cada portafolio | mín p 0.692 ✔ | mín p 0.781 ✔ |
| CRPS 12 M | mejora > 0 con p < 0.10 | 1.0 % (p 0.39) ✘ | -2.4 % (p 0.50) ✘ |
| Pinball en colas 12 M | reducción ≥ 10 % | 1.3 % (p 0.57) ✘ | 0.6 % (p 0.61) ✘ |
| Cobertura VaR 95 % 12 M | conglomerados p > 0.05 y error < v1-5y | p 0.50; error 1.5 % vs 2.2 % ✔ | p 0.31; error 2.2 % vs 2.2 % ✘ |
| PIT uniforme 12 M | KS p > 0.0125 en cada portafolio | mín p 0.026 ✔ | mín p 0.001 ✘ |

Criterios cumplidos: 12 de 28 (regime y prod cuentan por separado). Con orígenes trimestrales los horizontes de 1 y 3 meses no se traslapan; a 12 meses sí (4 pronósticos comparten cada año): la independencia de las violaciones no se prueba a ese plazo y la varianza de las diferencias de pérdida es HAC. Las pruebas de QLIKE (HAR-RV) y Brier/ECE (probabilidad de caída) están en la respuesta de `/api/quant/vol-forecast` de cada portafolio; HRP walk-forward queda pendiente.
