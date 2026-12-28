# INFORME — BASELINE CANÓNICO Y PRUEBA DE PROTECCIÓN (28-dic-2026)

> Sustituye como referencia vigente a `INFORME_VALIDACION_OCT2026.md` e `INFORME_CORE_DEF.md`,
> que quedan **caducados** (cifras de octubre-2026 no reproducibles con el motor actual).
> Este informe no optimiza parámetros ni compara el motor con K.

## 1. Baseline canónico congelado

Archivo: `scripts/validation/canonical_baseline.json` (generado por `freeze_canonical_baseline.ts`).

| Campo | Valor |
|---|---|
| Generado | 2026-12-28T11:23:51Z |
| Commit de código | `39893fb` (`fix(validación): una sola densidad de anualización, drawdown contra pico causal y base de estrés reproducible`) |
| Commit que versiona el JSON | `e38141d` (tras `ba58aee`, `31eb1b5`) |
| `gitCommit` del JSON | `31eb1b5` (HEAD limpio en el momento de generar, contiene `39893fb`) |
| `workingTreeDirty` | `false` (solo archivos versionados; los untracked ajenos van en `untrackedAjenos`) |
| Dataset | `historical_data_daily_augmented.csv`, 1584 filas, 2022-04-22 → 2026-09-04 |
| sha256 dataset | `8bebbd9ceba86d6ce7938a9da4b3517799660b9d144100c6ed5f0290af2a99c0` |
| Config | lookback 252 d · rebalanceo 21 d · €10.000 · costes reales por activo (`ASSET_COST_PARAMS`; 15 bps declarados) · split 2023-10-28 |
| Densidad | 361,7171 observaciones/año (`observationsPerYear` sobre fechas reales) |
| Firma retornos | `021ef637143d64b9` |

| Ventana | n | CAGR | Sharpe | Sortino | MaxDD | Vol | Valor final |
|---|---|---|---|---|---|---|---|
| FULL | 1331 | 23,44 % | 1,361 | 1,476 | −16,6 % | 14,2 % | 21.703,34 € |
| IS (2022-12-30 → 2023-10-27) | 302 | 20,47 % | 1,693 | 1,869 | −5,3 % | 10,0 % | 11.682,43 € |
| OOS (2023-10-28 → 2026-08-24) | 1029 | 24,32 % | 1,315 | 1,426 | −16,6 % | 15,2 % | 21.703,34 € |

Regímenes: EXPANSION 1321 · CONTRACTION 10 · CRISIS 0. Rebalanceos 64. Costes €656,14.

Verificación: dos corridas consecutivas del generador dan el mismo JSON salvo `generatedAt`
(y los campos de auditoría `gitCommit`/`workingTreeDirty`). Tras los commits, el hash del dataset
(`8bebbd9c…`), la densidad (361,7171) y todas las métricas no cambian; `workingTreeDirty=false
y `gitCommit` apunta a un commit existente (`31eb1b5`).

## 2. Anualización y discrepancia interna

- La densidad sale de las fechas reales (`observationsPerYear`): 361,72 obs/año en el canónico,
  251,2 en el dataset largo. El mismo valor se pasa al motor (`periodsPerYear`) y a `computeMetrics`.
- El tipo libre de riesgo diario es `RISK_FREE_RATE_ANNUAL / dpy`.
- `scripts/validation/canonical.ts` ya no tiene su propio cálculo de CAGR/Sharpe: llama a
  `computeMetrics` del motor. Motor y cross-check imprimen la misma cifra: 23,44 % / 1,361 / −16,6 %.
  Antes imprimían 15,93 % (252) y 24,09 % (365) para la misma corrida.
- Tests: `src/test/annualization.test.ts` (6).

## 3. Drawdown contra pico reconciliado

- Cada `DailyRecord.drawdown` es `computeUnifiedDrawdown({ currentTotal: portfolioValue, hwm: picoObservado })`,
  calculado **después** del stop diario de tail risk.
- Test `src/test/drawdownPeak.test.ts`: en una corrida sintética, cada registro coincide al 1e-10
  con el contrato único contra el máximo causal, y el pico no decrece.
- Caso sintético de pico fantasma: `storedHwm 24.900`, observados `21.910 → 20.800 → 20.451`.
  `reconcileHighWaterMark` devuelve 21.910 (`phantom_corrected`); drawdown reconciliado −6,66 %
  frente a −17,87 % con el pico fantasma. El nivel de Kill Switch pasa de L2 a L0.

## 4. Prueba de protección — auditoría del método

Script: `scripts/validation/stress_protection.ts`. Test: `src/test/stressProtection.test.ts`.

- **Dataset largo**: 2309 filas, 2017-07-26 → 2026-10-01, `scripts/validation/data_long_cache.json`.
  Proxies reales de Yahoo, documentados en `data_long.ts` y en `meta.proxies`:
  BTC-EUR = BTC-USD / EURUSD=X · EMXC.DE = EMXC · PPFB.DE = GLD · URNU.DE = URA ·
  VVSM.DE = SOXX · 0P00000WLG.F = URTH · macro ^VIX, ^TNX, ^IRX, HYG, LQD, ^MOVE, DX-Y.NYB.
  BTC_VOL es proxy de vol realizada 60d. Único LOCF declarado: 4 valores de ^IRX.
  Es un **proxy**, no el ticker europeo real; los resultados no son cifras de la cartera real.
- **Escenarios definidos antes de ejecutar** (visibles en la cabecera que imprime el script):
  ventanas Q4-2018 (2018-09-01→12-31), COVID-2020 (2020-02-20→03-23), Bear-2022 (2022-01-01→10-12),
  2025-2026 (2025-01-01→2026-10-01); sintéticos con 252 lookback + 220 calma + 80 caída + 120 recuperación:
  `panic` (caída fuerte, VIX 16→80, crédito 2,2→8) y `grind` (caída suave −0,6 %/d BTC, VIX 16, crédito 2,2).
- **Mismo periodo y mismos costes**: todas las variantes reciben el mismo `BacktestInput`
  (mismas fechas, €10.000, `ASSET_COST_PARAMS` por activo, `transactionCostBps` 15). Solo cambia
  `coreMode` y/o `coreDefensive` y, en la variante sin KS, `portfolioDrawdownOverride: () => 0`.
  `coreMode` solo desactiva capas del motor en `olympusV3.ts`; no toca la función de costes.

### Resultados

| Escenario | LEGACY ret / MaxDD | sin KS por DD | CORE | CORE-DEF |
|---|---|---|---|---|
| Q4-2018 (82 d) | −7,6 % / −10,7 % | −7,6 % / −10,7 % | −2,3 % / −6,5 % | −2,5 % / −6,5 % |
| COVID-2020 (23 d) | −17,1 % / −19,2 % | −17,1 % / −19,2 % | −17,3 % / −19,6 % | −17,3 % / −19,6 % |
| Bear-2022 (196 d) | −11,6 % / −13,3 % | −13,7 % / −15,4 % | −9,8 % / −14,4 % | −6,8 % / −11,2 % |
| 2025-26 (437 d) | 30,9 % / −16,8 % | 32,2 % / −17,0 % | 42,2 % / −15,8 % | 35,4 % / −14,2 % |
| Sintético pánico (80 d) | −15,5 % / −15,8 % (expo mín 4 %) | −15,5 % / −15,8 % | −25,1 % / −26,1 % | −24,3 % / −24,9 % |
| Sintético goteo (80 d) | −16,6 % / −17,0 % (expo med 57 %) | −18,0 % / −18,3 % (62 %) | −18,4 % / −19,2 % | −18,3 % / −19,0 % |

### Por qué LEGACY cae más que CORE en Q4-2018

No es un fallo de ejecución: **las capas defensivas no se activaron**. En esa ventana
VIX máx 36,1, crédito máx 2,1, régimen EXPANSION 81 de 82 días y MaxDD −10,9 %, por debajo
del primer umbral del Kill Switch (12 %). LEGACY y la variante sin KS dan resultado idéntico.
La diferencia con CORE es de **composición**: LEGACY mantenía BTC 9 % y oro 16 % (último día),
CORE oro 56 % y BTC 1 %; el BTC aportó −3,7 pp a LEGACY frente a −0,8 pp a CORE, y el oro
+1,7 pp frente a +3,8 pp. Con exposición media 68 % (LEGACY) frente a 98 % (CORE), LEGACY
perdió más porque su mezcla tenía más activo en caída. Comportamiento esperado del diseño
actual; no es un fallo, pero muestra que la “protección” no ayudó en ese episodio.

### Por qué el Kill Switch no actúa en COVID-2020

En COVID el crédito máximo fue 2,4 (el gate sistémico exige VIX > 40 **y** crédito > 5, no actuó
por esa vía). El Kill Switch por drawdown sí llegó a nivel L2 (MaxDD −18,6 %, overlay 0,50),
pero la exposición ya estaba en 40 % o menos por vol target + penalización de régimen + suelo
lento. El stop diario solo recorta si `invertido > overlay permitido`; como 40 % < 50 %, no hubo
venta que hacer. Por eso LEGACY y “sin KS por DD” son idénticos. Es comportamiento esperado;
el Kill Switch no es la capa que fija la exposición en ese escenario.

## 5. Suite completa

`npx vitest run`: 883 tests, 870 pasan, 12 fallan, 1 omitido.
Los 12 fallos están en 4 ficheros untracked ajenos (`fase1.*`, `fase2.realState.test.ts`),
ninguno importa `stats.ts` ni `backtestEngine.ts`. Detalle en `FALLOS_SUITE_DIC2026.md`.

## 6. Limitaciones (explícitas)

- El baseline **no prueba** que el motor rinda mejor que K. No hay comparación con K en este trabajo.
- La prueba de protección **no prueba** que el motor proteja en caídas reales: usa proxies y
  ventanas pequeñas; en Q4-2018 y COVID el resultado defensivo es nulo o negativo, y en los
  sintéticos el efecto depende del escenario. En Bear-2022 y el goteo sintético el KS por DD
  reduce el MaxDD, pero en la muestra canónica no hubo caída superior a −15,4 %.
- Los tests de protección son de comportamiento del motor en escenarios construidos por nosotros;
  no son evidencia fuera de muestra.
- `INFORME_VALIDACION_OCT2026.md` e `INFORME_CORE_DEF.md` están caducados y no deben citarse.
- Quedan 12 tests de auditoría ajenos en rojo; no se han corregido.
