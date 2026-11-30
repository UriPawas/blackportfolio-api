# Backtest fuera de muestra del motor cuantitativo

Generado por `tests/quant_backtest/run.js` el 2026-11-30 con datos de Yahoo al 2026-12-01 (calibraciones de `build.py` del 2026-11-30). 36 orígenes trimestrales (2017-01-28 a 2025-10-28), 4 portafolios en pesos, 2000 trayectorias por pronóstico, 136 pares origen-portafolio. Mismo núcleo que el navegador (`campo/quant-core.js`). Ambos motores con la MISMA deriva (prior por clase, paridad descubierta completa): se compara el modelo de riesgo. Cada calibración usa solo datos hasta su origen (HMM, multiplicadores, correlaciones por régimen y GJR-GARCH de 5 años). Cetes como tasa fija de 6.5 % (sin token de Banxico al construir).

| Horizonte | Motor | n | PIT KS (p) | Violaciones VaR 95 % | Kupiec p | Christoffersen p | Pinball τ=5 % | τ=10 % | τ=50 % | τ=90 % | τ=95 % | CRPS |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 M | v1 | 136 | 0.083 (0.297) | 4.4 % | 0.748 | 0.450 | 0.436 | 0.738 | 1.710 | 0.830 | 0.542 | 2.434 |
| 1 M | regime | 136 | 0.077 (0.374) | 3.7 % | 0.458 | 0.530 | 0.424 | 0.708 | 1.708 | 0.817 | 0.492 | 2.431 |
| 3 M | v1 | 136 | 0.109 (0.072) | 1.5 % | 0.027 | 0.804 | 0.695 | 1.215 | 2.925 | 1.684 | 1.137 | 4.361 |
| 3 M | regime | 136 | 0.055 (0.795) | 1.5 % | 0.027 | 0.861 | 0.664 | 1.141 | 2.991 | 1.640 | 1.083 | 4.331 |
| 12 M | v1 | 136 | 0.094 (0.169) | 5.9 % | 0.646 | 0.000 | 1.916 | 3.279 | 8.480 | 6.091 | 4.310 | 12.864 |
| 12 M | regime | 136 | 0.073 (0.451) | 3.7 % | 0.458 | 0.157 | 1.706 | 3.013 | 8.371 | 5.843 | 4.088 | 12.530 |

Pinball y CRPS en puntos porcentuales de rendimiento (menor es mejor).

## Criterios del blueprint

| Criterio | Meta | Resultado |
|---|---|---|
| CRPSS 1 M | > 0 | 0.001 ✔ |
| Pinball en colas (τ 5 y 10 %) 1 M | reducción ≥ 10 % | 3.6 % ✘ |
| Kupiec 1 M (régimen) | p > 0.05 y error de cobertura < v1 | p 0.458; error 1.3 % vs 0.6 % ✘ |
| PIT uniforme 1 M (régimen) | KS p > 0.05 | 0.374 ✔ |
| Christoffersen 1 M (régimen) | p > 0.05 | 0.530 ✔ |
| CRPSS 3 M | > 0 | 0.007 ✔ |
| Pinball en colas (τ 5 y 10 %) 3 M | reducción ≥ 10 % | 5.5 % ✘ |
| Kupiec 3 M (régimen) | p > 0.05 y error de cobertura < v1 | p 0.027; error 3.5 % vs 3.5 % ✘ |
| PIT uniforme 3 M (régimen) | KS p > 0.05 | 0.795 ✔ |
| Christoffersen 3 M (régimen) | p > 0.05 | 0.861 ✔ |
| CRPSS 12 M | > 0 | 0.026 ✔ |
| Pinball en colas (τ 5 y 10 %) 12 M | reducción ≥ 10 % | 9.2 % ✘ |
| Kupiec 12 M (régimen) | p > 0.05 y error de cobertura < v1 | p 0.458; error 1.3 % vs 0.9 % ✘ |
| PIT uniforme 12 M (régimen) | KS p > 0.05 | 0.451 ✔ |

Con orígenes trimestrales, los horizontes de 1 y 3 meses no se traslapan; a 12 meses sí (4 pronósticos comparten cada año), así que sus pruebas de independencia y de cobertura no son válidas como tales y no se reportan como criterio. Las pruebas de QLIKE (HAR-RV) y Brier/ECE (probabilidad de caída) están en la respuesta de `/api/quant/vol-forecast` de cada portafolio; HRP walk-forward queda pendiente.
