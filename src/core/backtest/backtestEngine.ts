// ===============================================
// ARCHIVO: src/core/backtest/backtestEngine.ts
// VERSIÓN ESPEJO DEL MOTOR REAL (V5.1)
// ===============================================
// Ahora el backtest utiliza:
//   - Factores de retorno reales (momentum, value, quality, low‑vol)
//   - Kelly + HRP + MinVar blend (como en olympusV3)
//   - Black‑Litterman con prior de volatilidad inversa (sin views históricas)
//   - Pesos tácticos por régimen
//   - Tail risk overlay que REALMENTE reduce exposición (no se cancela)
//   - Vol target que escala la exposición total
//   - Efectivo implícito (la suma de pesos puede ser < 1)
// ===============================================

import { ASSETS, RISK_FREE_RATE_ANNUAL, TRADING_DAYS_PER_YEAR } from "../../lib/constants";
import { computeTailRiskOverlay } from "../risk/tailRisk";
import { dailyReturns, tradingDayReturns, mean, variance } from "../../lib/stats";
import { getProxyUS, getEarningsYield, getBenchmarkWeight } from "../../lib/assetRegistry";
import { covarianceMatrix } from "../../lib/marketData";
// FIX-R2-A3: DCC-GARCH integration for backtest-live alignment
import { getDynamicCovMatrix } from "../risk/dccGarch";
import { detectCrisis } from "../macro/crisis";
import { ASSET_COST_PARAMS } from "../validation/transactionCosts";
import { computeGlobalStress } from "../macro/globalStress";
import { CEWSDataPoint } from "../macro/crisisEarlyWarning";
import { runOlympusEngine } from "../engine/olympusV3";
import type { AssetInput, CoreTrendGateState } from "../engine/olympusV3";
import type { InstitutionalBreadthConfig, InstitutionalBreadthResult, InstitutionalBreadthState } from "../risk/institutionalBreadth";
import { sortino, beta as computeBeta, alpha as computeAlpha, hhi } from "../../lib/riskMetrics";

// FIX-AUDIT-R8 3.5: PROXY_MAP now derived from assetRegistry (single source of truth).
// BAYN.DE removed — not in current portfolio.
export const PROXY_MAP: Record<string, string> = Object.fromEntries(
  ["BTC-EUR", "EMXC.DE", "PPFB.DE", "URNU.DE", "VVSM.DE", "0P00000WLG.F"].map(t => [t, getProxyUS(t)])
);

function getBacktestTicker(realTicker: string, closesHistory: Record<string, number[]>): string {
  const proxy = PROXY_MAP[realTicker];
  if (!proxy) return realTicker;
  const proxyLen = (closesHistory[proxy] ?? []).length;
  const realLen  = (closesHistory[realTicker] ?? []).length;
  return proxyLen > realLen ? proxy : realTicker;
}

export interface BacktestInput {
  closesHistory: Record<string, number[]>;
  // FIX-AUDIT-R8 3.2: optional timestamps for weekend filtering in backtest.
  // When provided, tradingDayReturns filters Sat/Sun forward-filled transitions.
  timestampsHistory?: Record<string, number[]>;
  covMatrix?: number[][];
  // FIX-R2-A3 (auditoría institucional ronda 2):
  //   Si true, el backtest usa DCC-GARCH (covarianza dinámica) en lugar de
  //   Ledoit-Wolf estático. Esto alinea el backtest con el motor en producción
  //   (InstitutionalDashboard.tsx usa getDynamicCovMatrix).
  //   Si false/undefined (default), usa Ledoit-Wolf para backward compatibility.
  //   ⚠️  DCC-GARCH con calibración MLE por ventana es ~5-10× más lento.
  useDynamicCovariance?: boolean;
  // OLYMPUS CORE v1.0: macroHistory es OPCIONAL. La evidencia de las Phases 9-12
  // demostró que ninguna serie macro (VIX, crédito, DXY, MOVE, M2...) produce
  // efecto medible en el motor: todo desemboca en capas INERTES o coste-sin-protección.
  // Si se omite, cada serie usa un fallback neutro "CLEAR" explícito (registrado en
  // macroFallbacksUsed del output — política dataPolicy: nunca silencioso).
  macroHistory?: {
    vix?: number[];
    yieldSpread?: number[];
    creditSpread?: number[];
    m2Growth?: number[]; // Añadido para Alpha-Boost
    // Campos opcionales para masterRegime completo (si faltan, backtest
    // usa el modelo simplificado solo-VIX — compatible hacia atrás)
    move?: number[];       // CBOE MOVE index (volatilidad bonos)
    dxyTrend?: number[];   // Tendencia del DXY
    btcVol?: number[];     // Volatilidad realizada BTC (anualizada)
    wtiOil?: number[];     // WTI Crude Oil $/barril
    // ERP: Equity Risk Premium (decimal, ej: 0.03 = 3%)
    // Si no se provee, el ERP trigger se deshabilita
    erpValue?: number[];
    avgCorrelation?: number[];  // Correlación media entre activos (para panic trigger)
  };
  lookbackDays?: number;
  rebalanceDays?: number;
  initialCapital?: number;
  transactionCostBps?: number;
  // FIX-AUDIT-CASH-YIELD: la caja se remuneraba al 0% (`currentCash * 0`), y el
  // motor mantiene 22,8% de caja de media (p95 83%). En una cartera que
  // des-riesga por vol/drawdown, ignorar el T-bill infravalora el retorno,
  // no lo infla. Default = tipo libre de riesgo de la firma (4%).
  cashYieldBps?: number;
  // FIX-AUDIT-ANNUALIZATION: observaciones por año de la serie. 252 por defecto
  // (sesiones bursátiles); 363 para datasets con fines de semana rellenados.
  periodsPerYear?: number;
  // FIX-AUDIT-DAILY-KS: el Kill Switch / tail risk se evaluaba SOLO en el día de
  // rebalanceo (cada 21 sesiones). Un stop-loss consultado una vez al mes no es
  // un stop-loss: en COVID el L2 duró 13 sesiones y el motor lo vio en 1 sola
  // decisión. Con true (default) el overlay se evalúa a diario y des-riesga de
  // inmediato si exige menos exposición que la vigente.
  dailyTailRiskStop?: boolean;
  // FIX-AUDIT-T4: blendWeights opcionales para simular autocorrección del motor.
  // El dashboard los inyecta cuando WFO detecta overfitting.
  blendWeights?: {
    BL?: number; HRP?: number; MIN_VAR?: number; KELLY?: number;
    kelly?: number; hrp?: number; markowitz?: number;
  };
  // FIX-AUDIT-INST-03: engineOverrides permite al sensitivity analysis
  // variar parametros del motor (kellyCap, volTarget, etc.) sin modificar engineConfig.ts.
  // NOTA: engineOverrides está declarado pero NUNCA se consume (auditoría Phase 11:
  // dead parameter). Se conserva por compatibilidad de firma.
  engineOverrides?: Record<string, number>;
  // OLYMPUS CORE v1.0 (Phase 12): pass-through del perfil Core y del overlay
  // Trend Gate opcional hacia runOlympusEngine. Default undefined = v5.3 intacto.
  coreMode?: boolean;
  // CORE-DEF (PREREGISTRO_CORE_DEF.md): reactiva vol target / Kill Switch dentro del CORE. Opt-in.
  coreDefensive?: { volTarget?: boolean; killSwitch?: boolean };
  coreTrendGate?: boolean;
  coreTrendGateState?: CoreTrendGateState;
  // FIX-ACOPLAMIENTO-SATELITE (Ago-2026): override del drawdown que alimenta
  // el kill switch del motor (tail risk). Por defecto el backtest usa el DD del
  // sleeve motor (portfolioValue vs peak), pero PRODUCCIÓN usa el DD del
  // portfolio TOTAL (incluye el BTC satélite). Cuando se provee, la función
  // recibe (portfolioValue, peakValue, dayIndex) y devuelve el DD a usar.
  // Si se omite, el comportamiento es EXACTAMENTE el actual (cero cambios).
  portfolioDrawdownOverride?: (portfolioValue: number, peakValue: number, dayIndex: number) => number;
  // Diagnóstico opcional del bear-veto. Por defecto no duplica las llamadas al motor.
  absoluteTrendGateOverride?: {
    enabled?: boolean;
    disableMajority?: boolean;
    majorityThreshold?: number;
    majorityCap?: number;
  };
  collectAbsoluteTrendGateDiagnostics?: boolean;
  // Candidate institutional breadth for counterfactual validation only.
  institutionalBreadthCandidate?: {
    enabled?: boolean;
    config?: Partial<InstitutionalBreadthConfig>;
  };
  /** Hysteresis state warmed only from observations available before this run. */
  institutionalBreadthInitialState?: InstitutionalBreadthState;
}

export interface AbsoluteTrendGateDiagnostics {
  evaluatedRebalances: number;
  activeRebalances: number;
  majorityBearishRebalances: number;
  mostBearishRebalances: number;
  breadthBoundaryUpCrossings: number;
  breadthBoundaryDownCrossings: number;
  immediateCostWithGate: number;
  immediateCostWithoutGate: number;
  immediateIncrementalCost: number;
}

export interface InstitutionalBreadthDiagnostics {
  evaluatedRebalances: number;
  activeRebalances: number;
  appliedRebalances: number;
  averageMultiplier: number;
  minimumMultiplier: number;
  riskBreadthP50: number;
  riskBreadthP75: number;
  riskBreadthP90: number;
  riskBreadthP95: number;
  riskBreadthMaximum: number;
  riskBreadthObservations: number[];
}

export type BacktestRegime = "EXPANSION" | "CONTRACTION" | "CRISIS";

export interface DailyRecord {
  day: number;
  portfolioValue: number;
  drawdown: number;
  allocations: Record<string, number>;
  regime: BacktestRegime;
  rolling252Sharpe: number | null;
  cash: number; // fracción no invertida (1 - suma de pesos)
  /** Retorno puro del día usado por el motor (sin el coste inicial del día 0). */
  dailyReturn?: number;
}

export interface BacktestMetrics {
  cagr: number;
  sharpe: number;
  sortino: number;
  maxDrawdown: number;
  calmar: number;
  totalReturn: number;
  winRate: number;
  // FIX-METRICS-INST (Ago-2026): Profit Factor + rachas (métricas de filtrado
  //   que exige la metodología de robustez, no objetivos de optimización).
  profitFactor: number;   // Σ ganancia mensual / Σ |pérdida mensual|. 999 si no hay meses en pérdida.
  maxWinStreak: number;   // máxima racha de meses positivos consecutivos
  maxLossStreak: number;  // máxima racha de meses negativos consecutivos
  periods: number;        // número de periodos mensuales (~21 días) utilizados
  volatility: number;
  finalValue: number;
  betaVsBenchmark: number;
  alphaVsBenchmark: number;
  hhi: number;
}

export interface RegimeMetrics {
  cagr: number;
  sharpe: number;
  maxDrawdown: number;
  annualizedReturn: number;
  volatility: number;
  totalDays: number;
}

export interface RegimeConditionalMetrics {
  EXPANSION:   RegimeMetrics;
  CONTRACTION: RegimeMetrics;
  CRISIS:      RegimeMetrics;
}

export interface BacktestOutput {
  dailyRecords: DailyRecord[];
  metrics: BacktestMetrics;
  benchmarkMetrics: BacktestMetrics;
  institutionalBenchmarkMetrics: BacktestMetrics;
  regimeConditional: RegimeConditionalMetrics;
  regimeDays: Record<BacktestRegime, number>;
  daysWithProxies: number;
  daysWithRealData: number;
  transactionCostBps: number;
  totalTransactionCosts: number;
  rebalanceCount: number;
  dailyRiskStops: number;
  absoluteTrendGateDiagnostics: AbsoluteTrendGateDiagnostics;
  institutionalBreadthDiagnostics: InstitutionalBreadthDiagnostics;
  institutionalBreadthFinalState: InstitutionalBreadthState | null;
  // OLYMPUS CORE v1.0: trazabilidad del perfil y del overlay Trend Gate
  coreMode: boolean;
  coreTrendGateEnabled: boolean;
  coreTrendGateFinalState: CoreTrendGateState | null;
  // Fallbacks macro neutros aplicados (dataPolicy: explícito, nunca silencioso)
  macroFallbacksUsed: string[];
}

// ── Institutional Benchmark weights (assetRegistry: BTC 10%, WLG 35%, PPFB 20%) ─
const INSTITUTIONAL_BENCHMARK_WEIGHTS: Record<string, number> = Object.fromEntries(
  ASSETS.map(t => [t, getBenchmarkWeight(t)])
);

// ── Utilidades estadísticas ─────────────────────────────────────────────
function ensureLength(arr: number[], targetLen: number): number[] {
  if (arr.length >= targetLen) return arr.slice(0, targetLen);
  const padded = [...arr];
  while (padded.length < targetLen) padded.push(padded[padded.length - 1] ?? 0);
  return padded;
}

function periodReturn(closes: number[], t: number, days: number): number {
  if (t < days || !closes[t - days] || closes[t - days] <= 0) return 0;
  const r = closes[t] / closes[t - days] - 1;
  return isFinite(r) ? r : 0;
}

// Nota: dailyReturns, mean, variance importados desde @/lib/stats.ts

function equalWeightAllocations(): Record<string, number> {
  const w = 1 / ASSETS.length;
  return Object.fromEntries(ASSETS.map(t => [t, w]));
}

function emptyBacktest(initialCapital: number): BacktestOutput {
  const emptyRM: RegimeMetrics = { cagr: 0, sharpe: 0, maxDrawdown: 0, annualizedReturn: 0, volatility: 0, totalDays: 0 };
  return {
    dailyRecords: [], daysWithProxies: 0, daysWithRealData: 0,
    metrics: emptyMetrics(initialCapital),
    benchmarkMetrics: emptyMetrics(initialCapital),
    institutionalBenchmarkMetrics: emptyMetrics(initialCapital),
    regimeConditional: { EXPANSION: emptyRM, CONTRACTION: emptyRM, CRISIS: emptyRM },
    regimeDays: { EXPANSION: 0, CONTRACTION: 0, CRISIS: 0 },
    transactionCostBps: 15,
    dailyRiskStops: 0,
    totalTransactionCosts: 0,
    rebalanceCount: 0,
    absoluteTrendGateDiagnostics: {
      evaluatedRebalances: 0,
      activeRebalances: 0,
      majorityBearishRebalances: 0,
      mostBearishRebalances: 0,
      breadthBoundaryUpCrossings: 0,
      breadthBoundaryDownCrossings: 0,
      immediateCostWithGate: 0,
      immediateCostWithoutGate: 0,
      immediateIncrementalCost: 0,
    },
    institutionalBreadthDiagnostics: {
      evaluatedRebalances: 0,
      activeRebalances: 0,
      appliedRebalances: 0,
      averageMultiplier: 1,
      minimumMultiplier: 1,
      riskBreadthP50: 0,
      riskBreadthP75: 0,
      riskBreadthP90: 0,
      riskBreadthP95: 0,
      riskBreadthMaximum: 0,
      riskBreadthObservations: [],
    },
    institutionalBreadthFinalState: null,
    coreMode: false,
    coreTrendGateEnabled: false,
    coreTrendGateFinalState: null,
    macroFallbacksUsed: [],
  };
}

function emptyMetrics(initialCapital: number): BacktestMetrics {
  return { cagr: 0, sharpe: 0, sortino: 0, maxDrawdown: 0, calmar: 0, totalReturn: 0, winRate: 0, profitFactor: 0, maxWinStreak: 0, maxLossStreak: 0, periods: 0, volatility: 0, finalValue: initialCapital, betaVsBenchmark: 1, alphaVsBenchmark: 0, hhi: 0 };
}

// ── Cálculo de covarianza y correlación en una ventana ─────────────────
// Usa Ledoit-Wolf shrinkage (2004) para la matriz de covarianza,
// con target de correlación constante y oracle shrinkage intensity.
// Esto reduce el error de estimación (MSE) vs la muestra cruda,
// especialmente importante cuando T ≈ 63 (ventana de rebalanceo).
function computeWindowCovAndCorr(
  closesHistory: Record<string, number[]>,
  backtestTickers: Record<string, string>,
  t: number,
  window: number,
  timestampsHistory?: Record<string, number[]>,
  useDynamicCovariance?: boolean
): { covMatrix: number[][]; corrMatrix: number[][] } {
  const n = ASSETS.length;
  // FIX-AUDIT-R8 3.2: use tradingDayReturns when timestamps are available.
  // Filters weekend forward-filled transitions that dilute volatility ~15-17%.
  const returns = ASSETS.map(ticker => {
    const bticker = backtestTickers[ticker];
    const closes = closesHistory[bticker] ?? [];
    const slice = closes.slice(Math.max(0, t - window), t);
    const timestamps = timestampsHistory?.[bticker];
    if (timestamps && timestamps.length >= closes.length && ticker !== 'BTC-EUR') {
      const tsSlice = timestamps.slice(Math.max(0, t - window), t);
      return tradingDayReturns(slice, tsSlice);
    }
    return dailyReturns(slice);
  });

  // ── FIX: si algún activo tiene 0 retornos válidos, rellenar con un array
  // de ceros (retorno 0%) para evitar minLen=0 en LedoitWolf.
  // Esto ocurre cuando un activo (ej: BAYN.DE) tiene menos historia que
  // el inicio de la ventana de backtest.
  const hasEmpty = returns.some(r => r.filter(isFinite).length < 2);
  if (hasEmpty) {
    const maxLen = Math.max(...returns.map(r => r.length));
    for (let i = 0; i < returns.length; i++) {
      if (returns[i].filter(isFinite).length < 2) {
        const origLen = returns[i].length;
        // Rellenar con ceros (retorno diario 0%) para que LedoitWolf tenga datos
        returns[i] = new Array(Math.max(2, maxLen)).fill(0);
        console.debug('[Backtest] padded ' + (ASSETS[i] ?? 'asset-' + i) + ' returns (was ' + origLen + ') with zeros to prevent minLen=0');
      }
    }
  }

  // Matriz de covarianza
  // FIX-R2-A3 (auditoría institucional ronda 2):
  //   Si useDynamicCovariance=true, usa DCC-GARCH (mismo que el motor live en el dashboard)
  //   en lugar de Ledoit-Wolf estático. Esto alinea el backtest con producción.
  //   Si false/undefined, usa Ledoit-Wolf canónico (comportamiento actual, backward compatible).
  let covMatrix: number[][];
  if (useDynamicCovariance) {
    // Construir closesHistory para la ventana actual (t-window hasta t)
    const windowCloses: Record<string, number[]> = {};
    for (const ticker of ASSETS) {
      const bticker = backtestTickers[ticker];
      const closes = closesHistory[bticker] ?? [];
      windowCloses[ticker] = closes.slice(Math.max(0, t - window), t);
    }
    // Usar DCC-GARCH (misma función que el dashboard live)
    // getDynamicCovMatrix necesita al menos 60 días para calibrar;
    // si la ventana es menor, fallback a Ledoit-Wolf automáticamente.
    const staticCov = covarianceMatrix(returns);
    const { covMatrix: dccCov } = getDynamicCovMatrix(
      [...ASSETS], windowCloses, staticCov
    );
    covMatrix = dccCov;
  } else {
    covMatrix = covarianceMatrix(returns);
  }

  // Matriz de correlación derivada de la covarianza shrunk
  const corrMatrix: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const std_i = Math.sqrt(Math.max(1e-16, covMatrix[i][i]));
      const std_j = Math.sqrt(Math.max(1e-16, covMatrix[j][j]));
      const denom = std_i * std_j;
      const corr = denom > 0 ? covMatrix[i][j] / denom : (i === j ? 1 : 0);
      corrMatrix[i][j] = isFinite(corr) ? corr : (i === j ? 1 : 0);
    }
  }

  return { covMatrix, corrMatrix };
}

// ── Blend weights (Dinámicos según Régimen) ────────────────────────────────────
const BLEND_WEIGHTS = {
  WITH_COV: {
    CONSERVATIVE: { BL: 0.20, HRP: 0.65, MIN_VAR: 0.15 },
    AGGRESSIVE:   { BL: 0.40, HRP: 0.40, MIN_VAR: 0.20 },
  },
  WITHOUT_COV: {
    CONSERVATIVE: { KELLY: 0.25, HRP: 0.75 },
    AGGRESSIVE:   { KELLY: 0.40, HRP: 0.60 },
  }
} as const;
function estimatePortfolioVolatility(
  allocations: Record<string, number>,
  covMatrix: number[][]
): number {
  const n = ASSETS.length;
  const weights = ASSETS.map(t => allocations[t] ?? 0);
  let varPort = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      varPort += weights[i] * weights[j] * covMatrix[i][j];
    }
  }
  return Math.sqrt(Math.max(0, varPort));
}

// ── Construir CEWS data point para el backtest ─────────────────────
// FIX-CEWS-TIMESTAMP (22-Jun-2026): antes usaba new Date() del presente
// para TODOS los puntos históricos, rompiendo computeWeeksInWarning
// (todos los timestamps iguales → 0 semanas consecutivas siempre).
// AHORA: usa dayIndex (relativo, empieza en 0) como offset de días hacia
// atrás desde hoy. El punto más antiguo (dayIndex=0) recibe un timestamp
// de hace ~totalDays, el más reciente recibe un timestamp de hoy.
// Se necesita backtestDuration (total de días del backtest) para anclar
// correctamente la escala temporal.
function buildCEWSPoint(
  vix: number,
  yieldSpread: number,
  creditSpread: number,
  m2Growth: number,
  dayIndex: number,        // índice relativo (0 = primer día del backtest)
  backtestDuration: number  // total de días en el backtest (backtestEnd - backtestStart)
): CEWSDataPoint {
  const now = Date.now();
  // Mapear dayIndex a un timestamp real: dayIndex=0 → hace backtestDuration días
  // dayIndex=backtestDuration → ahora. Sin timestamps futuros.
  const daysAgo = backtestDuration - dayIndex;
  const pointDate = new Date(now - daysAgo * 24 * 3600 * 1000);
  return {
    timestamp: pointDate.toISOString(),
    vix,
    yieldSpread,
    creditSpread,
    m2Growth,
  };
}

// ── Factor scores para un activo en un momento dado ────────────────────
function computeAssetFactors(
  ticker: string,
  closesHistory: Record<string, number[]>,
  backtestTickers: Record<string, string>,
  t: number,
  lookbackDays: number,
  timestampsHistory?: Record<string, number[]>
) {
  const bticker = backtestTickers[ticker];
  const closes = closesHistory[bticker] ?? [];
  // FIX-BTC-12M: BTC cotiza 365 días/año, no 252. 252 elementos ≈ 8.3 meses.
  // Usar lookback en días calendario para BTC (365/91/30) y trading (252/63/21) para el resto.
  const isBtc = ticker === 'BTC-EUR';
  const r12m = periodReturn(closes, t, isBtc ? 365 : 252);
  const r3m  = periodReturn(closes, t, isBtc ? 91 : 63);
  const r1m  = periodReturn(closes, t, isBtc ? 30 : 21);
  const window = closes.slice(Math.max(0, t - lookbackDays), t);
  // FIX-AUDIT-R8 3.2: filter weekends when timestamps available
  const timestamps = timestampsHistory?.[bticker];
  const dailyRet = (timestamps && timestamps.length >= closes.length && ticker !== 'BTC-EUR')
    ? tradingDayReturns(window, timestamps.slice(Math.max(0, t - lookbackDays), t))
    : dailyReturns(window);
  // FIX-AUDIT-T2: alinear cálculo de vol con dashboard (70% EWMA + 30% histórica).
  // ANTES: solo std dev histórica → subestimaba clustering de volatilidad.
  const annualFactor = ticker === 'BTC-EUR' ? 365 : 252;
  const historicVol = dailyRet.length > 20 ? Math.sqrt(Math.max(0, variance(dailyRet) * annualFactor)) : 0.25;
  let ewmaVariance = 0;
  for (const r of dailyRet) ewmaVariance = 0.94 * ewmaVariance + 0.06 * r * r;
  const ewmaVol = Math.sqrt(Math.max(0, ewmaVariance * annualFactor));
  const vol = dailyRet.length > 20 ? ewmaVol * 0.70 + historicVol * 0.30 : 0.25;
  // FIX-EY-01: earningsYield ya NO es 0 para todos los activos.
  // Usamos constantes por clase de activo para que Value factor y ERP trigger funcionen en backtest.
  // Sin esto, el backtest era ciego al factor Value y al ERP equity cap.
  // FIX-AUDIT-R8 3.5: earningsYield now from assetRegistry (single source of truth).
  const earningsYield = getEarningsYield(ticker);
  return { returns12m: r12m, returns3m: r3m, returns1m: r1m, volatility: vol, earningsYield, ticker, name: ticker };
}

import { computeUnifiedDrawdown } from "../risk/drawdown";

// ── Asignación táctica real (usando runOlympusEngine) ──────────────────
// BUG-D FIX: Ahora delega al motor real en vez de duplicar la lógica.
// El backtest siempre refleja fielmente el comportamiento del motor.
// Para macro data faltante (move/dxyTrend/btcVol), usa proxies razonables
// para que el masterRegime siempre opere en modo completo.
function computeAllocationsWithRegime(
  closesHistory: Record<string, number[]>,
  backtestTickers: Record<string, string>,
  t: number,
  backtestStart: number,
  backtestDuration: number,
  lookbackDays: number,
  macro: {
    vix: number;
    yieldSpread: number;
    creditSpread: number;
    m2Growth?: number;
    move?: number;
    dxyTrend?: number;
    btcVol?: number;
    wtiOil?: number;
    erpValue?: number;
    avgCorrelation?: number;
  },
  portfolioDrawdown: number,
  currentAllocations: Record<string, number>,
  // Estado tracking para masterRegime
  cewsHistory?: CEWSDataPoint[],
  regimeHistory?: { timestamp: string; regime: string }[],
  timestampsHistory?: Record<string, number[]>,
  useDynamicCovariance?: boolean,
  blendWeights?: BacktestInput['blendWeights'],
  absoluteTrendGateOverride?: BacktestInput['absoluteTrendGateOverride'],
  institutionalBreadthCandidate?: {
    enabled?: boolean;
    applyToAllocations?: boolean;
    state?: InstitutionalBreadthState;
    config?: Partial<InstitutionalBreadthConfig>;
  },
  coreMode?: boolean,
  coreTrendGate?: boolean,
  coreTrendGateState?: CoreTrendGateState,
  coreDefensive?: { volTarget?: boolean; killSwitch?: boolean },
): {
  allocations: Record<string, number>;
  regime: BacktestRegime;
  cash: number;
  regimePenalty: number;
  stressScore: number;
  cewsPoint?: CEWSDataPoint;
  absoluteTrendGateActive: boolean;
  absoluteTrendGateMultiplier: number;
  absoluteTrendGateNegativeCount: number;
  absoluteTrendGateReason: string;
  institutionalBreadthShadow: InstitutionalBreadthResult | null;
} {
  // ── 1. Construir AssetInput[] desde datos históricos ──
  const n = ASSETS.length;
  const assets: AssetInput[] = ASSETS.map(ticker => {
    const fact = computeAssetFactors(ticker, closesHistory, backtestTickers, t, lookbackDays, timestampsHistory);
    return {
      name: ticker,
      ticker,
      returns12m: fact.returns12m,
      returns3m: fact.returns3m,
      returns1m: fact.returns1m,
      earningsYield: fact.earningsYield,
      volatility: fact.volatility,
    };
  });

  // ── 2. Covarianza y correlación ──
  const { covMatrix, corrMatrix } = computeWindowCovAndCorr(closesHistory, backtestTickers, t, 63, timestampsHistory, useDynamicCovariance);

  // ── 3. Portfolio vol estimada (para engine) ──
  const equalW = assets.map(() => 1 / n);
  const portfolioVol = estimatePortfolioVolatility(
    Object.fromEntries(ASSETS.map((t, i) => [t, equalW[i]])),
    covMatrix
  );

  // ── 4. CEWS point para tracking ──
  const dayIndex = t - backtestStart;
  const cewsPoint = buildCEWSPoint(
    macro.vix, macro.yieldSpread, macro.creditSpread, macro.m2Growth ?? 2,
    dayIndex, backtestDuration
  );
  const updatedCews = cewsHistory
    ? [...cewsHistory, cewsPoint].slice(-168)
    : [cewsPoint];

  // ── 5. Ejecutar motor real — runOlympusEngine ──
  // Esto reemplaza TODO el código duplicado: factor scores, Kelly, HRP, BL,
  // MinVar, blend, weights tácticos con blendToTacticalRatio dinámico,
  // cluster cap, vol target, tail risk, Alpha-Boost, ERP trigger,
  // correlation panic, BTC cap dinámico, etc.
  const engineOutput = runOlympusEngine({
    assets,
    correlationMatrix: corrMatrix,
    macro: {
      vix: macro.vix,
      yieldSpread: macro.yieldSpread,
      creditSpread: macro.creditSpread,
      move: macro.move ?? (macro.vix * 4.5 + 20),
      dxyTrend: macro.dxyTrend ?? 0,
      btcVol: macro.btcVol ?? 0.5,
      m2Growth: macro.m2Growth ?? 2,
      wtiOil: macro.wtiOil,
    },
    covMatrix: covMatrix.length > 0 ? covMatrix : undefined,
    portfolioDrawdown,
    portfolioRealizedVol: portfolioVol,
    erpValue: macro.erpValue,
    // FIX-HYSTERESIS: las llamadas del backtest ocurren en ms → saltar hysteresis
    bypassHysteresis: true,
    cewsHistory: updatedCews,
    regimeHistory,
    avgCorrelation: macro.avgCorrelation,
    blendWeights,
    absoluteTrendGateOverride,
    institutionalBreadthShadow: institutionalBreadthCandidate,
    coreMode,
    coreDefensive,
    coreTrendGate,
    coreTrendGateState,
    // Perf: en backtest la sombra CORE se descartaría → no computarla.
    coreShadowMode: true,
  });

  // ── 6. Extraer allocations del engine output ──
  const allocations: Record<string, number> = {};
  engineOutput.allocations.forEach(a => {
    allocations[a.name] = a.finalAllocation;
  });

  return {
    allocations,
    regime: engineOutput.regime as BacktestRegime,
    cash: Math.max(0, 1 - engineOutput.totalInvested),
    regimePenalty: engineOutput.masterRegime.regimePenalty,
    stressScore: engineOutput.masterRegime.stressDetail.score,
    cewsPoint,
    absoluteTrendGateActive: engineOutput.meta.absoluteTrendGateActive,
    absoluteTrendGateMultiplier: engineOutput.meta.absoluteTrendGateMultiplier,
    absoluteTrendGateNegativeCount: engineOutput.meta.absoluteTrendGateNegativeCount,
    absoluteTrendGateReason: engineOutput.meta.absoluteTrendGateReason,
    institutionalBreadthShadow: engineOutput.meta.institutionalBreadthShadow,
  };
}

// ── Bucle principal del backtest ───────────────────────────────────────
export function runBacktest(input: BacktestInput): BacktestOutput {
  const {
    closesHistory,
    macroHistory = {},
    lookbackDays = 252,
    rebalanceDays = 21,
    initialCapital = 10_000,
    transactionCostBps = 15,
    cashYieldBps = RISK_FREE_RATE_ANNUAL * 10_000,
    periodsPerYear = TRADING_DAYS_PER_YEAR,
    dailyTailRiskStop = true,
  } = input;
  // FIX-AUDIT-INST-02: Costes realistas por activo (spread + fixed cost).
  // ANTES: 15bps flat para todos los activos, ignorando diferencias de liquidez.
  // AHORA: usa ASSET_COST_PARAMS de transactionCosts.ts con half-spread por activo.
  // BTC-EUR paga ~30bps efectivos, PPFB paga ~6bps. Benchmark sigue usando flat 15bps.
  const txCostRate = transactionCostBps / 10_000;
  const getAssetSpreadCost = (ticker: string): number => {
    const params = ASSET_COST_PARAMS[ticker];
    return params ? (params.halfSpreadBps * 2) / 10_000 : txCostRate;
  };
  let totalTransactionCosts = 0;
  let rebalanceCount = 0;
  let dailyRiskStops = 0;

  const backtestTickers = Object.fromEntries(
    ASSETS.map(t => [t, getBacktestTicker(t, closesHistory)])
  );

  const lengths = ASSETS.map(t => (closesHistory[backtestTickers[t]] ?? []).length);
  const maxLen = Math.max(...lengths);
  if (maxLen < lookbackDays + rebalanceDays * 2) {
    if (maxLen < 90) return emptyBacktest(initialCapital);
    return runBacktest({ ...input, lookbackDays: Math.floor(maxLen * 0.6) });
  }

  const minProxyLen = Math.min(...lengths);
  const backtestStart = lookbackDays;
  const backtestEnd = maxLen - 1;

  const dailyRecords: DailyRecord[] = [];
  let portfolioValue = initialCapital;
  let peakValue = initialCapital;
  let currentAllocations = equalWeightAllocations();
  let currentRegime: BacktestRegime = "EXPANSION";
  let currentCash = 0;
  // FIX-BT-1 (look-ahead bias): las nuevas allocations entran en vigor
  // el día SIGUIENTE del rebalanceo, no el mismo día.
  // ANTES: currentAllocations se actualizaba en día t y se aplicaba a
  //   retorno t (closes[t] vs closes[t-1]) → captura el cierre de hoy
  //   antes de la decisión → inflación sistemática del Sharpe.
  // AHORA: pendingNewAllocations se calcula en día t pero se aplica
  //   al retorno del día t+1 (closes[t+1] vs closes[t]).
  let pendingNewAllocations: Record<string, number> | null = null;
  let pendingNewCash = 0;
  // OLYMPUS CORE v1.0: estado persistente del overlay Trend Gate entre rebalanceos
  // (serializable, determinista — ver OLYMPUS_CORE_v1.0_SPEC.md §6-7).
  const coreTrendGateState: CoreTrendGateState = input.coreTrendGateState
    ? { ...input.coreTrendGateState }
    : { lastGateCallIndex: -1, reentryCount: 0, engaged: false };
  let pendingNewRegime: BacktestRegime | null = null;

  // TREND FILTER: previene reduccion acumulativa (100%→50%→25%→12.5%)
  const trendReduced = new Set<string>(); // assets ya reducidos en este ciclo de rebalanceo

  // FIX-AUDIT-B3: benchmark también deferre la aplicación de nuevos pesos
  // al día siguiente, igual que la estrategia (FIX-BT-1).
  // ANTES: el benchmark reseteaba a EW y usaba esos pesos para el retorno del MISMO día
  //   → look-ahead bias (capturaba el retorno del día con pesos del cierre).
  // AHORA: pendingBenchmarkWeights guarda los nuevos pesos para el día siguiente.
  let pendingBenchmarkWeights: Record<string, number> | null = null;

  // FIX-BENCH-EQ-REBAL: Equal Weight with periodic rebalancing (same frequency as engine).
  // Weights drift with prices between rebalancing events.
  // At each rebalanceDay, reset to 1/N and apply turnover costs (same txCostRate as engine).
  // This is a true equal-weight benchmark, not a buy-and-hold (which gets dominated by BTC).
  const eqWeight = 1 / ASSETS.length;
  let benchmarkWeights: Record<string, number> = equalWeightAllocations();
  let benchmarkValue = initialCapital;

  // ── Institutional Benchmark (assetRegistry weights: BTC 10%, WLG 35%, PPFB 20%, etc.) ─
  let instBenchmarkWeights: Record<string, number> = { ...INSTITUTIONAL_BENCHMARK_WEIGHTS };
  let instBenchmarkValue = initialCapital;
  let pendingInstBenchmarkWeights: Record<string, number> | null = null;

  const strategyDailyReturns: number[] = [];
  const benchmarkDailyReturns: number[] = [];
  const instBenchmarkDailyReturns: number[] = [];

  const regimeReturns: Record<BacktestRegime, number[]> = {
    EXPANSION: [], CONTRACTION: [], CRISIS: [],
  };
  const regimeDays: Record<BacktestRegime, number> = {
    EXPANSION: 0, CONTRACTION: 0, CRISIS: 0,
  };

  let daysWithProxies = 0;
  let daysWithRealData = 0;

  const gateDiagnostics: AbsoluteTrendGateDiagnostics = {
    evaluatedRebalances: 0,
    activeRebalances: 0,
    majorityBearishRebalances: 0,
    mostBearishRebalances: 0,
    breadthBoundaryUpCrossings: 0,
    breadthBoundaryDownCrossings: 0,
    immediateCostWithGate: 0,
    immediateCostWithoutGate: 0,
    immediateIncrementalCost: 0,
  };
  let previousBreadthNegativeCount: number | null = null;
  let institutionalBreadthState: InstitutionalBreadthState = input.institutionalBreadthInitialState ?? {
    active: false,
    adverseDays: 0,
    benignDays: 0,
  };
  const institutionalBreadthDiagnostics: InstitutionalBreadthDiagnostics = {
    evaluatedRebalances: 0,
    activeRebalances: 0,
    appliedRebalances: 0,
    averageMultiplier: 1,
    minimumMultiplier: 1,
    riskBreadthP50: 0,
    riskBreadthP75: 0,
    riskBreadthP90: 0,
    riskBreadthP95: 0,
    riskBreadthMaximum: 0,
    riskBreadthObservations: [],
  };
  let institutionalBreadthMultiplierSum = 0;
  const institutionalRiskBreadths: number[] = [];

  // OLYMPUS CORE v1.0 — fallbacks macro neutros EXPLÍCITOS (dataPolicy: nunca silenciosos).
  // Valores "CLEAR": VIX 16 (zona calmada histórica), spreads 0 (neutro), m2 2% (nominal).
  // Cada fallback usado se registra en macroFallbacksUsed del output.
  const MACRO_NEUTRAL_FALLBACKS = { vix: 16, yieldSpread: 0, creditSpread: 0, m2Growth: 2 } as const;
  const macroFallbacksUsed: string[] = [];
  const vixArray = macroHistory.vix?.length
    ? ensureLength(macroHistory.vix, maxLen)
    : (macroFallbacksUsed.push('vix'), Array<number>(maxLen).fill(MACRO_NEUTRAL_FALLBACKS.vix));
  const yieldSpreadArray = macroHistory.yieldSpread?.length
    ? ensureLength(macroHistory.yieldSpread, maxLen)
    : (macroFallbacksUsed.push('yieldSpread'), Array<number>(maxLen).fill(MACRO_NEUTRAL_FALLBACKS.yieldSpread));
  const creditSpreadArray = macroHistory.creditSpread?.length
    ? ensureLength(macroHistory.creditSpread, maxLen)
    : (macroFallbacksUsed.push('creditSpread'), Array<number>(maxLen).fill(MACRO_NEUTRAL_FALLBACKS.creditSpread));

  // Tracking arrays para masterRegime y CEWS
  const regimeHistory: { timestamp: string; regime: string }[] = [];
  const cewsHistory: CEWSDataPoint[] = [];

  // Pre-computar arrays macro opcionales (pueden ser undefined)
  const moveArray = macroHistory.move?.length ? ensureLength(macroHistory.move, maxLen) : undefined;
  const dxyTrendArray = macroHistory.dxyTrend?.length ? ensureLength(macroHistory.dxyTrend, maxLen) : undefined;
  const btcVolArray = macroHistory.btcVol?.length ? ensureLength(macroHistory.btcVol, maxLen) : undefined;
  const wtiOilArray = macroHistory.wtiOil?.length ? ensureLength(macroHistory.wtiOil, maxLen) : undefined;

  for (let t = backtestStart; t < backtestEnd; t++) {
    const dayIndex = t - backtestStart;
    const breadthNegativeCount = computeBreadthNegativeCount(closesHistory, backtestTickers, t);
    if (previousBreadthNegativeCount !== null) {
      if (previousBreadthNegativeCount <= 3 && breadthNegativeCount >= 4) {
        gateDiagnostics.breadthBoundaryUpCrossings++;
      } else if (previousBreadthNegativeCount >= 4 && breadthNegativeCount <= 3) {
        gateDiagnostics.breadthBoundaryDownCrossings++;
      }
    }
    previousBreadthNegativeCount = breadthNegativeCount;

    // FIX-BT-1: aplicar las allocations pendientes del rebalanceo ANTERIOR
    // al retorno de hoy (closes[t] vs closes[t-1]). Sin esto estaríamos
    // mirando el cierre de hoy antes de decidir cuánto asignar.
    if (pendingNewAllocations) {
      currentAllocations = pendingNewAllocations;
      currentRegime = pendingNewRegime ?? currentRegime;
      currentCash = pendingNewCash;
      pendingNewAllocations = null;
      pendingNewRegime = null;
    }

    // FIX-AUDIT-B3: aplicar pesos del benchmark pendientes (mismo patrón que la estrategia).
    if (pendingBenchmarkWeights) {
      benchmarkWeights = pendingBenchmarkWeights;
      pendingBenchmarkWeights = null;
    }

    // Institutional benchmark defer (same pattern)
    if (pendingInstBenchmarkWeights) {
      instBenchmarkWeights = pendingInstBenchmarkWeights;
      pendingInstBenchmarkWeights = null;
    }

    if (dayIndex % rebalanceDays === 0) {
      const vix = vixArray[t];
      const yieldSpread = yieldSpreadArray[t];
      const creditSpread = creditSpreadArray[t];
      // FIX-ACOPLAMIENTO-SATELITE: si se provee override (DD total con satélite,
      // como hace producción), úsalo; si no, el DD del sleeve motor (comportamiento actual).
      // CONTRACT v1.0.1 (Phase 11 §11): fórmula canónica ÚNICA compartida con el
      // dashboard live (src/core/risk/drawdown.ts) — sin duplicación de definiciones.
      const drawdown = input.portfolioDrawdownOverride
        ? input.portfolioDrawdownOverride(portfolioValue, peakValue, dayIndex)
        : computeUnifiedDrawdown({ currentTotal: portfolioValue, hwm: peakValue });

      const erpAtT = input.macroHistory?.erpValue?.[t];
      const avgCorrAtT = input.macroHistory?.avgCorrelation?.[t];
    const result = computeAllocationsWithRegime(
        closesHistory, backtestTickers, t, backtestStart, backtestEnd - backtestStart, lookbackDays,
        {
          vix, yieldSpread, creditSpread,
          move: moveArray?.[t],
          dxyTrend: dxyTrendArray?.[t],
          btcVol: btcVolArray?.[t],
          wtiOil: wtiOilArray?.[t],
          m2Growth: input.macroHistory?.m2Growth?.[t],
          erpValue: erpAtT,
          avgCorrelation: avgCorrAtT,
        },
        drawdown,
        currentAllocations,
        cewsHistory,
        regimeHistory,
        input.timestampsHistory,
        input.useDynamicCovariance,
        input.blendWeights,
        input.absoluteTrendGateOverride,
        input.institutionalBreadthCandidate?.enabled === true
          ? {
              enabled: true,
              applyToAllocations: true,
              state: institutionalBreadthState,
              config: input.institutionalBreadthCandidate.config,
            }
          : undefined,
        input.coreMode,
        input.coreTrendGate,
        input.coreTrendGateState,
        input.coreDefensive,
      );
      if (input.institutionalBreadthCandidate?.enabled === true && result.institutionalBreadthShadow) {
        institutionalBreadthState = result.institutionalBreadthShadow.state;
        institutionalBreadthDiagnostics.evaluatedRebalances++;
        institutionalRiskBreadths.push(result.institutionalBreadthShadow.riskBreadth);
        if (result.institutionalBreadthShadow.active) institutionalBreadthDiagnostics.activeRebalances++;
        if (result.institutionalBreadthShadow.multiplier < 1) institutionalBreadthDiagnostics.appliedRebalances++;
        institutionalBreadthMultiplierSum += result.institutionalBreadthShadow.multiplier;
        institutionalBreadthDiagnostics.minimumMultiplier = Math.min(
          institutionalBreadthDiagnostics.minimumMultiplier,
          result.institutionalBreadthShadow.multiplier,
        );
        institutionalBreadthDiagnostics.averageMultiplier = institutionalBreadthMultiplierSum / institutionalBreadthDiagnostics.evaluatedRebalances;
      }
      if (input.collectAbsoluteTrendGateDiagnostics) {
        gateDiagnostics.evaluatedRebalances++;
        if (result.absoluteTrendGateActive) gateDiagnostics.activeRebalances++;
        if (result.absoluteTrendGateNegativeCount / ASSETS.length > 0.75) {
          gateDiagnostics.mostBearishRebalances++;
        } else if (result.absoluteTrendGateNegativeCount / ASSETS.length > 0.50) {
          gateDiagnostics.majorityBearishRebalances++;
        }

        const counterfactual = computeAllocationsWithRegime(
          closesHistory, backtestTickers, t, backtestStart, backtestEnd - backtestStart, lookbackDays,
          {
            vix, yieldSpread, creditSpread,
            move: moveArray?.[t],
            dxyTrend: dxyTrendArray?.[t],
            btcVol: btcVolArray?.[t],
            wtiOil: wtiOilArray?.[t],
            m2Growth: input.macroHistory?.m2Growth?.[t],
            erpValue: erpAtT,
            avgCorrelation: avgCorrAtT,
          },
          drawdown,
          currentAllocations,
          cewsHistory,
          regimeHistory,
          input.timestampsHistory,
          input.useDynamicCovariance,
          input.blendWeights,
          { enabled: false },
          undefined, // counterfactual: sin breadth candidate
          false,     // counterfactual: sin perfil Core (ruta v5.3, gate legacy neutralizado)
          false,     // counterfactual: sin overlay Trend Gate
          undefined, // counterfactual: sin estado compartido (evita mutación cruzada)
        );

        const immediateCost = (allocations: Record<string, number>): number => {
          let cost = 0;
          for (const ticker of ASSETS) {
            const assetTurnover = Math.abs((allocations[ticker] ?? 0) - (currentAllocations[ticker] ?? 0));
            if (assetTurnover > 1e-6) {
              cost += portfolioValue * Math.max(getAssetSpreadCost(ticker), txCostRate) * assetTurnover + 1.0;
            }
          }
          return cost;
        };
        const costWithGate = immediateCost(result.allocations);
        const costWithoutGate = immediateCost(counterfactual.allocations);
        gateDiagnostics.immediateCostWithGate += costWithGate;
        gateDiagnostics.immediateCostWithoutGate += costWithoutGate;
        gateDiagnostics.immediateIncrementalCost += costWithGate - costWithoutGate;
      }

      // FIX-REGIME-TRACKING (22-Jun-2026): añadir en cada rebalanceo.
      // Usar dayIndex (relativo) para generar timestamps secuenciales sin futuro.
      const daysAgo = (backtestEnd - backtestStart) - dayIndex;
      const ts = new Date(Date.now() - daysAgo * 24 * 3600 * 1000).toISOString();
      regimeHistory.push({ timestamp: ts, regime: result.regime });
      // Mantener max 50 entradas
      if (regimeHistory.length > 50) regimeHistory.splice(0, regimeHistory.length - 50);
      if (result.cewsPoint) {
        cewsHistory.push(result.cewsPoint);
        if (cewsHistory.length > 168) cewsHistory.splice(0, cewsHistory.length - 168);
      }

      // FIX-BT-1: guardar allocations como PENDIENTES (siguiente día).
      // El día de rebalanceo (t) sigue usando las allocations del rebalanceo
      // anterior para calcular su retorno.
      const oldAllocations = { ...currentAllocations };
      pendingNewAllocations = result.allocations;
      pendingNewRegime = result.regime;
      pendingNewCash = result.cash;

      // FIX-FAST-EXIT-V2 (14-Jul-2026): recalibrado 22→25 / 5→3.
      // Auditoria mostro que el motor tardaba demasiado en reentrar tras crisis
      // (ej: 2022 termino con solo 14% invertido). Con VIX<25 durante 3 dias,
      // la contraccion ya paso — forzar EXPANSION mas rapido.
      if (pendingNewRegime === 'CONTRACTION' && computeLowVixStreak(vixArray, t, 25, 3)) {
        pendingNewRegime = 'EXPANSION';
      }

      // Costes de transacción: se aplican en el momento del rebalanceo
      // (cuando se decide girar la cartera), no en el día siguiente.
      let turnover = 0;
      for (const ticker of ASSETS) {
        const newWeight = pendingNewAllocations[ticker] ?? 0;
        const oldWeight = oldAllocations[ticker] ?? 0;
        turnover += Math.abs(newWeight - oldWeight);
      }
      // FIX-AUDIT-INST-02: Coste por activo con spread real + coste fijo €1/operación.
      // Suma el half-spread × 2 (compra + venta implícito) × turnover weight × portfolio value.
      let costThisRebalance = 0;
      for (const ticker of ASSETS) {
        const newWeight = pendingNewAllocations[ticker] ?? 0;
        const oldWeight = oldAllocations[ticker] ?? 0;
        const assetTurnover = Math.abs(newWeight - oldWeight);
        if (assetTurnover > 1e-6) {
          // FIX-AUDIT-COST-DEAD: transactionCostBps solo actuaba como fallback de
          // tickers desconocidos → 0/15/30/60 bps daban resultados idénticos.
          // Ahora es un SUELO de coste por operación: nunca menos que el bps pedido.
          const spread = Math.max(getAssetSpreadCost(ticker), txCostRate);
          costThisRebalance += portfolioValue * spread * assetTurnover;
          costThisRebalance += 1.0; // €1 fixed cost per traded asset
        }
      }
      portfolioValue -= costThisRebalance;
      totalTransactionCosts += costThisRebalance;

      // ── Benchmark rebalance ──
      // Reset to equal weights. Apply the same transaction costs for fair comparison.
      let benchTurnover = 0;
      for (const ticker of ASSETS) {
        benchTurnover += Math.abs(eqWeight - (benchmarkWeights[ticker] ?? 0));
      }
      const benchCost = benchmarkValue * txCostRate * benchTurnover;
      benchmarkValue -= benchCost;
      // FIX-AUDIT-B3: guardar pesos como PENDIENTES (se aplican al día siguiente),
      // igual que pendingNewAllocations para la estrategia.
      pendingBenchmarkWeights = equalWeightAllocations();

      // ── Institutional Benchmark rebalance ──
      // Reset to assetRegistry weights (BTC 10%, WLG 35%, PPFB 20%, etc.).
      let instBenchTurnover = 0;
      for (const ticker of ASSETS) {
        instBenchTurnover += Math.abs((INSTITUTIONAL_BENCHMARK_WEIGHTS[ticker] ?? 0) - (instBenchmarkWeights[ticker] ?? 0));
      }
      const instBenchCost = instBenchmarkValue * txCostRate * instBenchTurnover;
      instBenchmarkValue -= instBenchCost;
      pendingInstBenchmarkWeights = { ...INSTITUTIONAL_BENCHMARK_WEIGHTS };

      // Reset trend filter state for the new rebalance cycle
      trendReduced.clear();

      rebalanceCount++;
    }

    // Retorno diario: suma de retornos ponderados por pesos (que pueden sumar < 1)
    let portfolioReturn = 0;
    let benchmarkReturn = 0;
    let activeWeight = 0;

    // FIX-USINGPROXY (22-Jun-2026): documentado. Esta fórmula clasifica días
    // donde al menos un activo depende de su proxy americano (ej: URTH para WLG).
    // maxLen = máximo de días en todos los activos; minProxyLen = mínimo.
    // Los activos con menos historia usan proxy durante los primeros
    // (maxLen - minProxyLen) días del backtest (más el lookback inicial).
    const usingProxy = t < (maxLen - minProxyLen + lookbackDays);
    if (usingProxy) daysWithProxies++; else daysWithRealData++;

    // Benchmark: Equal Weight with periodic rebalancing.
    // Weights drift between rebalances; reset to 1/N at each rebalanceDay.
    // Institutional Benchmark: assetRegistry weights, same rebalancing logic.
    let instBenchmarkReturn = 0;
    for (const ticker of ASSETS) {
      const bticker = backtestTickers[ticker];
      const closes = closesHistory[bticker] ?? [];
      const c0 = closes[t];
      const c1 = closes[t - 1];
      if (c0 != null && c1 != null && isFinite(c0) && isFinite(c1) && c1 > 0 && c0 > 0) {
        const dailyRet = c0 / c1 - 1;
        if (isFinite(dailyRet)) {
          portfolioReturn += (currentAllocations[ticker] ?? 0) * dailyRet;
          activeWeight += (currentAllocations[ticker] ?? 0);
          benchmarkReturn += (benchmarkWeights[ticker] ?? 0) * dailyRet;
          instBenchmarkReturn += (instBenchmarkWeights[ticker] ?? 0) * dailyRet;
        }
      }
    }

    // Añadir retorno del efectivo (0%)
    // FIX-AUDIT-CASH-YIELD: la caja devenga el tipo libre de riesgo (antes ×0).
    portfolioReturn += currentCash * (cashYieldBps / 10_000) / periodsPerYear;

    if (!isFinite(portfolioReturn)) portfolioReturn = 0;
    if (!isFinite(benchmarkReturn)) benchmarkReturn = 0;
    if (!isFinite(instBenchmarkReturn)) instBenchmarkReturn = 0;

    portfolioValue *= (1 + portfolioReturn);
    benchmarkValue *= (1 + benchmarkReturn);
    instBenchmarkValue *= (1 + instBenchmarkReturn);

    // Benchmark weight drift (between rebalances): each weight evolves with its asset return
    let bwSum = 0;
    for (const ticker of ASSETS) {
      const bticker = backtestTickers[ticker];
      const closes = closesHistory[bticker] ?? [];
      const c0 = closes[t], c1 = closes[t - 1];
      const dailyRet = (c0 != null && c1 != null && isFinite(c0) && isFinite(c1) && c1 > 0 && c0 > 0)
        ? c0 / c1 - 1 : 0;
      benchmarkWeights[ticker] = (benchmarkWeights[ticker] ?? 0) * (1 + dailyRet);
      bwSum += benchmarkWeights[ticker] ?? 0;
    }
    if (bwSum > 0) {
      for (const ticker of ASSETS) benchmarkWeights[ticker] = (benchmarkWeights[ticker] ?? 0) / bwSum;
    } else {
      benchmarkWeights = equalWeightAllocations();
    }

    // Institutional Benchmark weight drift (same pattern)
    let ibwSum = 0;
    for (const ticker of ASSETS) {
      const bticker = backtestTickers[ticker];
      const closes = closesHistory[bticker] ?? [];
      const c0 = closes[t], c1 = closes[t - 1];
      const dailyRet = (c0 != null && c1 != null && isFinite(c0) && isFinite(c1) && c1 > 0 && c0 > 0)
        ? c0 / c1 - 1 : 0;
      instBenchmarkWeights[ticker] = (instBenchmarkWeights[ticker] ?? 0) * (1 + dailyRet);
      ibwSum += instBenchmarkWeights[ticker] ?? 0;
    }
    if (ibwSum > 0) {
      for (const ticker of ASSETS) instBenchmarkWeights[ticker] = (instBenchmarkWeights[ticker] ?? 0) / ibwSum;
    } else {
      instBenchmarkWeights = { ...INSTITUTIONAL_BENCHMARK_WEIGHTS };
    }

    if (portfolioValue > peakValue) peakValue = portfolioValue;
    // Contrato único de drawdown (FIX-DD-SINGLE-SOURCE): mismo cálculo que live.
    const dd = computeUnifiedDrawdown({ currentTotal: portfolioValue, hwm: peakValue });

    strategyDailyReturns.push(portfolioReturn);
    benchmarkDailyReturns.push(benchmarkReturn);
    instBenchmarkDailyReturns.push(instBenchmarkReturn);

    // FIX-CRISIS-TRACKING: actualizar régimen CADA DÍA, no solo en rebalanceos.
    // ANTES: currentRegime solo cambiaba en rebalanceDays (cada 63-126 días).
    // Esto hacía que crisis cortas (COVID: 24 días) fueran invisibles si el
    // rebalanceo no caía exactamente en medio del evento.
    // AHORA: detectCrisis se ejecuta diariamente con los datos macro disponibles.
    const dvix = vixArray[t];
    if (dvix !== undefined && isFinite(dvix)) {
      const dyield = yieldSpreadArray[t] ?? 0;
      const dcredit = creditSpreadArray[t] ?? 2.5;
      const crisisResult = detectCrisis(dvix, dyield, dcredit);
      const stressResult = computeGlobalStress({
        vix: dvix,
        creditSpread: dcredit,
        move: macroHistory.move?.[t] ?? (dvix * 4.5 + 20),
        dxyTrend: macroHistory.dxyTrend?.[t] ?? 0,
        btcVol: macroHistory.btcVol?.[t] ?? 0.5,
        wtiOil: macroHistory.wtiOil?.[t],
      });
      const stressLabel: BacktestRegime = stressResult.regime === 'CRISIS' ? 'CRISIS' : stressResult.regime === 'HIGH_RISK' ? 'CONTRACTION' : 'EXPANSION';
      const prio: Record<BacktestRegime, number> = { EXPANSION: 0, CONTRACTION: 1, CRISIS: 2 };
      const labels: BacktestRegime[] = [crisisResult.regime, stressLabel, 'EXPANSION'];
      const dailyRegime = labels.reduce((a, b) => prio[a] >= prio[b] ? a : b);
      currentRegime = dailyRegime;

      // FIX-FAST-EXIT-V2 (14-Jul-2026): recalibrado 22→25 / 3 dias.
      // Mismo ajuste que en el path de rebalanceo: salir de CONTRACTION mas rapido.
      if (currentRegime === 'CONTRACTION' && computeLowVixStreak(vixArray, t, 25, 3)) {
        currentRegime = 'EXPANSION';
      }
    }

    // ── FIX-AUDIT-DAILY-KS: tail risk evaluado A DIARIO ──
    // Misma señal y mismos umbrales que en el rebalanceo (no se añade una capa
    // nueva): lo que cambia es la frecuencia. Mecanismo de stop puntual, distinto
    // de la recalibración gradual del régimen.
    if (dailyTailRiskStop) {
      const stopVix = vixArray[t];
      if (stopVix !== undefined && isFinite(stopVix) && strategyDailyReturns.length >= 21) {
        const stopCredit = creditSpreadArray[t] ?? 2.5;
        const stopDd = input.portfolioDrawdownOverride
          ? input.portfolioDrawdownOverride(portfolioValue, peakValue, dayIndex)
          : dd;
        const stopStress = computeGlobalStress({
          vix: stopVix,
          creditSpread: stopCredit,
          move: macroHistory.move?.[t] ?? (stopVix * 4.5 + 20),
          dxyTrend: macroHistory.dxyTrend?.[t] ?? 0,
          btcVol: macroHistory.btcVol?.[t] ?? 0.5,
          wtiOil: macroHistory.wtiOil?.[t],
        });
        const recentReturns = strategyDailyReturns.slice(-63);
        const recentMean = mean(recentReturns);
        const realizedVol = Math.sqrt(variance(recentReturns.map(r => r - recentMean)) * periodsPerYear);
        const stopOverlay = computeTailRiskOverlay({
          drawdown: stopDd,
          vix: stopVix,
          creditSpread: stopCredit,
          stressScore: stopStress.score,
          portfolioVolatility: isFinite(realizedVol) ? realizedVol : undefined,
          avgCorrelation: input.macroHistory?.avgCorrelation?.[t],
        });
        const invested = ASSETS.reduce((s, tk) => s + (currentAllocations[tk] ?? 0), 0);
        const allowedExposure = Math.max(0, Math.min(1, stopOverlay.overlay));
        if (invested > allowedExposure + 1e-6) {
          const scale = allowedExposure / invested;
          let deRiskCost = 0;
          for (const tk of ASSETS) {
            const weight = currentAllocations[tk] ?? 0;
            const reduced = weight * scale;
            const traded = Math.abs(weight - reduced);
            if (traded > 1e-9) {
              currentAllocations[tk] = reduced;
              deRiskCost += portfolioValue * Math.max(getAssetSpreadCost(tk), txCostRate) * traded;
            }
          }
          portfolioValue -= deRiskCost;
          totalTransactionCosts += deRiskCost;
          currentCash = 1 - allowedExposure;
          dailyRiskStops++;
        }
      }
    }

    regimeReturns[currentRegime].push(portfolioReturn);
    regimeDays[currentRegime]++;

    // ── TREND FILTER: proteccion diaria contra downtrends (entre rebalanceos) ──
    // El motor rebalancea cada 126 dias. Si BTC cae 50% en 2 semanas, el motor
    // no reacciona hasta el dia 126. Este filtro actua CADA DIA: si un activo
    // esta en downtrend confirmado, reduce su peso inmediatamente.
    //
    // Señales (se aplican UNA SOLA VEZ por ciclo de rebalanceo):
    //   retorno 200d < -25%  → tendencia bajista severa → reducir peso al 50%
    //   retorno 50d  < -15%  → acelerando caida       → reducir peso al 50%
    //   retorno 200d < -10%  → tendencia bajista leve  → reducir peso al 65%
    for (const ticker of ASSETS) {
      if (trendReduced.has(ticker)) continue; // ya reducido en este ciclo
      const bticker = backtestTickers[ticker];
      const closes = closesHistory[bticker] ?? [];
      if (t < 200 || closes[t] <= 0 || closes[t - 200] <= 0) continue;
      const ret200d = periodReturn(closes, t, 200);
      const ret50d  = periodReturn(closes, t, 50);
      const currentW = currentAllocations[ticker] ?? 0;
      if (currentW <= 0) continue;

      if (ret200d < -0.25 || ret50d < -0.15) {
        // Downtrend severo: cortar posicion a la mitad (una sola vez)
        currentAllocations[ticker] = currentW * 0.50;
        trendReduced.add(ticker);
      } else if (ret200d < -0.10) {
        // Downtrend leve: reducir al 65% (una sola vez)
        currentAllocations[ticker] = currentW * 0.65;
        trendReduced.add(ticker);
      }
    }

    let rolling252Sharpe: number | null = null;
    if (strategyDailyReturns.length >= 252) {
      const window = strategyDailyReturns.slice(-252);
      rolling252Sharpe = computeRollingSharpe(window, periodsPerYear);
    }

    // ── FIX-DD-RECORD-CONTRACT (dic-2026): el registro diario guarda el drawdown
    // contra el pico observado DESPUÉS del stop diario de tail risk (que puede
    // reducir el patrimonio con costes). Antes guardaba el dd previo al coste y
    // no coincidía con computeUnifiedDrawdown(record.portfolioValue, pico).
    if (portfolioValue > peakValue) peakValue = portfolioValue;
    const ddRecorded = computeUnifiedDrawdown({ currentTotal: portfolioValue, hwm: peakValue });

    dailyRecords.push({
      day: dayIndex,
      portfolioValue,
      drawdown: ddRecorded,
      allocations: { ...currentAllocations },
      regime: currentRegime,
      rolling252Sharpe,
      cash: currentCash,
      dailyReturn: portfolioReturn,
    });
  }

  const sortedInstitutionalRiskBreadths = [...institutionalRiskBreadths].sort((a, b) => a - b);
  const institutionalRiskBreadthQuantile = (probability: number): number => {
    if (sortedInstitutionalRiskBreadths.length === 0) return 0;
    const position = (sortedInstitutionalRiskBreadths.length - 1) * probability;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) return sortedInstitutionalRiskBreadths[lower];
    const weight = position - lower;
    return sortedInstitutionalRiskBreadths[lower]
      + (sortedInstitutionalRiskBreadths[upper] - sortedInstitutionalRiskBreadths[lower]) * weight;
  };
  institutionalBreadthDiagnostics.riskBreadthP50 = institutionalRiskBreadthQuantile(0.50);
  institutionalBreadthDiagnostics.riskBreadthP75 = institutionalRiskBreadthQuantile(0.75);
  institutionalBreadthDiagnostics.riskBreadthP90 = institutionalRiskBreadthQuantile(0.90);
  institutionalBreadthDiagnostics.riskBreadthP95 = institutionalRiskBreadthQuantile(0.95);
  institutionalBreadthDiagnostics.riskBreadthMaximum = sortedInstitutionalRiskBreadths.length > 0
    ? sortedInstitutionalRiskBreadths[sortedInstitutionalRiskBreadths.length - 1]
    : 0;
  institutionalBreadthDiagnostics.riskBreadthObservations = institutionalRiskBreadths;

  const regimeConditional: RegimeConditionalMetrics = {
    EXPANSION:   computeRegimeMetrics(regimeReturns.EXPANSION, periodsPerYear),
    CONTRACTION: computeRegimeMetrics(regimeReturns.CONTRACTION, periodsPerYear),
    CRISIS:      computeRegimeMetrics(regimeReturns.CRISIS, periodsPerYear),
  };

  // FIX-AUDIT-B4: computar HHI real desde las allocations finales.
  const finalAllocArray = ASSETS.map(t => currentAllocations[t] ?? 0);
  const finalHhi = finalAllocArray.some(w => w > 0) ? hhi(finalAllocArray) : 0;

  const strategyMetrics = computeMetrics(strategyDailyReturns, initialCapital, portfolioValue, benchmarkDailyReturns, periodsPerYear);
  strategyMetrics.hhi = isFinite(finalHhi) ? finalHhi : 0;

  return {
    dailyRecords,
    metrics:          strategyMetrics,
    benchmarkMetrics: computeMetrics(benchmarkDailyReturns, initialCapital, benchmarkValue, undefined, periodsPerYear),
    institutionalBenchmarkMetrics: computeMetrics(instBenchmarkDailyReturns, initialCapital, instBenchmarkValue, undefined, periodsPerYear),
    regimeConditional,
    regimeDays,
    daysWithProxies,
    daysWithRealData,
    transactionCostBps: totalTransactionCosts > 0 && portfolioValue > 0 && rebalanceCount > 0
      ? Math.round((totalTransactionCosts / (portfolioValue * rebalanceCount)) * 10000)
      : 15,
    totalTransactionCosts,
    rebalanceCount,
    dailyRiskStops,
    absoluteTrendGateDiagnostics: gateDiagnostics,
    institutionalBreadthDiagnostics,
    institutionalBreadthFinalState: input.institutionalBreadthCandidate?.enabled === true
      ? institutionalBreadthState
      : null,
    coreMode: input.coreMode === true,
    coreTrendGateEnabled: input.coreTrendGate === true,
    coreTrendGateFinalState: input.coreMode === true ? coreTrendGateState : null,
    macroFallbacksUsed,
  };
}

// ── Funciones métricas (sin cambios) ────────────────────────────────────
function computeRollingSharpe(window: number[], daysPerYear: number = TRADING_DAYS_PER_YEAR): number {
  if (window.length < 21) return 0;
  const dpy = daysPerYear > 0 ? daysPerYear : TRADING_DAYS_PER_YEAR;
  // FIX-ANNUALIZATION-SINGLE-SOURCE: tipo diario y anualización con la misma densidad.
  const rfDaily = RISK_FREE_RATE_ANNUAL / dpy;
  const excess = window.map(r => r - rfDaily);
  const m = mean(excess);
  const s = Math.sqrt(variance(excess.map(r => r - m)));
  const sharpe = s > 0 ? (m / s) * Math.sqrt(dpy) : 0;
  return isFinite(sharpe) ? sharpe : 0;
}

export function computeMetrics(dailyRets: number[], initialCapital: number, finalValue: number, benchmarkRets?: number[], daysPerYear: number = TRADING_DAYS_PER_YEAR): BacktestMetrics {
  // FIX-AUDIT-ANNUALIZATION: densidad real de la serie (252 / 363 / 251).
  const TRADING_DAYS_PER_YEAR = daysPerYear > 0 ? daysPerYear : 252;
  const clean = dailyRets.filter(r => isFinite(r));
  if (clean.length === 0) return emptyMetrics(initialCapital);
  // FIX-AUDIT-ANNUALIZATION: 252 sesiones/año, no 365 (ver TRADING_DAYS_PER_YEAR).
  const years = clean.length / TRADING_DAYS_PER_YEAR;
  const totalReturn = isFinite(finalValue) && finalValue > 0 ? finalValue / initialCapital - 1 : 0;
  const cagr = years > 0 ? ((1 + totalReturn) > 0 ? Math.pow(1 + totalReturn, 1 / years) - 1 : -1) : 0;
  const dailyMean = mean(clean);
  const vol = Math.sqrt(variance(clean.map(r => r - dailyMean)) * TRADING_DAYS_PER_YEAR);
  // FIX-ANNUALIZATION-SINGLE-SOURCE: el tipo diario se deriva de la misma
  // densidad que anualiza (rf anual / observaciones por año). Antes se usaba
  // rf/252 fijo aunque la serie tuviera 365 filas/año.
  const rfDaily = RISK_FREE_RATE_ANNUAL / TRADING_DAYS_PER_YEAR;
  const excess = clean.map(r => r - rfDaily);
  const excessMean = mean(excess);
  const excessStd = Math.sqrt(variance(excess.map(r => r - excessMean)) * TRADING_DAYS_PER_YEAR);
  const sharpe = excessStd > 0 ? (excessMean * TRADING_DAYS_PER_YEAR) / excessStd : 0;
  let peak = initialCapital, value = initialCapital, maxDD = 0;
  for (const r of clean) {
    value *= (1 + r);
    if (value > peak) peak = value;
    const dd = (value - peak) / peak;
    if (dd < maxDD) maxDD = dd;
  }
  const calmar = maxDD < 0 ? cagr / Math.abs(maxDD) : 0;
  let wins = 0, months = 0;
  let grossProfit = 0, grossLoss = 0;
  let maxWinStreak = 0, maxLossStreak = 0;
  let curWinStreak = 0, curLossStreak = 0;
  for (let i = 0; i + 21 <= clean.length; i += 21) {
    const monthRet = clean.slice(i, i + 21).reduce((a, r) => a * (1 + r), 1) - 1;
    if (monthRet > 0) {
      wins++;
      grossProfit += monthRet;
      curWinStreak++; curLossStreak = 0;
      if (curWinStreak > maxWinStreak) maxWinStreak = curWinStreak;
    } else if (monthRet < 0) {
      grossLoss += -monthRet;
      curLossStreak++; curWinStreak = 0;
      if (curLossStreak > maxLossStreak) maxLossStreak = curLossStreak;
    }
    months++;
  }
  // FIX-AUDIT-R10: métricas institucionales adicionales
  // FIX-FORENSIC-H2: MAR = rf (antes se pasaba 0, y el rfAnnual de la firma era ignorado).
  const sortinoValue = sortino(clean, RISK_FREE_RATE_ANNUAL, RISK_FREE_RATE_ANNUAL);
  const betaValue = benchmarkRets && benchmarkRets.length > 20 ? computeBeta(clean, benchmarkRets) : 1;
  const alphaValue = benchmarkRets && benchmarkRets.length > 20 ? computeAlpha(clean, benchmarkRets, RISK_FREE_RATE_ANNUAL) : 0;
  // FIX-AUDIT-B4: HHI computado en runBacktest desde las allocations finales.
  // Se pasa como parámetro; el placeholder 0 es sobreescrito por el caller.
  const hhiValue = 0;
  return {
    cagr: isFinite(cagr) ? cagr : 0,
    sharpe: isFinite(sharpe) ? sharpe : 0,
    sortino: isFinite(sortinoValue) ? sortinoValue : 0,
    maxDrawdown: isFinite(maxDD) ? maxDD : 0,
    calmar: isFinite(calmar) ? calmar : 0,
    totalReturn: isFinite(totalReturn) ? totalReturn : 0,
    winRate: months > 0 ? wins / months : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 999 : 0),
    maxWinStreak,
    maxLossStreak,
    periods: months,
    volatility: isFinite(vol) ? vol : 0,
    finalValue: isFinite(finalValue) ? finalValue : initialCapital,
    betaVsBenchmark: isFinite(betaValue) ? betaValue : 1,
    alphaVsBenchmark: isFinite(alphaValue) ? alphaValue : 0,
    hhi: isFinite(hhiValue) ? hhiValue : 0,
  };
}

function computeRegimeMetrics(dailyRets: number[], daysPerYear: number = TRADING_DAYS_PER_YEAR): RegimeMetrics {
  const TRADING_DAYS_PER_YEAR = daysPerYear > 0 ? daysPerYear : 252;
  const clean = dailyRets.filter(r => isFinite(r));
  if (clean.length < 10) {
    return { cagr: 0, sharpe: 0, maxDrawdown: 0, annualizedReturn: 0, volatility: 0, totalDays: 0 };
  }
  // FIX-AUDIT-ANNUALIZATION: 252 sesiones/año, no 365 (ver TRADING_DAYS_PER_YEAR).
  const years = clean.length / TRADING_DAYS_PER_YEAR;
  const totalRet = clean.reduce((acc, r) => acc * (1 + r), 1) - 1;
  const cagr = years > 0 ? ((1 + totalRet) > 0 ? Math.pow(1 + totalRet, 1 / years) - 1 : -1) : 0;
  const dailyMean = mean(clean);
  const vol = Math.sqrt(variance(clean.map(r => r - dailyMean)) * TRADING_DAYS_PER_YEAR);
  // FIX-ANNUALIZATION-SINGLE-SOURCE: mismo tipo diario coherente con la densidad.
  const rfDaily = RISK_FREE_RATE_ANNUAL / TRADING_DAYS_PER_YEAR;
  const excess = clean.map(r => r - rfDaily);
  const exMean = mean(excess);
  const exStd = Math.sqrt(variance(excess.map(r => r - exMean)) * TRADING_DAYS_PER_YEAR);
  const sharpe = exStd > 0 ? (exMean * TRADING_DAYS_PER_YEAR) / exStd : 0;
  let peak = 1, val = 1, maxDD = 0;
  for (const r of clean) {
    val *= (1 + r);
    if (val > peak) peak = val;
    const dd = (val - peak) / peak;
    if (dd < maxDD) maxDD = dd;
  }
  return {
    cagr: isFinite(cagr) ? cagr : 0,
    sharpe: isFinite(sharpe) ? sharpe : 0,
    maxDrawdown: isFinite(maxDD) ? maxDD : 0,
    annualizedReturn: isFinite(dailyMean * TRADING_DAYS_PER_YEAR) ? dailyMean * TRADING_DAYS_PER_YEAR : 0,
    volatility: isFinite(vol) ? vol : 0,
    totalDays: clean.length,
  };
}

// Mínima varianza (réplica del helper en olympusV3)
// ── FAST EXIT: helper para contar dias consecutivos VIX < umbral ──
function computeBreadthNegativeCount(
  closesHistory: Record<string, number[]>,
  backtestTickers: Record<string, string>,
  t: number,
): number {
  return ASSETS.filter(ticker => {
    const closes = closesHistory[backtestTickers[ticker]] ?? [];
    const lookback = ticker === 'BTC-EUR' ? 91 : 63;
    return periodReturn(closes, t, lookback) < 0;
  }).length;
}

function computeLowVixStreak(vixArray: number[], t: number, threshold: number, minDays: number): boolean {
  if (t < minDays - 1) return false;
  for (let i = 0; i < minDays; i++) {
    const v = vixArray[t - i];
    if (v === undefined || !isFinite(v) || v >= threshold) return false;
  }
  return true;
}

function minimumVarianceWeights(covMatrix: number[][], n: number): number[] {
  if (covMatrix.some(row => row.some(v => !isFinite(v))) || covMatrix.length !== n) {
    return Array(n).fill(1 / n);
  }
  const iters = 500;
  let weights = Array(n).fill(1 / n);
  for (let iter = 0; iter < iters; iter++) {
    const grad = Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) grad[i] += 2 * weights[j] * covMatrix[i][j];
    if (grad.some(g => !isFinite(g))) return Array(n).fill(1 / n);
    const lr = 0.05 / (1 + iter * 0.01);
    const updated = weights.map((w, i) => Math.max(0.01, w - lr * grad[i]));
    const sum = updated.reduce((a, b) => a + b, 0) || 1;
    weights = updated.map(w => w / sum);
  }
  return weights;
}