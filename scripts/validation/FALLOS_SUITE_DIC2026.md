# FALLOS DE LA SUITE COMPLETA — CLASIFICACIÓN (28-dic-2026)

Comando: `npx vitest run` → **883 tests, 870 pasan, 12 fallan, 1 omitido** (295 ficheros).
Todos los fallos están en **4 ficheros untracked ajenos** (no forman parte de ningún commit):

- `src/test/fase1.dcaRebalance.test.ts`
- `src/test/fase1.engine.test.ts`
- `src/test/fase1.riskMonitor.test.ts`
- `src/test/fase2.realState.test.ts`
- (`src/test/fixtures/` también untracked)

## Clasificación

| Grupo | Fichero | Tests que fallan | ¿Causado por el cambio de anualización/drawdown? |
|---|---|---|---|
| A | `fase1.dcaRebalance.test.ts` | 4 (P1 ×3, P2 ×1) | No. Importa `smartDCA` y `rebalancer`; no importa `stats.ts` ni `backtestEngine.ts`. |
| B | `fase1.engine.test.ts` | 3 (P8, P9, P11) | No. Importa `olympusV3`, `bitcoinCycleAnalyzer`, `walkForwardOptimizer`; ninguno modificado en este cambio. |
| C | `fase1.riskMonitor.test.ts` | 4 (P3, P5, P6, P7) | No. Importa `manualPrices`, `drawdown`, `liveMonitor`, `benchmarkRunner`; ninguno modificado. |
| D | `fase2.realState.test.ts` | 1 (P2 real) | No. Importa `smartDCA`, `rebalancer` y `fixtures/realState`; ninguno modificado. |

Evidencia de que son **previos**: los únicos ficheros de `src/` tocados por este trabajo son
`src/lib/stats.ts` (helper nuevo `observationsPerYear`) y `src/core/backtest/backtestEngine.ts`
(anualización, rf diario, drawdown del registro). Ningún test que falla los importa.
Los checks focalizados de backtest (65 tests, incluido `backtestEngine.test.ts` y `hwmReconcile.test.ts`)
pasan tras el cambio.

Estos tests llevan numeración P1…P11 y describen fallos de auditoría abiertos (varios ya documentados
en AGENTS.md, p. ej. P3 precio manual). No se han corregido aquí: arreglarlos implica cambiar
`smartDCA`, `rebalancer`, `bitcoinCycleAnalyzer`, `manualPrices`, `liveMonitor`/`benchmarkRunner`
y el fixture de estado real, fuera del alcance de esta tarea.

## Detalle de cada fallo (valor observado)

| Test | Comprobación | Resultado observado |
|---|---|---|
| P1 · fallback BTC-only, BTC sobreponderado | ningún activo no-BTC recibe cash | devuelve entradas `URNU.DE`, … |
| P1 · fallback BTC-only, BTC vetado por cycle top | el tramo no se reparte | devuelve `URNU.DE`, `0P00000WLG.F` |
| P1 · fallback BTC-only, BTC en target | acción `WAIT` y caja acumulada | devuelve `ATTACK_PROBE` |
| P2 · financiación con venta sin ejecutar | con caja 0 no se emiten compras | importe 2500 (esperado 0) |
| P8 · blend sin MIN_VAR | `markowitz:0.25` no cambia pesos vs `markowitz:0` | pesos distintos (`0.1156…` vs `0.1268…`) |
| P9 · Pi Cycle escalado | `gapPct` no se multiplica dos veces por 100 | 5417 (esperado < 1000) |
| P11 · robustez | sin optimización real no se declara validada | flag `undefined` (esperado `true`) |
| P3 · precio manual sin fecha | `getManualPrice` ignora entrada sin `asOf` | devuelve 26 (esperado `undefined`) |
| P5 · pico monitor vs reconciliado | drawdown coincide con el reconciliado | 0.40 vs 0.0769 |
| P6 · volatilidad 20D por refresco | 6 refrescos del mismo día → 0 | 0.01936 (esperado 0) |
| P7 · benchmark por refresco | 2 snapshots/día × 12 días ≤ 12 obs | 23 observaciones |
| P2 real · sin caja real no hay compras | coste de compras ≤ caja del bróker | 619.6 > 535.8 |

Reproducir: `npx vitest run src/test/fase1.dcaRebalance.test.ts src/test/fase1.engine.test.ts src/test/fase1.riskMonitor.test.ts src/test/fase2.realState.test.ts`
