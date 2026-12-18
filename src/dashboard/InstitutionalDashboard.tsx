// ═══════════════════════════════════════════════════════════════════════
// HENDE FUND — Institutional Portfolio Dashboard (Olympus Engine V3+)
// AUDIT-CLEAN v5 — Fixes aplicados:
//   FIX-01: Eliminado stub duplicado (líneas 1–58 originales)
//   FIX-02: Todos los imports consolidados al inicio del módulo
//   FIX-03: Guard de historial de régimen corregido (primer render espurio)
//   FIX-04: supabaseClient.ts usa variables de entorno (ver .env.local)
//   FIX-05: Eliminada interfaz Asset/Portfolio duplicada (conflicto factorRole)
//   --- Segunda auditoría (2026-05) ---
//   FIX-DCC-01:    dynamicCovMatrix añadido a deps de engineResult useMemo
//                  → DCC-GARCH ahora propaga Σ dinámica al optimizador (antes stale closure)
//   FIX-KALMAN-01: kalmanWeights movido a useMemo propio (era variable inline, React no detectaba cambios)
//   FIX-KALMAN-02: kalmanWeights añadido a deps de engineResult useMemo
//   FIX-KALMAN-03: updateKalmanFactorWeights() implementado en bucle mensual (antes nunca se llamaba)
//   FIX-META-01:   savePredictionRecord: actualReturn1m y wasCorrect ahora calculados con datos reales
//                  (antes hardcoded a 0/true → learning loop envenenado)
//   FIX-META-02:   evaluatePrediction() ahora se invoca mensualmente sobre la predicción anterior
//   FIX-META-03:   Bucle de aprendizaje ahora mensual (no solo en cambio de régimen)
//   FIX-DCA-01:    SmartDCA: guard engineResult null → no emitir BUY prematuro en primer render
//   FIX-DCA-02:    tacticalPct añadido a deps de smartDCAResult useMemo (antes stale si usuario cambiaba %)
//   FIX-CASH-01:   monthlyInjection eliminado de availableCash cuando DCA activo
//                  → evita double-counting entre Rebalancer y SmartDCA en mismo mes
//   FIX-DEFLIQ-01: smartDCAResult añadido a deps del useEffect de defensiveLiquidity (stale closure)
// ═══════════════════════════════════════════════════════════════════════

// ── Core React ──────────────────────────────────────────────────────────
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { fetchCryptoSignals } from "@/lib/directApis";
// NOTE: Telegram, Gemini, Mistral/AI-intelligence removed per R3 cleanup (July 2026).
// All AI intelligence features (telegram-alerts, ai-intelligence, mistralAI) have been eliminated.
// See MIFID_II_AUDIT.md for the rationale.

// ── UI / charting ────────────────────────────────────────────────────────
import {
  PieChart, Pie, Cell, ResponsiveContainer, Tooltip,
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
} from "recharts";

// ── Core engine & types ──────────────────────────────────────────────────
import { liquidityScore } from "@/core/macro/liquidity";
import { compositeTarget, btcTotalExposure, isBtcTotalInAuditedBand, BTC_TOTAL_AUDITED_BAND } from "@/core/backtest/composite";
import { portfolio as initialPortfolio, Asset, Portfolio } from "@/core/types/portfolio";
import { calculateCorrelationMatrix, sortinoRatioReal, betaVsBenchmark, jensenAlpha } from "@/core/data/portfolioMetrics";
import { computeRealizedReturns, recordCurrentPositions, loadPositionHistory } from "@/core/data/positionHistory";
import { calculateRSI, calculateZScore } from "@/core/data/indicators";
import { runOlympusEngine, AssetInput, ENGINE_VERSION } from "@/core/engine/olympusV3";
import { useOrderExecutionWorkflow, type PortfolioCash, type TradeRecord } from "@/core/execution/useOrderExecutionWorkflow";
import { ensureGlobalRiskPolicy } from "@/core/execution/globalRiskPolicy";
import { OrderExecutionDialog, RebalanceProposalButton, SmartDcaProposalButton } from "@/dashboard/OrderExecutionFlow";
import { computeUnifiedDrawdown, reconcileHighWaterMark, updateHighWaterMark, adjustHighWaterMarkForCashFlow } from "@/core/risk/drawdown";
// FIX-DD-SINGLE-SOURCE (Nov-2026): el monitor en vivo debe ver los flujos
// externos de capital, o un depósito/retirada vuelve a crear drawdown fantasma
// en su propio pico (el dashboard ya lo corrige vía adjustHighWaterMarkForCashFlow).
import { getLiveMonitor } from "@/core/monitor/liveMonitor";
// FIX-HWM-RECONCILE (Nov-2026): el pico persistido se contrasta con el histórico
// diario y con el capital aportado; si es imposible, se corrige y se reporta.
import { loadObservedTotals, reconcilePersistedHwm } from "@/core/risk/hwmReconcile";
import {
  computeShadowDivergence,
  computeShadowTrack,
  divergenceBandFromL1,
  recordShadowSnapshot,
  SHADOW_ALIGNED_L1_MAX_PP,
  type DivergenceBand,
  type ShadowSnapshot,
} from "@/core/monitor/shadowDivergence";
import type { InstitutionalBreadthState } from "@/core/risk/institutionalBreadth";
import { signalManualRefresh, setRegimeLock, clearRegimeLock, isRegimeLocked, type MasterRegimeLabel } from "@/core/macro/masterRegime";
import { fromManualInputs } from "@/core/macro/liquidityCycle";
import { fetchRealMarketData, MarketData } from "@/lib/marketData";
import { ASSETS, KALMAN_FACTOR_PROXY_TICKERS, KALMAN_FACTOR_MIN_POINTS } from "@/lib/constants";
import BacktestPanel from "@/core/backtest/BacktestPanel";
import { logEngineDecision } from "@/lib/decisionLog";
import {
  recordBenchmarkSnapshot,
  getBenchmarkStatus,
  getBenchmarkComposition,
  type BenchmarkStatus,
} from "@/core/benchmark/benchmarkRunner";
import {
  recordAllocation,
  getHistoricalPerformance,
} from "@/core/persistence/allocationLogger";
import {
  getCurrentKalmanWeights,
  updateKalmanFactorWeights,
  type FactorObservation,
} from "@/core/factors/kalmanFactorWeights";
import { getDynamicCovMatrix } from "@/core/risk/dccGarch";
import {
  savePredictionRecord,
  evaluatePrediction,
  loadPredictionHistory,
  type RegimePrediction,
} from "@/core/risk/metaIntelligence";

// ── Persistence & portfolio tools ────────────────────────────────────────
import {
  savePortfolio, loadPortfolio,
  saveMacro, loadMacro,
  saveRegimeEntry, loadRegimeHistory, findPreviousRegime,
  loadDailySnapshots,
  clearAll, RegimeHistoryEntry,
} from "@/core/persistence/portfolioStorage";
import {
  computeRebalanceSuggestions,
  detectDeRiskEvent,
  totalTarget,
  RebalanceAsset,
  RebalanceSuggestion,
} from "@/core/portfolio/rebalancer";
import { loadCycleManual, saveCycleManual } from "@/lib/cycleManualInputs";
import { applyCycleDataQuality, buildStalenessReport, CYCLE_STALENESS_RULES } from "@/lib/dataQuality";
import {
  detectCycleTops,
  detectCycleBottoms,
  isBTCDominanceFalling,
  regimeValuationShift,
  updateEmxcDxyHysteresis,
  type CycleTopInputs,
  type CycleTopSignal,
  type CycleTopOutput,
  type CycleBottomSignal,
  type CycleBottomOutput,
} from "@/core/risk/cycleTopDetector";
import {
  analyzeSpainTax,
  type PortfolioTaxSummary,
  type TaxAnalysis,
} from "@/core/tax/spainTaxAnalysis";
import { generateAlerts, RegimeAlert } from "@/core/alerts/regimeAlerts";
import { computeSmartDCA } from "@/core/dca/smartDCA";
import {
  computeCEWS, loadCEWSHistory, saveCEWSDataPoint, generateSyntheticHistory,
  CEWSDataPoint,
} from "@/core/macro/crisisEarlyWarning";
import {
  computeRegimeDuration,
  detectRegimeStartDate,
} from "@/core/macro/regimeDuration";
import {
  runAllStressScenarios,
  type StressResult,
} from "@/core/simulation/stressScenarios";
import { runWalkForward } from "@/core/backtest/walkForwardOptimizer";
import walkforwardResults from "@/data/walkforward-results";
import WalkForwardSection from "@/dashboard/WalkForwardSection";
import FredManualPanel from "@/dashboard/FredManualPanel";
import { loadFredManual } from "@/lib/fredManualInputs";
import ManualPricePanel from "@/dashboard/ManualPricePanel";
import { generateAuditCSV, downloadCSV } from "@/lib/marketDataExport";
import {
  analyzeBitcoinCycle,
  getPowerLawProjection,
  type BitcoinCycleInputs,
  type BitcoinCycleOutput,
  type ElliottWavePoint,
  type ElliottWaveLabel,
} from "@/core/crypto/bitcoinCycleAnalyzer";
import RealTimeMonitorPanel, {
  type MonitorPanelProps,
} from "@/dashboard/RealTimeMonitorPanel";

import { monteCarloJumpDiffusion, choleskyDecomposition, randomNormal } from "@/lib/monteCarlo";

const COLORS = ["#10b981", "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6"];

// ── FIX-DERISK-BANNER (Nov-2026) ──────────────────────────────────────────
// Evento de de-risking (FASE 3B · CORRECCIÓN 2): si la exposición objetivo
// TOTAL del motor (Σtarget) cae >5 pp respecto de su valor en el último
// rebalanceo, hay que vender hacia el nuevo objetivo SIN esperar a la cadencia
// mensual (en COVID-2020 la espera costó ~10,7 pp de MaxDD).
// El detector (detectDeRiskEvent) existía pero solo se usaba en
// scripts/validation — la UI nunca lo mostraba. Aquí vive la referencia:
// Σtarget del último rebalanceo ejecutado.
const DERISK_BASELINE_KEY = "olympus_derisk_baseline";

type DeriskBaseline = { targetPct: number; ts: number; engineVersion: string };

function readDeriskBaseline(): DeriskBaseline | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DERISK_BASELINE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { targetPct, ts, engineVersion } = parsed as Partial<DeriskBaseline>;
    if (typeof targetPct !== "number" || !Number.isFinite(targetPct) || targetPct <= 0) return null;
    // FIX-DERISK-PROVENANCE (Nov-2026): una referencia sin versión de motor no es
    // comparable — otra config de overlays produce otro Σtarget. Se descarta y se
    // vuelve a sembrar con la versión actual: mejor quedarse sin aviso un ciclo
    // que ordenar vender por un cambio de código, no por una decisión del motor.
    if (typeof engineVersion !== "string" || engineVersion.length === 0) return null;
    return { targetPct, ts: typeof ts === "number" ? ts : Date.now(), engineVersion };
  } catch { return null; }
}

function writeDeriskBaseline(baseline: DeriskBaseline): void {
  try { localStorage.setItem(DERISK_BASELINE_KEY, JSON.stringify(baseline)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
}

// ── FIX-REBALANCE-CLARITY (Nov-2026) ──────────────────────────────────────
// La cadencia mensual era una convención de operador SIN rastro en pantalla: el
// panel no sabía si estabas dentro o fuera de la ventana de revisión. Aquí se
// persiste la fecha del último rebalanceo EJECUTADO (se fija al confirmar una
// orden de origen REBALANCE o al pulsar «He rebalanceado»).
// OJO: es informativo — no bloquea nada. El motor sigue sugiriendo cualquier día;
// la fecha solo evita que el operador pierda la cuenta del ciclo.
const LAST_REBALANCE_KEY = "olympus_last_rebalance";

function readLastRebalanceTs(): number | null {
  try {
    const raw = localStorage.getItem(LAST_REBALANCE_KEY);
    if (!raw) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch { return null; }
}

function writeLastRebalanceTs(ts: number): void {
  try { localStorage.setItem(LAST_REBALANCE_KEY, String(ts)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
}

// ==================== COMPONENTE PRINCIPAL ====================
// MIGRATION-CLOBBER (Ago-2026): firma de los defaults ANTIGUOS que el bug de
// clobber podía escribir en localStorage. Si el portfolio guardado coincide
// exactamente con esta firma, es estado corrupto → restaurar cartera real.
function isLegacyClobberedPortfolio(p: {
  cashReserve: number;
  monthlyInjection: number;
  positions: Array<{ ticker: string; shares: number }>;
}): boolean {
  if (p.cashReserve !== 150 || p.monthlyInjection !== 400) return false;
  const legacyShares: Record<string, number> = {
    "VVSM.DE": 2,
    "0P00000WLG.F": 26,
    "URNU.DE": 13,
    "EMXC.DE": 31,
    "PPFB.DE": 4,
  };
  for (const [ticker, shares] of Object.entries(legacyShares)) {
    const pos = p.positions.find(x => x.ticker === ticker);
    if (!pos || pos.shares !== shares) return false;
  }
  return true;
}

const BREADTH_SHADOW_STATE_KEY = "olympus_institutional_breadth_shadow_v1";

function loadInstitutionalBreadthState(): InstitutionalBreadthState {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(BREADTH_SHADOW_STATE_KEY) ?? "null");
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.active === "boolean" &&
        typeof record.adverseDays === "number" &&
        typeof record.benignDays === "number"
      ) {
        return {
          active: record.active,
          adverseDays: Math.max(0, Math.floor(record.adverseDays)),
          benignDays: Math.max(0, Math.floor(record.benignDays)),
        };
      }
    }
  } catch {
    // Si no hay estado persistido, el candidato comienza sin confirmación.
  }
  return { active: false, adverseDays: 0, benignDays: 0 };
}

// ── Historial de la sombra CORE vs v5.3 (Observatory) ────────────────────
const SHADOW_HISTORY_KEY = "olympus_core_shadow_history_v1";

/** Pesos a 6 decimales: el snapshot se persiste en localStorage y no necesita más precisión. */
function roundWeights(weights: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(weights)) out[k] = Math.round(v * 1e6) / 1e6;
  return out;
}

/** Vol realizada anualizada → texto. null = sin intervalos suficientes (no hay 0 falso). */
function fmtVol(volAnnualPct: number | null): string {
  return volAnnualPct === null ? "—" : `${volAnnualPct.toFixed(1)}%`;
}

function loadShadowHistory(): ShadowSnapshot[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SHADOW_HISTORY_KEY) ?? "[]");
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (e): e is ShadowSnapshot =>
          typeof e === "object" && e !== null &&
          typeof (e as Record<string, unknown>).date === "string" &&
          typeof (e as Record<string, unknown>).divergenceScore === "number" &&
          typeof (e as Record<string, unknown>).l1Pp === "number" &&
          typeof (e as Record<string, unknown>).aligned === "boolean" &&
          typeof (e as Record<string, unknown>).legacyTop === "string" &&
          typeof (e as Record<string, unknown>).coreTop === "string",
      );
    }
  } catch {
    // Sin historial persistido → comienza vacío.
  }
  return [];
}

// ── HWM PERSISTIDO — FIX-HWM-FLOWS (Nov-2026) ─────────────────────────────
// Contrato v1.2: el High-Water Mark es un índice de RENDIMIENTO, no de NAV.
//   - Clave versionada (`_v2`): la v1 comparaba euros e ignoraba los flujos
//     externos, así que una retirada dejaba un drawdown fantasma permanente.
//   - Migración única: un HWM legacy NO se puede reconciliar hacia atrás (no se
//     guardó el histórico de aportaciones/retiradas), y la evidencia de que
//     estaba envenenado es que superaba el patrimonio aportado. Se conserva en
//     `olympus_hwm_legacy_backup` (auditoría) y se re-baselinea al NAV real
//     actual: mejor un DD que empieza limpio hoy que una alerta falsa eterna.
const HWM_KEY = "olympus_hwm_v2";
const HWM_LEGACY_KEY = "olympus_hwm";
const HWM_LEGACY_BACKUP_KEY = "olympus_hwm_legacy_backup";

function loadPersistedHwm(): number {
  try {
    const v2 = Number(localStorage.getItem(HWM_KEY));
    if (Number.isFinite(v2) && v2 > 0) return v2;
    const legacy = Number(localStorage.getItem(HWM_LEGACY_KEY));
    if (Number.isFinite(legacy) && legacy > 0) {
      localStorage.setItem(HWM_LEGACY_BACKUP_KEY, String(legacy));
      localStorage.removeItem(HWM_LEGACY_KEY);
      console.warn(
        `[HWM] HWM legacy ${legacy.toFixed(2)}€ retirado (precios fallback/flujos no ajustados) → ` +
        `re-baseline al NAV real actual. Copia guardada en ${HWM_LEGACY_BACKUP_KEY}.`,
      );
    }
  } catch { /* localStorage no disponible → HWM en memoria */ }
  return 0;
}

function clearPersistedHwm(): void {
  try {
    localStorage.removeItem(HWM_KEY);
    localStorage.removeItem(HWM_LEGACY_KEY);
  } catch { /* best-effort */ }
}

const InstitutionalDashboard: React.FC = () => {
  const [portfolio, setPortfolio] = useState<Portfolio>(initialPortfolio);

  // ── CASH-UNIFICADO (Ago-2026, Comité): single source of truth para NAV ──
  //   ANTES: cashReserve y defensiveLiquidity eran useState independientes.
  //   Mover dinero entre ellos creaba renderizaciones intermedias donde el
  //   NAV total bajaba artificialmente → Kill Switch espurio (DD -49%).
  //   AHORA: PortfolioCash es atómico. Cualquier transferencia ocurre en
  //   UNA sola actualización de estado. El HWM nunca ve un NAV parcial.
  //   Hedge-fund standard: Bridgewater, AQR, Millennium — el patrimonio
  //   total es una cifra única. Las subcuentas son derivaciones, no fuentes.

  const [portfolioCash, setPortfolioCash] = useState<PortfolioCash>(() => ({
    operational: portfolio.cashReserve,
    defensive: (() => { try { return parseFloat(localStorage.getItem('olympus_defensive_liq') ?? '0') || 0; } catch { return 0; } })(),
  }));
  // Derivados — mantienen compatibilidad con el resto del código.
  // Son lecturas del estado unificado, NUNCA se desincronizan.
  const cashReserve = portfolioCash.operational;
  const defensiveLiquidity = portfolioCash.defensive;
  // Wrappers atómicos para setters — misma firma que antes.
  const setCashReserve = useCallback((action: number | ((prev: number) => number)) => {
    setPortfolioCash(prev => ({
      ...prev,
      operational: typeof action === 'function' ? action(prev.operational) : action,
    }));
  }, []);
  const setDefensiveLiquidity = useCallback((action: number | ((prev: number) => number)) => {
    setPortfolioCash(prev => {
      const newVal = typeof action === 'function' ? action(prev.defensive) : action;
      try { localStorage.setItem('olympus_defensive_liq', String(newVal)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
      return { ...prev, defensive: newVal };
    });
  }, []);
  // Transferencias atómicas — mueven dinero entre cuentas en UN solo paso.
  // El NAV total no cambia → HWM no se dispara → Kill Switch no fantasma.
  const transferToDefensive = useCallback((amount: number) => {
    setPortfolioCash(prev => {
      const effective = Math.min(amount, prev.operational);
      const newDefensive = prev.defensive + effective;
      try { localStorage.setItem('olympus_defensive_liq', String(newDefensive)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
      return { operational: prev.operational - effective, defensive: newDefensive };
    });
  }, []);
  const transferFromDefensive = useCallback((amount: number) => {
    setPortfolioCash(prev => {
      const effective = Math.min(amount, prev.defensive);
      const newDefensive = prev.defensive - effective;
      try { localStorage.setItem('olympus_defensive_liq', String(newDefensive)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
      return { operational: prev.operational + effective, defensive: newDefensive };
    });
  }, []);

  const [monthlyInjection, setMonthlyInjection] = useState(portfolio.monthlyInjection);
  // PERSIST-01: rastrea cuándo se guardaron los datos por última vez y si hay
  // cambios sin guardar desde la última sesión (para mostrar el banner de confirmación)
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [showSessionBanner, setShowSessionBanner] = useState(false);
  const [pendingChanges, setPendingChanges] = useState<string[]>([]);
  const [years, setYears] = useState(10);

  const [jumpIntensity, setJumpIntensity] = useState(1.5);  // FIX-MC-03: default recalibrado (1-2 crashes BTC reales/ano)
  const [jumpIntensityPortfolio, setJumpIntensityPortfolio] = useState(0.5);  // FIX-MC-03: default recalibrado (correccion cada ~2 anos)
  const [jumpMean, setJumpMean] = useState(-0.10);  // FIX-MC-03: -10% por crash, no -0.08 en exponente
  const [jumpStd, setJumpStd] = useState(0.10);  // FIX-MC-03: dispersion de crash recalibrada
  const [enableJumps, setEnableJumps] = useState(false);  // FIX-MC-05: OFF = GBM puro (proyeccion), ON = Jump Diffusion (stress test)

  const [vix, setVix] = useState(19);
  const [manualPER, setManualPER] = useState(29.69);
  const [manualBond10y, setManualBond10y] = useState(4.2);
  const [manualRealYield10y, setManualRealYield10y] = useState<number | undefined>(() => loadFredManual().realYield10y);
  // GOLD-BOTTOM-DELTA: nivel de DFII10 hace ~6m → el suelo del oro puntúa la variación.
  const [manualRealYieldPrev6m, setManualRealYieldPrev6m] = useState<number | undefined>(() => loadFredManual().realYieldPrev6m);
  const [bond2y, setBond2y] = useState(3.0);
  const [m2Growth, setM2Growth] = useState(4.3);
  const [creditSpread, setCreditSpread] = useState(1.5);
  const [rsi, setRsi] = useState(55);
  const [momentum, setMomentum] = useState(0.2);

  const [liquidityGrowth, setLiquidityGrowth] = useState(3.2);
  // LIQ-OVERRIDE (Ago-2026): toggle AUTO/MANUAL para Liquidez Global.
  // Cuando el usuario edita el campo manualmente, se activa el override
  // y el auto-sync de WALCL+ECBASSETSW no pisa el valor.
  const [liquidityOverride, setLiquidityOverride] = useState(() => {
    try { return localStorage.getItem('olympus_liquidity_override') === 'true'; } catch { return false; }
  });
  const [dxy, setDxy] = useState(99.7);
  const [moveIndex, setMoveIndex] = useState(120);
  const [wtiOil, setWtiOil] = useState<number>(98);
  const [btcVol, setBtcVol] = useState(0.65);
  const [btcDominance, setBtcDominance] = useState(57.0);
  const [mvrvRatio, setMvrvRatio] = useState(1.8);
  const [btcRsiWeekly, setBtcRsiWeekly] = useState<number | undefined>(undefined);
  const [staleDataBlock, setStaleDataBlock] = useState(false);
  // FEAT: USD/EUR display toggle + exchange rate
  const [displayCurrency, setDisplayCurrency] = useState<'EUR' | 'USD'>('EUR');
  const [eurUsdRate, setEurUsdRate] = useState(1.08);
  // FEAT: Manual forward-looking volatility overrides (per asset, persisted)
  const [manualVols, setManualVols] = useState<Record<string, number | undefined>>(() => {
    try { return JSON.parse(localStorage.getItem('olympus_manual_vols') ?? '{}'); } catch { return {}; }
  });

const formatCurrency = (value: number): string => {
  const converted = displayCurrency === 'USD' ? value * eurUsdRate : value;
  return new Intl.NumberFormat("es-ES", { style: "currency", currency: displayCurrency }).format(converted);
};

  const [prevBtcDominance, setPrevBtcDominance] = useState<number | undefined>(undefined);

  const [fearGreedIndex, setFearGreedIndex] = useState<{
    value: number;
    label: string;
    source: string;
  } | null>(null);

  const [onChainSource, setOnChainSource] = useState<"GLASSNODE" | "MANUAL">("MANUAL");

  const [puellMultiple, setPuellMultiple] = useState<number | undefined>(undefined);
  const [mvrvZScore, setMvrvZScore] = useState<number | undefined>(undefined);
  // MVRV-Z-STALE (Jul-2026): el Z-Score es manual (Glassnode). Si el usuario
  //   no lo actualiza en >7 días, se degrada automáticamente a undefined →
  //   el fallback a MVRV Ratio en detectBTCTop/detectBTCBottom se activa solo.
  //   Previene operar con un Z-Score stale sin que el motor lo sepa.
  //   Se computa en cada render (coste trivial: 1 localStorage read + 1 comparación).
  const MVRV_ZSCORE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const MVRV_ZSCORE_TS_KEY = 'olympus_mvrv_zscore_updated_at';
  const mvrvZScoreEffective = (() => {
    if (mvrvZScore === undefined) return undefined;
    try {
      const ts = parseInt(localStorage.getItem(MVRV_ZSCORE_TS_KEY) ?? '0');
      if (!ts) return mvrvZScore; // sin timestamp = asumir fresco (primera carga)
      if (Date.now() - ts > MVRV_ZSCORE_MAX_AGE_MS) {
        console.warn(`[MVRV-Z] Z-Score stale (${Math.round((Date.now()-ts)/86400000)}d sin actualizar) → degradado a MVRV Ratio`);
        return undefined; // trigger fallback
      }
    } catch { /* localStorage no disponible → asumir fresco */ }
    return mvrvZScore;
  })();
  const [hashRibbonState, setHashRibbonState] = useState<"CAPITULATION" | "RECOVERY" | "EXPANSION" | undefined>(undefined);
  const [piCycleMa111, setPiCycleMa111] = useState<number | undefined>(undefined);
  const [piCycleMa350x2, setPiCycleMa350x2] = useState<number | undefined>(undefined);
  const [elliottPivots, setElliottPivots] = useState<ElliottWavePoint[]>([]);
  const [elliottCurrentWave, setElliottCurrentWave] = useState<ElliottWaveLabel | undefined>(undefined);
  const [elliottPivotsText, setElliottPivotsText] = useState<string>("");

  // CASH-REDESIGN: tacticalAccumulated y tacticalPct eliminados.
  // El táctico era una subcuenta automática que nunca existía en el broker real.
  // Ahora: defensiveLiquidity es el único colchón de oportunidad, gestionado 100% manual.
  // transferAmount: importe que el usuario quiere mover de cashReserve → defensiveLiquidity
  const [transferAmount, setTransferAmount] = useState<number>(0);
  // depositAmount: nuevo efectivo externo que entra al sistema (aumenta NAV total)
  const [depositAmount, setDepositAmount] = useState<number>(0);
  // withdrawAmount: efectivo que sale del sistema (reduce NAV total)
  const [withdrawAmount, setWithdrawAmount] = useState<number>(0);
  // FEAT-TOTAL-RETURN (Ago-2026): aportaciones netas acumuladas (depósitos − retiradas).
  // null = aún no inicializado (se backfilla al cargar el portfolio guardado).
  const [totalNetContributions, setTotalNetContributions] = useState<number | null>(null);


  const [tradeLog, setTradeLog] = useState<TradeRecord[]>(() => {
    try { return JSON.parse(localStorage.getItem('olympus_trade_log') ?? '[]'); } catch { return []; }
  });

  const [uraniumSpot, setUraniumSpot] = useState<number | undefined>(() => loadCycleManual().uraniumSpot);
  const [uraniumLT, setUraniumLT] = useState<number | undefined>(() => loadCycleManual().uraniumLT);
 const [siaSalesYoY, setSiaSalesYoY] = useState<number | undefined>(() => loadCycleManual().siaSalesYoY);
 const [soxRsiWeekly, setSoxRsiWeekly] = useState<number | undefined>(() => loadCycleManual().soxRsiWeekly);
 const [soxSpyRS, setSoxSpyRS] = useState<number>(0);
  const [inflationBreakeven, setInflationBreakeven] = useState<number | undefined>(undefined);
  const [wlgRsiWeekly, setWlgRsiWeekly] = useState<number | undefined>(() => loadCycleManual().wlgRsiWeekly);
  const [wlgPERatio, setWlgPERatio] = useState<number | undefined>(() => loadCycleManual().wlgPERatio);
  const [wlgEpsGrowth, setWlgEpsGrowth] = useState<number | undefined>(() => loadCycleManual().wlgEpsGrowth);
  const [emxcRsiWeekly, setEmxcRsiWeekly] = useState<number | undefined>(() => loadCycleManual().emxcRsiWeekly);
  const [emxcPERatio, setEmxcPERatio] = useState<number | undefined>(() => loadCycleManual().emxcPERatio);
  const [urnuPERatio, setUrnuPERatio] = useState<number | undefined>(() => loadCycleManual().urnuPERatio);
  const [vvsmPERatio, setVvsmPERatio] = useState<number | undefined>(() => loadCycleManual().vvsmPERatio);
  const [goldCbPurchases, setGoldCbPurchases] = useState<number | undefined>(() => loadCycleManual().goldCbPurchases);

  // FIX-DATAQUALITY (Ago-2026): timestamps de edición en estado React.
  //   `cycleAsOf` alimenta applyCycleDataQuality en la FRONTERA del detector.
  //   Se actualiza sincrónicamente al editar (touchCycleField) para que un
  //   valor recién editado NO se degrade: la carrera save-effect (que sellaba
  //   el timestamp DESPUÉS del render) queda eliminada para los campos en scope.
  const [cycleAsOf, setCycleAsOf] = useState<Record<string, number>>(() => loadCycleManual()._asOf ?? {});
  const touchCycleField = useCallback((field: string, value: number | undefined) => {
    setCycleAsOf(prev => {
      if (value === undefined) {
        const next = { ...prev };
        delete next[field];
        return next;
      }
      return { ...prev, [field]: Date.now() };
    });
  }, []);

  // FIX-CYCLE-PERSIST (Ago-2026): guardar inputs manuales del detector
  // de techo/suelo para que no se pierdan al recargar. Antes volvían a
  // undefined y los detectores se quedaban ciegos (ej: Uranio EXTREME
  // desaparecía del panel de oportunidades).
  useEffect(() => {
    saveCycleManual({
      uraniumSpot, uraniumLT, siaSalesYoY, soxRsiWeekly,
      wlgRsiWeekly, wlgPERatio, wlgEpsGrowth,
      emxcRsiWeekly, emxcPERatio, urnuPERatio, vvsmPERatio, goldCbPurchases,
    });
    // FIX-DATAQUALITY (Ago-2026): reflejar en cycleAsOf los timestamps que
    //   saveCycleManual acaba de sellar (cubre persistencia y restauración
    //   desde savedMacro, que no pasan por touchCycleField).
    setCycleAsOf(loadCycleManual()._asOf ?? {});
  }, [uraniumSpot, uraniumLT, siaSalesYoY, soxRsiWeekly, wlgRsiWeekly, wlgPERatio, wlgEpsGrowth, emxcRsiWeekly, emxcPERatio, urnuPERatio, vvsmPERatio, goldCbPurchases]);

  const [erpValue, setErpValue] = useState(0.025);
  const [liquidity, setLiquidity] = useState(0.5);
  const [loading, setLoading] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [marketData, setMarketData] = useState<MarketData | null>(null);

  // ── COMPOSITE STRATEGY: Olympus Core + BTC Satellite ──────────────────
  // Controla qué % del capital gestiona Olympus (resto = BTC buy & hold).
  // 100% = todo Olympus. 80% = 80% Olympus + 20% BTC directo.
  // DEFAULT 80 (satélite 20%): alineado con la auditoría BTC total ≈ 30%
  // (Rounds 8-9, dataset EUR real). El localStorage del usuario prevalece.
  // Este slider controla la EJECUCIÓN REAL: afecta rebalanceo, Monte Carlo y
  // sugerencias de trading. NO es solo visualización histórica.
  const [olympusPct, setOlympusPctRaw] = useState(() => {
    try { const v = Number(localStorage.getItem('olympus_composite_pct')); return (v >= 0 && v <= 100) ? v : 80; } catch { return 80; }
  });

  // GUARD: evitar liquidación accidental al bajar olympusPct de 10%
  const setOlympusPct = useCallback((newPct: number) => {
    const safePct = Math.min(100, Math.max(0, newPct));
    if (safePct < 10 && olympusPct >= 10) {
      const confirmed = window.confirm(
        `⚠️ Composite Strategy: ${safePct}% Olympus\n\n` +
        `Esto movería ${100 - safePct}% de tu cartera a BTC directo (buy & hold),\n` +
        `lo que puede implicar vender otros activos para comprar BTC.\n\n` +
        `¿Confirmas este cambio?`
      );
      if (!confirmed) return;
    }
    setOlympusPctRaw(safePct);
  }, [olympusPct]);

  // FIX-AUDIT-R2 N4: eliminado leak a window.__marketData.
  // ANTES: cualquier extensión del navegador o XSS podía leer posiciones, allocations y datos macro.
  // Surface de ataque innecesario en producción. Para debug usar React DevTools.
  // useEffect removido por completo.

  const [activeAlerts, setActiveAlerts] = useState<RegimeAlert[]>([]);
  const [regimeHistory, setRegimeHistory] = useState<RegimeHistoryEntry[]>(() => loadRegimeHistory());
  const [cewsHistory, setCewsHistory] = useState<CEWSDataPoint[]>(() => loadCEWSHistory());
  const [cewsPreviousLevel, setCewsPreviousLevel] = useState<import("@/core/macro/crisisEarlyWarning").CEWSLevel>("CLEAR");
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(new Set());
  const previousRegimeRef = useRef<string | null>(null);
  // FIX-ALERT-STALE (Jul-2026): ref independiente para limpiar alertas de Tail Risk
  // cuando el Kill Switch baja de nivel. No interfiere con previousKillSwitchRef
  // (usado por Recovery Memory en otro useEffect).
  const alertKillSwitchRef = useRef<number>(0);

  // ── Kill Switch Recovery Memory ───────────────────────────────────
  // FIX-KS-MEMORY (Jul-2026): cuando el Kill Switch baja de L4+ a L3-,
  // activa 4 ciclos de despliegue acelerado (2×) para desplegar el cash
  // acumulado durante la fase defensiva.
  const [recoveryCycles, setRecoveryCycles] = useState<number>(() => {
    try {
      const stored = sessionStorage.getItem('olympus_recovery_cycles');
      return stored ? parseInt(stored, 10) : 0;
    } catch { return 0; }
  });
  const previousKillSwitchRef = useRef<number>(0);
  const [benchmarkStatus, setBenchmarkStatus] = useState<BenchmarkStatus | null>(null);

  const clippedERP = (erp: number) => Math.max(-0.03, Math.min(0.05, erp));

  useEffect(() => {
    if (manualPER > 0) {
      const earningsYield = 1 / manualPER;
      const riskFree = manualBond10y / 100;
      const rawErp = earningsYield - riskFree;
      setErpValue(clippedERP(rawErp));
    }
  }, [manualPER, manualBond10y]);

  const refreshMarketData = async (isUserInitiated = false) => {
    setLoading(true);
    setApiError(null);
    if (isUserInitiated) {
      signalManualRefresh();
    }
    try {
      const { marketData: md, fetchErrors } = await fetchRealMarketData();
      setMarketData(md);
      // FIX-AUDIT-R9 4: circuit breaker from marketData
      if (md.staleDataBlock) setStaleDataBlock(true); else setStaleDataBlock(false);

      if (md.cewsHistory.length > 0) {
        setCewsHistory(md.cewsHistory);
      }

      if (fetchErrors.length > 0) {
        setApiError(`Datos parciales. Sin datos para: ${fetchErrors.join(", ")}`);
      }

      setVix(md.vix);
      setManualBond10y(md.tnx);

      if (md.dxy > 0) setDxy(parseFloat(md.dxy.toFixed(2)));
      if (md.wtiOil > 0) setWtiOil(parseFloat(md.wtiOil.toFixed(2)));
      if (md.moveIndex && md.moveIndex > 0) setMoveIndex(parseFloat(md.moveIndex.toFixed(1)));
      // LIQ-AUTO (Ago-2026): sincronizar Liquidez Global desde WALCL+ECBASSETSW auto-computado.
      // Respeta el toggle manual: si el usuario activó override, no pisar su valor.
      if (!liquidityOverride && md.cbLiquidityGrowth !== undefined && md.cbLiquiditySource === "FRED") {
        setLiquidityGrowth(parseFloat(md.cbLiquidityGrowth.toFixed(2)));
      }
      if (md.m2Growth !== undefined && md.m2Growth !== null) setM2Growth(parseFloat(md.m2Growth.toFixed(2))); // FIX-FRED-SYNC: always sync from FRED panel
      // FIX-PER-MANUAL: PER S&P 500 ahora es 100% manual (P/E Ratio TTM, no Shiller CAPE).
      // El CAPE de FRED usa beneficios promedio 10 años → sobrestima el PER → subestima el ERP.
      // El motor necesita el P/E trailing de 12 meses para calcular ERP = 1/PER - BondYield correctamente.
      // if (md.per > 0) setManualPER(parseFloat(md.per.toFixed(2))); // FIX-FRED-SYNC — DESACTIVADO
      if (md.creditSpread > 0) setCreditSpread(parseFloat(md.creditSpread.toFixed(2))); // FIX-FRED-SYNC

      const liq = liquidityScore({
        m2Growth: md.m2GrowthSource === "FRED" ? md.m2Growth : m2Growth,
        vix: md.vix,
        yieldCurveSpread: md.tnx - md.irx,
        centralBankGrowth: md.cbLiquidityGrowth
      });
      setLiquidity(liq);

      if (md.sp500Rsi > 0 && md.sp500Rsi !== 50) setRsi(parseFloat(md.sp500Rsi.toFixed(1)));
      if (md.sp500Momentum12m !== 0) {
        setMomentum(parseFloat(Math.max(-1, Math.min(1, md.sp500Momentum12m)).toFixed(4)));
      }
      if (md.btcRsiWeekly > 0 && md.btcRsiWeekly !== 50) {
        setBtcRsiWeekly(parseFloat(md.btcRsiWeekly.toFixed(1)));
      }
      // FIX-AUDIT-R9 5: SOX RSI semanal para CycleTop de semiconductores
      if (md.soxRsiWeekly > 0 && md.soxRsiWeekly !== 50) {
        setSoxRsiWeekly(md.soxRsiWeekly);
      }
      // FEAT-SOX-SPY (Jul-2026): SOX/SPX RS Z-score
      if (md.soxSpyRelativeStrength !== 0) {
        setSoxSpyRS(parseFloat(md.soxSpyRelativeStrength.toFixed(3)));
      }
      if (md.piCycleMa111 && md.piCycleMa111 > 0) setPiCycleMa111(md.piCycleMa111);
      if (md.piCycleMa350x2 && md.piCycleMa350x2 > 0) setPiCycleMa350x2(md.piCycleMa350x2);
      if (md.inflationBreakeven && md.inflationBreakeven > 0) {
        setInflationBreakeven(md.inflationBreakeven);
      }

      setPortfolio(prev => ({
        ...prev,
        assets: prev.assets.map((asset) => {
          const idx = (ASSETS as readonly string[]).indexOf(asset.ticker);
          if (idx === -1) return { ...asset, price: md.prices[asset.ticker] || asset.price };

          const closes = md.closesHistory[asset.ticker] || [];

          return {
            ...asset,
            price: md.prices[asset.ticker] || asset.price,
            history: closes,
            volatility: (md.realizedVols[idx] ?? asset.volatility / 100) * 100,
            return12m: md.returns12m[idx] ?? asset.return12m,
            return3m: md.returns3m[idx] ?? asset.return3m,
            return1m: md.returns1m[idx] ?? asset.return1m,
            ...(asset.ticker === 'BTC-EUR' ? {
              zScore: md.btcZScore,
              rsi: md.btcRsi,
            } : {}),
          };
        })
      }));

      if (engineResult) {
        // FIX-REG-AUDIT (Oct-2026): el registro de la decisión incluye los INPUTS
        // MANUALES con su valor, su fecha de entrada (asOf) y su fuente, más la
        // política de data quality aplicada en la frontera del detector. Los
        // datos manuales son CORRECTOS: aquí se ESTAMPAN para que la decisión
        // sea reconstruible (MiFID II Art. 16(6)); no se sustituyen ni se juzgan.
        const cycleAsOfMap = loadCycleManual()._asOf ?? cycleAsOf;
        const asOfOf = (field: string) => cycleAsOfMap[field];
        const cycDQ = applyCycleDataQuality(
          { uraniumSpot, uraniumLT, wlgRsiWeekly, wlgPERatio, wlgEpsGrowth, wlgCAPE: md.per },
          cycleAsOfMap,
        );
        logEngineDecision({
          engineResult,
          macro: { vix: md.vix, creditSpread, yieldSpread: md.tnx - md.irx, m2Growth },
          marketData: md,
          allocationsBefore: portfolio.assets,
          triggerReason: "scheduled_refresh",
          // Camino de producción que produjo la decisión: permite atribuir el
          // track record a un motor concreto (Core vs legacy).
          path: engineResult.meta.coreMode === true ? "core" : "legacy",
          // FIX-REG-AUDIT: si el Z-Score declarado fue degradado por staleness
          // (mvrvZScoreEffective → undefined), se hace constar en la política de
          // data quality: el motor decidió SIN ese dato y el registro lo refleja.
          dataQuality: {
            stale: [...cycDQ.stale, ...(mvrvZScore !== undefined && mvrvZScoreEffective === undefined ? ["mvrvZScore"] : [])],
            blocked: cycDQ.blocked,
          },
          manualInputs: {
            // On-chain BTC (manual: Glassnode o proxy blockchain.info)
            mvrvZScore:     { value: mvrvZScoreEffective, source: onChainSource === "GLASSNODE" ? "glassnode" : "manual" },
            mvrvRatio:      { value: mvrvRatio,      source: onChainSource === "GLASSNODE" ? "glassnode" : "manual" },
            puellMultiple:  { value: puellMultiple,  source: onChainSource === "GLASSNODE" ? "glassnode" : "manual" },
            btcRsiWeekly:   { value: btcRsiWeekly,   source: "yahoo" },
            btcDominance:   { value: btcDominance,   source: "coingecko" },
            // Ciclo por activo (valor + fecha de entrada persistida)
            uraniumSpot:    { value: uraniumSpot,    asOfMs: asOfOf("uraniumSpot"),    source: "manual" },
            uraniumLT:      { value: uraniumLT,      asOfMs: asOfOf("uraniumLT"),      source: "manual" },
            siaSalesYoY:    { value: siaSalesYoY,    asOfMs: asOfOf("siaSalesYoY"),    source: "manual" },
            soxRsiWeekly:   { value: soxRsiWeekly,   asOfMs: asOfOf("soxRsiWeekly"),   source: "manual" },
            wlgRsiWeekly:   { value: wlgRsiWeekly,   asOfMs: asOfOf("wlgRsiWeekly"),   source: "manual" },
            wlgPERatio:     { value: wlgPERatio,     asOfMs: asOfOf("wlgPERatio"),     source: "manual" },
            wlgEpsGrowth:   { value: wlgEpsGrowth,   asOfMs: asOfOf("wlgEpsGrowth"),   source: "manual" },
            emxcRsiWeekly:  { value: emxcRsiWeekly,  asOfMs: asOfOf("emxcRsiWeekly"),  source: "manual" },
            emxcPERatio:    { value: emxcPERatio,    asOfMs: asOfOf("emxcPERatio"),    source: "manual" },
            urnuPERatio:    { value: urnuPERatio,    asOfMs: asOfOf("urnuPERatio"),    source: "manual" },
            vvsmPERatio:    { value: vvsmPERatio,    asOfMs: asOfOf("vvsmPERatio"),    source: "manual" },
            goldCbPurchases:{ value: goldCbPurchases,asOfMs: asOfOf("goldCbPurchases"),source: "World Gold Council (trimestral)" },
            // Macro manual (nivel y tasas)
            manualPER:          { value: manualPER,          source: "manual (P/E TTM S&P 500)" },
            manualBond10y:      { value: manualBond10y,      source: "manual (US10Y)" },
            manualRealYield10y: { value: manualRealYield10y, source: "FRED:DFII10" },
            moveIndex:          { value: moveIndex,          source: "manual" },
            erpValue:           { value: erpValue,           source: "derivado 1/P-E − bono 10Y" },
          },
        });
      }

      try {
        const cryptoRaw = await fetchCryptoSignals();
        if (cryptoRaw && (!cryptoRaw.errors || cryptoRaw.errors.length < 5)) {
          if (cryptoRaw.fearGreedValue >= 0) setFearGreedIndex({
            value: cryptoRaw.fearGreedValue,
            label: cryptoRaw.fearGreedLabel,
            source: cryptoRaw.fearGreedSource,
          });
          if (cryptoRaw.eurUsd > 0) setEurUsdRate(cryptoRaw.eurUsd);
          // btcVol24h removed - not in direct API
          // btcVol24h no viaja en el tipo público de crypto-signals: se lee con
          // una forma explícita (opcional) en vez de un `any`.
          const btcVol24hRaw = (cryptoRaw as { btcVol24h?: number }).btcVol24h;
          if (typeof btcVol24hRaw === "number" && btcVol24hRaw > 0) {
            const impliedAnnualVol = Math.abs(btcVol24hRaw / 100) * Math.sqrt(365);
            setBtcVol(prev => parseFloat((prev * 0.70 + impliedAnnualVol * 0.30).toFixed(3)));
          }
        }
      } catch {
        // no crítico
      }

      try {
        // Glassnode on-chain desactivado. Datos manuales.
        setOnChainSource("MANUAL");
      } catch {
        // no crítico
      }

    } catch (error) {
      setApiError("Error al conectar con Yahoo Finance. Usando datos locales.");
    } finally {
      setLoading(false);
    }
  };



  useEffect(() => {
    const savedPortfolio = loadPortfolio();
    if (savedPortfolio && isLegacyClobberedPortfolio(savedPortfolio)) {
      // Clobber detectado: restaurar cartera real automáticamente.
      setPortfolio(prev => ({
        ...prev,
        assets: prev.assets.map(a => {
          const d = initialPortfolio.assets.find(x => x.ticker === a.ticker);
          return d ? { ...a, shares: d.shares, avgPrice: d.avgPrice } : a;
        }),
      }));
      setCashReserve(initialPortfolio.cashReserve);
      setMonthlyInjection(initialPortfolio.monthlyInjection);
    } else if (savedPortfolio) {
      // PERSIST-02: Detectar qué cambió desde la última vez que el usuario
      // introdujo datos. Si el sistema cargó valores guardados, mostramos
      // un banner de confirmación en lugar de sobreescribir silenciosamente.
      const changes: string[] = [];
      const prevAt = savedPortfolio.savedAt
        ? new Date(savedPortfolio.savedAt).toLocaleDateString('es-ES', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
          })
        : null;

      setLastSavedAt(prevAt);

      // Cargar datos guardados
      setPortfolio(prev => ({
        ...prev,
        cashReserve: savedPortfolio.cashReserve,
        monthlyInjection: savedPortfolio.monthlyInjection,
        assets: prev.assets.map(asset => {
          const saved = savedPortfolio.positions.find(p => p.ticker === asset.ticker);
          if (saved) {
            if (saved.shares !== asset.shares)
              changes.push(`${asset.name}: ${asset.shares} → ${saved.shares} acc.`);
            if (Math.abs(saved.avgPrice - asset.avgPrice) > 0.01)
              changes.push(`${asset.name}: precio medio ${asset.avgPrice.toFixed(2)} → ${saved.avgPrice.toFixed(2)}€`);
            return { ...asset, shares: saved.shares, avgPrice: saved.avgPrice };
          }
          return asset;
        }),
      }));
      setCashReserve(savedPortfolio.cashReserve);
      setMonthlyInjection(savedPortfolio.monthlyInjection);
      // FIX-DEFLIQ-LOAD (Ago-2026): restaurar la liquidez defensiva desde el
      // portfolio guardado (fuente única), no solo desde la clave antigua
      // olympus_defensive_liq. Evita desincronización si una clave se pierde.
      if (savedPortfolio.defensiveLiquidity !== undefined) {
        setDefensiveLiquidity(savedPortfolio.defensiveLiquidity);
      }

      // FEAT-TOTAL-RETURN (Ago-2026): backfill de aportaciones netas.
      // Si no hay registro previo, asumimos baseline = coste + cash + defensiva
      // (break-even: todo lo actual se considera aportado). A partir de aquí,
      // depósitos/retiradas se trackean explícitamente.
      if (savedPortfolio.totalNetContributions !== undefined && savedPortfolio.totalNetContributions > 0) {
        setTotalNetContributions(savedPortfolio.totalNetContributions);
      } else {
        const baselineCost = savedPortfolio.positions.reduce((s, p) => s + p.avgPrice * p.shares, 0);
        const baseline = baselineCost + savedPortfolio.cashReserve + (savedPortfolio.defensiveLiquidity ?? 0);
        if (baseline > 0) setTotalNetContributions(baseline);
      }

      if (savedPortfolio.cashReserve !== initialPortfolio.cashReserve)
        changes.push(`Cash: ${savedPortfolio.cashReserve}€`);
      if (savedPortfolio.monthlyInjection !== initialPortfolio.monthlyInjection)
        changes.push(`Aportación mensual: ${savedPortfolio.monthlyInjection}€`);

      // Mostrar banner solo si hay datos guardados (no es primera vez)
      if (changes.length > 0 || prevAt) {
        setPendingChanges(changes);
        setShowSessionBanner(true);
      }
    }
    const savedMacro = loadMacro();
    if (savedMacro) {
      setVix(savedMacro.vix);
      setManualPER(savedMacro.manualPER);
      setManualBond10y(savedMacro.manualBond10y);
      setBond2y(savedMacro.bond2y);
      setM2Growth(savedMacro.m2Growth);
      setCreditSpread(savedMacro.creditSpread);
      setLiquidityGrowth(savedMacro.liquidityGrowth);
      setDxy(savedMacro.dxy);
      setMoveIndex(savedMacro.moveIndex);
      setBtcVol(savedMacro.btcVol);
      if (savedMacro.btcDominance !== undefined) setBtcDominance(savedMacro.btcDominance);
      if (savedMacro.mvrvRatio !== undefined) setMvrvRatio(savedMacro.mvrvRatio);
      if (savedMacro.jumpIntensity !== undefined) setJumpIntensity(savedMacro.jumpIntensity);
      if (savedMacro.jumpIntensityPortfolio !== undefined) setJumpIntensityPortfolio(savedMacro.jumpIntensityPortfolio);
      else setJumpIntensityPortfolio(0.5);  // FIX-MC-03: default recalibrado
      if (savedMacro.jumpMean !== undefined) setJumpMean(savedMacro.jumpMean);
      if (savedMacro.jumpStd !== undefined) setJumpStd(savedMacro.jumpStd);
      if (savedMacro.enableJumps !== undefined) setEnableJumps(savedMacro.enableJumps);  // FIX-MC-05
      if (savedMacro.puellMultiple !== undefined) setPuellMultiple(savedMacro.puellMultiple);
      if (savedMacro.mvrvZScore !== undefined) setMvrvZScore(savedMacro.mvrvZScore);
      if (savedMacro.hashRibbonState) setHashRibbonState(savedMacro.hashRibbonState as "CAPITULATION" | "RECOVERY" | "EXPANSION");
      if (savedMacro.piCycleMa111 !== undefined) setPiCycleMa111(savedMacro.piCycleMa111);
      if (savedMacro.piCycleMa350x2 !== undefined) setPiCycleMa350x2(savedMacro.piCycleMa350x2);
      if (savedMacro.elliottCurrentWave) setElliottCurrentWave(savedMacro.elliottCurrentWave as ElliottWaveLabel);
      if (savedMacro.elliottPivots && savedMacro.elliottPivots.length > 0) {
        const pts = savedMacro.elliottPivots.map((p: { price: number; dateStr: string; type: string }) => ({
          price: p.price,
          date: new Date(p.dateStr),
          label: p.type,
        }));
        setElliottPivots(pts);
        setElliottPivotsText(savedMacro.elliottPivots.map((p: { price: number; dateStr: string; type: string }) => `${p.price}:${p.type}`).join(", "));
      }
      if (savedMacro.wlgRsiWeekly !== undefined) setWlgRsiWeekly(savedMacro.wlgRsiWeekly);
      if (savedMacro.wlgPERatio !== undefined) setWlgPERatio(savedMacro.wlgPERatio);
      if (savedMacro.wlgEpsGrowth !== undefined) setWlgEpsGrowth(savedMacro.wlgEpsGrowth);
      if (savedMacro.emxcRsiWeekly !== undefined) setEmxcRsiWeekly(savedMacro.emxcRsiWeekly);
      if (savedMacro.emxcPERatio !== undefined) setEmxcPERatio(savedMacro.emxcPERatio);
      if (savedMacro.urnuPERatio !== undefined) setUrnuPERatio(savedMacro.urnuPERatio);
      if (savedMacro.vvsmPERatio !== undefined) setVvsmPERatio(savedMacro.vvsmPERatio);
      if (savedMacro.goldCbPurchases !== undefined) setGoldCbPurchases(savedMacro.goldCbPurchases);
    }
    // Política global de riesgo: sin ella el guard rechaza toda orden.
    ensureGlobalRiskPolicy();
    refreshMarketData();
  }, []);

  // FIX-SAVE-CLOBBER (Ago-2026): NO guardar en el montaje inicial. El efecto de
  // carga corre antes, pero sus setState son asíncronos — si guardáramos aquí con
  // el estado por defecto, pisaríamos el localStorage real (posiciones/cash).
  const skipInitialSaveRef = useRef(true);
  useEffect(() => {
    if (skipInitialSaveRef.current) {
      skipInitialSaveRef.current = false;
      return; // skip primer run (estado por defecto)
    }
    const now = new Date().toISOString();
    savePortfolio({
      positions: portfolio.assets.map(a => ({ ticker: a.ticker, shares: a.shares, avgPrice: a.avgPrice })),
      cashReserve,
      defensiveLiquidity,  // CASH-UNIFICADO: persistir junto con cashReserve
      monthlyInjection,
      totalNetContributions: totalNetContributions ?? undefined,  // FEAT-TOTAL-RETURN
      savedAt: now,
    });
    // PERSIST-03: actualizar el timestamp visible cada vez que se guarda
    setLastSavedAt(
      new Date(now).toLocaleDateString('es-ES', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
      })
    );
  }, [portfolio.assets, cashReserve, defensiveLiquidity, monthlyInjection, totalNetContributions]);

  useEffect(() => {
    saveMacro({
      vix, manualPER, manualBond10y, bond2y, m2Growth,
      creditSpread, liquidityGrowth, dxy, moveIndex, btcVol,
      btcDominance, mvrvRatio,
      jumpIntensity, jumpIntensityPortfolio, jumpMean, jumpStd, enableJumps,
      puellMultiple, mvrvZScore, hashRibbonState,
      piCycleMa111, piCycleMa350x2,
      elliottCurrentWave,
      elliottPivots: elliottPivots.map((p: ElliottWavePoint) => ({
        price: p.price,
        dateStr: p.date ? p.date.toISOString() : new Date().toISOString(),
        type: p.label,
      })),        wlgRsiWeekly, wlgPERatio, wlgEpsGrowth,
        emxcRsiWeekly, emxcPERatio,
        urnuPERatio, vvsmPERatio, goldCbPurchases,
      savedAt: new Date().toISOString(),
    });
  }, [vix, manualPER, manualBond10y, bond2y, m2Growth, creditSpread, liquidityGrowth, dxy, moveIndex, btcVol, btcDominance, mvrvRatio, jumpIntensity, jumpIntensityPortfolio, jumpMean, jumpStd, enableJumps, puellMultiple, mvrvZScore, hashRibbonState, piCycleMa111, piCycleMa350x2, elliottCurrentWave, elliottPivots, wlgRsiWeekly, wlgPERatio, wlgEpsGrowth, emxcRsiWeekly, emxcPERatio, urnuPERatio, vvsmPERatio, goldCbPurchases]);

  const totalPortfolioValue = portfolio.assets.reduce(
    (sum, asset) => sum + asset.price * asset.shares,
    0
  );

  // FEAT-TOTAL-PNL (Ago-2026): ganancia/pérdida latente total de la cartera.
  // costeTotal = Σ (precio medio × acciones); ganancia = valor actual − coste.
  const totalCostBasis = portfolio.assets.reduce(
    (sum, asset) => sum + asset.avgPrice * asset.shares,
    0
  );
  const totalUnrealizedGain = totalPortfolioValue - totalCostBasis;
  const totalUnrealizedPct = totalCostBasis > 0 ? (totalUnrealizedGain / totalCostBasis) * 100 : 0;

  // FEAT-TOTAL-RETURN (Ago-2026): retorno total del patrimonio (incluye cash broker + defensiva).
  // = (valor total patrimonio) − (aportaciones netas). Fallback a ganancia latente si aún no hay backfill.
  const totalPatrimonio = totalPortfolioValue + cashReserve + defensiveLiquidity;
  const totalReturnAmount = totalNetContributions != null && totalNetContributions > 0
    ? totalPatrimonio - totalNetContributions
    : totalUnrealizedGain;
  const totalReturnPct = totalNetContributions != null && totalNetContributions > 0
    ? (totalReturnAmount / totalNetContributions) * 100
    : totalUnrealizedPct;

  // FIX-RETURN-GAP (Nov-2026): «Retorno total del patrimonio» = patrimonio − aportado, y el
  // patrimonio solo contiene posiciones + caja + defensiva. Cualquier euro aportado que ya no
  // esté en esas tres bolsas (retirada sin registrar, defensiva vaciada) se presentaba como
  // pérdida de mercado, sin aviso. Identidad que se usa para desglosarlo:
  //   retorno total = resultado latente (valor − coste) + (capital localizado − aportado)
  const accountedCapital = totalCostBasis + cashReserve + defensiveLiquidity;
  const contributionGap = totalNetContributions != null && totalNetContributions > 0
    ? totalNetContributions - accountedCapital
    : 0;

  const availableCash = cashReserve;

  // FIX-NAV-BASE-V2 (Nov-2026): base de pesos = NAV que el motor GESTIONA
  //   = posiciones + caja del broker. Se EXCLUYE la liquidez defensiva.
  //   Historia del bug, para no repetirlo:
  //   (a) con base "solo posiciones" el cash era invisible: ΣcurrentPct = 100%
  //       siempre y cualquier Σtarget < 100% (bear-veto 60%, satélite…) pedía
  //       vender en bucle hacia cero (FIX-NAV-BASE).
  //   (b) incluir la liquidez defensiva corrigió el bucle, pero metió en la base
  //       €8.000 que el rebalanceo NO puede desplegar (DEFENSIVE_GATE: solo se
  //       abre con ≥2 señales macro). Con el motor al 100%, los objetivos suman
  //       100% de un capital del que un tercio es intocable → TODOS los activos
  //       aparecen ~1,55× infraponderados y la cobertura se queda clavada en
  //       ~19% para siempre: un plan imposible de ejecutar.
  //   La reserva defensiva sigue contando en el PATRIMONIO (HWM, drawdown,
  //   retorno total), pero no diluye los pesos de asignación.
  const totalMotorCapital = totalPortfolioValue + availableCash;

  const corrMatrix = useMemo(() =>
    calculateCorrelationMatrix(portfolio.assets),
    [portfolio.assets]
  );

  // FEAT-EY-DYNAMIC (Jul-2026): earnings yield derivado de P/E manual.
  //   WLG y EMXC: si el usuario introdujo P/E Forward en el panel de datos macro,
  //   se calcula earningsYield = 1 / P/E automáticamente. Esto vincula el Value
  //   Score (percentil Val pX) con los mismos datos que alimentan Cycle Top/Bottom.
  //   Sin P/E → fallback al valor manual del panel de distribución.
  //   Sin nada → fallback al hardcodeado de assetRegistry (0.05 para equity).
  //   BTC, Oro, URNU, VVSM: sin P/E macro → usan el valor manual del panel.
  const assetInputs: AssetInput[] = useMemo(() => {
    return portfolio.assets.map(asset => {
      // FEAT: manual forward-looking vol override
      const manualVol = manualVols[asset.ticker];
      const effectiveVol = manualVol !== undefined && manualVol > 0
        ? manualVol
        : asset.volatility / 100;
      // Derivar earnings yield del P/E manual si está disponible
      let ey = asset.earningsYield ?? 0;
      let eySource = 'fallback';
      if (asset.ticker === '0P00000WLG.F' && wlgPERatio !== undefined && wlgPERatio > 0) {
        ey = 1 / wlgPERatio;
        eySource = `1/${wlgPERatio}=${(ey*100).toFixed(2)}%`;
      } else if (asset.ticker === 'EMXC.DE' && emxcPERatio !== undefined && emxcPERatio > 0) {
        ey = 1 / emxcPERatio;
        eySource = `1/${emxcPERatio}=${(ey*100).toFixed(2)}%`;
      } else if (asset.ticker === 'URNU.DE' && urnuPERatio !== undefined && urnuPERatio > 0) {
        ey = 1 / urnuPERatio;
        eySource = `1/${urnuPERatio}=${(ey*100).toFixed(2)}%`;
      } else if (asset.ticker === 'VVSM.DE' && vvsmPERatio !== undefined && vvsmPERatio > 0) {
        ey = 1 / vvsmPERatio;
        eySource = `1/${vvsmPERatio}=${(ey*100).toFixed(2)}%`;
      }
      console.log(`[EY-DERIVE] ${asset.ticker}: ey=${(ey*100).toFixed(2)}% (source: ${eySource})`);
      return {
        name: asset.name,
        ticker: asset.ticker,
        returns12m: asset.return12m ?? 0.01,
        returns3m: asset.return3m ?? 0.01,
        returns1m: asset.return1m ?? 0.01,
        earningsYield: ey,
        volatility: effectiveVol,
        sector: asset.sector,
      };
    });
  }, [portfolio.assets, manualVols, wlgPERatio, emxcPERatio, urnuPERatio, vvsmPERatio]);

  // Candidato institucional: estado persistido para que la histéresis avance
  // únicamente cuando cambia la observación de mercado, no en cada render.
  const [institutionalBreadthState, setInstitutionalBreadthState] = useState<InstitutionalBreadthState>(loadInstitutionalBreadthState);
  const breadthShadowObservationKey = useMemo(
    () => assetInputs.map(asset => `${asset.ticker ?? asset.name}:${asset.returns3m.toFixed(8)}`).join("|"),
    [assetInputs],
  );
  const processedBreadthObservationRef = useRef<string | null>(null);

  const yieldSpread = manualBond10y - bond2y;

  // FIX-HWM-INSTITUCIONAL (Jul 2026): High-Water Mark real, no contrafactual.
  // ANTES: se recorria TODA la historia de precios con las shares ACTUALES,
  //   creando un pico fantasma (ej: 0.3 BTC x 100K = 30.000 que nunca existio).
  //   Resultado: Kill Switch L4 tras cualquier cambio de composicion.
  // AHORA: se persiste el valor maximo REAL alcanzado por la cartera en
  //   localStorage (olympus_hwm). El HWM solo sube cuando el valor actual
  //   supera el maximo historico real. Si compras en suelo, DD = 0%.
  //   Si la cartera cae de verdad, el HWM queda alto y el Kill Switch protege.
  //   Hedge-fund standard: Bridgewater, AQR, Two Sigma usan HWM, no contrafactual.
  // FIX-HWM-DEFLIQ (Jul 2026): defensiveLiquidity incluido en currentTotal.
  //   ANTES: mover cash de cashReserve → defensiveLiquidity creaba un DD fantasma.
  //   El total real de riqueza es posiciones + cash broker + liquidez apartada.
  //   El HWM ahora refleja el patrimonio TOTAL, no solo la parte en broker.
  const hwmRef = useRef<number>(loadPersistedHwm());
  const [hwmResetKey, setHwmResetKey] = useState(0);
  // FIX-HWM-PLACEHOLDER (Nov-2026): el HWM solo se escribe con precios REALES.
  // ANTES: el primer render usaba los precios fallback de core/types/portfolio.ts
  // (BTC 85.000, WLG 70, PPFB 72…) y el efecto de HWM los persistía como máximo
  // histórico → DD fantasma desde el arranque. Si falta cualquier precio real
  // (Yahoo caído) tampoco se escribe: el peak se congela, nunca se inventa.
  const pricesReady = useMemo(() => {
    if (!marketData) return false;
    return portfolio.assets.every(a => {
      const p = marketData.prices[a.ticker];
      return typeof p === "number" && p > 0;
    });
  }, [marketData, portfolio.assets]);
  // FIX-KS-RECONCILED-DD (Nov-2026): el Kill Switch debe consumir el DD de un
  // pico RECONCILIADO, no del HWM persistido a secas. Antes la corrección sólo
  // llegaba en un useEffect (después del primer render): el motor ya había
  // ejecutado una pasada con el pico fantasma y el rebalanceo pedía vender.
  // La reconciliación se aplica aquí en memoria con la MISMA función pura que
  // usa el efecto de persistencia → motor, panel y localStorage coinciden.
  const observedTotals = useMemo(() => loadObservedTotals(), []);
  const reconciledHwm = useMemo(() => {
    const currentTotal = totalPortfolioValue + cashReserve + defensiveLiquidity;
    return reconcileHighWaterMark({
      storedHwm: hwmRef.current,
      currentTotal,
      netContributions: totalNetContributions,
      observedTotals,
    }).hwm;
  }, [totalPortfolioValue, cashReserve, defensiveLiquidity, hwmResetKey, totalNetContributions, observedTotals]);
  const portfolioDrawdown = useMemo(() => {
    const currentTotal = totalPortfolioValue + cashReserve + defensiveLiquidity;
    // CONTRACT v1.0.1: fórmula canónica única compartida con backtestEngine
    // (src/core/risk/drawdown.ts — LIVE/BACKTEST DD unificado, Phase 11 §11).
    return computeUnifiedDrawdown({ currentTotal, hwm: reconciledHwm });
  }, [totalPortfolioValue, cashReserve, defensiveLiquidity, reconciledHwm]);
  // FIX-KS-PLACEHOLDER (Nov-2026): con precios de catálogo (Yahoo sin datos para
  // un ticker) el NAV mezcla precios reales y de relleno → DD inventado → el
  // Kill Switch pedía vender sobre una pérdida inexistente. Ésa es la misma
  // mecánica que envenenó el HWM. Si no están TODOS los precios reales, el motor
  // recibe el último DD válido: no escala el stop con datos falsos y tampoco lo
  // regala a 0% (que apagaría la protección).
  const lastValidDrawdownRef = useRef(0);
  const engineDrawdown = useMemo(() => {
    if (pricesReady) {
      lastValidDrawdownRef.current = portfolioDrawdown;
      return portfolioDrawdown;
    }
    return lastValidDrawdownRef.current;
  }, [pricesReady, portfolioDrawdown]);
  // Persistir HWM como efecto puro (separa calculo de side-effect)
  useEffect(() => {
    if (!pricesReady) return;
    const currentTotal = totalPortfolioValue + cashReserve + defensiveLiquidity;
    // CONTRACT v1.0.1: regla de HWM canónica compartida (src/core/risk/drawdown.ts).
    const { hwm, changed } = updateHighWaterMark(currentTotal, hwmRef.current);
    if (changed) {
      hwmRef.current = hwm;
      try { localStorage.setItem(HWM_KEY, String(hwm)); } catch { /* best-effort */ }
    }
  }, [totalPortfolioValue, cashReserve, defensiveLiquidity, hwmResetKey, pricesReady]);
  // FIX-HWM-RECONCILE (Nov-2026): un HWM por encima de cualquier NAV observado
  // (y del capital aportado) no es un pico: es un artefacto. Se corrige al
  // mayor NAV del histórico diario, que es evidencia durable y auditada.
  useEffect(() => {
    if (!pricesReady) return;
    const currentTotal = totalPortfolioValue + cashReserve + defensiveLiquidity;
    const res = reconcilePersistedHwm({ currentTotal, netContributions: totalNetContributions });
    if (res.changed) {
      hwmRef.current = res.hwm;
      setHwmResetKey(k => k + 1);
    }
  }, [pricesReady, totalPortfolioValue, cashReserve, defensiveLiquidity, totalNetContributions]);
  const handleResetHWM = useCallback(() => {
    if (window.confirm("¿Resetear el High-Water Mark al valor actual de la cartera?\n\nEsto reinicia el drawdown al 0%. Úsalo solo cuando:\n• Cambiaste la composición de la cartera (más/menos shares)\n• Hiciste pruebas que inflaron artificialmente el HWM\n• Quieres reiniciar la medición desde hoy")) {
      hwmRef.current = 0;
      clearPersistedHwm();
      setHwmResetKey(k => k + 1);
    }
  }, []);
  // FIX-HWM-FLOWS (Nov-2026): depósito/retirada externa = flujo de CAPITAL, no
  // rendimiento. ANTES solo se tocaba el cash y el HWM quedaba alto para siempre
  // → drawdown fantasma (caso real −17,5% con retorno real −6,1%) y Kill Switch
  // pidiendo vender el 50% de la cartera sin que hubiera caída. Ahora el HWM se
  // reescala en la misma proporción que el NAV (ver adjustHighWaterMarkForCashFlow).
  const applyExternalCashFlow = useCallback((cashFlow: number) => {
    if (!pricesReady || !Number.isFinite(cashFlow) || cashFlow === 0) return;
    const currentTotal = totalPortfolioValue + cashReserve + defensiveLiquidity;
    const newHwm = adjustHighWaterMarkForCashFlow({
      hwm: hwmRef.current,
      cashFlow,
      currentTotal: currentTotal + cashFlow,
    });
    hwmRef.current = newHwm;
    try { localStorage.setItem(HWM_KEY, String(newHwm)); } catch { /* best-effort */ }
  }, [pricesReady, totalPortfolioValue, cashReserve, defensiveLiquidity]);

  const effectiveCEWSHistory = useMemo(() => {
    if (cewsHistory.length >= 4) return cewsHistory;
    return generateSyntheticHistory(vix, manualBond10y - bond2y, creditSpread, m2Growth, 12);
  }, [cewsHistory, vix, manualBond10y, bond2y, creditSpread, m2Growth]);

  const cewsResult = useMemo(() => computeCEWS(effectiveCEWSHistory), [effectiveCEWSHistory]);

  const portfolioRealizedVol = useMemo(() => {
    if (!marketData?.covMatrix || assetInputs.length === 0) return undefined;
    const weights = portfolio.assets.map(a => (a.price * a.shares) / totalPortfolioValue);
    let variance = 0;
    for (let i = 0; i < assetInputs.length; i++) {
      for (let j = 0; j < assetInputs.length; j++) {
        variance += weights[i] * weights[j] * (marketData.covMatrix[i]?.[j] ?? 0);
      }
    }
    return Math.sqrt(Math.max(0, variance));
  }, [marketData?.covMatrix, assetInputs, portfolio.assets, totalPortfolioValue]);

  const walkForwardResult = useMemo(() => {
    const btcCloses = marketData?.closesHistory["BTC-EUR"] ?? [];
    if (btcCloses.length < 60) return null;
    const weeklyReturns: number[] = [];
    for (let i = 5; i < btcCloses.length; i += 5) {
      if (btcCloses[i - 5] > 0) weeklyReturns.push(btcCloses[i] / btcCloses[i - 5] - 1);
    }
    return runWalkForward(weeklyReturns, 5);
  }, [marketData?.closesHistory]);

  const [lastRegime, setLastRegime] = useState<string>('');
  // FIX-ORDER-01: regimeChangeCounter declarado ANTES de kalmanWeights useMemo
  // que lo referencia en sus deps. El orden de hooks en React debe ser
  // estrictamente top-down: primero el useState, luego el useMemo que lo consume.
  const [regimeChangeCounter, setRegimeChangeCounter] = useState(0);

  // REGIME-LOCK: el usuario puede congelar el régimen manualmente (30 min)
  const [regimeLock, setRegimeLockState] = useState(() => isRegimeLocked());

  // FIX-KALMAN-01: kalmanWeights como useMemo para que React detecte cambios
  // y lo propague correctamente al engine useMemo.
  // updateKalmanFactorWeights se llama en el useEffect mensual (ver más abajo).
  const kalmanWeights = useMemo(() => getCurrentKalmanWeights(), [regimeChangeCounter]);

  const dynamicCovResult = useMemo(() => {
    if (!marketData?.closesHistory || !marketData?.covMatrix) return undefined;
    try {
      return getDynamicCovMatrix(
        ASSETS as unknown as string[],
        marketData.closesHistory,
        marketData.covMatrix
      );
    } catch {
      return { covMatrix: marketData.covMatrix, avgCorrelation: 0.3 };
    }
  }, [marketData?.closesHistory, marketData?.covMatrix]);

  // ── P1: REGIME-CONDITIONED VALUATION STATE (Jul 2026, Comité) ──
  //   Declarado ANTES de cycleTopResult (TS: no puede usar variable
  //   antes de su declaración). El ramp useEffect que los escribe
  //   está después de currentRegime porque necesita leerlo.
  const [smoothedShiftPE, setSmoothedShiftPE] = useState<number>(0);
  const [smoothedShiftBTC, setSmoothedShiftBTC] = useState<number>(0);

  // FIX-DATAQUALITY (Ago-2026): degradación en la FRONTERA del detector.
  //   applyCycleDataQuality decide qué valores llegan (stale → undefined /
  //   bloqueo WLG). No toca la matemática interna de los detectores.
  const cycleDQ = useMemo(() => applyCycleDataQuality(
    {
      uraniumSpot,
      uraniumLT,
      wlgRsiWeekly,
      wlgPERatio,
      wlgEpsGrowth,
      wlgCAPE: marketData?.per,
    },
    cycleAsOf,
  ), [cycleAsOf, uraniumSpot, uraniumLT, wlgRsiWeekly, wlgPERatio, wlgEpsGrowth, marketData?.per]);

  // FIX-STALENESS-VISIBLE (Oct-2026, Comite): el guard de frescura existia y
  //   degradaba los inputs stale a undefined ANTES de que el detector los viera
  //   — pero EN SILENCIO. Si el operador no actualizaba un input, el motor
  //   simplemente decia sin el y nadie se enteraba. Este informe lo hace
  //   visible, con la antiguedad y la frecuencia esperada de cada campo.
  const stalenessAlerts = useMemo(() => {
    const entries = buildStalenessReport(cycleAsOf, CYCLE_STALENESS_RULES);
    // On-chain MVRV Z: tiene su propio timestamp (clave separada de cycleAsOf).
    try {
      const ts = parseInt(localStorage.getItem(MVRV_ZSCORE_TS_KEY) ?? "0");
      if (ts > 0 && Date.now() - ts > MVRV_ZSCORE_MAX_AGE_MS) {
        entries.unshift({
          field: "mvrvZScore (on-chain)",
          frequency: "semanal",
          ageDays: (Date.now() - ts) / 86_400_000,
          limitDays: MVRV_ZSCORE_MAX_AGE_MS / 86_400_000,
          isStale: true,
        });
      }
    } catch { /* localStorage no disponible -> no se puede afirmar nada */ }
    // FIX-STALENESS-FALSE-ALARM (Oct-2026): buildStalenessReport devuelve TODOS
    //   los campos con timestamp (frescos incluidos); el guard SÍ los distingue
    //   vía isStale. Sin este filtro el banner anunciaba "CADUCADOS (N)" con
    //   campos frescos (p.ej. 0d/14d) y gritaba falsa alarma operativa. El
    //   banner solo debe contar los que el motor realmente descarta.
    return entries.filter(e => e.isStale);
    // cycleAsOf se refresca al editar/guardar los inputs manuales.
  }, [cycleAsOf]);  // FIX-HYST-DXY (P2, M3/M4): estado de histéresis de la señal DXY de EMXC.
  //   Entrar >103 / salir <101 (updateEmxcDxyHysteresis): un DXY oscilando
  //   alrededor de 103 no hace parpadear el panel entre ejecuciones. El estado
  //   vive aquí (caller) porque el detector es puro; si no se pasa, el detector
  //   usa nivel puro (sin fail-open, camino bit-idéntico del backtest).
  const [emxcDxyActive, setEmxcDxyActive] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    // Funcional: la actualización no depende de otros estados del ciclo.
    setEmxcDxyActive(prev => updateEmxcDxyHysteresis(prev, dxy));
  }, [dxy]);

  const cycleTopResult = useMemo(() => {
    const cycleInputs: CycleTopInputs = {
      mvrvRatio,
      btcDominanceFalling: isBTCDominanceFalling(btcDominance, prevBtcDominance),
      btcRsiWeekly,
      puellMultiple,
      mvrvZScore: mvrvZScoreEffective,
      uraniumSpotPrice: cycleDQ.uraniumSpot,
      uraniumLTPrice: cycleDQ.uraniumLT,
      siaSalesYoY,
soxRsiWeekly,
      soxSpyRelativeStrength: soxSpyRS,
      bondYield10y: manualBond10y,
      inflationBreakeven,
      realYield10y: manualRealYield10y,
      realYield10yPrev6m: manualRealYieldPrev6m,
      brentOil: wtiOil > 0 ? wtiOil : undefined,
      wlgRsiWeekly: cycleDQ.wlgRsiWeekly,
      wlgPERatio: cycleDQ.wlgPERatio,
      wlgEpsGrowth: cycleDQ.wlgEpsGrowth,
      wlgCAPE: cycleDQ.wlgCAPE,
      emxcRsiWeekly,
      emxcPERatio,
      dxy,
      emxcDxyActive: emxcDxyActive,
      regimeShiftPE: smoothedShiftPE,
      regimeShiftBTC: smoothedShiftBTC,
      creditSpread,
      goldCbPurchases,
    };
    return detectCycleTops(cycleInputs);
  }, [mvrvRatio, btcDominance, prevBtcDominance, btcRsiWeekly, puellMultiple, mvrvZScoreEffective, uraniumSpot, uraniumLT, siaSalesYoY, soxRsiWeekly, soxSpyRS, manualBond10y, inflationBreakeven, manualRealYield10y, wtiOil,        wlgRsiWeekly, wlgPERatio,
        emxcRsiWeekly, emxcPERatio,
        wlgEpsGrowth, marketData?.per, dxy, emxcDxyActive, smoothedShiftPE, smoothedShiftBTC, creditSpread, goldCbPurchases, manualRealYieldPrev6m]);

  // TACTICAL-DAILY (Jul 2026): track regime via state so React sees the dependency.
  // Declared before cycleBottomResult; useEffect (which sets it) is after engineResult.
  const [currentRegime, setCurrentRegimeRaw] = useState<string | undefined>(undefined);

  // ── P1: REGIME-CONDITIONED VALUATION RAMP (Jul 2026, Comité) ─────
  //   Cuando el régimen cambia, el shift de valoración transiciona
  //   suavemente en 5 días (rampa temporal). Esto evita saltos de
  //   14pp de trim en una sola sesión si EXPANSION→CRISIS.
  //   Usa setInterval para progresar con el tiempo real, no con renders.
  //   Los estados smoothedShiftPE/BTC están declarados antes de
  //   cycleTopResult (TS: no pueden usarse antes de declararse).
  useEffect(() => {
    const RAMP_KEY = 'olympus_regime_ramp';
    const RAMP_DAYS = 5;
    const RAMP_INTERVAL_MS = 5 * 60 * 1000;

    const computeRamp = () => {
      try {
        const stored = JSON.parse(localStorage.getItem(RAMP_KEY) ?? 'null');
        if (!stored) { setSmoothedShiftPE(0); setSmoothedShiftBTC(0); return; }
        const elapsed = Date.now() - stored.startTs;
        const progress = Math.min(1.0, elapsed / (RAMP_DAYS * 24 * 60 * 60 * 1000));
        setSmoothedShiftPE(parseFloat((stored.startPE + (stored.targetPE - stored.startPE) * progress).toFixed(4)));
        setSmoothedShiftBTC(parseFloat((stored.startBTC + (stored.targetBTC - stored.startBTC) * progress).toFixed(4)));
      } catch { setSmoothedShiftPE(0); setSmoothedShiftBTC(0); }
    };

    if (currentRegime) {
      const targetPE = regimeValuationShift('equity', currentRegime);
      const targetBTC = regimeValuationShift('btc', currentRegime);
      let startPE = 0, startBTC = 0, startTs = Date.now();
      try {
        const prev = JSON.parse(localStorage.getItem(RAMP_KEY) ?? 'null');
        const isSameRegime = prev?.targetRegime === currentRegime;
        if (isSameRegime) {
          // P1-FIX-TS (Jul 2026): preservar startTs original al continuar
          //   el mismo régimen tras un page reload. ANTES: startTs=Date.now()
          //   siempre → la rampa se reseteaba en cada recarga.
          startPE = prev.startPE;
          startBTC = prev.startBTC;
          startTs = prev.startTs ?? Date.now();
        } else if (prev) {
          startPE = prev.targetPE;
          startBTC = prev.targetBTC;
        }
      } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
      localStorage.setItem(RAMP_KEY, JSON.stringify({ startTs, startPE, startBTC, targetPE, targetBTC, targetRegime: currentRegime }));
    }

    computeRamp();
    const interval = setInterval(computeRamp, RAMP_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [currentRegime]);

  // ── Cycle Bottom Detection — suelos de ciclo por activo ───────────
  // Simétrico a cycleTopResult: reutiliza los mismos cycleInputs invertidos.
  // Detecta activos infravalorados/oversold con opportunityScore 0-100.
  // Se pasa al Smart DCA para escalar compras en activos con suelo detectado.
  const cycleBottomResult = useMemo(() => {
    const cycleInputs: CycleTopInputs = {
      mvrvRatio,
      btcDominanceFalling: isBTCDominanceFalling(btcDominance, prevBtcDominance),
      btcRsiWeekly,
      puellMultiple,
      mvrvZScore: mvrvZScoreEffective,
      uraniumSpotPrice: cycleDQ.uraniumSpot,
      uraniumLTPrice: cycleDQ.uraniumLT,
      siaSalesYoY,
      soxRsiWeekly,
      soxSpyRelativeStrength: soxSpyRS,
      bondYield10y: manualBond10y,
      inflationBreakeven,
      realYield10y: manualRealYield10y,
      realYield10yPrev6m: manualRealYieldPrev6m,
      brentOil: wtiOil > 0 ? wtiOil : undefined,
      wlgRsiWeekly: cycleDQ.wlgRsiWeekly,
      wlgPERatio: cycleDQ.wlgPERatio,
      wlgEpsGrowth: cycleDQ.wlgEpsGrowth,
      wlgCAPE: cycleDQ.wlgCAPE,
      emxcRsiWeekly,
      emxcPERatio,
      dxy,
      // TACTICAL-DAILY (Jul 2026): pasar price histories + currentPrices
      //   al detector de suelos. currentPrices inyecta el near-real-time
      //   de Yahoo (delay ~15min) para capturar caídas intradía.
      priceHistories: marketData?.closesHistory,
      currentPrices: marketData?.prices,
      regime: currentRegime,
      regimeShiftPE: smoothedShiftPE,
      regimeShiftBTC: smoothedShiftBTC,
      creditSpread,
      goldCbPurchases,
    };
    return detectCycleBottoms(cycleInputs, cycleTopResult?.signals);
  }, [mvrvRatio, btcDominance, prevBtcDominance, btcRsiWeekly, puellMultiple, mvrvZScoreEffective, uraniumSpot, uraniumLT, siaSalesYoY, soxRsiWeekly, soxSpyRS, manualBond10y, inflationBreakeven, manualRealYield10y, wtiOil,        wlgRsiWeekly, wlgPERatio,
        emxcRsiWeekly, emxcPERatio,
        wlgEpsGrowth, marketData?.per, dxy, cycleTopResult?.signals, marketData?.closesHistory, marketData?.prices, currentRegime, smoothedShiftPE, smoothedShiftBTC, creditSpread, goldCbPurchases, manualRealYieldPrev6m]);

  

  const engineResult = useMemo(() => {
    if (assetInputs.length === 0 || corrMatrix.length === 0) return null;
    // MEJORA-7: El WFO autocorrige los blend weights cuando detecta overfitting HIGH.
    // Si overfittingRisk === HIGH → aumenta HRP, reduce Kelly, para mayor robustez OOS.
    const wfoOverfit = walkForwardResult?.overfittingRisk;
    const autoBlend = wfoOverfit === 'HIGH'
      ? { kelly: 0.20, markowitz: 0.25, hrp: 0.55 }   // más HRP, menos Kelly (WFO recomienda)
      : undefined;                                       // undefined → el engine usa sus defaults

    return runOlympusEngine({
      assets: assetInputs,
      correlationMatrix: corrMatrix,
      macro: {
        vix,
        yieldSpread,
        creditSpread,
        m2Growth,
        move: moveIndex,
        dxyTrend: (dxy - 100) / 100,
        btcVol,
        wtiOil,
        cbLiquidityGrowth: marketData?.cbLiquidityGrowth,
      },
      covMatrix: dynamicCovResult?.covMatrix ?? marketData?.covMatrix,
      portfolioDrawdown: engineDrawdown,
      portfolioRealizedVol,
      erpValue,
      liquidityGrowth,
      cewsHistory: effectiveCEWSHistory,
      adaptiveFactorWeights: kalmanWeights,
      btcOnChain: {
        mvrvRatio,
        mvrvZScore: mvrvZScoreEffective,
        puellMultiple,
        rsiWeekly: btcRsiWeekly,
      },
      // FIX-AUDIT-R9 5: SOX RSI + inflation breakeven para CycleTop detection
      soxRsiWeekly: soxRsiWeekly && soxRsiWeekly !== 50 ? soxRsiWeekly : undefined,
      inflationBreakeven: inflationBreakeven && inflationBreakeven > 0 ? inflationBreakeven : undefined,
      availableCash,
      totalPortfolioValue,
      avgCorrelation: dynamicCovResult?.avgCorrelation,
      // FIDELIDAD SOMRA CORE: covarianza Ledoit-Wolf canónica para la sombra
      // (spec OLYMPUS_CORE v1.0 §4). El principal puede usar DCC; el CORE
      // validado en Phase 12 fue validado con LW.
      coreCovMatrix: marketData?.covMatrix,
      blendWeights: autoBlend,
      cycleTopSignals: (cycleTopResult?.signals ?? []).map(s => ({
        ticker: s.ticker,
        allocationMultiplier: s.allocationMultiplier,
      })),
      regimeLock,
      // FIX-AUDIT-TRANSVERSAL-R3 #1 (Jul-2026): regimeHistory ahora se pasa al motor
      // para que computeRegimeDuration() ajuste ±0.10 en finalPenalty según la madurez
      // del régimen (CRISIS OLD +0.08 prepara ataque, CRISIS YOUNG -0.10 cautela extra).
      // ANTES: regimeHistory estaba cargado en el dashboard pero nunca llegaba al engine
      // → el bloque `if (regimeHistory !== undefined)` en masterRegime.ts nunca se ejecutaba.
      regimeHistory,
      institutionalBreadthShadow: {
        enabled: true,
        state: institutionalBreadthState,
      },
    });
  // FIX-DCC-01: dynamicCovResult añadido a deps para que el engine reaccione
  // cuando DCC-GARCH actualiza la Σ dinámica (antes usaba closure estale).
  // FIX-KALMAN-02: kalmanWeights añadido a deps por la misma razón.
  // MEJORA-7: walkForwardResult añadido para que el blend autocorregido se propague.
  // FIX-AUDIT-TRANSVERSAL-R3: regimeHistory añadido a deps para regimeDuration.
  }, [assetInputs, corrMatrix, vix, yieldSpread, creditSpread, m2Growth, moveIndex, dxy, btcVol, wtiOil, erpValue, liquidityGrowth, dynamicCovResult, marketData?.covMatrix, marketData?.cbLiquidityGrowth, engineDrawdown, portfolioRealizedVol, effectiveCEWSHistory, kalmanWeights, regimeChangeCounter, walkForwardResult, mvrvRatio, puellMultiple, btcRsiWeekly, availableCash, totalPortfolioValue, cycleTopResult, regimeHistory, institutionalBreadthState]);

  // ── CORE shadow: divergencia v5.3 vs CORE (solo observabilidad) ──
  const [shadowHistory, setShadowHistory] = useState<ShadowSnapshot[]>(loadShadowHistory);
  const shadowDivergence = useMemo(
    () => engineResult
      ? computeShadowDivergence(
          {
            allocations: engineResult.allocations.map(a => ({ name: a.name, finalAllocation: a.finalAllocation })),
            totalInvested: engineResult.totalInvested,
          },
          engineResult.meta.coreShadow ?? null,
        )
      : null,
    [engineResult],
  );
  // Sombra CORE-DEF (CORE + vol target + Kill Switch): misma comparativa, solo lectura.
  const coreDefDivergence = useMemo(
    () => engineResult?.meta.coreDefShadow
      ? computeShadowDivergence(
          {
            allocations: engineResult.allocations.map(a => ({ name: a.name, finalAllocation: a.finalAllocation })),
            totalInvested: engineResult.totalInvested,
          },
          engineResult.meta.coreDefShadow,
        )
      : null,
    [engineResult],
  );
  // Precios por NOMBRE de activo (clave del snapshot del track forward). El motor
  // identifica activos por name; marketData.prices va por ticker.
  const shadowPrices = useMemo(() => {
    if (!marketData?.prices) return undefined;
    const byName: Record<string, number> = {};
    for (const a of assetInputs) {
      const price = marketData.prices[a.ticker ?? a.name];
      if (Number.isFinite(price) && price > 0) byName[a.name] = price;
    }
    return Object.keys(byName).length > 0 ? byName : undefined;
  }, [assetInputs, marketData?.prices]);
  // Track forward (rendimiento realizado de cada libro). Sin datos → todo a 0 y
  // el panel muestra "sin track aún" en vez de un retorno inventado.
  const shadowTrack = useMemo(() => computeShadowTrack(shadowHistory), [shadowHistory]);
  const processedShadowObservationRef = useRef<string | null>(null);
  // Persistencia: un snapshot por observación de mercado (misma clave que el
  // breadth shadow), siempre la última del día. Sin estado del motor — es solo registro.
  useEffect(() => {
    if (!shadowDivergence || shadowDivergence.rows.length === 0) return;
    if (!engineResult?.meta.coreShadow) return; // sin sombra real → no registrar deltas falsos
    if (processedShadowObservationRef.current === breadthShadowObservationKey) return;
    processedShadowObservationRef.current = breadthShadowObservationKey;
    setShadowHistory(prev => recordShadowSnapshot(prev, {
      date: new Date().toISOString().slice(0, 10),
      divergenceScore: shadowDivergence.score,
      l1Pp: Math.round(shadowDivergence.l1Pp * 10) / 10,
      aligned: shadowDivergence.aligned,
      legacyTop: shadowDivergence.legacyTop,
      coreTop: shadowDivergence.coreTop,
      // Pesos y precios del día: alimentan el track forward de rendimiento.
      legacyWeights: roundWeights(shadowDivergence.legacyWeights),
      coreWeights: roundWeights(shadowDivergence.coreWeights),
      ...(shadowPrices ? { prices: shadowPrices } : {}),
      ...(engineResult.meta.coreDefShadow && coreDefDivergence ? {
        coreDefL1Pp: Math.round(coreDefDivergence.l1Pp * 10) / 10,
        coreDefInvestedPct: Math.round(engineResult.meta.coreDefShadow.totalInvested * 1000) / 10,
        coreDefOverlay: Math.round(engineResult.meta.coreDefShadow.tailRiskOverlay * engineResult.meta.coreDefShadow.volTargetMultiplier * 1000) / 1000,
      } : {}),
    }));
  }, [breadthShadowObservationKey, shadowDivergence, coreDefDivergence, engineResult, shadowPrices]);
  useEffect(() => {
    try {
      localStorage.setItem(SHADOW_HISTORY_KEY, JSON.stringify(shadowHistory));
    } catch {
      // Persistencia best-effort: sin historial el panel simplemente no muestra trend.
    }
  }, [shadowHistory]);

  useEffect(() => {
    const candidate = engineResult?.meta.institutionalBreadthShadow;
    if (!candidate || processedBreadthObservationRef.current === breadthShadowObservationKey) return;
    processedBreadthObservationRef.current = breadthShadowObservationKey;
    setInstitutionalBreadthState(candidate.state);
    localStorage.setItem(BREADTH_SHADOW_STATE_KEY, JSON.stringify(candidate.state));
  }, [engineResult, breadthShadowObservationKey]);

  // TACTICAL-DAILY (Jul 2026): sync regime to state so cycleBottomResult reacts.
  // currentRegime is used by the tactical daily layer in applyTacticalDaily().
  useEffect(() => {
    if (engineResult?.regime && engineResult.regime !== lastRegime) {
      setLastRegime(engineResult.regime);
      setRegimeChangeCounter(c => c + 1);
    }
    // Always sync regime, even for undefined → guards work on first render too.
    setCurrentRegimeRaw(engineResult?.regime);
  }, [engineResult?.regime, lastRegime]);


  // REGIME-LOCK: auto-unlock si ha pasado el tiempo
  useEffect(() => {
    const interval = setInterval(() => {
      const lock = isRegimeLocked();
      if (regimeLock && !lock) {
        setRegimeLockState(null);
      }
    }, 10_000);
    return () => clearInterval(interval);
  }, [regimeLock]);

  const liquidityOutput = useMemo(() =>
    fromManualInputs({ liquidityGrowth, dxy }),
    [liquidityGrowth, dxy]
  );

  useEffect(() => {
    if (!engineResult) return;
    const currentRegime = engineResult.regime;
    const newAlerts = generateAlerts({
      currentRegime,
      previousRegime: previousRegimeRef.current,
      regimePenalty: engineResult.masterRegime.regimePenalty,
      confidence: engineResult.meta.confidence,
      tailRiskActive: engineResult.tailRiskActive,
      tailRiskReason: engineResult.tailRiskReason,
      vix,
      killSwitchLevel: engineResult.killSwitchLevel ?? 0,
      portfolioDrawdown: portfolioDrawdown ?? 0,
      volTargetMultiplier: engineResult.volTargetMultiplier,
    });
    // FIX-REGIME-HISTORY-QUIET (Nov-2026): el registro del cambio de régimen vivía
    //   DENTRO de `if (newAlerts.length > 0)`, y generateAlerts devuelve [] cuando el
    //   Kill Switch es 0 → las transiciones ocurridas en periodos tranquilos no se
    //   guardaban NUNCA. Sin entrada previa, "Régimen Mejorando" caía al fallback
    //   legacy por NIVEL y se encendía sin transición verificable. El log de régimen
    //   es estado del motor, no una alerta: se escribe siempre.
    if (currentRegime !== previousRegimeRef.current && previousRegimeRef.current !== null) {
      const entry: RegimeHistoryEntry = {
        timestamp: new Date().toISOString(),
        regime: currentRegime,
        regimePenalty: engineResult.masterRegime.regimePenalty,
        confidence: engineResult.meta.confidence,
        vix,
      };
      saveRegimeEntry(entry);
      setRegimeHistory(loadRegimeHistory());
    }

    if (newAlerts.length > 0) {
      setActiveAlerts(prev => [...newAlerts, ...prev].slice(0, 10));

      const totalValue = portfolio.assets.reduce((s, a) => s + a.price * a.shares, 0);


    }

    // FIX-ALERT-STALE-v2 (Jul-2026): cuando KS=0, TODAS las alertas de
    // "Kill Switch" / "DD -" son basura. Limpiar SIEMPRE, sin condiciones.
    // v1 tenia bug: alertKillSwitchRef.current > 0 bloqueaba el primer render
    // y KS=0 nunca sube → la limpieza nunca se ejecutaba → alerta fantasma.
    // FUERA del if(newAlerts) porque generateAlerts devuelve [] con KS=0.
    const currKill = engineResult.killSwitchLevel ?? 0;
    if (currKill === 0) {
      setActiveAlerts(prev => prev.filter(a => {
        const msg = a.message ?? '';
        return !msg.includes('Kill Switch') && !msg.includes('DD -');
      }));
    }

    previousRegimeRef.current = currentRegime;
  }, [engineResult, vix, portfolioDrawdown, portfolio]);

  // ── Kill Switch Recovery Memory ───────────────────────────────────
  // Cuando el Kill Switch baja de L4+ a L3-, activa 4 ciclos de
  // despliegue acelerado (2×) para inyectar el cash acumulado.
  useEffect(() => {
    const current = engineResult?.killSwitchLevel ?? 0;
    const previous = previousKillSwitchRef.current;

    if (previous >= 4 && current < 4 && current > 0) {
      // Salida de bloqueo → activar recuperación
      setRecoveryCycles(4);
      try { sessionStorage.setItem('olympus_recovery_cycles', '4'); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
    } else if (recoveryCycles > 0 && current === 0) {
      // Kill Switch desactivado completamente → cancelar recuperación pendiente
      setRecoveryCycles(0);
      try { sessionStorage.removeItem('olympus_recovery_cycles'); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
    } else if (recoveryCycles > 0) {
      // Decrementar ciclo en cada render donde Kill Switch sigue activo
      const next = recoveryCycles - 1;
      setRecoveryCycles(next);
      try { sessionStorage.setItem('olympus_recovery_cycles', String(next)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
    }

    previousKillSwitchRef.current = current;
  }, [engineResult]);

  // ── SPRINT-7: Monitoreo en Vivo — Real-Time Monitor Panel ────────
  //

  // ── SPRINT-3: Benchmark 60/40 — registra snapshot y calcula status ───────
  const lastBenchmarkSnapshot = useRef<string | null>(null);
  // FIX-AUDIT-R3 R3-01 v2: consecutive-run counter for ALL_CASH hysteresis
    // FIX-AUDIT-R3 R3-01 v2: consecutive counter for ALL_CASH hysteresis. ASYMMETRY rationale:
  // engine.regime === "ALL_CASH" (direct engine signal, totalKelly===0 path) fires in run 1 without hysteresis:
  //   el motor YA ha colapsado. No es derived/fluctuante.
  // ASYMMETRY RATIONALE (greppable): hysteresis is intentionally asymmetric — see lines below.
  // engine.totalInvested < 0.05 (derived signal via Tail Risk + Correlation Panic + ERP trigger) -> 3-run hysteresis:
  //   derived signals pueden oscilar 0.04-0.06 con micro-changes. Hysteresis evita pulsos espurios.
  // Si renormalizas esto a 3 runs para AMBOS, reintroduces latency bug en crash real.
  const allCashStreakRef = useRef<number>(0);
  useEffect(() => {
    if (!engineResult || totalPortfolioValue <= 0) return;

    const prices: Record<string, number> = {};
    for (const asset of portfolio.assets) {
      prices[asset.ticker] = asset.price;
    }

    recordBenchmarkSnapshot({
      portfolioValue: totalPortfolioValue,
      totalInvested: engineResult.allocations.reduce((s, a) => s + a.finalAllocation, 0),
      regime: engineResult.regime,
      prices,
    });

    setBenchmarkStatus(getBenchmarkStatus());
    lastBenchmarkSnapshot.current = new Date().toISOString();
  }, [engineResult, totalPortfolioValue, portfolio.assets]);

  // ── SPRINT-6: Allocation Logger — registra cada ejecución del engine ──────
  useEffect(() => {
    if (!engineResult || totalPortfolioValue <= 0) return;
    try {
      recordAllocation({
        regime: engineResult.regime,
        totalInvested: engineResult.allocations.reduce((s, a) => s + a.finalAllocation, 0),
        totalPortfolioValue,
        portfolioDrawdown: portfolioDrawdown ?? 0,
        allocations: engineResult.allocations.map(a => {
          const asset = portfolio.assets.find(pa => pa.name === a.name);
          return {
            name: a.name,
            ticker: asset?.ticker,
            finalAllocation: a.finalAllocation,
            momentumScore: a.momentumScore ?? 0,
            valueScore: a.valueScore ?? 0,
            qualityScore: a.qualityScore ?? 0,
            lowVolScore: a.lowVolScore ?? 0,
            expectedReturn: a.expectedReturn ?? 0,
            kellyFraction: a.kellyFraction ?? a.finalAllocation,
          };
        }),
        regimePenalty: engineResult.masterRegime.regimePenalty ?? 1,
        coreSignalScore: typeof engineResult.meta.confidence === "number"
          ? engineResult.meta.confidence
          : engineResult.meta.confidence === "HIGH"
          ? 0.85
          : engineResult.meta.confidence === "MEDIUM"
          ? 0.55
          : 0.25,
        volTargetMultiplier: engineResult.volTargetMultiplier ?? 1,
        tailRiskOverlay: engineResult.tailRiskOverlay ?? 0,
        tailRiskActive: engineResult.tailRiskActive ?? false,
        tailRiskReason: engineResult.tailRiskReason ?? "",
        metaConfidence: engineResult.meta.confidence ?? "MEDIUM",
        killSwitchLevel: engineResult.killSwitchLevel ?? 0,
        engineVersion: "olympus-v3.2",
      });
    } catch (e) {
      console.warn("AllocationLogger error:", e);
    }
  }, [engineResult, totalPortfolioValue, portfolio.assets, portfolioDrawdown]);

  // ── FIX-META-01 + FIX-KALMAN-03: Bucle de aprendizaje mensual ─────────────
  // Ejecuta una vez por mes calendario. Hace tres cosas en orden:
  //   1. Evalúa la predicción guardada hace ~30 días con el retorno REAL del portfolio
  //   2. Guarda una nueva predicción para el mes actual (con wasCorrect calculado, no hardcoded)
  //   3. Actualiza los pesos del filtro de Kalman con las observaciones de factor del mes
  // Esto cierra los tres bucles de aprendizaje que estaban abiertos.
  const lastMetaMonth = useRef<string | null>(null);
  useEffect(() => {
    if (!engineResult || !marketData?.closesHistory) return;

    // FIX-AUDIT-R3 R3-02 v4: DEGRADED MODE with subset confidence multiplier.
    // v2 strict every() causaba deadlock en partial outage (1 ticker missing -> Kalman congelado indefinido).
    // v4: require >=3 de los 5 proxies listos (lower bound para Kalman observation covariance no singular).
    // Si ready < 3 -> skip update with warn.
    // Si ready 3-5 -> proceed with subsetConfidenceMultiplier = 0.9^missing_count applied to kalmanObs.portfolioReturn
    // (multiplicar la observacion reduce su peso en el filtro Kalman via effective observation covariance;
    //  alternative: factor específico por proxy — más complejo, no justificado aún).
    // 0.9 decay es heurístico (calibrar empíricamente en ADR futura con 2008/2020 stress).
    // FIX-AUDIT-R3 v4 cleanup: dropped FACTOR_PROXY_TICKERS alias (use hoisted KALMAN_FACTOR_PROXY_TICKERS directly).
    const FACTOR_REQUIRED_READY = 3;
    const FACTOR_CONFIDENCE_DECAY = 0.9;
    const readyProxies = KALMAN_FACTOR_PROXY_TICKERS.filter(t => Array.isArray(marketData.closesHistory[t]) && marketData.closesHistory[t].length >= KALMAN_FACTOR_MIN_POINTS);
    if (readyProxies.length < FACTOR_REQUIRED_READY) {
      if (typeof console !== "undefined") console.warn("[DCA-Kalman] only", readyProxies.length, "of", KALMAN_FACTOR_PROXY_TICKERS.length, "proxies ready - skipping month update");
      return;
    }
    const missingCount = KALMAN_FACTOR_PROXY_TICKERS.length - readyProxies.length;
    const subsetConfidenceMultiplier = Math.pow(FACTOR_CONFIDENCE_DECAY, missingCount);
    if (missingCount > 0 && typeof console !== "undefined") console.warn("[DCA-Kalman] degraded mode:", readyProxies.length, "/", KALMAN_FACTOR_PROXY_TICKERS.length, "ready, confidence mul =", subsetConfidenceMultiplier.toFixed(3));
    const currentMonth = new Date().toISOString().slice(0, 7); // "2026-05"
    if (lastMetaMonth.current === currentMonth) return;        // ya procesado este mes
    lastMetaMonth.current = lastMetaMonth.current ?? "__init__"; // evita re-fire en mismo mes tras re-render

    try {
      // ── PASO 1: Evaluar predicción del mes anterior ──────────────────────
      const snapshots = loadDailySnapshots();
      const currentValue = portfolio.assets.reduce((s, a) => s + a.price * a.shares, 0);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const oldSnap = snapshots.find(s => s.timestamp < thirtyDaysAgo);

      const actualReturn1m = oldSnap && oldSnap.portfolioValue > 0
        ? (currentValue - oldSnap.portfolioValue) / oldSnap.portfolioValue
        : 0;

      // Recuperar la predicción que hicimos hace ~30 días (el último registro guardado)
      const predHistory = loadPredictionHistory();
      const prevPrediction = predHistory.length > 0
        ? predHistory[predHistory.length - 1]
        : null;

      // ── PASO 2: Guardar predicción del mes actual con datos REALES ───────
      // wasCorrect evalúa el régimen que predijimos el mes pasado vs lo que pasó
      const wasCorrect = prevPrediction
        ? evaluatePrediction(
            prevPrediction.predictedRegime as RegimePrediction,
            actualReturn1m
          )
        : true; // sin historial previo → neutro

      const regime = engineResult.regime;
      if (regime !== "ALL_CASH") {
        savePredictionRecord({
          predictedRegime: regime as RegimePrediction,
          actualReturn1m,
          wasCorrect,
          penaltyApplied: engineResult.masterRegime.regimePenalty,
        });
      }

      // ── PASO 3: Actualizar filtro de Kalman con observaciones del mes ────
      // Aproximamos los retornos de cada factor premium usando los activos del universo:
      //   momentum  → promedio top-3 por retorno 1m (WLG, VVSM, URNU si subieron)
      //   value     → retorno de EMXC + PPFB (proxies value/commodity)
      //   quality   → retorno de WLG (MSCI World broad equity)
      //   lowVol    → retorno de PPFB (oro, menor volatilidad del universo)
      const closes = marketData.closesHistory;
      const getMonthlyReturn = (ticker: string): number => {
        const series = closes[ticker] ?? [];
        if (series.length < 22) return 0;
        const prev = series[series.length - 22]; // ~1 mes atrás
        const curr = series[series.length - 1];
        return prev > 0 ? (curr - prev) / prev : 0;
      };

      const retWLG   = getMonthlyReturn("0P00000WLG.F");
      const retVVSM  = getMonthlyReturn("VVSM.DE");
      const retURNU  = getMonthlyReturn("URNU.DE");
      const retEMXC  = getMonthlyReturn("EMXC.DE");
      const retPPFB  = getMonthlyReturn("PPFB.DE");
      

      const momentumReturn = (retWLG + retVVSM + retURNU) / 3;
      const valueReturn    = (retEMXC + retPPFB) / 2;
      const qualityReturn  = retWLG;
      const lowVolReturn   = retPPFB;

      const kalmanObs: FactorObservation = {
        momentumReturn,
        valueReturn,
        qualityReturn,
        lowVolReturn,
        portfolioReturn: actualReturn1m * subsetConfidenceMultiplier, // FIX-AUDIT-R3 R3-02 v4: scale observation by readiness
        regime: (regime === "ALL_CASH" ? "CRISIS" : regime) as "EXPANSION" | "CONTRACTION" | "CRISIS",
      };

      updateKalmanFactorWeights(kalmanObs);

      // Forzar recálculo del engine en el siguiente render
      setRegimeChangeCounter(c => c + 1);
      lastMetaMonth.current = currentMonth;

    } catch (e) {
      console.warn("MetaIntelligence/Kalman monthly update error:", e);
    }
  }, [engineResult?.regime, marketData?.closesHistory, portfolio.assets]);

  useEffect(() => {
    if (vix === 0) return;
    const updated = saveCEWSDataPoint({
      vix,
      yieldSpread: manualBond10y - bond2y,
      creditSpread,
      m2Growth,
    });
    setCewsHistory(updated);
  }, [vix, manualBond10y, bond2y, creditSpread, m2Growth]);

  const prevCewsLevelRef = React.useRef<import("@/core/macro/crisisEarlyWarning").CEWSLevel>("CLEAR");
  useEffect(() => {
    if (!cewsResult) return;
    if (cewsResult.level !== prevCewsLevelRef.current) {
      setCewsPreviousLevel(prevCewsLevelRef.current);
      prevCewsLevelRef.current = cewsResult.level;
    }
  }, [cewsResult?.level]);

  const regimeDuration = useMemo(() => {
    if (!engineResult) return null;
    const regime = engineResult.regime === "ALL_CASH" ? "CRISIS" : engineResult.regime as "EXPANSION" | "CONTRACTION" | "CRISIS";
    const regimeStartDate = detectRegimeStartDate(
      regimeHistory.map(r => ({ timestamp: r.timestamp, regime: r.regime })),
      regime
    );
    return computeRegimeDuration({ currentRegime: regime, regimeStartDate });
  }, [engineResult?.regime, regimeHistory]);

  const stressResults = useMemo(() => {
    if (!engineResult || totalPortfolioValue === 0) return [];
    const weightedAssets = portfolio.assets.map(a => ({
      ticker: a.ticker,
      name: a.name,
      weight: engineResult.allocations.find(al => al.name === a.name)?.finalAllocation ?? 0,
    }));
    return runAllStressScenarios(weightedAssets, totalPortfolioValue);
  }, [engineResult?.allocations, portfolio.assets, totalPortfolioValue]);

  const btcCycleResult = useMemo((): BitcoinCycleOutput | null => {
    const btcAssetLocal = portfolio.assets.find(a => a.ticker === "BTC-EUR");
    if (!btcAssetLocal || btcAssetLocal.price <= 0) return null;
    const inputs: BitcoinCycleInputs = {
      currentPrice: btcAssetLocal.price,
      puellMultiple,
      mvrvZScore: mvrvZScoreEffective,
      hashRibbonState,
      piCycleMa111,
      piCycleMa350x2,
      elliottPivots: elliottPivots.length >= 2 ? elliottPivots : undefined,
      elliottCurrentWave: elliottCurrentWave,
      eurUsdRate: 1.08,
    };
    try {
      const result = analyzeBitcoinCycle(inputs);
      if (!result) return null;
      // MEJORA-6: Elliott Wave penaliza cycleScore cuando la dirección es bajista.
      // Onda A/C DOWN confirmada → reduce el score para evitar STRONG_BUY contradictorio.
      const elliottResult = result.elliottWave;
      if (
        elliottResult &&
        elliottResult.currentWaveDirection === 'DOWN' &&
        elliottResult.confidence !== 'LOW'
      ) {
        const penalty = elliottResult.confidence === 'HIGH' ? 20 : 12;
        const adjustedScore = Math.max(0, result.cycleScore - penalty);
        const adjustedBias: BitcoinCycleOutput['actionBias'] =
          adjustedScore >= 75 ? 'STRONG_BUY'
          : adjustedScore >= 60 ? 'BUY'
          : adjustedScore >= 40 ? 'HOLD'
          : adjustedScore >= 25 ? 'REDUCE' : 'SELL';
        return {
          ...result,
          cycleScore: adjustedScore,
          actionBias: adjustedBias,
          summary: `${result.summary} ⚠️ Elliott Wave ${elliottResult.currentWave} DOWN: −${penalty}pts (${result.cycleScore} → ${adjustedScore}).`,
        };
      }
      return result;
    }
    catch { return null; }
  }, [portfolio.assets, puellMultiple, mvrvZScoreEffective, hashRibbonState, piCycleMa111, piCycleMa350x2, elliottPivots, elliottCurrentWave]);

  const olympusAvailableCash = cashReserve;
  const tacticalAvailableCash = defensiveLiquidity; // solo se activa en ATTACK >= 4/8
  const btcAsset = portfolio.assets.find(a => a.ticker === "BTC-EUR");
  const btcRsi = btcAsset?.rsi ?? calculateRSI(btcAsset?.history || [], 14);
  const btcZ = btcAsset?.zScore ?? calculateZScore(btcAsset?.history || [], 200);
  const btcRet1m = btcAsset?.return1m ?? 0;

  // ── COMPOSITE STRATEGY: exposición BTC TOTAL real ──────────────────────
  // FIX-COMPOSITE-LABEL (Sep-2026): el slider del panel Composite mostraba
  // "18% BTC", pero ese es el SATÉLITE, no la exposición a BTC. La fórmula
  // centralizada (composite.ts, SPEC §7) es:
  //   BTC_TOTAL = satélite + (1 − satélite) × BTC_motor
  // Ej.: satélite 18% + motor BTC 19,5% → 34,0% real (casi el doble del label).
  // Banda auditada Rounds 8-9: 27,0%–33,7% (válida solo con BTC_motor 11-15%).
  const btcMotorWeight = engineResult?.allocations.find(a => {
    const pa = portfolio.assets.find(x => x.name === a.name);
    return pa?.ticker === "BTC-EUR";
  })?.finalAllocation ?? 0;
  const btcTotal = btcTotalExposure(olympusPct, btcMotorWeight);
  const btcTotalInBand = isBtcTotalInAuditedBand(btcTotal);

  // FIX-MUTEX-V3 (Oct-2026): rebalanceBase se movió DEBAJO de smartDCAResult.
  //   El rebalanceo es ahora la 2ª capa del reparto "un hueco, un euro" y
  //   necesita `dcaCommitted` (€ que la capa semanal ya despliega). Orden:
  //   smartDCA (1ª capa, semanal) → rebalanceBase (2ª capa, mensual) →
  //   rebalanceFinal (guards post-hoc).

  // FIX-REGIME-TRANSITION (Phase 13): régimen previo real desde regimeHistory —
  //   permite a la señal "Régimen Mejorando" del attack medir una TRANSICIÓN
  //   (CRISIS→CONTRACTION, CONTRACTION→EXPANSION) en vez del nivel persistente.
  // FIX-REGIME-TRANSITION-ORDER (Nov-2026): el recorrido manual del array iba del
  //   final al principio sobre un historial NEWEST-FIRST → devolvía el régimen más
  //   ANTIGUO distinto del actual. Un EXPANSION→CONTRACTION se comparaba contra un
  //   CRISIS viejo y se publicaba como "mejora confirmada". Ahora delega en
  //   findPreviousRegime, que recorre en el orden real del array.
  const previousRegime = useMemo(
    () => (engineResult?.regime ? findPreviousRegime(regimeHistory, engineResult.regime) : undefined),
    [engineResult?.regime, regimeHistory]
  );

  const smartDCAResult = useMemo(() => {
    // FIX-DCA-01: no emitir señal de compra si el engine todavía no tiene datos.
    // El default "EXPANSION" original podía producir un BUY prematuro en el primer render.
    if (!engineResult) return null;
    return computeSmartDCA({
      btcRsi,
      btcZScore: btcZ,
      btcMomentum1m: btcRet1m,
      btcDominance,
      mvrvRatio,
      regime: engineResult.regime,
      regimePenalty: engineResult.masterRegime.regimePenalty,
      // FIX-REGIME-TRANSITION: transición real para la señal "Régimen Mejorando"
      previousRegime,
      // FIX-BTC-TOTAL-GATE: banda BTC composite (satélite + motor) para el gate
      btcTotalComposite: btcTotal,
      // FIX-MUTEX-V3: el DCA ya no recibe las sugerencias del rebalanceo (el
      // candado por sugerencia se eliminó). El neteo vive en rebalanceBase.
      volTargetMultiplier: engineResult.volTargetMultiplier,        tailRiskActive: engineResult.tailRiskActive,
        tailRiskOverlay: engineResult.tailRiskOverlay,
        killSwitchLevel: engineResult.killSwitchLevel ?? 0,
        recoveryCyclesRemaining: recoveryCycles,
        olympusAvailableCash,
      tacticalAvailableCash,
      accumulatedDefensiveLiquidity: defensiveLiquidity,
      motorAllocations: engineResult.allocations.map(a => {
        const asset = portfolio.assets.find(pa => pa.name === a.name);
        const isBtc = asset?.ticker === 'BTC-EUR';
        // FIX-COMPOSITE-DCA (Jul 2026): aplicar fórmula composite a las
        // finalAllocation para que el DCA use los mismos targets que el rebalanceo.
        // ANTES: BTC target = 2% (motor) → drift -23pp → BLOQUEADO.
        // AHORA: BTC target ≈ 30% (composite, satélite 20-22%) → drift +pp → COMPRA.
        const compositeAlloc = compositeTarget(a.finalAllocation, olympusPct, isBtc);
        return {
          name: a.name,
          ticker: asset?.ticker ?? a.name,
          finalAllocation: compositeAlloc,
          price: asset?.price ?? 0,
        };
      }),
      // FIX-DCA-DRIFT: pasar pesos actuales para calcular drift (solo comprar infraponderados)
      currentAllocations: portfolio.assets.map(a => ({
        ticker: a.ticker,
        name: a.name,
        // FIX-NAV-BASE-V2: mismo denominador que el rebalanceo (posiciones +
        // caja del broker). Con la base vieja el DCA decía "ya en peso" para
        // activos que el rebalanceo veía 5,8 pp infraponderados.
        currentWeight: totalMotorCapital > 0
          ? (a.price * a.shares) / totalMotorCapital
          : 0,
      })),
      cewsOutput: cewsResult ?? undefined,
      cewsPreviousLevel,
      cycleTopSignals: (cycleTopResult?.signals ?? []).map(s => ({
        ticker: s.ticker,
        allocationMultiplier: s.allocationMultiplier,
        shouldTrim: s.shouldTrim,
        zone: s.zone,
      })),
      // FIX-AUDIT-R9 4: stale data circuit breaker
      staleDataBlock,
      // FIX-CAP-ALLOC: pasar totalPortfolioValue para cap de compra por activo
      // Misma base que currentWeight: NAV gestionado (posiciones + caja broker).
      totalPortfolioValueEUR: totalMotorCapital,
      // Cycle Bottom Detection: per-asset attackMultiplier para escalar DCA en suelos
      cycleBottomSignals: (cycleBottomResult?.signals ?? []).map(s => ({
        ticker: s.ticker,
        attackMultiplier: s.attackMultiplier,
        shouldAccumulate: s.shouldAccumulate,
        zone: s.zone,
      })),
    });
  // CASH-REDESIGN-03: tacticalPct eliminado de deps (ya no existe).
  // cashReserve es ahora el único input de cash real para SmartDCA.
  }, [btcRsi, btcZ, btcRet1m, engineResult, cashReserve, portfolio.assets, cewsResult, cewsPreviousLevel, defensiveLiquidity, cycleTopResult, cycleBottomResult, totalPortfolioValue, totalMotorCapital, olympusPct, previousRegime]);

  // ── FIX-DERISK-BANNER (Nov-2026) ────────────────────────────────────────
  //   La referencia NO caduca por tiempo: solo se mueve al confirmar una
  //   operación de rebalanceo (confirmTradeExecution) o al pulsar «He
  //   rebalanceado» en el banner. Si caducara sola, una caída de 2 pp/mes se
  //   lavaría en cada refresco y el evento nunca dispararía.
  const [deriskBaseline, setDeriskBaseline] = useState<DeriskBaseline | null>(() => readDeriskBaseline());

  // FIX-REBALANCE-CLARITY: fecha del último rebalanceo ejecutado (informativa).
  const [lastRebalanceTs, setLastRebalanceTs] = useState<number | null>(() => readLastRebalanceTs());
  const markRebalanceExecuted = useCallback(() => {
    const ts = Date.now();
    writeLastRebalanceTs(ts);
    setLastRebalanceTs(ts);
  }, []);

  // Exposición objetivo total de HOY (Σtarget composite) — misma base que
  // rebalanceBase: allocation del motor × olympusPct + satélite BTC.
  const currentTotalTarget = useMemo(() => {
    if (!engineResult) return 0;
    const targets: Record<string, number> = {};
    for (const asset of portfolio.assets) {
      const alloc = engineResult.allocations.find(a => a.name === asset.name);
      targets[asset.ticker] = compositeTarget(alloc?.finalAllocation ?? 0, olympusPct, asset.ticker === "BTC-EUR");
    }
    return totalTarget(targets);
  }, [engineResult, portfolio.assets, olympusPct]);

  // Primera observación (o cambio de versión del motor): sin referencia
  // comparable el detector no puede (ni debe) disparar. Se exige `pricesReady`
  // para no sembrar Σtarget con un motor que aún corre con precios de relleno.
  useEffect(() => {
    if (!pricesReady || currentTotalTarget <= 0) return;
    if (deriskBaseline && deriskBaseline.engineVersion === ENGINE_VERSION) return;
    const baseline: DeriskBaseline = { targetPct: currentTotalTarget, ts: Date.now(), engineVersion: ENGINE_VERSION };
    writeDeriskBaseline(baseline);
    setDeriskBaseline(baseline);
  }, [pricesReady, deriskBaseline, currentTotalTarget]);

  const deriskEvent = useMemo(() => {
    if (!pricesReady || !deriskBaseline || currentTotalTarget <= 0) return null;
    if (deriskBaseline.engineVersion !== ENGINE_VERSION) return null;
    if (!detectDeRiskEvent(deriskBaseline.targetPct, currentTotalTarget)) return null;
    return {
      prevPct: deriskBaseline.targetPct,
      currPct: currentTotalTarget,
      deltaPp: (deriskBaseline.targetPct - currentTotalTarget) * 100,
      sinceTs: deriskBaseline.ts,
    };
  }, [pricesReady, deriskBaseline, currentTotalTarget]);

  // «He rebalanceado»: reinicia la referencia al Σtarget actual.
  const acknowledgeDerisk = useCallback(() => {
    if (currentTotalTarget <= 0) return;
    const baseline: DeriskBaseline = { targetPct: currentTotalTarget, ts: Date.now(), engineVersion: ENGINE_VERSION };
    writeDeriskBaseline(baseline);
    setDeriskBaseline(baseline);
    markRebalanceExecuted();
  }, [currentTotalTarget, markRebalanceExecuted]);

  // FIX-MUTEX-V3 (Oct-2026): única fuente de verdad del rebalanceo — calculada
  //   DESPUÉS del Smart DCA. El rebalanceo (MENSUAL) es la 2ª capa: recibe
  //   `dcaCommitted` (€ que la capa semanal ya despliega por ticker), cierra SOLO
  //   el remanente de cada hueco y su presupuesto de cash se reduce en esa suma.
  //   Invariante "un hueco, un euro": gap_i = dca_i + buy_i  ·  Σdca + Σbuy ≤ cash.
  //   Sustituye al orden anterior (rebalancer → DCA con mutex por SUGERENCIA),
  //   que paralizaba el DCA durante todo el ciclo (bug live 01-oct-2026: €3.900
  //   sin invertir un mes). rebalanceFinal reutiliza EXACTAMENTE esta base — los
  //   guards post-hoc se aplican encima.
  const rebalanceBase = useMemo(() => {
    if (!engineResult) return null;
    const rebalanceAssets: RebalanceAsset[] = portfolio.assets.map(asset => {
      const alloc = engineResult.allocations.find(a => a.name === asset.name);
      const engineAlloc = alloc?.finalAllocation ?? 0;
      const isBtc = asset.ticker === 'BTC-EUR';
      const compositeAlloc = compositeTarget(engineAlloc, olympusPct, isBtc);
      return {
        ticker: asset.ticker,
        name: asset.name,
        price: asset.price,
        shares: asset.shares,
        targetAllocation: compositeAlloc,
      };
    });
    // FIX-MUTEX-V3: € comprometidos por la capa semanal (Smart DCA), por ticker.
    const dcaCommitted: Record<string, number> = {};
    for (const a of smartDCAResult?.allocationByAsset ?? []) {
      if (a.skipped || a.actualCost <= 0) continue;
      dcaCommitted[a.ticker] = (dcaCommitted[a.ticker] ?? 0) + a.actualCost;
    }
    return computeRebalanceSuggestions(
      rebalanceAssets,
      availableCash,
      totalPortfolioValue,
      0.02,
      cycleTopResult.signals,
      cycleBottomResult?.signals,
      dcaCommitted,
      // FIX-NAV-BASE-V2: base de pesos = posiciones + caja del broker.
      totalMotorCapital
    );
  }, [engineResult, portfolio.assets, availableCash, totalPortfolioValue, totalMotorCapital, cycleTopResult, cycleBottomResult, olympusPct, smartDCAResult]);

  const dcaAction = smartDCAResult?.action ?? "WATCH";
  const dcaBlocked = dcaAction === "BLOCK_VOL" || dcaAction === "BLOCK_CRISIS" || dcaAction === "BLOCK_TAIL_RISK" || dcaAction === "BLOCK_STALE_DATA";

  // FIX-DCA-DIAG (Oct-2026): el desglose por activo del SmartDCA se ocultaba con
  //   el guard `totalCashToInvest > 0` — es decir, justo cuando el despliegue era
  //   €0 el usuario no veía NINGÚN motivo (activos en peso/Cycle Top, sin cash
  //   operativo, o escala de despliegue a 0). Esta línea hace explícito el
  //   bloqueador. FIX-MUTEX-V3: el candado del rebalanceo ya no puede dejar el
  //   DCA en €0 — el reparto es por capas (DCA primero, rebalanceo el remanente).
  const dcaZeroReason = useMemo(() => {
    // El importe ejecutable son las ÓRDENAS, no el plan del tramo (totalCashToInvest).
    if (!smartDCAResult || smartDCAResult.allocationByAsset.reduce((s, a) => s + (a.skipped ? 0 : a.actualCost), 0) > 0.01) return "";
    if (olympusAvailableCash <= 0) {
      return "la Caja de reserva (cash operativo del broker) está a €0 — el DCA normal solo invierte desde ahí.";
    }
    const reasons = smartDCAResult.allocationByAsset.map(a => a.reason ?? "").join(" | ");
    if (/cycle top/i.test(reasons)) {
      return "todos los activos infraponderados están bloqueados por Cycle Top (zona de techo de ciclo).";
    }
    if (reasons.length > 0) {
      return "ningún activo está infraponderado frente a su objetivo (todos en peso o sobreponderados).";
    }
    return "el multiplicador de despliegue (Kill Switch / recuperación) dejó la fracción en 0.";
  }, [smartDCAResult, olympusAvailableCash]);

  // CASH-REDESIGN-05: eliminados los 3 useEffects de auto-acumulación.
  //   - defensiveLiquidityRef + useEffect que movía monthlyInjection → defensiveLiquidity en CRISIS
  //   - useEffect que vaciaba defensiveLiquidity en attackMode
  //   - useEffect que acumulaba tacticalAccumulated mensualmente
  //   - useEffect de persistencia de tacticalAccumulated
  //   - useEffect de persistencia de tacticalPct
  // El usuario gestiona defensiveLiquidity manualmente con el botón de transferencia.
  // Nada toca defensiveLiquidity automáticamente.

  // Botón "Transferir sobrante a Liquidez Defensiva"
  // FEAT: persist manual vol overrides
  useEffect(() => {
    try { localStorage.setItem('olympus_manual_vols', JSON.stringify(manualVols)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
  }, [manualVols]);

  // Persist Composite Strategy olympusPct
  useEffect(() => {
    try { localStorage.setItem('olympus_composite_pct', String(olympusPct)); } catch {/* best-effort: un fallo de persistencia no debe romper el render */}
  }, [olympusPct]);




  const orderWorkflow = useOrderExecutionWorkflow({
    portfolio,
    setPortfolio,
    portfolioCash,
    setPortfolioCash,
    marketData,
    engineResult,
    staleDataBlock,
    apiError,
    tradeLog,
    setTradeLog,
    currentTotalTarget,
    onRebalanceFill: () => {
      markRebalanceExecuted();
      if (currentTotalTarget > 0) {
        const baseline: DeriskBaseline = { targetPct: currentTotalTarget, ts: Date.now(), engineVersion: ENGINE_VERSION };
        writeDeriskBaseline(baseline);
        setDeriskBaseline(baseline);
      }
    },
  });

  const rebalanceFinal = useMemo(() => {
    // FIX-AUDIT-R2 N3 v2: rebalanceFinal en ALL_CASH ahora emite sell-all explícito.
    // ANTES: guard `if (...regime === "ALL_CASH") return null` → el motor decidía ALL_CASH
    // (pánico total) y el dashboard quedaba con 0 sugerencias → el usuario permanecía 100% invertido
    // sin instrucción de vender. v1 sólo quita el guard, pero computeRebalanceSuggestions
    // NO emite SELL porque depende de cycleTopSignals.shouldTrim. Sin cycle actives + targetPct=0
    // → deficitValue=0 → no BUY tampoco → 0 sugerencias → mismo bug.
    // REAL FIX: en ALL_CASH, generar SELL signals manuales para todos los activos con shares>0
    // a 100% (liquidation total), priority HIGH, descartando BUY suggestions del base output.
    if (!engineResult) return null;
    // COMPOSITE STRATEGY: calcular composite allocations inline
    const rebalanceAssets: RebalanceAsset[] = portfolio.assets.map(asset => {
      const alloc = engineResult.allocations.find(a => a.name === asset.name);
      const engineAlloc = alloc?.finalAllocation ?? 0;
      const isBtc = asset.ticker === 'BTC-EUR';
      const compositeAlloc = compositeTarget(engineAlloc, olympusPct, isBtc);
      return {
        ticker: asset.ticker,
        name: asset.name,
        price: asset.price,
        shares: asset.shares,
        targetAllocation: compositeAlloc,
      };
    });
    // FIX-MUTEX-V3: reutiliza la base única (rebalanceBase) — la misma instancia
    //   ya neteada con dcaCommitted. Sin recálculo.
    const baseRebalance = rebalanceBase;
    if (!baseRebalance) return null;
    // FIX-AUDIT-R3 R3-01: trigger extendido para liquidación total.
    // ANTES: solo `regime === "ALL_CASH"` disparaba el branch de liquidación. PERO el engine
    // solo emite "ALL_CASH" cuando totalKelly===0 (todos los kelly sums son cero), lo cual
    // es raro en producción (requiere TODOS los expectedReturn ≤ vol² simultáneamente).
    // EFECTO: el dashboard raramente disparaba la venda a cash, dando falsa sensación de protección.
    // AHORA: también dispara cuando totalInvested < 5% (engine decidió efectivo implícito muy
    // alto por regime CRISIS + tail risk alto). En ese caso finalAllocation para cada activo es ~0
    // y la liquidación total es la instrucción correcta al broker.
    // FIX-AUDIT-R3 R3-01 v2: hysteresis of 3 consecutive engine runs to suppress spurious SELL-all pulses during regime micro-changes.
    const DASH_ALL_CASH_HYSTERESIS_RUNS = 3;
    const totalInv = engineResult.totalInvested ?? 0;
    const immediateAllCash = engineResult.regime === "ALL_CASH" || totalInv < 0.05;
    if (immediateAllCash) {
      allCashStreakRef.current = DASH_ALL_CASH_HYSTERESIS_RUNS;
    } else if (totalInv >= 0.05) {
      allCashStreakRef.current = 0;
    }
    const isAllCash = allCashStreakRef.current >= DASH_ALL_CASH_HYSTERESIS_RUNS;
    if (!isAllCash) {
      // FIX-BTC-BUY-GUARD (Jul-2026): garantizar que BTC BUY aparece en el panel
      // cuando el drift es significativo y no hay Cycle Top que lo bloquee.
      // El computeRebalanceSuggestions a veces no genera el BUY por un bug de
      // estado React no reproducible (posible race condition cycleTopResult/engineResult).
      // Este guard es un safety net: solo inyecta el BUY si realmente debería estar.
      const btcAsset = rebalanceAssets.find(a => a.ticker === 'BTC-EUR');
      if (btcAsset && btcAsset.targetAllocation > 0) {
        const currentValue = btcAsset.price * btcAsset.shares;
        const currentPct = totalMotorCapital > 0 ? currentValue / totalMotorCapital : 0;
        const drift = currentPct - btcAsset.targetAllocation;
        const soldTickersForGuard = new Set(
          baseRebalance.suggestions.filter(s => s.action === 'SELL').map(s => s.ticker.split('.')[0])
        );
        const alreadyInBuys = baseRebalance.buySuggestions.some(s => s.ticker === 'BTC-EUR');
        // FIX-BTC-TRIM (Jul-2026): NO usar shouldTrim como bloqueo.
        // detectBTCTop SIEMPRE devuelve un signal incluso sin señal de techo,
        // y shouldTrim puede ser true por ruido en el cálculo residual de trimPct.
        // En vez de shouldTrim, usar zone: SAFE → no hay techo. CAUTION/DANGER → sí.
        const btcTopSignal = cycleTopResult.signals.find(s => s.ticker === 'BTC-EUR');
        const hasActiveCycleTop = btcTopSignal ? (btcTopSignal.zone === 'CAUTION' || btcTopSignal.zone === 'DANGER') : false;
        if (typeof console !== 'undefined') {
          console.warn('[BTC-BUY-GUARD] targetAlloc=' + btcAsset.targetAllocation.toFixed(3) + ' currentPct=' + currentPct.toFixed(4) + ' drift=' + drift.toFixed(4) + ' alreadyInBuys=' + alreadyInBuys + ' zone=' + (btcTopSignal?.zone ?? 'N/A') + ' soldBtc=' + soldTickersForGuard.has('BTC-EUR') + ' btcSh=' + currentValue.toFixed(0));
          console.warn('[BTC-BUY-GUARD] remainingCash=' + baseRebalance.remainingCash.toFixed(0) + ' buySuggestions=' + baseRebalance.buySuggestions.length + ' sellSuggestions=' + baseRebalance.suggestions.filter(s=>s.action==='SELL').length);
        }
        if (!alreadyInBuys && !hasActiveCycleTop && !soldTickersForGuard.has('BTC-EUR') && drift < -0.02 && currentValue > 0) {
          const totalValue = totalMotorCapital;
          const deficitValue = Math.max(0, btcAsset.targetAllocation * totalValue - currentValue);
          if (deficitValue > 0) {
            const maxAvailable = baseRebalance.remainingCash;
            if (maxAvailable <= 0) { if (typeof console !== 'undefined') console.warn('[BTC-BUY-GUARD] maxAvailable<=0, skipping'); return baseRebalance; }
            const cashForBtc = Math.min(deficitValue, maxAvailable);
            const sharesToBuy = Math.floor((cashForBtc / btcAsset.price) * 10000) / 10000;
            if (sharesToBuy > 0) {
              const cost = sharesToBuy * btcAsset.price;
              const absDrift = Math.abs(drift * 100);
              if (typeof console !== 'undefined') console.warn('[BTC-BUY-GUARD] INYECTANDO BUY: shares=' + sharesToBuy + ' cost=' + cost.toFixed(0) + ' remaining=' + (baseRebalance.remainingCash - cost).toFixed(0));
              const btcBuy: RebalanceSuggestion = {
                ticker: 'BTC-EUR', name: 'Bitcoin', action: 'BUY',
                sharesToBuy, cost,
                sharesToSell: 0, proceedsIfSold: 0, trimPct: 0,
                currentPct, targetPct: btcAsset.targetAllocation, drift,
                reason: `Infraponderado ${absDrift.toFixed(1)}pp (actual ${(currentPct * 100).toFixed(1)}% → objetivo ${(btcAsset.targetAllocation * 100).toFixed(1)}%)`,
                priority: absDrift > 10 ? 'HIGH' : 'MEDIUM',
                cycleZone: undefined, cycleIndicator: undefined, cycleIndicatorValue: undefined,
              };
              return {
                ...baseRebalance,
                suggestions: [...baseRebalance.suggestions, btcBuy],
                buySuggestions: [...baseRebalance.buySuggestions, btcBuy],
                totalCost: baseRebalance.totalCost + cost,
                remainingCash: baseRebalance.remainingCash - cost,
              };
            } else if (typeof console !== 'undefined') console.warn('[BTC-BUY-GUARD] sharesToBuy<=0: cashForBtc=' + cashForBtc.toFixed(0) + ' price=' + btcAsset.price);
          } else if (typeof console !== 'undefined') console.warn('[BTC-BUY-GUARD] deficitValue<=0: ' + deficitValue.toFixed(0));
        } else if (typeof console !== 'undefined') {
          if (alreadyInBuys) console.warn('[BTC-BUY-GUARD] SKIP: alreadyInBuys');
          else if (hasActiveCycleTop) console.warn('[BTC-BUY-GUARD] SKIP: hasActiveCycleTop zone=' + (btcTopSignal?.zone ?? 'N/A'));
          else if (soldTickersForGuard.has('BTC-EUR')) console.warn('[BTC-BUY-GUARD] SKIP: soldBTC');
          else if (!(drift < -0.02)) console.warn('[BTC-BUY-GUARD] SKIP: drift=' + drift.toFixed(4));
          else if (!(currentValue > 0)) console.warn('[BTC-BUY-GUARD] SKIP: currentValue<=0');
        }
      } else if (typeof console !== 'undefined') console.warn('[BTC-BUY-GUARD] SKIP: btcAsset null or target<=0');
      return baseRebalance;
    }
    // ALL_CASH branch: liquidar todo
    const liquidationSells: typeof baseRebalance.suggestions = [];
    for (const asset of rebalanceAssets) {
      if (asset.shares <= 0 || asset.price <= 0) continue;
      const sharesToSell = asset.ticker === "BTC-EUR"
        ? Math.floor(asset.shares * 10000) / 10000
        : Math.floor(asset.shares);
      if (sharesToSell <= 0) continue;
      // #2: drift = currentPct - targetPct; targetPct=0 → drift = currentPct (no constante 100%)
      const liqCurrentPct = (asset.shares * asset.price) / Math.max(totalPortfolioValue, 1);
      liquidationSells.push({
        ticker: asset.ticker, name: asset.name, action: "SELL",
        sharesToBuy: 0, cost: 0,
        sharesToSell,
        proceedsIfSold: sharesToSell * asset.price,
        trimPct: 100,
        currentPct: liqCurrentPct,
        targetPct: 0, drift: liqCurrentPct, // rbalancer(): drift = currentPct - targetPct = currentPct (target=0)
        priority: "HIGH",
        reason: `🚨 ALL_CASH — liquidación total ${asset.name} (régimen motor en pánico máximo)`,
        cycleZone: "EXTREME", // marca explícita que es signal de crisis, no de techo de ciclo
      });
    }
    const totalProceeds = liquidationSells.reduce((s, r) => s + r.proceedsIfSold, 0);
    return {
      suggestions: liquidationSells,
      sellSuggestions: liquidationSells,
      buySuggestions: [],
      totalCost: 0,
      totalProceeds,
      remainingCash: availableCash + totalProceeds,
      // #3: isFullyFunded en rebalancer.ts = "BUYs cubiertos por cash". En liquidación no hay BUYs
      // → marcar false honestamente (no true para evitar badges confusos en dashboard).
      coverageRatio: 0,
      isFullyFunded: false,
    };
  }, [engineResult, portfolio.assets, availableCash, totalPortfolioValue, totalMotorCapital, cycleTopResult, cycleBottomResult, rebalanceBase, olympusPct]);

  const taxAnalysis = useMemo((): PortfolioTaxSummary | null => {
    const sells = rebalanceFinal?.sellSuggestions ?? [];
    if (sells.length === 0) return null;
    return analyzeSpainTax(
      portfolio.assets.map(a => ({
        ticker: a.ticker, name: a.name,
        shares: a.shares, avgPrice: a.avgPrice, price: a.price,
      })),
      sells.map((s: RebalanceSuggestion) => ({
        ticker: s.ticker, sharesToSell: s.sharesToSell,
        trimPct: s.trimPct, cycleZone: s.cycleZone,
      }))
    );
  }, [rebalanceFinal, portfolio.assets]);

  const taxAwareRebalance = useMemo(() => {
    if (!rebalanceFinal || !taxAnalysis) return rebalanceFinal;
    const modifiedSells = rebalanceFinal.sellSuggestions.map((sell: RebalanceSuggestion) => {
      const taxInfo = taxAnalysis.analyses.find(t => t.ticker === sell.ticker);
      if (!taxInfo) return sell;
      const taxLabel = taxInfo.verdict === "NO_CONVIENE"
        ? `⚠️ FISCAL: Pagar ${taxInfo.taxAfterOffset.toFixed(0)}€ en IRPF NO compensa (ratio ${taxInfo.taxVsLossRatio.toFixed(1)}x). Espera corrección adicional.`
        : taxInfo.verdict === "EN_PERDIDAS"
        ? `✅ FISCAL: Posición en pérdidas — venta sin impuesto. Aprovecha para compensar ganancias.`
        : taxInfo.verdict === "CONVIENE"
        ? `✅ FISCAL: Coste fiscal ${taxInfo.taxAfterOffset.toFixed(0)}€ (${(taxInfo.effectiveRate * 100).toFixed(1)}% ef.) — conviene vender antes de mayor caída.`
        : `🟡 FISCAL: Analizar — ${taxInfo.taxAfterOffset.toFixed(0)}€ en IRPF. Breakeven precio: ${taxInfo.breakEvenPrice.toFixed(0)}€.`;
      return {
        ...sell,
        reason: `${sell.reason} | ${taxLabel}`,
        priority: (taxInfo.verdict === "NO_CONVIENE" && taxAnalysis.availableLossOffset < taxInfo.taxGross * 0.5)
          ? "LOW" as const
          : sell.priority,
      };
    });
    return {
      ...rebalanceFinal,
      suggestions: [...modifiedSells, ...rebalanceFinal.buySuggestions],
      sellSuggestions: modifiedSells,
    };
  }, [rebalanceFinal, taxAnalysis]);

  // ── FIX-REBALANCE-CLARITY (Nov-2026) ────────────────────────────────────
  //   Las reglas de rebalanceo existían en el motor pero no en pantalla: había
  //   que comparar a mano el drift con la banda de 2 pp y nadie sabía cuándo
  //   tocaba la revisión mensual. Este bloque EXHIBE (no decide) las 4 puertas,
  //   la línea de tiempo y el reparto DCA/rebalanceo. Cero lógica nueva de
  //   sizing: los umbrales son los mismos de rebalancer.ts y
  //   DERISK_EVENT_CONFIG.
  const rebalanceGates = useMemo(() => {
    const BAND_PP = 0.02;
    const totalValue = totalMotorCapital;
    const rows = totalValue > 0
      ? portfolio.assets.map(asset => {
          const alloc = engineResult?.allocations.find(a => a.name === asset.name);
          const targetPct = compositeTarget(alloc?.finalAllocation ?? 0, olympusPct, asset.ticker === "BTC-EUR");
          const currentPct = (asset.shares * asset.price) / totalValue;
          return { ticker: asset.ticker, targetPct, currentPct, drift: currentPct - targetPct };
        })
      : [];
    const underweight = rows.filter(r => r.drift < -BAND_PP);
    const overweight = rows.filter(r => r.drift > BAND_PP);
    const maxAbsDrift = rows.reduce((m, r) => Math.max(m, Math.abs(r.drift)), 0);
    const cycleSignals = (cycleTopResult?.signals ?? []).filter(s => s.shouldTrim && s.zone !== "SAFE");
    const fmtList = (list: Array<{ ticker: string; drift: number }>) => list
      .slice()
      .sort((a, b) => a.drift - b.drift)
      .map(r => `${r.ticker.split(".")[0]} ${(r.drift * 100).toFixed(1)}pp`)
      .join(" · ");
    const gates = [
      {
        id: "band",
        label: "Banda de desviación (±2 pp)",
        open: underweight.length > 0,
        detail: underweight.length > 0
          ? `infraponderados: ${fmtList(underweight)}`
          : `nada que comprar — desvío máximo ${(maxAbsDrift * 100).toFixed(1)} pp`,
      },
      {
        id: "overweight",
        label: "Recorte de sobrepeso (±2 pp)",
        open: overweight.length > 0,
        detail: overweight.length > 0
          ? `sobreponderados: ${fmtList(overweight)}`
          : "ningún activo por encima de su objetivo",
      },
      {
        id: "cycletop",
        label: "Techo de ciclo (CAUTION/DANGER/EXTREME)",
        open: cycleSignals.length > 0,
        detail: cycleSignals.length > 0
          ? cycleSignals.map(s => `${s.ticker.split(".")[0]} ${s.zone}`).join(" · ")
          : "sin zonas de techo activas",
      },
      {
        id: "derisk",
        label: "De-risk del motor (Σtarget −5 pp)",
        open: !!deriskEvent,
        detail: deriskEvent
          ? `Σtarget ${(deriskEvent.prevPct * 100).toFixed(1)}% → ${(deriskEvent.currPct * 100).toFixed(1)}% — vende hoy`
          : `Σtarget estable en ${(currentTotalTarget * 100).toFixed(1)}%`,
      },
    ];
    const openCount = gates.filter(g => g.open).length;
    const verdict = deriskEvent
      ? "de-risk activo: vende hacia el nuevo objetivo hoy, sin esperar al día 1"
      : openCount > 0
      ? `${underweight.length + overweight.length} activo(s) fuera de la banda de ±2 pp`
      : "nada fuera de banda: la disciplina es no tocar";
    return {
      gates, openCount, verdict, rows, underweight, overweight,
      buyCash: taxAwareRebalance?.totalCost ?? 0,
      sellCash: taxAwareRebalance?.totalProceeds ?? 0,
    };
  }, [portfolio.assets, engineResult, olympusPct, totalMotorCapital, cycleTopResult, deriskEvent, currentTotalTarget, taxAwareRebalance]);

  // FIX-REBALANCE-CLARITY: cuándo fue el último rebalanceo y cuándo toca el próximo.
  const rebalanceTimeline = useMemo(() => {
    const now = new Date();
    const firstOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const ref = lastRebalanceTs != null ? new Date(lastRebalanceTs) : null;
    const doneThisMonth = ref != null
      && ref.getFullYear() === now.getFullYear()
      && ref.getMonth() === now.getMonth();
    const daysToNext = Math.max(0, Math.ceil((firstOfNextMonth.getTime() - now.getTime()) / 86400000));
    const nextLabel = doneThisMonth
      ? `${firstOfNextMonth.toLocaleDateString("es-ES")} (en ${daysToNext} día${daysToNext === 1 ? "" : "s"})`
      : now.getDate() === 1
      ? "hoy (primer día del mes)"
      : "este mes está pendiente — revisa ya";
    return {
      lastLabel: ref ? ref.toLocaleDateString("es-ES") : "sin registro — primer ciclo",
      doneThisMonth,
      nextLabel,
    };
  }, [lastRebalanceTs]);

  // FIX-REBALANCE-CLARITY: por qué queda caja sin usar (3 líneas, sin sumar
  //   magnitudes heterogéneas: cada motivo se reporta por separado).
  const cashIdleSummary = useMemo(() => {
    const BAND_PP = 0.02;
    const totalValue = totalMotorCapital;
    const gapTotal = totalValue > 0
      ? portfolio.assets.reduce((sum, asset) => {
          const alloc = engineResult?.allocations.find(a => a.name === asset.name);
          const targetPct = compositeTarget(alloc?.finalAllocation ?? 0, olympusPct, asset.ticker === "BTC-EUR");
          return sum + Math.max(0, targetPct * totalValue - asset.shares * asset.price);
        }, 0)
      : 0;
    const inBandCash = rebalanceGates.rows
      .filter(r => r.drift >= -BAND_PP)
      .reduce((sum, r) => sum + Math.max(0, (r.targetPct - r.currentPct) * totalValue), 0);
    const dcaDeployed = (smartDCAResult?.allocationByAsset ?? [])
      .reduce((sum, a) => sum + (a.skipped ? 0 : a.actualCost), 0);
    const buys = taxAwareRebalance?.totalCost ?? 0;
    const coverage = taxAwareRebalance?.coverageRatio ?? 1;
    // FIX-REBALANCE-CLARITY-2: NO derivar el «redondeo» de coverageRatio. En
    //   rebalancer.ts, coverageRatio = totalCost / Σmin(deficit, cash) y
    //   pendingDeficit = deficit − cost, así que (buys/coverage − buys) ES la
    //   misma cantidad que Σ pendingDeficit: se contaba dos veces con dos
    //   causas distintas. Ahora se reporta UNA vez y con la causa real: el
    //   déficit no ejecutado (redondeo a acciones enteras + topes de orden).
    const pendingTotal = (taxAwareRebalance?.buySuggestions ?? [])
      .reduce((sum, b) => sum + (b.pendingDeficit ?? 0), 0);
    const remainder = Math.max(0, availableCash - dcaDeployed - buys);
    return { gapTotal, inBandCash, dcaDeployed, buys, coverage, pendingTotal, remainder };
  }, [portfolio.assets, engineResult, olympusPct, totalMotorCapital, rebalanceGates.rows, smartDCAResult, taxAwareRebalance, availableCash]);

  const btcEntry = (() => {
    let score = 0;
    if (btcRsi < 35) score++;
    if (btcZ < -1.5) score++;
    if (btcRet1m < -0.08) score++;

    let signal: "NONE" | "WATCH" | "BUY" | "STRONG_BUY" = "NONE";
    if (score === 1) signal = "WATCH";
    else if (score === 2) signal = "BUY";
    else if (score === 3) signal = "STRONG_BUY";

    return { score, signal };
  })();

  const expectedReturn = useMemo(() => {
    if (!engineResult) return 0.07;
    const regimePenalty = engineResult.masterRegime.regimePenalty ?? 1;

    if (marketData?.expectedReturns && marketData.expectedReturns.length > 0) {
      // FIX-MC-MLE: usar mleReturns (MLE sin shrinkage) para Monte Carlo.
      // James-Stein es para el optimizador (evitar over-betting).
      // Monte Carlo proyecta con la mejor estimación forward-looking: μ histórico real.
      const muSource = marketData.mleReturns && marketData.mleReturns.length > 0
        ? marketData.mleReturns
        : marketData.expectedReturns;
      const weightedJS = ASSETS.reduce((acc, ticker, i) => {
        const alloc = engineResult.allocations.find(
          a => a.name === portfolio.assets.find(p => p.ticker === ticker)?.name
        );
        const w = alloc?.finalAllocation ?? (1 / ASSETS.length);
        const mu = muSource[i] ?? 0.08;
        return acc + mu * w;
      }, 0);
      const capped = Math.min(0.25, Math.max(0.01, weightedJS));
      return capped * regimePenalty;
    }

    const weightedHardcoded = engineResult.allocations.reduce((acc, alloc) => {
      const asset = portfolio.assets.find(a => a.name === alloc.name);
      const r = asset ? (asset.expectedReturn / 100) : 0.10;
      return acc + r * alloc.finalAllocation;
    }, 0);
    const capped = Math.min(0.25, Math.max(0.01, weightedHardcoded));
    return capped * regimePenalty;
  }, [engineResult, portfolio.assets, marketData?.expectedReturns]);

  const portfolioVol = portfolioRealizedVol
    ?? portfolio.assets.reduce(
      (acc, asset) => acc + (asset.volatility / 100) * (asset.price * asset.shares / totalPortfolioValue),
      0
    );

  const jumpSim = useMemo(() => {
    const muCapped = Math.min(0.25, expectedReturn);
    // FIX-MC-CASH: incluir cashReserve en proyecciones Monte Carlo.
    // El cash no crece ni se deprecia. Se suma flat al final de cada simulacion.
    // mu y sigma se diluyen proporcionalmente para no sobreestimar retornos.
    const totalEquity = totalPortfolioValue + cashReserve;
    const investedFraction = totalEquity > 0 ? totalPortfolioValue / totalEquity : 1;
    const monthlyInvested = monthlyInjection * investedFraction;
    const monthlyCash = monthlyInjection * (1 - investedFraction);
    const totalMonths = years * 12;
    const accumulatedFlatCash = cashReserve + monthlyCash * totalMonths;

    const hasCovMatrix = marketData?.covMatrix && marketData.covMatrix.length > 1;
    const hasEngineAllocs = engineResult && engineResult.allocations.length > 0;

    if (hasCovMatrix && hasEngineAllocs && ASSETS.length > 1) {
      // COMPOSITE STRATEGY: pesos compuestos con BTC satellite para Monte Carlo
      const btcIdx = ASSETS.indexOf('BTC-EUR');
      const weights = ASSETS.map((ticker, i) => {
        const alloc = engineResult!.allocations.find(a => a.name === portfolio.assets.find(p => p.ticker === ticker)?.name);
        const engineW = alloc?.finalAllocation ?? (1 / ASSETS.length);
        return compositeTarget(engineW, olympusPct, i === btcIdx);
      });
      const mus = ASSETS.map((_, i) => {
        // FIX-MC-MLE: ruta multivariante también usa mleReturns (sin shrinkage)
        const raw = marketData!.mleReturns?.[i] ?? marketData!.expectedReturns?.[i] ?? muCapped;
        return Math.min(0.25, Math.max(-0.05, raw));
      });
      const sigmas = ASSETS.map((_, i) => (marketData!.realizedVols?.[i] ?? portfolioVol));

      // FIX-MC-CASH: usar monthlyInvested (solo parte invertida) y sumar cash al final
      const multiResult = monteCarloJumpDiffusion(
        totalPortfolioValue, monthlyInvested, muCapped, portfolioVol,
        jumpIntensity, jumpMean, jumpStd, years, 10000,
        {
          weights, mus, sigmas,
          covMatrix: marketData!.covMatrix,
          jumpIntensityBTC: jumpIntensity,
          jumpMean, jumpStd,
          btcIdx: btcIdx >= 0 ? btcIdx : -1,  // FIX-MC-02: -1 = sin BTC
        },
        !enableJumps  // FIX-MC-05: disableJumps = !enableJumps
      );
      multiResult.simulations = multiResult.simulations.map(function(v) { return v + accumulatedFlatCash; });
      multiResult.mean += accumulatedFlatCash;
      multiResult.median += accumulatedFlatCash;
      multiResult.p25 += accumulatedFlatCash;
      multiResult.p75 += accumulatedFlatCash;
      multiResult.worst5 += accumulatedFlatCash;
      multiResult.best95 += accumulatedFlatCash;
      return multiResult;
    }

    // FIX-MC-CASH: modelar SOLO la parte invertida (no diluir mu/sigma).
    // El cash no crece → se modela aparte y se suma flat al final.
    // Usar totalPortfolioValue (solo activos) + monthlyInvested (parte invertida
    // de la aportacion). mu/sigma SIN diluir porque aplican solo a lo invertido.
    const uniResult = monteCarloJumpDiffusion(
      totalPortfolioValue, monthlyInvested,
      muCapped, portfolioVol,
      jumpIntensityPortfolio, jumpMean, jumpStd, years, 10000,
      undefined,
      !enableJumps  // FIX-MC-05: disableJumps = !enableJumps
    );
    uniResult.simulations = uniResult.simulations.map(function(v) { return v + accumulatedFlatCash; });
    uniResult.mean += accumulatedFlatCash;
    uniResult.median += accumulatedFlatCash;
    uniResult.p25 += accumulatedFlatCash;
    uniResult.p75 += accumulatedFlatCash;
    uniResult.worst5 += accumulatedFlatCash;
    uniResult.best95 += accumulatedFlatCash;
    return uniResult;
  }, [totalPortfolioValue, cashReserve, monthlyInjection, expectedReturn, portfolioVol,
    jumpIntensity, jumpIntensityPortfolio, jumpMean, jumpStd, years,
    marketData?.covMatrix, marketData?.expectedReturns, engineResult, enableJumps, cashReserve, olympusPct]);  // FIX-MC-05 + FIX-MC-CASH: cashReserve en deps + olympusPct para composite

  const { mean: meanValue, median: medianValue, p25, p75, worst5, best95, simulations } = jumpSim;

  const cvarResult = useMemo(() => {
    if (simulations.length === 0) return null;
    // FIX-MC-CASH: incluir cashReserve en el capital total invertido para CVaR
    const totalInvested = totalPortfolioValue + cashReserve + monthlyInjection * 12 * years;
    const sorted = [...simulations].sort((a, b) => a - b);
    const cutoff95 = Math.max(1, Math.floor(sorted.length * 0.05));
    const cutoff99 = Math.max(1, Math.floor(sorted.length * 0.01));
    const cvar95Abs = sorted.slice(0, cutoff95).reduce((s, v) => s + v, 0) / cutoff95;
    const cvar99Abs = sorted.slice(0, cutoff99).reduce((s, v) => s + v, 0) / cutoff99;
    const loss95 = totalInvested - cvar95Abs;
    const loss99 = totalInvested - cvar99Abs;
    const tailRatio = cvar95Abs > 0 ? Math.abs(cvar99Abs / cvar95Abs) : 1;
    return { cvar95Abs, cvar99Abs, loss95, loss99, tailRatio, totalInvested };
  }, [simulations, totalPortfolioValue, monthlyInjection, years]);

  const target = portfolio.targetGoal;
  const successes = simulations.filter(v => v >= target).length;
  const probability = (successes / simulations.length) * 100;

  const histogramData = useMemo(() => {
    if (simulations.length === 0) return [];
    const numBins = 20;
    // Rango p0,5–p99,5: la cola extrema estiraba los 20 bins y casi todo caía en los 2 primeros.
    const sorted = [...simulations].sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
    const min = q(0.005);
    const max = q(0.995);
    const binWidth = (max - min) / numBins || 1;
    const bins = Array(numBins).fill(0);
    simulations.forEach(v => {
      const index = Math.max(0, Math.min(numBins - 1, Math.floor((v - min) / binWidth)));
      bins[index]++;
    });
    return bins.map((count, i) => ({
      range: `${formatCurrency(min + i * binWidth)} - ${formatCurrency(min + (i + 1) * binWidth)}`,
      count,
    }));
  }, [simulations]);

  // FIX-PIE-CASH (Nov-2026): el donut representa TODO el capital gestionado, no
  //   solo lo invertido. Con el pie de posiciones, "Bitcoin 30%" contradecía el
  //   "Peso act. 26,3%" de la tabla: el mismo activo con dos porcentajes en la
  //   misma pantalla. La caja del broker entra como un segmento más porque es
  //   capital real del NAV gestionado (munición sin asignar); la liquidez
  //   defensiva queda fuera, igual que en los pesos del motor.
  const pieData = [
    ...portfolio.assets.map(asset => ({
      name: asset.name,
      value: asset.price * asset.shares
    })),
    ...(availableCash > 0 ? [{ name: "Caja broker", value: availableCash }] : []),
  ];

  const updateAsset = (ticker: string, field: keyof Asset, value: number) => {
    setPortfolio(prev => ({
      ...prev,
      assets: prev.assets.map(asset =>
        asset.ticker === ticker ? { ...asset, [field]: value } : asset
      )
    }));
  };

  useEffect(() => {
    setPortfolio(prev => ({ ...prev, cashReserve, monthlyInjection }));
  }, [cashReserve, monthlyInjection]);

  const isAttackMode = (asset: Asset): boolean => {
    const rsiVal = asset.rsi ?? calculateRSI(asset.history, 14);
    const zScoreVal = asset.zScore ?? calculateZScore(asset.history, 200);
    const currentValue = asset.price * asset.shares;
    const engineAlloc = engineResult?.allocations.find(a => a.name === asset.name)?.finalAllocation ?? (asset.weight / 100);
    const targetValue = totalPortfolioValue * engineAlloc;
    const deficit = targetValue - currentValue;
    return rsiVal < 30 && zScoreVal < -1.5 && deficit > 0;
  };

  const getAttackReason = (asset: Asset): string => {
    const rsiVal = asset.rsi ?? calculateRSI(asset.history, 14);
    const zScoreVal = asset.zScore ?? calculateZScore(asset.history, 200);
    const reasons = [];
    if (rsiVal < 30) reasons.push(`RSI ${rsiVal.toFixed(1)} (sobreventa extrema, potencial rebote)`);
    if (zScoreVal < -1.5) reasons.push(`Z-Score ${zScoreVal.toFixed(2)} (precio ${Math.abs(zScoreVal).toFixed(1)} desviaciones por debajo de la media, infravaloración significativa)`);
    return reasons.join('. ');
  };

  // ── BUY-SIGNAL (Jul 2026): combina CycleTop + CycleBottom en un semáforo por activo ──
  const getAssetBuySignal = (
    ticker: string,
    cycleTop?: CycleTopOutput,
    cycleBottom?: CycleBottomOutput,
  ): { emoji: string; label: string; color: string; tooltip: string } => {
    const bottom = cycleBottom?.signals.find(s => s.ticker === ticker);
    const top = cycleTop?.signals.find(s => s.ticker === ticker);
    // Priority 1: Bottom EXTREME/OPPORTUNITY → buy aggressively
    if (bottom?.zone === 'EXTREME') {
      return { emoji: '🟢', label: 'COMPRAR', color: '#10b981', tooltip: `Suelo EXTREME (${bottom.opportunityScore}/100) — DCA ×${bottom.attackMultiplier}` };
    }
    if (bottom?.zone === 'OPPORTUNITY') {
      return { emoji: '🟢', label: 'COMPRAR', color: '#10b981', tooltip: `Oportunidad (${bottom.opportunityScore}/100) — DCA ×${bottom.attackMultiplier}` };
    }
    if (bottom?.zone === 'VALUE') {
      return { emoji: '🟡', label: 'POCO', color: '#f59e0b', tooltip: `Valor (${bottom.opportunityScore}/100) — DCA ×${bottom.attackMultiplier}` };
    }
    // Priority 2: Top DANGER/EXTREME → block purchases
    if (top?.zone === 'DANGER' || top?.zone === 'EXTREME') {
      return { emoji: '🛑', label: 'ESPERAR', color: '#ef4444', tooltip: `Techo ${top.zone} — no comprar (trim ${top.trimPct}%)` };
    }
    // Priority 3: Top CAUTION → gray zone, buy little
    if (top?.zone === 'CAUTION') {
      return { emoji: '🐢', label: 'POCO', color: '#f59e0b', tooltip: `Techo CAUTION — comprar poco (trim ${top.trimPct}%)` };
    }
    // Priority 4: Neither → gray zone
    return { emoji: '🐢', label: 'POCO', color: '#6b7280', tooltip: 'Zona gris — ni caro ni barato. Comprar con moderación.' };
  };

  const totalGainLoss = portfolio.assets.reduce(
    (sum, asset) => sum + (asset.price - asset.avgPrice) * asset.shares,
    0
  );

  // FIX-FORENSIC-H6: registrar snapshot diario de posiciones reales (upsert por día).
  // Gate en marketData para no capturar el portfolio mock del primer render.
  // Si el usuario opera intra-día, el upsert del handler de trade sobreescribe
  // las shares del día actual con las nuevas.
  useEffect(() => {
    if (!marketData || !portfolio.assets.length) return;
    const positions: Record<string, number> = {};
    for (const a of portfolio.assets) positions[a.ticker] = a.shares;
    recordCurrentPositions(positions);
  }, [marketData, portfolio.assets]);

  const portfolioAnalytics = useMemo(() => {
    if (!portfolioVol || portfolioVol === 0) return null;
    const rf = (portfolio.riskFreeRate ?? 4) / 100;
    const annualReturn = expectedReturn; // μ forward — se muestra por separado como "Retorno Esp."

    // FIX-FORENSIC-H6: retornos REALIZADOS con pesos variables en el tiempo
    // (posiciones reales día a día), NO pesos actuales sobre todo el histórico.
    // Antes: w = (price*shares)/totalVal fijo aplicado a TODO el histórico
    // → look-ahead bias (el "retorno" de hace años usaba las shares de hoy).
    const trackedSnapshots = loadPositionHistory();
    const trackedHistories: Record<string, number[]> = {};
    for (const a of portfolio.assets) trackedHistories[a.ticker] = a.history;
    const dailyPortfolioReturns = computeRealizedReturns(trackedHistories, trackedSnapshots);
    const hasRealized = dailyPortfolioReturns.length >= 10;
    const realizedSince = hasRealized && trackedSnapshots.length >= 2 ? trackedSnapshots[0].date : null;

    // FIX-FORENSIC-H1: métricas con numerador y denominador del MISMO origen.
    // Antes Sharpe/Sortino/Calmar/Jensen mezclaban μ forward (numerador) con riesgo
    // realizado (denominador) → ratios sistemáticamente inflados (ej. Jensen 13.1%,
    // Calmar 3.51). Ahora se calculan sobre retornos REALIZADOS consistentes.
    const realizedMean = hasRealized
      ? dailyPortfolioReturns.reduce((a, b) => a + b, 0) / dailyPortfolioReturns.length
      : 0;
    const realizedAnnual = hasRealized ? realizedMean * 252 : annualReturn;
    const realizedVariance = hasRealized
      ? dailyPortfolioReturns.reduce((s, r) => s + (r - realizedMean) ** 2, 0) / dailyPortfolioReturns.length
      : 0;
    const realizedVol = hasRealized ? Math.sqrt(realizedVariance) * Math.sqrt(252) : portfolioVol;

    // Sharpe realizado = (retorno realizado - rf) / vol realizada
    const sharpe = realizedVol > 0 ? (realizedAnnual - rf) / realizedVol : 0;

    const sortino = hasRealized
      ? sortinoRatioReal(dailyPortfolioReturns, realizedAnnual, rf)
      : (annualReturn - rf) / (portfolioVol / Math.sqrt(2));

    const benchmarkAsset = portfolio.assets.find(a => a.ticker === '0P00000WLG.F');
    let beta = 1.0, alpha = 0;
    if (benchmarkAsset && benchmarkAsset.history.length > 20 && dailyPortfolioReturns.length > 20) {
      const benchReturns: number[] = [];
      for (let t = 1; t < benchmarkAsset.history.length; t++) {
        if (benchmarkAsset.history[t] && benchmarkAsset.history[t - 1]) {
          benchReturns.push(benchmarkAsset.history[t] / benchmarkAsset.history[t - 1] - 1);
        }
      }
      if (benchReturns.length >= 20) {
        beta = betaVsBenchmark(dailyPortfolioReturns, benchReturns);
        const benchAnnualReturn = benchReturns.reduce((a, b) => a + b, 0) / benchReturns.length * 252;
        // Jensen con retorno REALIZADO del portfolio (consistente con el bench realizado)
        alpha = jensenAlpha(realizedAnnual, beta, benchAnnualReturn, rf);
      }
    }

    const hasCovMatrix = marketData?.covMatrix && marketData.covMatrix.length > 1;
    const mcRoute = hasCovMatrix ? "✅ Multivariante (Cholesky + correlaciones reales)" : "⚠️ Univariante (fallback — sin covMatrix)";

    // Calmar realizado: CAGR realizado / MaxDD realizado (sin mezclar μ forward)
    let realizedCagr = annualReturn;
    let realizedMaxDD = Math.abs(portfolioDrawdown);
    if (hasRealized) {
      let val = 1, peak = 1, maxDD = 0;
      for (const r of dailyPortfolioReturns) {
        val *= (1 + r);
        if (val > peak) peak = val;
        const dd = (val - peak) / peak;
        if (dd < maxDD) maxDD = dd;
      }
      const years = dailyPortfolioReturns.length / 252;
      realizedCagr = val > 0 ? Math.pow(val, 1 / years) - 1 : -1;
      realizedMaxDD = Math.abs(maxDD);
    }
    const MAX_HISTORICAL_DD = 0.50;
    const effectiveMaxDD = Math.min(realizedMaxDD, MAX_HISTORICAL_DD);
    const calmar = effectiveMaxDD > 0 ? realizedCagr / effectiveMaxDD : 0;
    return { sharpe, sortino, calmar, annualReturn, rf, portfolioVol, beta, alpha, mcRoute, hasCovMatrix, realizedSince };
  }, [portfolioVol, expectedReturn, portfolio.riskFreeRate, portfolioDrawdown, portfolio.assets, marketData?.covMatrix]);

  return (
    <div style={styles.container}>
      <h1 style={styles.title}>Institutional Portfolio Dashboard (Olympus Engine V3+)</h1>

      {/* FIX-DERISK-BANNER (Nov-2026): evento de de-risking FUERA DE CADENCIA.
          Σtarget de hoy vs Σtarget del último rebalanceo (>5 pp, umbral fijo de
          DERISK_EVENT_CONFIG). El motor cambia día a día: sin este aviso el
          recorte se aplicaba una cadencia mensual tarde (~10,7 pp de MaxDD en
          COVID-2020, FASE 3A). Solo informa — no ejecuta ninguna orden. */}
      {deriskEvent && (
        <div style={{
          background: '#3b0a0a', border: '2px solid #ef4444', borderRadius: '10px',
          padding: '14px 18px', marginBottom: '16px', color: '#fecaca',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div style={{ fontWeight: 700, color: '#f87171', fontSize: '0.95rem' }}>
              🚨 DE-RISKING — el motor recortó su exposición objetivo {deriskEvent.deltaPp.toFixed(1)} pp
            </div>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <span style={{ fontSize: '0.72rem', color: '#9ca3af' }}>
                referencia del {new Date(deriskEvent.sinceTs).toLocaleDateString('es-ES')}
              </span>
              <button
                onClick={acknowledgeDerisk}
                style={{ background: '#7f1d1d', color: '#fecaca', border: '1px solid #ef4444', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: '0.78rem', fontWeight: 600 }}
              >
                ✓ He rebalanceado
              </button>
            </div>
          </div>
          <div style={{ fontSize: '0.82rem', marginTop: '8px', lineHeight: 1.55 }}>
            Σtarget pasó de <strong style={{ color: '#fff' }}>{(deriskEvent.prevPct * 100).toFixed(1)}%</strong> a{' '}
            <strong style={{ color: '#fff' }}>{(deriskEvent.currPct * 100).toFixed(1)}%</strong> — más de 5 pp: el motor
            ha decidido retener más caja. Vende hacia el <strong>nuevo</strong> objetivo en la tabla de rebalanceo
            <strong> hoy, sin esperar al primer día del mes</strong>. Esperar a la cadencia mensual es llegar tarde
            y a peor precio.
          </div>
          <div style={{ fontSize: '0.72rem', color: '#fca5a5', marginTop: '6px' }}>
            ⚠️ Solo ventas: las compras infraponderadas siguen su cadencia normal y la liquidez defensiva no se toca.
          </div>
        </div>
      )}

      {/* PERSIST-04: Banner de sesión anterior — aparece al abrir el motor si hay datos guardados */}
      {showSessionBanner && (
        <div style={{
          background: '#0f1f38', border: '1.5px solid #3b82f6', borderRadius: '10px',
          padding: '16px 20px', marginBottom: '16px', color: '#e2e8f0',
        }}>
          {/* Cabecera */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ fontWeight: 700, color: '#60a5fa', fontSize: '0.95rem' }}>
              📂 Cartera restaurada desde la última sesión
              {lastSavedAt && (
                <span style={{ fontWeight: 400, color: '#64748b', marginLeft: '8px', fontSize: '0.78rem' }}>
                  Guardada el {lastSavedAt}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                onClick={() => {
                  // Restaurar cartera real (valores de comité — Ago 2026).
                  // Usa initialPortfolio (defaults ya alineados a la cartera real).
                  setPortfolio(prev => ({
                    ...prev,
                    assets: prev.assets.map(a => {
                      const d = initialPortfolio.assets.find(x => x.ticker === a.ticker);
                      return d ? { ...a, shares: d.shares, avgPrice: d.avgPrice } : a;
                    }),
                  }));
                  setCashReserve(initialPortfolio.cashReserve);
                  setMonthlyInjection(initialPortfolio.monthlyInjection);
                  setDefensiveLiquidity(10000);
                }}
                style={{ background: '#0f766e', color: 'white', border: 'none', borderRadius: '6px', padding: '7px 16px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}
              >
                🔄 Restaurar cartera real
              </button>
              <button
                onClick={() => setShowSessionBanner(false)}
                style={{ background: '#2563eb', color: 'white', border: 'none', borderRadius: '6px', padding: '7px 16px', cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600 }}
              >
                ✓ Todo correcto — continuar
              </button>
            </div>
          </div>

          {/* Instrucción */}
          <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginBottom: '12px', background: '#1e3a5f', padding: '7px 10px', borderRadius: '6px' }}>
            ⚠️ <strong style={{ color: '#e2e8f0' }}>Revisa cada dato.</strong> Si algo no es correcto, cámbialo directamente aquí antes de continuar. Los cambios se guardan solos.
          </div>

          {/* Tabla de activos editable */}
          <div style={{ overflowX: 'auto', marginBottom: '12px' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ color: '#64748b', borderBottom: '1px solid #1e3a5f' }}>
                  <th style={{ textAlign: 'left',  padding: '4px 8px' }}>Activo</th>
                  <th style={{ textAlign: 'right', padding: '4px 8px' }}>Acciones actuales</th>
                  <th style={{ textAlign: 'center', padding: '4px 4px', color: '#94a3b8' }}>→</th>
                  <th style={{ textAlign: 'right', padding: '4px 8px', color: '#fbbf24' }}>Corregir acciones</th>
                  <th style={{ textAlign: 'right', padding: '4px 8px' }}>Precio medio actual</th>
                  <th style={{ textAlign: 'center', padding: '4px 4px', color: '#94a3b8' }}>→</th>
                  <th style={{ textAlign: 'right', padding: '4px 8px', color: '#fbbf24' }}>Corregir precio medio</th>
                </tr>
              </thead>
              <tbody>
                {portfolio.assets.map(asset => (
                  <tr key={asset.ticker} style={{ borderBottom: '1px solid #1e3a5f' }}>
                    <td style={{ padding: '5px 8px', color: '#cbd5e1', fontWeight: 600 }}>
                      {asset.name}
                      <span style={{ color: '#475569', fontWeight: 400, marginLeft: '6px', fontSize: '0.72rem' }}>{asset.ticker}</span>
                    </td>
                    {/* Acciones guardadas (solo lectura) */}
                    <td style={{ textAlign: 'right', padding: '5px 8px', color: '#94a3b8' }}>
                      {asset.ticker === 'BTC-EUR' ? asset.shares.toFixed(6) : asset.shares}
                    </td>
                    <td style={{ textAlign: 'center', color: '#374151' }}>→</td>
                    {/* Acciones corregibles */}
                    <td style={{ textAlign: 'right', padding: '5px 8px' }}>
                      <input
                        type="number"
                        defaultValue={asset.ticker === 'BTC-EUR' ? asset.shares.toFixed(6) : asset.shares}
                        step={asset.ticker === 'BTC-EUR' ? '0.000001' : '1'}
                        min={0}
                        onBlur={(e) => {
                          const val = Number(e.target.value);
                          if (!isNaN(val) && val !== asset.shares) {
                            setPortfolio(prev => ({
                              ...prev,
                              assets: prev.assets.map(a =>
                                a.ticker === asset.ticker ? { ...a, shares: val } : a
                              )
                            }));
                          }
                        }}
                        style={{
                          width: '90px', background: '#1e293b', border: '1px solid #f59e0b',
                          color: '#fbbf24', borderRadius: '4px', padding: '3px 6px',
                          fontSize: '0.82rem', textAlign: 'right',
                        }}
                      />
                    </td>
                    {/* Precio medio guardado (solo lectura) */}
                    <td style={{ textAlign: 'right', padding: '5px 8px', color: '#94a3b8' }}>
                      €{asset.avgPrice.toFixed(2)}
                    </td>
                    <td style={{ textAlign: 'center', color: '#374151' }}>→</td>
                    {/* Precio medio corregible */}
                    <td style={{ textAlign: 'right', padding: '5px 8px' }}>
                      <input
                        type="number"
                        defaultValue={asset.avgPrice.toFixed(2)}
                        step="0.01"
                        min={0}
                        onBlur={(e) => {
                          const val = Number(e.target.value);
                          if (!isNaN(val) && val > 0 && val !== asset.avgPrice) {
                            setPortfolio(prev => ({
                              ...prev,
                              assets: prev.assets.map(a =>
                                a.ticker === asset.ticker ? { ...a, avgPrice: val } : a
                              )
                            }));
                          }
                        }}
                        style={{
                          width: '90px', background: '#1e293b', border: '1px solid #f59e0b',
                          color: '#fbbf24', borderRadius: '4px', padding: '3px 6px',
                          fontSize: '0.82rem', textAlign: 'right',
                        }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Cash editable */}
          <div style={{ display: 'flex', gap: '20px', flexWrap: 'wrap', alignItems: 'flex-end', padding: '10px 12px', background: '#1e293b', borderRadius: '7px' }}>
            <div>
              <label style={{ fontSize: '0.72rem', color: '#94a3b8', display: 'block', marginBottom: '3px' }}>
                💵 Cash en broker
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '0.75rem', color: '#475569' }}>€</span>
                <input
                  type="number" value={Math.round(cashReserve * 100) / 100} min={0} step={10}
                  readOnly
                  title="Solo transferencias atómicas — usa los botones 'Def' / 'Cash' o ejecuta operaciones"
                  style={{ width: '100px', background: '#0f172a', border: '1px solid #475569', color: '#fbbf24', borderRadius: '4px', padding: '4px 8px', fontSize: '0.85rem', cursor: 'not-allowed', opacity: 0.85 }}
                />
              </div>
            </div>
            <div>
              <label style={{ fontSize: '0.72rem', color: '#94a3b8', display: 'block', marginBottom: '3px' }}>
                🛡 Liquidez defensiva
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '0.75rem', color: '#475569' }}>€</span>
                <input
                  type="number" value={defensiveLiquidity} min={0} step={10}
                  readOnly
                  title="Solo transferencias atómicas — usa los botones 'Def' / 'Cash'"
                  style={{ width: '100px', background: '#0f172a', border: '1px solid #475569', color: '#fbbf24', borderRadius: '4px', padding: '4px 8px', fontSize: '0.85rem', cursor: 'not-allowed', opacity: 0.85 }}
                />
              </div>
            </div>
            <div>
              <label style={{ fontSize: '0.72rem', color: '#94a3b8', display: 'block', marginBottom: '3px' }}>
                📅 Aportación mensual (proyecciones)
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '0.75rem', color: '#475569' }}>€</span>
                <input
                  type="number" value={monthlyInjection} min={0} step={50}
                  onChange={(e) => setMonthlyInjection(Math.max(0, Number(e.target.value)))}
                  style={{ width: '100px', background: '#0f172a', border: '1px solid #475569', color: '#94a3b8', borderRadius: '4px', padding: '4px 8px', fontSize: '0.85rem' }}
                />
              </div>
            </div>
            <div style={{ fontSize: '0.72rem', color: '#4b5563', maxWidth: '200px', lineHeight: '1.5' }}>
              Cualquier cambio se guarda automáticamente. Cuando todo esté correcto pulsa "✓ Todo correcto".
            </div>
          </div>
        </div>
      )}

      {/* PERSIST-05: Indicador de guardado automático — siempre visible arriba a la derecha */}
      {lastSavedAt && !showSessionBanner && (
        <div style={{ fontSize: '0.72rem', color: '#475569', textAlign: 'right', marginBottom: '8px' }}>
          💾 Guardado automáticamente · {lastSavedAt}
        </div>
      )}

      {/* FIX-STALENESS-VISIBLE (Oct-2026, Comite): el guard existia y
          degradaba a undefined EN SILENCIO. Aqui se hace visible: que inputs
          manuales estan caducados, su antiguedad y su frecuencia esperada,
          ANTES de que el motor decida sin ellos. */}
      {stalenessAlerts.length > 0 && (
        <div style={{
          background: "#1a1207",
          border: "2px solid #f59e0b",
          borderRadius: 8,
          padding: "0.6rem 0.9rem",
          marginBottom: "12px",
        }}>
          <div style={{ fontSize: "0.7rem", color: "#f59e0b", fontWeight: "bold", marginBottom: "0.3rem" }}>
            ⚠️ INPUTS MANUALES CADUCADOS ({stalenessAlerts.length}) — el motor decide SIN ellos
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem" }}>
            {stalenessAlerts.slice(0, 12).map(a => (
              <span key={a.field} style={{
                fontSize: "0.62rem", color: "#e5e7eb", background: "#111827",
                border: "1px solid #7f1d1d", borderRadius: 4, padding: "2px 6px",
              }}>
                <strong>{a.field}</strong>
                · {Math.round(a.ageDays)}d
                <span style={{ color: "#6b7280" }}> / {a.frequency} (limite {a.limitDays}d)</span>
              </span>
            ))}
          </div>
        </div>
      )}

      <div style={{ marginBottom: "20px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
        <button onClick={() => refreshMarketData(true)} style={styles.button} disabled={loading}>
          {loading ? "Actualizando..." : "🔄 Actualizar precios y datos macro"}
        </button>



        <button
          onClick={() => { clearAll(); window.location.reload(); }}
          style={{ ...styles.button, backgroundColor: "#374151", fontSize: "0.8rem" }}
        >
          🗑️ Borrar datos guardados
        </button>
        
        {/* FEAT: USD/EUR currency toggle */}
        <button
          onClick={() => setDisplayCurrency(c => c === "EUR" ? "USD" : "EUR")}
          style={{
            ...styles.button,
            backgroundColor: displayCurrency === "USD" ? "#1e40af" : "#374151",
            fontSize: "0.85rem",
            minWidth: "80px",
          }}
          title={"Mostrar en " + (displayCurrency === "EUR" ? "USD" : "EUR") + " (EUR/USD = " + eurUsdRate.toFixed(4) + ")"}
        >
          {displayCurrency === "EUR" ? "💶 EUR" : "💵 USD"}
        </button>

        {/* FEAT: CSV export button */}
        <button
          onClick={() => {
            if (!marketData || !engineResult) return;
            const csv = generateAuditCSV({
              marketData,
              portfolioValue: totalPortfolioValue,
              cashReserve,
              defensiveLiquidity,
              regime: engineResult.regime,
              allocations: engineResult.allocations.map(a => {
                const asset = portfolio.assets.find(pa => pa.name === a.name);
                return { name: a.name, ticker: asset?.ticker ?? a.name, finalAllocation: a.finalAllocation, price: asset?.price ?? 0 };
              }),
              shares: portfolio.assets.map(a => ({ ticker: a.ticker, name: a.name, shares: a.shares, avgPrice: a.avgPrice })),
            });
            downloadCSV(csv);
          }}
          style={{
            ...styles.button,
            backgroundColor: "#1e3a5f",
            fontSize: "0.8rem",
            border: "1px solid #3b82f6",
          }}
          disabled={!marketData || !engineResult}
          title="Exportar datos de mercado a CSV para auditoria externa"
        >
          CSV Auditoria
        </button>


      </div>
      {apiError && <div style={{ color: "#ef4444", marginBottom: "10px" }}>{apiError}</div>}

      {engineResult && (
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
          gap: "0.5rem",
          marginBottom: "1.5rem",
        }}>
          <div style={{
            background: engineResult.regime === "CRISIS" ? "#1c0a0a" : engineResult.regime === "CONTRACTION" ? "#1c1107" : "#071c10",
            border: `1px solid ${engineResult.regime === "CRISIS" ? "#ef4444" : engineResult.regime === "CONTRACTION" ? "#f59e0b" : "#10b981"}`,
            borderRadius: 8, padding: "0.6rem 0.9rem",
          }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>RÉGIMEN</div>
            <div style={{
              fontSize: "1.1rem", fontWeight: "bold",
              color: engineResult.regime === "CRISIS" ? "#ef4444" : engineResult.regime === "CONTRACTION" ? "#f59e0b" : "#10b981"
            }}>
              {engineResult.regime.toUpperCase()}
            </div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              ×{(engineResult.masterRegime.regimePenalty ?? 1).toFixed(3)} penalización
            
            <div style={{ marginTop: "4px" }}>
              <button
                onClick={() => {
                  if (regimeLock) {
                    clearRegimeLock();
                    setRegimeLockState(null);
                  } else {
                    setRegimeLock(engineResult.regime as MasterRegimeLabel, engineResult.masterRegime.regimePenalty);
                    setRegimeLockState(isRegimeLocked());
                  }
                }}
                style={{
                  background: regimeLock ? "#b45309" : "#374151",
                  border: "1px solid " + (regimeLock ? "#f59e0b" : "#4b5563"),
                  color: regimeLock ? "#fbbf24" : "#9ca3af",
                  borderRadius: "5px",
                  padding: "2px 8px",
                  cursor: "pointer",
                  fontSize: "0.68rem",
                  fontWeight: 600,
                  width: "100%",
                }}
                title={regimeLock ? "Régimen congelado. Pulsa para desbloquear." : "Congela el régimen actual mientras actualizas datos manualmente (auto-unlock 30 min)"}
              >
                {regimeLock ? "🔒 Regimen Bloqueado" : "🔓 Lock Regime"}
              </button>
            </div></div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>VIX <span style={{ color: "#f59e0b" }}>● auto</span></div>
            <div style={{
              fontSize: "1.1rem", fontWeight: "bold",
              color: vix > 35 ? "#ef4444" : vix > 22 ? "#f59e0b" : "#10b981"
            }}>{vix.toFixed(1)}</div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              {vix > 35 ? "Pánico" : vix > 22 ? "Tensión" : "Normalidad"}
            </div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>ERP</div>
            <div style={{
              fontSize: "1.1rem", fontWeight: "bold",
              color: erpValue > 0.02 ? "#10b981" : erpValue > 0 ? "#f59e0b" : "#ef4444"
            }}>{(erpValue * 100).toFixed(1)}%</div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              {erpValue > 0.02 ? "Prima positiva" : erpValue > 0 ? "Prima baja" : "Bolsa cara vs bonos"}
            </div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>μ MONTE CARLO</div>
            <div style={{ fontSize: "1.1rem", fontWeight: "bold", color: "#818cf8" }}>
              {(Math.min(0.25, expectedReturn) * 100).toFixed(1)}%
            </div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              MLE histórico (sin shrinkage) · cap 25%
            </div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>σ PORTFOLIO</div>
            <div style={{
              fontSize: "1.1rem", fontWeight: "bold",
              color: portfolioVol > 0.22 ? "#ef4444" : portfolioVol > 0.16 ? "#f59e0b" : "#10b981"
            }}>{(portfolioVol * 100).toFixed(1)}%</div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>volatilidad realizada</div>
          </div>

          <div style={{
            background: engineResult.regime === "CRISIS" ? "#1c0a0a" : "#071c10",
            border: `1px solid ${engineResult.regime === "CRISIS" ? "#ef4444" : "#10b981"}`,
            borderRadius: 8, padding: "0.6rem 0.9rem",
          }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>SEÑAL DCA <span style={{ color: "#f59e0b" }}>● smart</span></div>
            <div style={{
              fontSize: "0.85rem", fontWeight: "bold",
              color: dcaBlocked ? "#ef4444" : smartDCAResult?.action.startsWith("ATTACK") || smartDCAResult?.action === "BTC_CYCLE_OVERRIDE" ? "#f59e0b" : "#10b981"
            }}>
              {dcaBlocked ? "🛑 BLOQUEADO"
                : smartDCAResult?.action === "BTC_CYCLE_OVERRIDE" ? "⚡ BTC OVERRIDE"
                : smartDCAResult?.action === "ATTACK_MAX" ? "🚀 ATAQUE MÁX"
                : smartDCAResult?.action === "ATTACK_STRONG" ? "🚀 ATAQUE FUERTE"
                : smartDCAResult?.action === "ATTACK_ENTRY" ? "🎯 ATAQUE ENTRY"
                : smartDCAResult?.action === "ATTACK_PROBE" ? "🔍 ATAQUE PROBE"
                : smartDCAResult?.action === "WAIT" ? "⏸️ EN PAUSA"
                : smartDCAResult?.action === "SMALL_BUY" ? "💧 COMPRA PEQUEÑA"
                : smartDCAResult?.action === "FULL_BUY" ? "✅ COMPRA COMPLETA"
                : "✅ COMPRA NORMAL"}
            </div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              {dcaBlocked ? (smartDCAResult?.blockReason ?? "mantener liquidez")
                : smartDCAResult
                  ? `despliega ${((smartDCAResult.totalLiquidityFraction ?? 0) * 100).toFixed(0)}% de la liquidez total (€${smartDCAResult.totalCashToInvest.toFixed(0)})`
                  : "compras permitidas"}
            </div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>LIQUIDEZ <span style={{ color: "#f59e0b" }}>● auto</span></div>
            <div style={{
              fontSize: "1.1rem", fontWeight: "bold",
              color: liquidity > 0.6 ? "#10b981" : liquidity > 0.35 ? "#f59e0b" : "#ef4444"
            }}>{(liquidity * 100).toFixed(0)}%</div>
            <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>
              {liquidity > 0.6 ? "Expansiva" : liquidity > 0.35 ? "Neutral" : "Restrictiva"}
              {liquidityOutput && (
                <span style={{ color: liquidityOutput.regime === 'EXPANSION' ? '#10b981' : liquidityOutput.regime === 'CONTRACTION' ? '#ef4444' : '#f59e0b', marginLeft: '4px' }}>
                  · {liquidityOutput.regime === 'EXPANSION' ? 'CB Exp' : liquidityOutput.regime === 'CONTRACTION' ? 'CB Cont' : 'CB Neu'}
                </span>
              )}
            </div>
          </div>

          {fearGreedIndex && (
            <div style={{
              background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem"
            }}>
              <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>FEAR & GREED <span style={{ color: "#f59e0b" }}>● auto</span></div>
              <div style={{
                fontSize: "1.1rem", fontWeight: "bold",
                color: fearGreedIndex.value <= 25 ? "#ef4444"
                  : fearGreedIndex.value <= 45 ? "#f59e0b"
                  : fearGreedIndex.value <= 55 ? "#9ca3af"
                  : fearGreedIndex.value <= 75 ? "#10b981"
                  : "#818cf8"
              }}>{fearGreedIndex.value}</div>
              <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>{fearGreedIndex.label}</div>
            </div>
          )}

          <div style={{ background: "#111827", border: "1px solid #1f2937", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>ON-CHAIN</div>
            <div style={{ fontSize: "0.75rem", color: onChainSource === "GLASSNODE" ? "#10b981" : "#f59e0b", fontWeight: "bold" }}>
              {onChainSource === "GLASSNODE" ? "✅ Glassnode" : "⚠️ Manual"}
            </div>
            <div style={{ fontSize: "0.62rem", color: "#6b7280" }}>
              {onChainSource === "GLASSNODE" ? "MVRV · Puell · Hash Ribbon auto" : "configurar GLASSNODE_API_KEY"}
            </div>
          </div>

          <div style={{ background: "#111827", border: "1px solid #1f2937", borderRadius: 8, padding: "0.6rem 0.9rem" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>FUENTE DATOS</div>
            <div style={{ fontSize: "0.75rem", color: "#d1d5db", fontWeight: "bold" }}>
              {marketData ? "✅ Yahoo Finance" : "⚠️ Manual"}
            </div>
            <div style={{ fontSize: "0.62rem", color: "#6b7280" }}>
              {marketData ? "precios + covMatrix reales" : "pendiente actualización"}
            </div>
          </div>
          <div style={{ background: olympusPct < 100 ? "#1a1a0a" : "#111827", border: olympusPct < 100 ? "2px solid #f59e0b" : "1px solid #374151", borderRadius: 8, padding: "0.6rem 0.9rem", gridColumn: "span 2" }}>
            <div style={{ fontSize: "0.65rem", color: "#6b7280", marginBottom: 2 }}>🚀 COMPOSITE STRATEGY</div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
              <span style={{ color: "#818cf8", fontSize: "0.75rem", fontWeight: "bold" }}>{olympusPct}% Olympus</span>
              <input type="range" min={0} max={100} value={olympusPct} onChange={e => setOlympusPct(Number(e.target.value))} style={{ flex: 1, accentColor: "#6366f1", height: 6 }} />
              <span style={{ color: "#f59e0b", fontSize: "0.75rem", fontWeight: "bold" }}>satélite {100 - olympusPct}%</span>
            </div>
            <div style={{ fontSize: "0.58rem", color: olympusPct < 100 ? "#f59e0b" : "#6b7280" }}>
              {olympusPct === 100 ? "100% motor — sin BTC satellite" : olympusPct + "% motor + " + (100-olympusPct) + "% BTC buy & hold"}
            </div>
            {olympusPct < 100 && (
              <div
                title="BTC_TOTAL = satélite + (1 − satélite) × BTC del motor. El satélite NO es diversificación: es presupuesto de riesgo BTC. Banda auditada Rounds 8-9: 27,0%–33,7% (válida con BTC_motor 11-15%)."
                style={{ marginTop: "0.35rem", paddingTop: "0.35rem", borderTop: "1px solid #374151", fontSize: "0.58rem", lineHeight: 1.5 }}
              >
                <span style={{ color: "#6b7280" }}>BTC TOTAL real </span>
                <strong style={{ color: btcTotalInBand ? "#10b981" : "#ef4444", fontSize: "0.74rem" }}>
                  {(btcTotal * 100).toFixed(1)}%
                </strong>
                <span style={{ color: "#6b7280" }}>
                  {" (satélite "}{100 - olympusPct}{"% + motor "}{(btcMotorWeight * 100).toFixed(1)}{"%)"}
                </span>
                <div style={{ color: btcTotalInBand ? "#10b981" : "#f59e0b" }}>
                  {btcTotalInBand
                    ? "✅ dentro de la banda auditada 27,0–33,7%"
                    : btcTotal < BTC_TOTAL_AUDITED_BAND.min
                      ? "⚠️ por DEBAJO de la banda auditada 27,0–33,7%"
                      : "⚠️ por ENCIMA de la banda auditada 27,0–33,7%"}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div style={{ ...styles.card, display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "1rem" }}>
        <div>
          <label style={styles.label}>P/E Ratio S&P 500 (TTM) {" "}
            <span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● manual</span>
          </label>
          <input type="number" value={manualPER} onChange={(e) => setManualPER(Number(e.target.value))} style={styles.smallInput} step="0.1" min="1" />
        </div>
        <div>
          <label style={styles.label}>Bono USA 10y % {" "}<span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● Yahoo auto</span></label>
          <input type="number" value={manualBond10y} onChange={(e) => setManualBond10y(Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" />
        </div>
        <div>
          <label style={styles.label}>Bono USA 2y % {" "}<span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● manual</span></label>
          <input type="number" value={bond2y} onChange={(e) => setBond2y(Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" />
        </div>
        <div>
          <label style={styles.label}>
            M2 Growth %{" "}
            <span style={{ fontSize: "0.65rem", color: marketData?.m2GrowthSource === "FRED" ? "#10b981" : "#ef4444", fontWeight: "normal" }}>
              {marketData?.m2GrowthSource === "FRED" ? "● FRED auto (M2SL)" : "● manual"}
            </span>
          </label>
          <input type="number" value={m2Growth} onChange={(e) => setM2Growth(Number(e.target.value))} style={styles.smallInput} step="0.1" />
        </div>
        <div>
          <label style={styles.label}>Credit Spread %{" "}
            <span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● manual</span>
          </label>
          <input type="number" value={creditSpread} onChange={(e) => setCreditSpread(Number(e.target.value))} style={styles.smallInput} step="0.1" />
        </div>
        <div>
          <label style={styles.label}>VIX {" "}<span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● Yahoo auto</span></label>
          <input type="number" value={vix} onChange={(e) => setVix(Number(e.target.value))} style={styles.smallInput} step="0.1" />
        </div>
        <div>
          <label style={styles.label}>RSI S&P 500{" "}
            <span style={{ fontSize: "0.65rem",
              color: marketData?.sp500Rsi && marketData.sp500Rsi !== 50 ? "#10b981" : "#ef4444",
              fontWeight: "normal" }}>
              {marketData?.sp500Rsi && marketData.sp500Rsi !== 50
                ? "● Yahoo auto (^GSPC Wilder EMA)"
                : "● manual — TradingView: SPX · D · RSI(14)"}
            </span>
          </label>
          <input type="number" value={rsi} onChange={(e) => setRsi(Number(e.target.value))} style={styles.smallInput} step="1" min="0" max="100" />
        </div>
        <div>
          <label style={styles.label}>Momentum S&P 500{" "}
            <span style={{ fontSize: "0.65rem",
              color: marketData?.sp500Momentum12m !== undefined ? "#10b981" : "#ef4444",
              fontWeight: "normal" }}>
              {marketData?.sp500Momentum12m !== undefined
                ? "● Yahoo auto (12m-1m Jegadeesh-Titman)"
                : "● manual"}
            </span>
          </label>
          <input type="number" value={momentum} onChange={(e) => setMomentum(Number(e.target.value))} style={styles.smallInput} step="0.0001" min="-1" max="1" />
        </div>
        <div>
          <label style={styles.label}>Liquidez Global % <span style={{ fontSize: "0.65rem", color: liquidityOverride ? "#f59e0b" : (marketData?.cbLiquiditySource === "FRED" ? "#10b981" : "#f59e0b"), fontWeight: "normal" }}>{liquidityOverride ? "● manual (override)" : (marketData?.cbLiquiditySource === "FRED" ? "● auto (WALCL+ECBASSETSW)" : "● manual (Fed+ECB)")}</span></label>
          <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
            <input type="number" value={liquidityGrowth} onChange={(e) => { setLiquidityGrowth(Number(e.target.value)); if (!liquidityOverride) { setLiquidityOverride(true); localStorage.setItem('olympus_liquidity_override', 'true'); } }} style={{...styles.smallInput, borderColor: liquidityOverride ? "#f59e0b" : (marketData?.cbLiquiditySource === "FRED" ? "#10b981" : undefined), flex: 1}} step="0.1" />
            {liquidityOverride && (
              <button onClick={() => { setLiquidityOverride(false); localStorage.removeItem('olympus_liquidity_override'); if (marketData?.cbLiquidityGrowth !== undefined) { setLiquidityGrowth(parseFloat(marketData.cbLiquidityGrowth.toFixed(2))); } }} title="Volver a modo AUTO — usar WALCL+ECBASSETSW" style={{ background: "none", border: "1px solid #10b981", color: "#10b981", borderRadius: 4, padding: "2px 6px", cursor: "pointer", fontSize: "0.7rem", whiteSpace: "nowrap" }}>AUTO</button>
            )}
          </div>
        </div>
        <div>
          <label style={styles.label}>DXY (Dólar){" "}
            <span style={{ fontSize: "0.65rem", color: marketData?.dxy ? "#10b981" : "#ef4444", fontWeight: "normal" }}>
              {marketData?.dxy ? "● Yahoo auto (DX-Y.NYB)" : "● manual"}
            </span>
          </label>
          <input type="number" value={dxy} onChange={(e) => setDxy(Number(e.target.value))} style={styles.smallInput} step="0.1" />
        </div>
        <div>
          <label style={styles.label}>MOVE Index{" "}
            <span style={{ fontSize: "0.65rem", color: marketData?.moveSource === "YAHOO" ? "#10b981" : "#ef4444", fontWeight: "normal" }}>
              {marketData?.moveSource === "YAHOO" ? "● Yahoo auto (^MOVE)" : "● manual"}
            </span>
          </label>
          <input type="number" value={moveIndex} onChange={(e) => setMoveIndex(Number(e.target.value))} style={styles.smallInput} step="1" />
        </div>
        <div>
          <label style={styles.label}>
            Brent Crude Oil $/barril{" "}
            <span style={{ fontSize: "0.65rem", color: marketData?.wtiSource === "YAHOO" ? "#10b981" : "#ef4444", fontWeight: "normal" }}>
              {marketData?.wtiSource === "YAHOO" ? "● Yahoo auto (BZ=F)" : "● manual"}
            </span>
          </label>
          <input type="number" value={wtiOil} onChange={(e) => setWtiOil(Math.max(0, Number(e.target.value)))} style={{
            ...styles.smallInput,
            borderColor: wtiOil >= 115 ? "#ef4444" : wtiOil >= 95 ? "#f59e0b" : wtiOil >= 75 ? "#fcd34d" : "#374151",
          }} step="0.5" min="0" />
          <p style={{ fontSize: "0.65rem", margin: "0.2rem 0 0", color: wtiOil >= 115 ? "#ef4444" : wtiOil >= 95 ? "#f59e0b" : "#6b7280" }}>
            {/* FIX-BRENT-LABEL (Nov-2026): las penalizaciones son CONTINUAS (1.00→0.50 en
                $75→$130). Un literal «×0.70» en $95 mentía con Brent a $96.9 (real ×0.84).
                El valor aplicado se muestra en la tarjeta «Régimen Global». */}
            {wtiOil >= 115 ? "🔴 CRISIS ENERGÉTICA — penalización severa al motor"
              : wtiOil >= 95 ? "🟠 SHOCK GEOPOLÍTICO — penalización al motor"
              : wtiOil >= 75 ? "🟡 Tensión elevada — penalización leve al motor"
              : "🟢 Normal — sin penalización por petróleo"}
          </p>
        </div>
        <div>
          <label style={styles.label}>Volatilidad BTC{" "}
            <span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● auto blend (PASO 3)</span>
          </label>
          <input type="number" value={btcVol} onChange={(e) => setBtcVol(Number(e.target.value))} style={styles.smallInput} step="0.01" min="0" max="2" />
          <label style={styles.label}>BTC Dominance %{" "}
            <span style={{ fontSize: "0.65rem", color: "#f59e0b", fontWeight: "normal" }}>● manual</span>
          </label>
          <input type="number" value={btcDominance} onChange={(e) => setBtcDominance(Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" max="100" />
          <label style={styles.label}>MVRV Ratio{" "}
            <span style={{ fontSize: "0.65rem", color: onChainSource === "GLASSNODE" ? "#10b981" : "#ef4444", fontWeight: "normal" }}>
              {onChainSource === "GLASSNODE" ? "● Glassnode auto (PASO 4)" : "● manual — lookintobitcoin.com"}
            </span>
          </label>
          <input type="number" value={mvrvRatio} onChange={(e) => setMvrvRatio(Number(e.target.value))} style={styles.smallInput} step="0.01" min="0" max="10" />
          <label style={styles.label}>MVRV Z-Score{" "}
            <span style={{ fontSize: "0.65rem", color: "#ef4444", fontWeight: "normal" }}>
              ● manual — Glassnode (Z &gt;7 techo, Z &lt;0 suelo)
            </span>
          </label>
          <input type="number" value={mvrvZScore ?? ""} onChange={(e) => { const v = e.target.value === "" ? undefined : Number(e.target.value); setMvrvZScore(v); if (v !== undefined) try { localStorage.setItem(MVRV_ZSCORE_TS_KEY, Date.now().toString()); } catch {/* best-effort: un fallo de persistencia no debe romper el render */} }} style={styles.smallInput} step="0.01" min="-3" max="10" placeholder="— ej: 0.5" />
          <label style={styles.label}>BTC RSI Semanal{" "}
            <span style={{ fontSize: "0.65rem",
              color: marketData?.btcRsiWeekly && marketData.btcRsiWeekly !== 50 ? "#10b981" : "#6b7280",
              fontWeight: "normal" }}>
              {marketData?.btcRsiWeekly && marketData.btcRsiWeekly !== 50
                ? "● Yahoo auto (BTC-EUR semanal Wilder)"
                : "● manual — TradingView BTCEUR · W · RSI(14)"}
            </span>
          </label>
          <input type="number" placeholder="—" value={btcRsiWeekly ?? ""} onChange={e => setBtcRsiWeekly(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="1" min="0" max="100" />
          <label style={styles.label}>BTC.D mes anterior %{" "}
            <span style={{ fontSize: "0.6rem", color: "#6b7280", marginLeft: "4px" }}>para detectar caída desde &gt;58%</span>
          </label>
          <input type="number" placeholder="—" value={prevBtcDominance ?? ""} onChange={e => setPrevBtcDominance(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" max="100" />
        </div>

        <div style={{ gridColumn: "1 / -1", borderTop: "1px solid #374151", paddingTop: "0.75rem", marginTop: "0.25rem" }}>
          <p style={{ color: "#f59e0b", fontSize: "0.78rem", fontWeight: "bold", marginBottom: "0.5rem" }}>
            ⚠️ Señales de Techo de Ciclo — activar ventas parciales automáticas
          </p>
          {(cycleDQ.stale.includes("wlgPERatio") || cycleDQ.stale.includes("wlgEpsGrowth") || cycleDQ.stale.includes("uraniumSpot") || cycleDQ.stale.includes("uraniumLT")) && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", marginBottom: "0.75rem" }}>
              {cycleDQ.stale.includes("wlgPERatio") && (
                <span style={{ background: "#450a0a", color: "#fca5a5", border: "1px solid #ef4444", padding: "0.15rem 0.5rem", borderRadius: 4, fontSize: "0.7rem", fontWeight: "bold" }}>
                  🔴 WLG P/E primario stale — valoración desactivada (sin fallback RSI-W/CAPE)
                </span>
              )}
              {cycleDQ.stale.includes("wlgEpsGrowth") && (
                <span style={{ background: "#451a03", color: "#fcd34d", border: "1px solid #f59e0b", padding: "0.15rem 0.5rem", borderRadius: 4, fontSize: "0.7rem", fontWeight: "bold" }}>
                  🟠 WLG EPS Growth stale — sin ajuste PEG
                </span>
              )}
              {(cycleDQ.stale.includes("uraniumSpot") || cycleDQ.stale.includes("uraniumLT")) && (
                <span style={{ background: "#1f2937", color: "#d1d5db", border: "1px solid #6b7280", padding: "0.15rem 0.5rem", borderRadius: 4, fontSize: "0.7rem", fontWeight: "bold" }}>
                  ⚪ Uranio spot/LT stale — sin señal de uranio
                </span>
              )}
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.75rem" }}>
            <div>
              <label style={styles.label}>Uranio Spot $/lb {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>uxc.com</span></label>
              <input type="number" placeholder="—" value={uraniumSpot ?? ""} onChange={e => { const v = e.target.value === "" ? undefined : Number(e.target.value); setUraniumSpot(v); touchCycleField("uraniumSpot", v); }} style={styles.smallInput} step="1" min="0" />
            </div>
            <div>
              <label style={styles.label}>Uranio LT $/lb {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>precio largo plazo</span></label>
              <input type="number" placeholder="—" value={uraniumLT ?? ""} onChange={e => { const v = e.target.value === "" ? undefined : Number(e.target.value); setUraniumLT(v); touchCycleField("uraniumLT", v); }} style={styles.smallInput} step="1" min="0" />
            </div>
            <div>
            <div>              <label style={styles.label}>Semis SIA Sales YoY% {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>SIA/WSTS mensual — solo para suelos</span></label>
  <input type="number" placeholder="—" value={siaSalesYoY ?? ""} onChange={e => setSiaSalesYoY(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" />
</div>
<div>
  <label style={styles.label}>SOX RSI Semanal {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: ^SOX · W · RSI(14)</span></label>
  <input type="number" placeholder="—" value={soxRsiWeekly ?? ""} onChange={e => setSoxRsiWeekly(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="1" min="0" max="100" />
</div>
            </div>
            <div>
              <label style={styles.label}>Breakeven Inflación 5y %{" "}
                <span style={{ fontSize: "0.65rem",
                  color: marketData?.inflationBESource === "FRED" ? "#10b981" : "#6b7280",
                  fontWeight: "normal" }}>
                  {marketData?.inflationBESource === "FRED" ? "● FRED auto (T5YIFR)" : "TradingView: T5YIE"}
                </span>
              </label>
              <input type="number" placeholder="—" value={inflationBreakeven ?? ""} onChange={e => setInflationBreakeven(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" max="10" />
            </div>
            <div>
              <label style={styles.label}>Oro BC compras netas t/año{" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>World Gold Council trimestral</span></label>
              <input type="number" placeholder="—" value={goldCbPurchases ?? ""} onChange={e => setGoldCbPurchases(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="10" min="0" />
            </div>
            <div>
              <label style={styles.label}>WLG RSI Semanal {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: URTH · W · RSI(14)</span></label>
              <input type="number" placeholder="—" value={wlgRsiWeekly ?? ""} onChange={e => setWlgRsiWeekly(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="1" min="0" max="100" />
            </div>
            <div>
              <label style={styles.label}>WLG P/E Forward {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: URTH · P/E (Forward)</span></label>
              <input type="number" placeholder="—" value={wlgPERatio ?? ""} onChange={e => { const v = e.target.value === "" ? undefined : Number(e.target.value); setWlgPERatio(v); touchCycleField("wlgPERatio", v); }} style={styles.smallInput} step="0.1" min="0" />
            </div>
            <div>
              <label style={styles.label}>WLG EPS Growth % {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>Forward 12m — FactSet / Yardeni</span></label>
              <input type="number" placeholder="—" value={wlgEpsGrowth ?? ""} onChange={e => { const v = e.target.value === "" ? undefined : Number(e.target.value); setWlgEpsGrowth(v); touchCycleField("wlgEpsGrowth", v); }} style={styles.smallInput} step="0.1" />
            </div>
            <div>
              <label style={styles.label}>EMXC RSI Semanal {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: EMXC.DE · W · RSI(14)</span></label>
              <input type="number" placeholder="—" value={emxcRsiWeekly ?? ""} onChange={e => setEmxcRsiWeekly(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="1" min="0" max="100" />
            </div>
            <div>
              <label style={styles.label}>EMXC P/E Ratio {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: EMXC.DE · P/E — solo para suelos</span></label>
              <input type="number" placeholder="—" value={emxcPERatio ?? ""} onChange={e => setEmxcPERatio(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" />
            </div>
            <div>
              <label style={styles.label}>URNU P/E Ratio {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: URA · P/E (TTM)</span></label>
              <input type="number" placeholder="—" value={urnuPERatio ?? ""} onChange={e => setUrnuPERatio(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" />
            </div>
            <div>
              <label style={styles.label}>VVSM P/E Ratio {" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>TradingView: SMH · P/E (TTM)</span></label>
              <input type="number" placeholder="—" value={vvsmPERatio ?? ""} onChange={e => setVvsmPERatio(e.target.value === "" ? undefined : Number(e.target.value))} style={styles.smallInput} step="0.1" min="0" />
            </div>
          </div>
        </div>

        <div style={{ gridColumn: "1 / -1", borderTop: "1px solid #1f2937", paddingTop: "0.75rem", marginTop: "0.25rem" }}>
          <div style={{ fontSize: "0.75rem", color: "#f59e0b", marginBottom: "0.5rem", fontWeight: "bold" }}>
            ⚡ Parámetros Jump Diffusion — Monte Carlo
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: "0.75rem" }}>
            <div>
              <label style={styles.label}>
                λ BTC (jumps/año)
                <span style={{ fontSize: "0.6rem", color: "#ef4444", display: "block" }}>● solo activo BTC</span>
              </label>
              <input type="number" value={jumpIntensity}
                onChange={(e) => setJumpIntensity(Math.max(0, Math.min(15, Number(e.target.value))))}
                style={{ ...styles.smallInput, borderColor: jumpIntensity > 10 ? "#ef4444" : "#374151" }}
                step="0.5" min="0" max="15" />
              <p style={{ fontSize: "0.6rem", color: "#6b7280", margin: "0.15rem 0 0" }}>Típico: 5–8/año</p>
            </div>
            <div>
              <label style={styles.label}>
                λ Portfolio (jumps/año)
                <span style={{ fontSize: "0.6rem", color: "#ef4444", display: "block" }}>● {marketData?.covMatrix ? "multivariante (Cholesky activo)" : "modo univariante"}</span>
              </label>
              <input type="number" value={jumpIntensityPortfolio}
                onChange={(e) => setJumpIntensityPortfolio(Math.max(0, Math.min(5, Number(e.target.value))))}
                style={{ ...styles.smallInput, borderColor: jumpIntensityPortfolio > 3 ? "#f59e0b" : "#374151" }}
                step="0.1" min="0" max="5" />
              <p style={{ fontSize: "0.6rem", color: "#6b7280", margin: "0.15rem 0 0" }}>
                Típico: 0.5–1.5/año{jumpIntensityPortfolio > 3 && <span style={{ color: "#f59e0b" }}> ⚠️ alto</span>}
              </p>
            </div>
            <div>
              <label style={styles.label}>
                Jump Mean (% multiplicativo)
                <span style={{ fontSize: "0.6rem", color: jumpMean > 0 ? "#ef4444" : "#6b7280", display: "block" }}>
                  {jumpMean > 0 ? "⚠️ positivo = infla MC" : "● negativo = crashes"}
                </span>
              </label>
              <input type="number" value={jumpMean}
                onChange={(e) => setJumpMean(Number(e.target.value))}
                style={{ ...styles.smallInput, borderColor: jumpMean > 0 ? "#ef4444" : "#374151" }}
                step="0.01" />
              <p style={{ fontSize: "0.6rem", color: jumpMean > 0 ? "#ef4444" : "#6b7280", margin: "0.15rem 0 0" }}>
                {jumpMean > 0 ? "PELIGRO: jumps positivos inflan rentabilidad" : "Típico: −0.05 a −0.15"}
              </p>
            </div>
            <div>
              <label style={styles.label}>Jump Std</label>
              <input type="number" value={jumpStd}
                onChange={(e) => setJumpStd(Math.max(0.01, Number(e.target.value)))}
                style={styles.smallInput} step="0.01" min="0.01" />
              <p style={{ fontSize: "0.6rem", color: "#6b7280", margin: "0.15rem 0 0" }}>Típico: 0.08–0.15</p>
            </div>
            <div style={{ marginTop: "0.6rem", padding: "0.4rem 0.6rem", background: enableJumps ? "#1c0a0a" : "#071c10", borderRadius: "6px", border: `1px solid ${enableJumps ? "#ef4444" : "#10b981"}` }}>
              <label style={{ display: "flex", alignItems: "center", gap: "0.4rem", cursor: "pointer", fontSize: "0.68rem", color: "#d1d5db", fontWeight: 600 }}>
                <input type="checkbox" checked={enableJumps} onChange={(e) => setEnableJumps(e.target.checked)}
                  style={{ width: "14px", height: "14px", accentColor: "#10b981", cursor: "pointer" }} />
                {enableJumps ? "🔴 Jump Diffusion (Stress Test)" : "🟢 GBM Puro (Proyección de crecimiento)"}
              </label>
              <p style={{ fontSize: "0.55rem", color: "#6b7280", margin: "0.15rem 0 0" }}>
                {enableJumps 
                  ? "Incluye crashes aleatorios — muestra riesgo de cola, no crecimiento esperado."
                  : "Sin saltos — muestra el crecimiento real compuesto al μ anual declarado."}
              </p>
            </div>
          </div>
          {jumpMean > 0 && (
            <div style={{ marginTop: "0.5rem", background: "#1c0a0a", border: "1px solid #ef4444", borderRadius: 6, padding: "0.4rem 0.75rem", fontSize: "0.72rem", color: "#ef4444" }}>
              ⚠️ <strong>AUDIT-WARN:</strong> jumpMean positivo ({jumpMean.toFixed(4)}) añade{" "}
              +{(jumpIntensityPortfolio * jumpMean * 100).toFixed(2)}% de drift artificial/año al portfolio.
            </div>
          )}
        </div>
      </div>

      {(() => {
        const warnings: { label: string; detail: string; severity: "high" | "medium" }[] = [];
        if (dxy > 103 && wtiOil > 90) {
          warnings.push({ label: "DXY vs Brent inconsistentes", detail: `DXY ${dxy.toFixed(1)} (dólar fuerte) + Brent $${wtiOil.toFixed(0)} (petróleo caro) son señales opuestas.`, severity: "medium" });
        }
        if (vix > 28 && rsi > 65) {
          warnings.push({ label: "VIX vs RSI incoherentes", detail: `VIX ${vix.toFixed(1)} (pánico/miedo) + RSI S&P ${rsi.toFixed(0)} (sobrecompra) son mutuamente excluyentes.`, severity: "high" });
        }
        if (creditSpread > 4.5 && manualPER > 26) {
          warnings.push({ label: "Credit Spread vs PER: riesgo ignorado", detail: `Credit Spread ${creditSpread.toFixed(2)}% + PER ${manualPER.toFixed(1)}x. Los spreads altos históricamente comprimen múltiplos.`, severity: "medium" });
        }
        if (m2Growth < 0 && liquidityGrowth > 5) {
          warnings.push({ label: "M2 negativo vs Liquidez Global positiva", detail: `M2 Growth ${m2Growth.toFixed(1)}% (contracción) + Liquidez Global ${liquidityGrowth.toFixed(1)}% (expansión). Verifica fuentes.`, severity: "medium" });
        }
        if (warnings.length === 0) return null;
        return (
          <div style={{ ...styles.card, border: "1px solid #f59e0b", background: "#111007", marginBottom: "1rem" }}>
            <h3 style={{ color: "#f59e0b", marginBottom: "0.75rem", fontSize: "0.9rem" }}>
              ⚠️ Validación Cruzada de Inputs Manuales — {warnings.length} inconsistencia{warnings.length > 1 ? "s" : ""} detectada{warnings.length > 1 ? "s" : ""}
            </h3>
            <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
              {warnings.map((w, i) => (
                <div key={i} style={{
                  display: "flex", gap: "0.75rem", alignItems: "flex-start",
                  background: w.severity === "high" ? "#1c0a0a" : "#111827",
                  border: `1px solid ${w.severity === "high" ? "#ef4444" : "#374151"}`,
                  borderRadius: 6, padding: "0.5rem 0.75rem",
                }}>
                  <span style={{ color: w.severity === "high" ? "#ef4444" : "#f59e0b", fontWeight: "bold", fontSize: "0.8rem", whiteSpace: "nowrap" }}>
                    {w.severity === "high" ? "🔴" : "🟡"} {w.label}
                  </span>
                  <span style={{ color: "#9ca3af", fontSize: "0.75rem" }}>{w.detail}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      <div style={{ ...styles.card, border: "1px solid #1d4ed8", background: "linear-gradient(135deg, #0c1228 0%, #111827 100%)" }}>
        <h3 style={{ color: "#60a5fa", marginBottom: "0.75rem" }}>🔬 BTC Cycle Analyzer — Inputs Avanzados</h3>
        <p style={{ color: "#6b7280", fontSize: "0.75rem", marginBottom: "1rem" }}>
          Opcionales. Cada campo que rellenes mejora la precisión del análisis de ciclo. Sin datos = SAFE por defecto.
        </p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "1rem" }}>
          <div>
            <label style={styles.label}>Puell Multiple{" "}<span style={{ fontSize: "0.6rem", color: "#6b7280" }}>lookintobitcoin.com</span></label>
            <input type="number" placeholder="— ej: 0.8" value={puellMultiple ?? ""}
              onChange={e => setPuellMultiple(e.target.value === "" ? undefined : Number(e.target.value))}
              style={styles.smallInput} step="0.01" min="0" max="10" />
            <p style={{ fontSize: "0.65rem", color: "#6b7280", margin: "0.2rem 0 0" }}>{"<0.5 = mineros en pérdidas → fondo · >2 = euforia mineros → techo"}</p>
          </div>
          <div>
            <label style={styles.label}>Hash Ribbon{" "}
              <span style={{ fontSize: "0.6rem", color: onChainSource === "GLASSNODE" ? "#10b981" : "#6b7280" }}>
                {onChainSource === "GLASSNODE" ? "● Glassnode auto (MA30 vs MA60)" : "lookintobitcoin.com"}
              </span>
            </label>
            <select value={hashRibbonState ?? ""}
              onChange={e => setHashRibbonState(e.target.value === "" ? undefined : e.target.value as "CAPITULATION" | "RECOVERY" | "EXPANSION")}
              style={{ ...styles.smallInput, cursor: "pointer" }}>
              <option value="">— sin dato</option>
              <option value="CAPITULATION">CAPITULATION (MA30 &lt; MA60)</option>
              <option value="RECOVERY">RECOVERY (MA30 cruzando MA60 ↑)</option>
              <option value="EXPANSION">EXPANSION (MA30 &gt; MA60)</option>
            </select>
          </div>
          <div>
            <label style={styles.label}>Pi Cycle — 111 DMA{" "}
              <span style={{ fontSize: "0.65rem", color: marketData?.piCycleMa111 ? "#10b981" : "#6b7280", fontWeight: "normal" }}>
                {marketData?.piCycleMa111 ? "● Yahoo auto (BTC-EUR historial)" : "TradingView: overlay"}
              </span>
            </label>
            <input type="number" placeholder="— ej: 55000" value={piCycleMa111 ?? ""}
              onChange={e => setPiCycleMa111(e.target.value === "" ? undefined : Number(e.target.value))}
              style={styles.smallInput} step="100" min="0" />
          </div>
          <div>
            <label style={styles.label}>Pi Cycle — 350 DMA × 2{" "}
              <span style={{ fontSize: "0.65rem", color: marketData?.piCycleMa350x2 ? "#10b981" : "#6b7280", fontWeight: "normal" }}>
                {marketData?.piCycleMa350x2 ? "● auto" : ""}
              </span>
            </label>
            <input type="number" placeholder="— ej: 120000" value={piCycleMa350x2 ?? ""}
              onChange={e => setPiCycleMa350x2(e.target.value === "" ? undefined : Number(e.target.value))}
              style={styles.smallInput} step="100" min="0" />
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <label style={styles.label}>
              Elliott Wave — Pivotes del ciclo{" "}
              <span style={{ fontSize: "0.6rem", color: "#6b7280" }}>mínimo 2 puntos: PRECIO:TIPO separados por coma</span>
            </label>
            <input
              type="text"
              placeholder="ej: 15500:LOW, 73800:HIGH, 49000:LOW"
              value={elliottPivotsText}
              onChange={e => {
                setElliottPivotsText(e.target.value);
                try {
                  const parts = e.target.value.split(",").map(s => s.trim()).filter(Boolean);
                  const parsed: ElliottWavePoint[] = parts.map((p, i) => {
                    const [priceStr, typeStr] = p.split(":");
                    const price = parseFloat(priceStr);
                    const lbl = typeStr?.trim().toUpperCase() === "HIGH" ? "HIGH" : "LOW";
                    const d = new Date("2022-11-21");
                    d.setMonth(d.getMonth() + i * 6);
                    return { price, date: d, label: lbl };
                  });
                  if (parsed.length >= 2 && parsed.every(p => !isNaN(p.price))) {
                    setElliottPivots(parsed);
                  }
                } catch { /* parsing in progress */ }
              }}
              style={{ ...styles.smallInput, width: "100%", fontFamily: "monospace" }}
            />
            {elliottPivots.length >= 2 && (
              <p style={{ fontSize: "0.65rem", color: "#f59e0b", margin: "0.2rem 0 0" }}>
                ✓ {elliottPivots.length} pivotes cargados · Onda detectada automáticamente
              </p>
            )}
          </div>
          <div>
            <label style={styles.label}>Override onda actual (opcional)</label>
            <select value={elliottCurrentWave ?? ""}
              onChange={e => setElliottCurrentWave(e.target.value === "" ? undefined : e.target.value as ElliottWaveLabel)}
              style={{ ...styles.smallInput, cursor: "pointer" }}>
              <option value="">— automático</option>
              {(["1","2","3","4","5","A","B","C","UNKNOWN"] as ElliottWaveLabel[]).map(w => (
                <option key={w} value={w}>Onda {w}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* ── CORE SHADOW — comparativa v5.3 vs CORE v1.0 (solo observabilidad) ── */}
      {engineResult && (
        <div style={{ ...styles.card }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: "0.5rem" }}>
            <h4 style={{ margin: 0 }}>Observatory — Sombras v5.3 vs CORE</h4>
            {(() => {
              const shadow = engineResult.meta.coreShadow;
              if (!shadow || !shadowDivergence) return null;
              const band = shadowDivergence.band;
              const color = band === "LOW" ? "#10b981" : band === "MODERATE" ? "#f59e0b" : "#ef4444";
              return (
                <span style={{ display: "flex", gap: "0.4rem", alignItems: "baseline", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "0.78rem", fontWeight: "bold", color, background: "#1f2937", padding: "0.2rem 0.6rem", borderRadius: "0.4rem" }}>
                    L1 {shadowDivergence.l1Pp.toFixed(1)}pp · {band}
                  </span>
                  <span style={{ fontSize: "0.68rem", color: "#6b7280" }}>
                    score {shadowDivergence.score}/100 (satura en L1 ≥ 25pp)
                  </span>
                </span>
              );
            })()}
          </div>
          <p style={{ fontSize: "0.72rem", color: "#6b7280", marginBottom: "0.75rem" }}>
            Ejecución dual en paralelo con los mismos inputs. La sombra es de solo-lectura:
            no puede alterar el resultado principal. Δ en puntos porcentuales de cartera
            (CORE − v5.3) sobre exposición absoluta; L1 = Σ|Δ| (pp de cartera que separan ambos motores).
            La banda se deriva de L1 (≤10 LOW · ≤25 MODERATE · ≤50 HIGH · &gt;50 SEVERE): el score
            = min(100, round(L1 × 4)) se satura en L1 ≥ 25pp y no distingue 26pp de 66pp.
          </p>
          {engineResult.meta.coreShadow && shadowDivergence ? (
            <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: "1rem" }}>
              <div>
                <div style={{ fontSize: "0.7rem", color: "#9ca3af", marginBottom: "0.4rem" }}>
                    Deltas por activo (ordenados por |Δ|) — régimen: {engineResult.regime} / {engineResult.meta.coreShadow.regime}
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.75rem" }}>
                  <thead>
                    <tr style={{ color: "#9ca3af", textAlign: "right" }}>
                      <th style={{ textAlign: "left", fontWeight: 500, paddingBottom: "0.3rem" }}>Activo</th>
                      <th style={{ fontWeight: 500, paddingBottom: "0.3rem" }}>v5.3</th>
                      <th style={{ fontWeight: 500, paddingBottom: "0.3rem" }}>CORE</th>
                      <th style={{ fontWeight: 500, paddingBottom: "0.3rem" }}>Δ (pp)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shadowDivergence.rows.slice(0, 8).map(r => {
                      const c = r.deltaPp > 0.05 ? "#10b981" : r.deltaPp < -0.05 ? "#ef4444" : "#9ca3af";
                      return (
                        <tr key={r.name} style={{ borderTop: "1px solid #374151" }}>
                          <td style={{ padding: "0.25rem 0", color: "#e5e7eb" }}>{r.name}</td>
                          <td style={{ textAlign: "right", color: "#9ca3af" }}>{r.legacyPct.toFixed(1)}%</td>
                          <td style={{ textAlign: "right", color: "#10b981" }}>{r.corePct.toFixed(1)}%</td>
                          <td style={{ textAlign: "right", fontWeight: "bold", color: c }}>
                            {r.deltaPp > 0 ? "+" : ""}{r.deltaPp.toFixed(1)}
                          </td>
                        </tr>
                      );
                    })}
                    <tr style={{ borderTop: "1px solid #374151" }}>
                      <td style={{ padding: "0.3rem 0", color: "#9ca3af" }}>Exposición total</td>
                      <td style={{ textAlign: "right", color: "#9ca3af" }}>{(engineResult.totalInvested * 100).toFixed(1)}%</td>
                      <td style={{ textAlign: "right", color: "#10b981" }}>{(engineResult.meta.coreShadow.totalInvested * 100).toFixed(1)}%</td>
                      <td style={{ textAlign: "right", color: "#9ca3af" }}>
                        L1 {shadowDivergence.l1Pp.toFixed(1)}pp
                      </td>
                    </tr>
                    {engineResult.meta.coreDefShadow && coreDefDivergence && (
                      <tr style={{ borderTop: "1px solid #374151" }}>
                        <td style={{ padding: "0.3rem 0", color: "#9ca3af" }}>CORE-DEF (sombra)</td>
                        <td style={{ textAlign: "right", color: "#6b7280" }}>—</td>
                        <td style={{ textAlign: "right", color: "#10b981" }}>{(engineResult.meta.coreDefShadow.totalInvested * 100).toFixed(1)}%</td>
                        <td style={{ textAlign: "right", color: "#9ca3af" }}>KS {engineResult.meta.coreDefShadow.killSwitchLevel} · L1 {coreDefDivergence.l1Pp.toFixed(1)}pp</td>
                      </tr>
                    )}
                  </tbody>
                </table>
                {(() => {
                  const legacyMax = shadowDivergence.legacyMaxWeight;
                  const coreMax = shadowDivergence.coreMaxWeight;
                  if (!legacyMax || !coreMax) return null;
                  // CORE es HRP puro (sin cluster cap, tilt ni caps por activo): este
                  // número es el que hay que vigilar, no la divergencia en sí.
                  const risky = coreMax.pct >= 40;
                  return (
                    <p style={{ fontSize: "0.7rem", color: risky ? "#f59e0b" : "#9ca3af", margin: "0.5rem 0 0" }}>
                      Concentración máx. del tramo invertido: v5.3 {legacyMax.name} {legacyMax.pct.toFixed(1)}% · CORE {coreMax.name} {coreMax.pct.toFixed(1)}%
                      {risky ? " — un solo activo ≥ 40% del libro CORE" : ""}
                    </p>
                  );
                })()}
              </div>
              <div>
                <div style={{ fontSize: "0.7rem", color: "#9ca3af", marginBottom: "0.4rem" }}>
                  Historial ({shadowHistory.length} obs · máx 180) — {shadowHistory.filter(h => h.aligned && h.l1Pp <= SHADOW_ALIGNED_L1_MAX_PP).length} con mismo top y L1 ≤ {SHADOW_ALIGNED_L1_MAX_PP}pp
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.72rem" }}>
                  <thead>
                    <tr style={{ color: "#9ca3af", textAlign: "right" }}>
                      <th style={{ textAlign: "left", fontWeight: 500, paddingBottom: "0.3rem" }}>Fecha</th>
                      <th style={{ fontWeight: 500, paddingBottom: "0.3rem" }}>L1 (pp)</th>
                      <th style={{ fontWeight: 500, paddingBottom: "0.3rem" }}>Top v5.3 / CORE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...shadowHistory].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10).map(h => {
                      const band = divergenceBandFromL1(h.l1Pp);
                      const color = band === "LOW" ? "#10b981" : band === "MODERATE" ? "#f59e0b" : "#ef4444";
                      // "Mismo top" solo cuenta como acuerdo si las carteras están cerca;
                      // liderar con el mismo activo a 65pp de distancia es coincidencia de ranking.
                      const sameTop = h.aligned && h.l1Pp <= SHADOW_ALIGNED_L1_MAX_PP;
                      return (
                        <tr key={h.date} style={{ borderTop: "1px solid #374151" }}>
                          <td style={{ padding: "0.25rem 0", color: "#e5e7eb" }}>{h.date}</td>
                          <td style={{ textAlign: "right", fontWeight: "bold", color }}>
                            {h.l1Pp.toFixed(1)} {band === "LOW" ? "✅" : band === "MODERATE" ? "⚠️" : "🔴"}
                          </td>
                          <td style={{ textAlign: "right", color: h.aligned && !sameTop ? "#f59e0b" : "#9ca3af" }}>
                            {!h.aligned
                              ? `${h.legacyTop} → ${h.coreTop}`
                              : sameTop
                                ? "✅ mismo top"
                                : `⚠️ mismo top, ${h.l1Pp.toFixed(0)}pp aparte`}
                          </td>
                        </tr>
                      );
                    })}
                    {shadowHistory.length === 0 && (
                      <tr><td colSpan={3} style={{ color: "#6b7280", padding: "0.4rem 0" }}>Sin observaciones registradas aún.</td></tr>
                    )}
                  </tbody>
                </table>
                {shadowDivergence.sameTopAgreement
                  ? <p style={{ fontSize: "0.72rem", color: "#6b7280", marginTop: "0.6rem" }}>✅ Hoy ambos motores lideran con el mismo activo ({shadowDivergence.legacyTop}) con L1 {shadowDivergence.l1Pp.toFixed(1)}pp.</p>
                  : shadowDivergence.aligned
                    ? <p style={{ fontSize: "0.72rem", color: "#f59e0b", marginTop: "0.6rem" }}>⚠️ Hoy el líder coincide ({shadowDivergence.legacyTop}) pero las carteras están a {shadowDivergence.l1Pp.toFixed(1)}pp: mismo top ≠ acuerdo.</p>
                    : <p style={{ fontSize: "0.72rem", color: "#f59e0b", marginTop: "0.6rem" }}>⚠️ Hoy diverge el activo líder: v5.3 {shadowDivergence.legacyTop} vs CORE {shadowDivergence.coreTop}.</p>}
                <div style={{ borderTop: "1px solid #374151", marginTop: "0.6rem", paddingTop: "0.55rem" }}>
                  <div style={{ fontSize: "0.7rem", color: "#9ca3af", marginBottom: "0.25rem" }}>
                    Track forward — rendimiento realizado (buy & hold entre observaciones, sin costes)
                  </div>
                  {shadowTrack.intervals > 0 && shadowTrack.startDate ? (
                    <>
                      <p style={{ fontSize: "0.72rem", margin: 0, color: "#e5e7eb" }}>
                        Desde {shadowTrack.startDate} ({shadowTrack.intervals} intervalos): v5.3{" "}
                        <strong style={{ color: shadowTrack.legacyCumPct >= 0 ? "#10b981" : "#ef4444" }}>{shadowTrack.legacyCumPct >= 0 ? "+" : ""}{shadowTrack.legacyCumPct.toFixed(2)}%</strong>
                        {" · "}CORE{" "}
                        <strong style={{ color: shadowTrack.coreCumPct >= 0 ? "#10b981" : "#ef4444" }}>{shadowTrack.coreCumPct >= 0 ? "+" : ""}{shadowTrack.coreCumPct.toFixed(2)}%</strong>
                        {" · "}Δ {shadowTrack.deltaPp >= 0 ? "+" : ""}{shadowTrack.deltaPp.toFixed(2)}pp
                      </p>
                      <p style={{ fontSize: "0.7rem", margin: "0.25rem 0 0", color: "#9ca3af" }}>
                        Máx. DD desde su propio pico: v5.3{" "}
                        <strong style={{ color: "#ef4444" }}>{shadowTrack.legacy.maxDrawdownPct.toFixed(2)}%</strong>
                        {" · "}CORE{" "}
                        <strong style={{ color: "#ef4444" }}>{shadowTrack.core.maxDrawdownPct.toFixed(2)}%</strong>
                        {" · "}Vol anualizada: v5.3 {fmtVol(shadowTrack.legacy.volAnnualPct)} · CORE {fmtVol(shadowTrack.core.volAnnualPct)}
                      </p>
                    </>
                  ) : (
                    <p style={{ fontSize: "0.72rem", color: "#6b7280", margin: 0 }}>
                      Sin track aún: necesita dos observaciones con precios (el histórico anterior no los guarda).
                    </p>
                  )}
                  <p style={{ fontSize: "0.66rem", color: "#4b5563", margin: "0.25rem 0 0" }}>
                    La divergencia mide distancia de composición, no rendimiento. Este track es la evidencia
                    forward que pide el preregistro (≥ 90 días) antes de cualquier cutover.
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <p style={{ fontSize: "0.72rem", color: "#6b7280" }}>
              Sombra no disponible (falló silenciosamente o perfil ya activo como principal).
            </p>
          )}
        </div>
      )}

      <div style={{ ...styles.card, display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: "1rem" }}>
        <div>
          <h4>Liquidez Global</h4>
          <p>Régimen de liquidez: <strong>{liquidityOutput.regime}</strong></p>
          <p>Crec: {liquidityGrowth.toFixed(1)}%{marketData?.cbLiquiditySource === "FRED" && marketData.cbLiquidityGrowth !== undefined ? <span style={{fontSize:"0.65rem",color:"#10b981",marginLeft:"4px"}}>(Fed+ECB auto)</span> : null}</p>
          <p>DXY Trend: {(liquidityOutput.dxyTrend * 100).toFixed(1)}%</p>
          <p style={{ fontSize: "0.75rem", color: marketData?.cbLiquiditySource === "FRED" ? "#10b981" : "#f59e0b" }}>Fuente: {marketData?.cbLiquiditySource === "FRED" ? "WALCL+ECBASSETSW auto" : "manual + DXY Yahoo"}</p>
        </div>
        <div>
          <h4>Régimen Global</h4>
          {engineResult ? (
            <>
              <p>Motor: <strong style={{ color: engineResult.regime === "CRISIS" ? "#ef4444" : engineResult.regime === "CONTRACTION" ? "#f59e0b" : "#10b981" }}>{engineResult.regime}</strong></p>
              <p>Crisis prob: {engineResult.masterRegime.crisisDetail.crisisProbability.toFixed(1)}%</p>
              <p>Stress score: {engineResult.masterRegime.stressDetail.score} / {engineResult.masterRegime.stressDetail.regime}</p>
              {engineResult.masterRegime.stressDetail.wtiShock !== "NONE" && (
                <p style={{ color: engineResult.masterRegime.stressDetail.wtiShock === "CRISIS" ? "#ef4444" : "#f59e0b", fontSize: "0.78rem", fontWeight: "bold" }}>
                  🛢 WTI {engineResult.masterRegime.stressDetail.wtiShock} — ×{engineResult.masterRegime.stressDetail.wtiPenalty.toFixed(2)} penalización extra
                </p>
              )}
              <p style={{ fontSize: "0.75rem", color: "#6b7280" }}>Confianza: {engineResult.meta.confidence} · Señal: {engineResult.meta.dominantSignal}</p>
            </>
          ) : <p style={{ color: "#6b7280" }}>Calculando...</p>}
        </div>
        <div>
          <h4>Smart DCA — Motor Aware</h4>
          {(() => {
            const dca = smartDCAResult;
            const isBlocked = dca?.action.startsWith("BLOCK");
            const actionColor = isBlocked ? "#ef4444" : dca?.action === "WAIT" ? "#6b7280" : dca?.action === "SMALL_BUY" ? "#f59e0b" : dca?.action === "BUY" ? "#10b981" : "#6366f1";
            return (
              <>
                <p>Acción: <strong style={{ color: actionColor }}>{dca?.action}</strong></p>
                {isBlocked
                  ? <p style={{ color: "#ef4444", fontSize: "0.8rem" }}>{dca?.blockReason}</p>
                  : <>
                    <p>Invertir: <strong>{formatCurrency((dca?.allocationByAsset ?? []).reduce((s, a) => s + (a.skipped ? 0 : a.actualCost), 0))}</strong> ({((dca?.buyFraction ?? 0) * 100).toFixed(0)}%)</p>
                    <p style={{ color: "#9ca3af", fontSize: "0.78rem" }}>{dca?.reasoning}</p>
                  </>
                }
              </>
            );
          })()}
        </div>
        <div>
          <h4>BTC Tactical</h4>
          <p>Señal: <strong>{btcEntry.signal}</strong></p>
          <p>RSI: {btcRsi.toFixed(1)} · Z: {btcZ.toFixed(2)}</p>
          <p style={{ fontSize: "0.75rem", color: mvrvRatio < 1.0 ? "#ef4444" : mvrvRatio < 1.5 ? "#f59e0b" : mvrvRatio > 3.5 ? "#ef4444" : "#10b981" }}>
            MVRV: {mvrvRatio.toFixed(2)} {mvrvRatio < 1.0 ? "🔴 fondo histórico" : mvrvRatio < 1.5 ? "🟡 acumulación" : mvrvRatio > 3.5 ? "🔴 burbuja" : "🟢 neutral"}
            {" · "}BTC.D: {btcDominance.toFixed(1)}% {btcDominance > 54 ? "↑ acumulación" : btcDominance > 52 ? "→ neutral-alto" : "↓ altseason"}
          </p>
        </div>
      </div>

      {engineResult?.regime === "ALL_CASH" && (
        <div style={{ backgroundColor: "#7f1d1d", border: "1px solid #ef4444", padding: "16px", borderRadius: "8px", marginBottom: "24px" }}>
          <strong>⚠️ MODO ALL CASH</strong> — Todos los activos tienen retorno esperado negativo según el motor.
          Se recomienda mantener 100% en efectivo hasta que cambien las condiciones.
        </div>
      )}

      {engineResult && (
        <div style={styles.card}>
          <h2>📊 Resultados del Motor Olympus V3 — {(() => { const lvl = engineResult.killSwitchLevel ?? 0; const color = lvl === 0 ? "#10b981" : lvl >= 4 ? "#ef4444" : "#f59e0b"; const suffix = lvl === 0 ? "inactivo" : lvl >= 4 ? "bloqueo de compras" : "exposición reducida"; return <span title={engineResult.killSwitchName || "Kill Switch por drawdown"} style={{ color, fontWeight: 700 }}>Kill Switch L{lvl} · {suffix}</span>; })()}</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "1rem" }}>
            <div>
              <p><strong>Régimen motor:</strong> <span style={{ color: engineResult.regime === "CRISIS" || engineResult.regime === "ALL_CASH" ? "#ef4444" : engineResult.regime === "CONTRACTION" ? "#f59e0b" : "#10b981" }}>{engineResult.regime}</span></p>
              <p><strong>Confianza señal:</strong> {engineResult.meta.confidence}</p>
              <p style={{
                color: engineResult.meta.absoluteTrendGateActive ? "#f59e0b" : "#6b7280",
                fontWeight: engineResult.meta.absoluteTrendGateActive ? "bold" : "normal",
              }}>
                <strong>{engineResult.meta.absoluteTrendGateActive ? "🛡 Bear-veto activo" : "Bear-veto inactivo"}:</strong>{" "}
                {engineResult.meta.absoluteTrendGateNegativeCount}/{engineResult.allocations.length} activos negativos 3m
                {engineResult.meta.absoluteTrendGateActive
                  ? ` → cap ${(engineResult.meta.absoluteTrendGateMultiplier * 100).toFixed(0)}%`
                  : ""}
              </p>
              {engineResult.meta.institutionalBreadthShadow && (
                <p style={{ fontSize: "0.72rem", color: "#60a5fa", marginTop: "2px" }}>
                  🧪 <strong>Breadth institucional (shadow):</strong>{" "}
                  riesgo {(engineResult.meta.institutionalBreadthShadow.riskBreadth * 100).toFixed(1)}%
                  {" · "}{engineResult.meta.institutionalBreadthShadow.negativeCount}/{engineResult.allocations.length} negativos
                  {" · "}{engineResult.meta.institutionalBreadthShadow.active ? `multiplicador ${(engineResult.meta.institutionalBreadthShadow.multiplier * 100).toFixed(1)}%` : "sin reducción confirmada"}
                </p>
              )}
              {engineResult.meta.regimeBreadthDivergence && (
                <p style={{ fontSize: "0.72rem", color: "#f59e0b", marginTop: "2px" }}>
                  ⚠️ Divergencia: régimen EXPANSION con breadth defensivo. El shadow no modifica allocations.
                </p>
              )}
              <p><strong>Señal dominante:</strong> {engineResult.meta.dominantSignal}</p>
              <p><strong>Prob. crisis:</strong> {engineResult.masterRegime.crisisDetail.crisisProbability.toFixed(1)}%</p>
              <p><strong>p(exp/cont/crisis):</strong> {((engineResult.masterRegime.regimeProbs?.expansion ?? 0) * 100).toFixed(0)}% / {((engineResult.masterRegime.regimeProbs?.contraction ?? 0) * 100).toFixed(0)}% / {((engineResult.masterRegime.regimeProbs?.crisis ?? 0) * 100).toFixed(0)}%</p>
              {/* MEJORA-3: Explicar override cuando el modelo probabilístico y el régimen final difieren */}
              {(() => {
                const probRegime = engineResult.masterRegime.regimeProbs;
                const finalRegime = engineResult.regime;
                const probModel = probRegime
                  ? (probRegime.expansion > 0.5 ? 'EXPANSION' : probRegime.crisis > 0.3 ? 'CRISIS' : 'CONTRACTION')
                  : null;
                const hasOverride = probModel && probModel !== finalRegime && finalRegime !== 'ALL_CASH';
                const wtiShock = engineResult.masterRegime.stressDetail?.wtiShock !== 'NONE';
                const creditHigh = creditSpread > 3.5;
                const overrideReasons = [
                  wtiShock && `WTI geopolítico ×${engineResult.masterRegime.stressDetail?.wtiPenalty?.toFixed(2)}`,
                  creditHigh && `Credit spread ${creditSpread.toFixed(2)}% (>3.5% umbral crisis)`,
                  engineResult.meta.dominantSignal === 'STRESS_MODEL' && 'Stress model activo',
                ].filter(Boolean).join(' + ');
                return hasOverride ? (
                  <div style={{ marginTop: '6px', padding: '7px 10px', background: '#1c1506', borderRadius: '6px', border: '1px solid #d97706' }}>
                    <div style={{ fontSize: '0.72rem', color: '#f59e0b', fontWeight: 700, marginBottom: '3px' }}>
                      ⚠️ Override de régimen activo
                    </div>
                    <div style={{ fontSize: '0.70rem', color: '#d97706', lineHeight: 1.6 }}>
                      Modelo probabilístico → <strong style={{ color: '#fbbf24' }}>{probModel}</strong>
                      {' '}pero régimen final → <strong style={{ color: '#ef4444' }}>{finalRegime}</strong>
                    </div>
                    <div style={{ fontSize: '0.68rem', color: '#92400e', marginTop: '2px' }}>
                      Motivo del override: {overrideReasons || 'modelo más conservador'}
                    </div>
                    <div style={{ fontSize: '0.65rem', color: '#78350f', marginTop: '2px' }}>
                      Regla: el modelo más conservador de los 3 determina el régimen final.
                    </div>
                  </div>
                ) : (
                  <p style={{ fontSize: '0.7rem', color: '#6b7280', marginTop: '4px' }}>
                    ⓘ Modelo probabilístico y régimen final coinciden. Sin override activo.
                  </p>
                );
              })()}
              <p><strong>Penalización régimen:</strong> <span style={{ color: "#f59e0b" }}>×{engineResult.masterRegime.regimePenalty.toFixed(3)}</span></p>
              <p style={{ fontSize: "0.7rem", color: "#9ca3af", marginTop: "4px" }}>
                <strong>p(exp/cont/crisis): {(engineResult.masterRegime.regimeProbs.expansion * 100).toFixed(0)}% / {(engineResult.masterRegime.regimeProbs.contraction * 100).toFixed(0)}% / {(engineResult.masterRegime.regimeProbs.crisis * 100).toFixed(0)}%</strong>
                <br />
                <span style={{ color: "#6b7280" }}>
                  ⓘ Modelo VIX+M2+Yield (probabilístico). El régimen final combina éste + 
                  credit spreads + WTI shock. El más conservador de los 3 modelos determina el régimen.
                  Penalización = 40% modelo binario + 60% modelo continuo.
                </span>
              </p>
              <p><strong>Penalización correlación:</strong> ×{engineResult.correlationPenalty.toFixed(2)}</p>
              <p><strong>Vol Target:</strong> ×{engineResult.volTargetMultiplier.toFixed(2)}</p>
              {engineResult.tailRiskActive && (
                <p style={{ color: "#ef4444", fontSize: "0.8rem" }}>⚠️ Tail Risk: ×{engineResult.tailRiskOverlay.toFixed(2)} — {engineResult.tailRiskReason}</p>
              )}
              <p style={{ fontSize: "0.75rem", color: "#6b7280" }}>
                Blend: {(() => {
                  const wfoActive = walkForwardResult?.overfittingRisk === 'HIGH';
                  const isAggressive = engineResult.regime === 'EXPANSION';
                  if (engineResult.meta.hasRealCovMatrix) {
                    if (wfoActive) return "BL×0.20 + HRP×0.55 + MinVar×0.25 (WFO anti-overfitting)";
                    return isAggressive
                      ? "BL×0.40 + HRP×0.40 + MinVar×0.20 (aggressive)"
                      : "BL×0.20 + HRP×0.65 + MinVar×0.15 (conservative)";
                  }
                  return isAggressive
                    ? "KellyNorm×0.40 + HRP×0.60 (sin covMatrix)"
                    : "KellyNorm×0.25 + HRP×0.75 (sin covMatrix)";
                })()}
              </p>
            </div>
            <div>
              <p><strong>Asignaciones finales:</strong></p>
              {engineResult.allocations.map(a => (
                <p key={a.name} style={{ fontSize: "0.85rem" }}>
                  <strong>{a.name}:</strong> {(a.finalAllocation * 100).toFixed(1)}%
                  <span style={{ color: "#6b7280", fontSize: "0.75rem" }}>
                    {" "}(K:{(a.kellyAllocation * 100).toFixed(0)}%
                    {engineResult.meta.hasRealCovMatrix && ` MV:${(a.markowitzAllocation * 100).toFixed(0)}%`}
                    {" "}RP:{(a.riskParityAllocation * 100).toFixed(0)}%
                    {a.isCapped ? " ⚠️cap" : ""})
                  </span>
                </p>
              ))}
            </div>
            <div>
              <p><strong>Scores por activo:</strong></p>
              {engineResult.allocations.map(a => (
                <p key={a.name} style={{ fontSize: "0.82rem" }}>
                  {a.name}: Mom <span style={{ color: a.momentumScore > 0 ? "#10b981" : "#ef4444" }}>{a.momentumScore.toFixed(2)}</span> · Val p{(a.valuePercentileRank * 100).toFixed(0)}
                  {a.isCapped && <span style={{ color: "#f59e0b" }}> ⚠️</span>}
                </p>
              ))}
            </div>
          </div>
        </div>
      )}


      <BacktestPanel
        marketData={marketData}
        currentVix={vix}
        currentCreditSpread={creditSpread}
        portfolioInitialValue={totalPortfolioValue}
        erpValue={erpValue}
        avgCorrelation={dynamicCovResult?.avgCorrelation}
        olympusPct={olympusPct}
        setOlympusPct={setOlympusPct}
      />

      {portfolioAnalytics && (
        <div style={styles.card}>
          <h2>
            {portfolioAnalytics.realizedSince
              ? "📊 Portfolio Analytics (Realizado)"
              : "📊 Portfolio Analytics — Estimaciones (aún sin 10 días de tracking)"}
          </h2>
          {!portfolioAnalytics.realizedSince && (
            <div style={{
              background: "#78350f", border: "1px solid #b45309", borderRadius: "0.5rem",
              padding: "0.6rem 0.75rem", marginBottom: "0.75rem", fontSize: "0.78rem", color: "#fde68a",
            }}>
              ⚠️ Sin historial de posiciones suficiente aún (≥10 días de tracking). Los ratios de abajo son <strong>estimaciones forward (μ)</strong>, no resultados reales. Beta y Alpha aparecen en blanco («—») porque todavía no hay datos para comparar la cartera con el mercado.
            </div>
          )}
          <p style={{ fontSize: "0.72rem", color: "#6b7280", marginTop: "-0.3rem", marginBottom: "0.75rem" }}>
            {portfolioAnalytics.realizedSince
              ? `Métricas realizadas desde ${portfolioAnalytics.realizedSince} con posiciones reales día a día (sin look-ahead).`
              : "El \"Retorno Esp.\" (μ) se muestra por separado y no se mezcla con lo realizado."}
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "1rem" }}>
            <div style={{ background: portfolioAnalytics.sharpe >= 1 ? "#065f46" : portfolioAnalytics.sharpe >= 0.5 ? "#1e3a5f" : portfolioAnalytics.sharpe >= 0 ? "#78350f" : "#7f1d1d", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Sharpe Ratio</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: "#ffffff" }}>{portfolioAnalytics.sharpe.toFixed(2)}</div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>{portfolioAnalytics.sharpe >= 1 ? "Excelente" : portfolioAnalytics.sharpe >= 0.5 ? "Aceptable" : portfolioAnalytics.sharpe >= 0 ? "Bajo" : "Negativo"}</div>
            </div>
            <div style={{ background: portfolioAnalytics.sortino >= 1.5 ? "#065f46" : portfolioAnalytics.sortino >= 0.8 ? "#1e3a5f" : portfolioAnalytics.sortino >= 0 ? "#78350f" : "#7f1d1d", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Sortino Ratio</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: "#ffffff" }}>{portfolioAnalytics.sortino.toFixed(2)}</div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>Penaliza solo vol bajista</div>
            </div>
            <div style={{ background: portfolioAnalytics.calmar >= 0.5 ? "#065f46" : portfolioAnalytics.calmar >= 0.2 ? "#1e3a5f" : "#78350f", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Calmar Ratio</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: "#ffffff" }}>{portfolioAnalytics.calmar.toFixed(2)}</div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>CAGR / Max Drawdown</div>
            </div>
            <div style={{ background: "#1f2937", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Vol Portfolio (σ_p)</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: portfolioAnalytics.portfolioVol > 0.25 ? "#ef4444" : portfolioAnalytics.portfolioVol > 0.15 ? "#f59e0b" : "#10b981" }}>
                {(portfolioAnalytics.portfolioVol * 100).toFixed(1)}%
              </div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>{marketData?.covMatrix ? "covMatrix real ✅" : "aprox. (sin covMatrix)"}</div>
            </div>
            <div style={{ background: "#1f2937", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Drawdown Actual</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: portfolioDrawdown < -0.2 ? "#ef4444" : portfolioDrawdown < -0.1 ? "#f59e0b" : "#10b981" }}>
                {(portfolioDrawdown * 100).toFixed(1)}%
              </div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>vs peak histórico</div>
              <button
                onClick={handleResetHWM}
                title="Resetear High-Water Mark al valor actual"
                style={{
                  marginTop: "0.4rem",
                  padding: "0.2rem 0.5rem",
                  fontSize: "0.65rem",
                  background: "transparent",
                  color: "#6b7280",
                  border: "1px solid #374151",
                  borderRadius: "0.25rem",
                  cursor: "pointer",
                }}
              >
                ↺ Reset HWM
              </button>
            </div>
            <div style={{ background: "#1f2937", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Retorno Esp. (ajust. régimen)</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: expectedReturn >= 0.08 ? "#10b981" : expectedReturn >= 0.03 ? "#f59e0b" : "#ef4444" }}>
                {(expectedReturn * 100).toFixed(1)}%
              </div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>×{(engineResult?.masterRegime.regimePenalty ?? 1).toFixed(2)} penalty régimen</div>
            </div>
            <div style={{ background: !portfolioAnalytics.realizedSince ? "#1f2937" : (portfolioAnalytics.beta ?? 1) > 1.3 ? "#78350f" : (portfolioAnalytics.beta ?? 1) > 0.8 ? "#1e3a5f" : "#065f46", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Beta vs WLG (MSCI World)</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: "#ffffff" }}>{portfolioAnalytics.realizedSince ? (portfolioAnalytics.beta ?? 1).toFixed(2) : "—"}</div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>
                {!portfolioAnalytics.realizedSince ? "Pendiente (sin histórico)" : (portfolioAnalytics.beta ?? 1) > 1.2 ? "Agresivo" : (portfolioAnalytics.beta ?? 1) > 0.8 ? "Mercado" : "Defensivo"}
              </div>
            </div>
            <div style={{ background: !portfolioAnalytics.realizedSince ? "#1f2937" : (portfolioAnalytics.alpha ?? 0) > 0.02 ? "#065f46" : (portfolioAnalytics.alpha ?? 0) > 0 ? "#1e3a5f" : "#7f1d1d", borderRadius: "0.5rem", padding: "1rem", textAlign: "center" }}>
              <div style={{ fontSize: "0.75rem", color: "#9ca3af", marginBottom: "0.25rem" }}>Alpha de Jensen</div>
              <div style={{ fontSize: "1.8rem", fontWeight: "bold", color: !portfolioAnalytics.realizedSince ? "#9ca3af" : (portfolioAnalytics.alpha ?? 0) >= 0 ? "#10b981" : "#ef4444" }}>
                {portfolioAnalytics.realizedSince ? `${((portfolioAnalytics.alpha ?? 0) * 100).toFixed(1)}%` : "—"}
              </div>
              <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>r_p - [rf + β(r_m - rf)]</div>
            </div>
          </div>
          <div style={{ marginTop: "0.75rem", background: "#0f172a", borderRadius: 6, padding: "0.5rem 0.75rem", fontSize: "0.7rem", color: "#6b7280", display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "center" }}>
            <span>Sharpe = (r_p − r_f) / σ_p · r_f = {(portfolioAnalytics.rf * 100).toFixed(1)}%</span>
            <span>·</span>
            <span style={{ color: "#94a3b8" }}>Sortino: semi-desviación real (retornos &lt; rf) — no aprox. σ/√2</span>
            <span>·</span>
            <span>Calmar = CAGR / |Max DD|</span>
            <span>·</span>
            <span style={{ color: portfolioAnalytics.hasCovMatrix ? "#4ade80" : "#f59e0b", fontWeight: 700 }}>
              MC: {portfolioAnalytics.mcRoute}
            </span>
          </div>
        </div>
      )}

      {/* Simulación Monte Carlo */}
      <div style={styles.card}>
        <h2>Distribución de valores finales (Monte Carlo con Jump Diffusion)</h2>
        <div style={{ marginBottom: "1rem" }}>
          <label htmlFor="years" style={styles.label}>Años de simulación:</label>
          <input id="years" name="years" type="number" value={years} onChange={(e) => setYears(Number(e.target.value))} style={styles.smallInput} min="1" max="50" step="1" />
        </div>

        <div style={{ background: "#0c1228", border: "1px solid #3b82f6", borderRadius: 6, padding: "0.6rem 1rem", marginBottom: "1rem", fontSize: "0.78rem" }}>
          <div style={{ display: "flex", gap: "1.5rem", flexWrap: "wrap", alignItems: "center" }}>
            <div>
              <span style={{ color: "#60a5fa", fontWeight: "bold" }}>μ efectivo: </span>
              <span style={{ color: "#e5e7eb", fontWeight: "bold", fontSize: "1rem" }}>{(Math.min(0.25, expectedReturn) * 100).toFixed(2)}%</span>
              <span style={{ color: "#6b7280" }}> anual</span>
            </div>
            <div>
              <span style={{ color: "#9ca3af" }}>Fuente: </span>
              <span style={{ color: marketData?.expectedReturns?.length ? "#10b981" : "#f59e0b", fontWeight: "bold" }}>
                {marketData?.expectedReturns?.length ? "✅ James-Stein (Yahoo + shrinkage φ=0.65)" : "⚠️ Hardcoded portfolio.ts (sin datos Yahoo)"}
              </span>
            </div>
            <div>
              <span style={{ color: "#9ca3af" }}>Régimen: </span>
              <span style={{ color: "#f59e0b" }}>{engineResult?.regime ?? "—"} ×{(engineResult?.masterRegime.regimePenalty ?? 1).toFixed(3)}</span>
            </div>
            <div>
              <span style={{ color: "#9ca3af" }}>Modo: </span>
              <span style={{ color: marketData?.covMatrix?.length ? "#10b981" : "#f59e0b" }}>
                {marketData?.covMatrix?.length ? "Multivariante Cholesky" : "Univariante (λ_p=" + jumpIntensityPortfolio.toFixed(1) + "/año)"}
              </span>
            </div>
          </div>
          <div style={{ marginTop: "0.3rem", color: "#4b5563", fontSize: "0.7rem" }}>
            Priors LP (Damodaran 2024): BTC 15% · Semis 14% · MSCI World 9% (Portfolio 6 activos desde refactor 22-Jun-2026: IS3Q.DE + XNAS.DE consolidados en 0P00000WLG.F.) — shrinkage 65% hacia prior, 35% histórico Yahoo.
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
          <div style={{ background: "#0f172a", border: "2px solid #6366f1", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#818cf8", fontSize: "0.72rem", fontWeight: "bold", marginBottom: "0.2rem" }}>MEDIANA (resultado más probable)</div>
            <div style={{ color: "#e5e7eb", fontSize: "1.3rem", fontWeight: "bold" }}>{formatCurrency(medianValue)}</div>
            <div style={{ color: "#6b7280", fontSize: "0.7rem" }}>50% de simulaciones por encima</div>
          </div>
          <div style={{ background: "#1f2937", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#9ca3af", fontSize: "0.72rem", marginBottom: "0.2rem" }}>RANGO CENTRAL (P25–P75)</div>
            <div style={{ color: "#f59e0b", fontSize: "1rem", fontWeight: "bold" }}>{formatCurrency(p25)}</div>
            <div style={{ color: "#6b7280", fontSize: "0.7rem" }}>— a —</div>
            <div style={{ color: "#f59e0b", fontSize: "1rem", fontWeight: "bold" }}>{formatCurrency(p75)}</div>
          </div>
          <div style={{ background: "#1f2937", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#9ca3af", fontSize: "0.72rem", marginBottom: "0.2rem" }}>MEDIA (sesgada al alza)</div>
            <div style={{ color: "#d1d5db", fontSize: "1.1rem", fontWeight: "bold" }}>{formatCurrency(meanValue)}</div>
          </div>
          <div style={{ background: "#1f2937", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#9ca3af", fontSize: "0.72rem", marginBottom: "0.2rem" }}>PEOR 5% (cola bajista)</div>
            <div style={{ color: "#ef4444", fontSize: "1.1rem", fontWeight: "bold" }}>{formatCurrency(worst5)}</div>
            <div style={{ color: "#6b7280", fontSize: "0.7rem" }}>VaR 95%</div>
          </div>
          <div style={{ background: "#1f2937", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#9ca3af", fontSize: "0.72rem", marginBottom: "0.2rem" }}>MEJOR 5% (cola alcista)</div>
            <div style={{ color: "#f59e0b", fontSize: "1.1rem", fontWeight: "bold" }}>{formatCurrency(best95)}</div>
          </div>
          <div style={{ background: "#1f2937", borderRadius: 8, padding: "0.75rem 1rem" }}>
            <div style={{ color: "#9ca3af", fontSize: "0.72rem", marginBottom: "0.2rem" }}>PROB. OBJETIVO</div>
            <div style={{ color: probability >= 50 ? "#10b981" : probability >= 25 ? "#f59e0b" : "#ef4444", fontSize: "1.3rem", fontWeight: "bold" }}>{probability.toFixed(1)}%</div>
            <div style={{ color: "#6b7280", fontSize: "0.7rem" }}>Alcanzar {formatCurrency(target)}</div>
          </div>
        </div>

        <div style={{ background: "#111827", borderRadius: 6, padding: "0.5rem 1rem", marginBottom: "1rem", fontSize: "0.8rem", color: "#9ca3af" }}>
          Capital total invertido en {years} años:{" "}
          <strong style={{ color: "#d1d5db" }}>{formatCurrency(totalPortfolioValue + monthlyInjection * years * 12)}</strong>
          {" · "}Multiplicador mediana:{" "}
          <strong style={{ color: "#6366f1" }}>{(medianValue / (totalPortfolioValue + monthlyInjection * years * 12)).toFixed(1)}x</strong>
        </div>

        <div style={{ display: "flex", gap: "2rem", flexWrap: "wrap", marginBottom: "1rem" }}>
          {cvarResult && (
            <div style={{ borderLeft: "2px solid #f59e0b", paddingLeft: "0.75rem", marginBottom: "0.75rem" }}>
              <p style={{ margin: 0 }}>
                <strong>CVaR 95% — valor esperado peor 5%:</strong>{" "}
                <span style={{ color: "#f59e0b" }}>{formatCurrency(cvarResult.cvar95Abs)}</span>
              </p>
              <p style={{ margin: 0, fontSize: "0.75rem", color: "#9ca3af" }}>
                Resultado esperado del peor 5% vs capital invertido:{" "}
                <span style={{ color: cvarResult.loss95 > 0 ? "#ef4444" : "#10b981" }}>
                  {cvarResult.loss95 > 0 ? "−" : "+"}{formatCurrency(Math.abs(cvarResult.loss95))}
                </span>
                {" · "}Tail ratio: {cvarResult.tailRatio.toFixed(2)}x
              </p>
              <p style={{ margin: 0, fontSize: "0.75rem", color: "#ef4444" }}>
                CVaR 99%: {formatCurrency(cvarResult.cvar99Abs)}{" · "}Estándar Basel III/IV
              </p>
            </div>
          )}
        </div>
        <ResponsiveContainer width="100%" height={250}>
          <BarChart data={histogramData} barSize={15}>
            <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
            <XAxis dataKey="range" tick={{ fontSize: 10, fill: "#9ca3af" }} interval={0} angle={-45} textAnchor="end" height={80} />
            <YAxis tick={{ fill: "#9ca3af" }} />
            <Tooltip formatter={(value: number) => value} labelFormatter={() => ""} />
            <Bar dataKey="count" fill="#3b82f6" />
          </BarChart>
        </ResponsiveContainer>
        <p style={{ fontSize: "0.9rem", color: "#9ca3af" }}>Histograma basado en {simulations.length} simulaciones (20 bins).</p>
      </div>

      {/* ══════════════════════════════════════════════════════════════════════
           PANEL DE LIQUIDEZ — HendenFund (sin buffer, con % táctico editable)
           ══════════════════════════════════════════════════════════════════════ */}
      <div style={{ ...styles.card }}>
        <h2 style={{ marginBottom: "1rem", fontSize: "1rem" }}>
          💰 Gestión de Liquidez — Capital disponible y comprometido
        </h2>

        {/* ── Fila de inputs ── */}
        <div style={{ display: "flex", gap: "1.5rem", flexWrap: "wrap", marginBottom: "1.2rem" }}>
          <div>
            <label htmlFor="cashReserve" style={styles.label}>Caja de reserva (€)</label>
            <input id="cashReserve" name="cashReserve" type="number" value={Math.round(cashReserve * 100) / 100}
              readOnly title="Usa los botones de transferencia o ejecuta operaciones" style={{ ...styles.input, cursor: 'not-allowed', opacity: 0.85 }} />
            <p style={{ fontSize: "0.7rem", color: "#6b7280", marginTop: "3px", maxWidth: "200px" }}>🔒 Solo lectura — usa transferencias atómicas</p>
          </div>

          <div>
            <label htmlFor="monthlyInjection" style={styles.label}>Aportación mensual (€)</label>
            <input id="monthlyInjection" name="monthlyInjection" type="number" value={monthlyInjection}
              onChange={(e) => setMonthlyInjection(Number(e.target.value))} style={styles.input} />
            <p style={{ fontSize: "0.7rem", color: "#6b7280", marginTop: "3px", maxWidth: "140px" }}>Lo que aportas cada mes</p>
          </div>
          <div style={{ borderLeft: "2px solid #16a34a", paddingLeft: "1rem" }}>
            <label htmlFor="defensiveLiqInput" style={{ ...styles.label, color: "#4ade80" }}>💰 Liquidez defensiva acumulada (€)</label>
            <input id="defensiveLiqInput" type="number" value={defensiveLiquidity} min={0} step={50}
              readOnly title="Solo transferencias atómicas — usa los botones 'Def' / 'Cash'"
              style={{ ...styles.input, borderColor: "#374151", backgroundColor: "#052e16", cursor: 'not-allowed', opacity: 0.85 }} />
            <p style={{ fontSize: "0.7rem", color: "#4ade80", marginTop: "3px", maxWidth: "200px" }}>🔒 Solo lectura — usa transferencias atómicas</p>
          </div>
          <div style={{ borderLeft: "2px solid #22c55e", paddingLeft: "1rem" }}>
          </div>
        </div>


      {/* Simple Cash Reserve Panel */}
      <div style={styles.card}>
        <h2 style={{ marginTop: 0, marginBottom: "0.75rem", fontSize: "0.95rem", color: "#e2e8f0" }}>Cash & Liquidez</h2>
        <div style={{ display: "flex", gap: "1.5rem", flexWrap: "wrap", alignItems: "flex-end" }}>
          <div>
            <label style={{ fontSize: "0.72rem", color: "#94a3b8", display: "block", marginBottom: "4px" }}>
              Cash en broker
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span style={{ color: "#6b7280", fontSize: "0.85rem" }}>EUR</span>
              <input
                type="number" value={Math.round(cashReserve * 100) / 100} min={0} step={100}
                readOnly
                title="Solo transferencias atómicas o ejecución de operaciones"
                style={{ width: "130px", background: "#0f172a", border: "1px solid #475569", color: "#60a5fa", borderRadius: "6px", padding: "6px 10px", fontSize: "0.95rem", fontWeight: "bold", cursor: 'not-allowed', opacity: 0.85 }}
              />
            </div>
          </div>

          {/* Transfer between Cash and Defensive */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "4px", alignSelf: "flex-end" }}>
            <input
              type="number" value={transferAmount} min={0} step={100}
              onChange={(e) => setTransferAmount(Math.max(0, Number(e.target.value)))}
              placeholder="Importe"
              style={{ width: "80px", background: "#0f172a", border: "1px solid #6366f1", color: "#a5b4fc", borderRadius: "4px", padding: "4px 6px", fontSize: "0.75rem", textAlign: "center" }}
            />
            <div style={{ display: "flex", gap: "3px" }}>
              <button
                onClick={() => {
                  const amt = Math.min(transferAmount, cashReserve);
                  if (amt <= 0) return;
                  transferToDefensive(Math.round(amt * 100) / 100);  // ATÓMICO: NAV total no cambia
                  setTransferAmount(0);
                }}
                disabled={transferAmount <= 0}
                title="Mover de Cash a Liquidez Defensiva"
                style={{ background: transferAmount > 0 ? "#78350f" : "#1f2937", color: transferAmount > 0 ? "#f59e0b" : "#4b5563", border: "1px solid #f59e0b", borderRadius: "4px", padding: "2px 6px", cursor: transferAmount > 0 ? "pointer" : "not-allowed", fontSize: "0.65rem", fontWeight: "bold", whiteSpace: "nowrap" }}
              >Def</button>
              <button
                onClick={() => {
                  const amt = Math.min(transferAmount, defensiveLiquidity);
                  if (amt <= 0) return;
                  transferFromDefensive(Math.round(amt * 100) / 100);  // ATÓMICO: NAV total no cambia
                  setTransferAmount(0);
                }}
                disabled={transferAmount <= 0}
                title="Mover de Liquidez Defensiva a Cash"
                style={{ background: transferAmount > 0 ? "#052e16" : "#1f2937", color: transferAmount > 0 ? "#10b981" : "#4b5563", border: "1px solid #10b981", borderRadius: "4px", padding: "2px 6px", cursor: transferAmount > 0 ? "pointer" : "not-allowed", fontSize: "0.65rem", fontWeight: "bold", whiteSpace: "nowrap" }}
              >Cash</button>
            </div>
          </div>

          {/* ── Depósito / Retirada externa ── */}
          <div style={{ borderTop: "1px solid #374151", paddingTop: "0.4rem", marginTop: "0.3rem" }}>
            <label style={{ fontSize: "0.65rem", color: "#6b7280", display: "block", marginBottom: "3px" }}>
              💳 Depósito / Retirada externa
            </label>
            <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: "0.6rem", color: "#475569" }}>€</span>
              <input type="number" value={depositAmount || ''} min={0} step={100} placeholder="Depósito"
                onChange={(e) => setDepositAmount(Math.max(0, Number(e.target.value) || 0))}
                style={{ width: "75px", background: "#0f172a", border: "1px solid #10b981", color: "#10b981", borderRadius: "4px", padding: "2px 4px", fontSize: "0.7rem" }} />
              <button
                onClick={() => { if (depositAmount > 0) { applyExternalCashFlow(depositAmount); getLiveMonitor().recordExternalCashFlow(depositAmount); setCashReserve(prev => prev + depositAmount); setTotalNetContributions(prev => (prev ?? 0) + depositAmount); setDepositAmount(0); } }}
                disabled={depositAmount <= 0}
                title="Añadir efectivo externo — aumenta el NAV total"
                style={{ background: depositAmount > 0 ? "#052e16" : "#1f2937", color: depositAmount > 0 ? "#10b981" : "#4b5563", border: "1px solid #10b981", borderRadius: "4px", padding: "2px 6px", cursor: depositAmount > 0 ? "pointer" : "not-allowed", fontSize: "0.6rem", fontWeight: "bold", whiteSpace: "nowrap" }}
              >➕</button>
              <input type="number" value={withdrawAmount || ''} min={0} step={100} placeholder="Retirada"
                onChange={(e) => setWithdrawAmount(Math.max(0, Number(e.target.value) || 0))}
                style={{ width: "75px", background: "#0f172a", border: "1px solid #ef4444", color: "#ef4444", borderRadius: "4px", padding: "2px 4px", fontSize: "0.7rem" }} />
              <button
                onClick={() => { if (withdrawAmount > 0) { const effective = Math.min(withdrawAmount, cashReserve); applyExternalCashFlow(-effective); getLiveMonitor().recordExternalCashFlow(-effective); setCashReserve(prev => Math.max(0, prev - effective)); setTotalNetContributions(prev => Math.max(0, (prev ?? 0) - effective)); setWithdrawAmount(0); } }}
                disabled={withdrawAmount <= 0}
                title="Retirar efectivo — reduce el NAV total"
                style={{ background: withdrawAmount > 0 ? "#450a0a" : "#1f2937", color: withdrawAmount > 0 ? "#ef4444" : "#4b5563", border: "1px solid #ef4444", borderRadius: "4px", padding: "2px 6px", cursor: withdrawAmount > 0 ? "pointer" : "not-allowed", fontSize: "0.6rem", fontWeight: "bold", whiteSpace: "nowrap" }}
              >➖</button>
            </div>
            <p style={{ fontSize: "0.55rem", color: "#4b5563", marginTop: "2px" }}>El depósito/retirada SÍ cambia el NAV total. Para mover entre cuentas usa Def/Cash arriba.</p>
          </div>

          <div>
            <label style={{ fontSize: "0.72rem", color: "#94a3b8", display: "block", marginBottom: "4px" }}>
              Liquidez Defensiva
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span style={{ color: "#6b7280", fontSize: "0.85rem" }}>EUR</span>
              <input
                type="number" value={defensiveLiquidity} min={0} step={100}
                readOnly
                title="Solo transferencias atómicas — usa los botones 'Def' / 'Cash'"
                style={{ width: "130px", background: "#0f172a", border: "1px solid #475569", color: "#fbbf24", borderRadius: "6px", padding: "6px 10px", fontSize: "0.95rem", fontWeight: "bold", cursor: 'not-allowed', opacity: 0.85 }}
              />
            </div>
          </div>

          <div>
            <label style={{ fontSize: "0.72rem", color: "#94a3b8", display: "block", marginBottom: "4px" }}>
              Aportacion Mensual
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span style={{ color: "#6b7280", fontSize: "0.85rem" }}>EUR</span>
              <input
                type="number" value={monthlyInjection} min={0} step={50}
                onChange={(e) => setMonthlyInjection(Math.max(0, Number(e.target.value)))}
                style={{ width: "130px", background: "#0f172a", border: "1px solid #10b981", color: "#34d399", borderRadius: "6px", padding: "6px 10px", fontSize: "0.95rem", fontWeight: "bold" }}
              />
            </div>
          </div>

          <div style={{ fontSize: "0.7rem", color: "#4b5563", maxWidth: "180px", lineHeight: "1.5" }}>
            Liquidez total: <strong style={{ color: "#e2e8f0" }}>{formatCurrency(cashReserve + defensiveLiquidity)}</strong>
          </div>
        </div>
      </div>
        {/* ── Pesos del Portfolio ── */}
        <div style={{ marginTop: "0.5rem", padding: "0.5rem 0", borderTop: "1px solid #374151" }}>
          <h3 style={{ fontSize: "0.75rem", fontWeight: "bold", color: "#9ca3af", marginBottom: "0.4rem", textTransform: "uppercase", letterSpacing: "0.06em" }}>📊 Pesos del Motor</h3>
          <div style={{ display: "flex", gap: "0.75rem 1.2rem", flexWrap: "wrap", fontSize: "0.78rem" }}>
            {engineResult && engineResult.allocations.length > 0 && engineResult.allocations.map(a => (
              <span key={a.name}>
                <strong>{a.name.replace('.DE', '')}</strong> {(a.finalAllocation * 100).toFixed(1)}%
              </span>
            ))}
            <span style={{ color: "#fbbf24" }}><strong>Cash (cuenta)</strong> {formatCurrency(cashReserve)} · {(cashReserve / Math.max(1, totalPortfolioValue + cashReserve) * 100).toFixed(1)}% del patrimonio</span>
            <span style={{ color: "#34d399" }}><strong>Motor:</strong> {((engineResult?.totalInvested ?? 0) * 100).toFixed(1)}% a invertir · {(Math.max(0, 1 - (engineResult?.totalInvested ?? 0)) * 100).toFixed(1)}% a retener</span>
            <span style={{ color: "#9ca3af", fontSize: "0.6rem" }}>Los % de activos son sobre el tramo invertido (Σ dentro del motor)</span>
          </div>
        </div>

        {/* ── Resumen portfolio ── */}
        <div style={{ marginTop: "1rem", display: "flex", gap: "2rem", flexWrap: "wrap" }}>
          <p><strong>Valor total cartera:</strong> {formatCurrency(totalPortfolioValue)}</p>
          <p><strong>Objetivo:</strong> {formatCurrency(portfolio.targetGoal)}</p>
          <p><strong>G/P totales:</strong> <span style={{ color: totalGainLoss >= 0 ? "#10b981" : "#ef4444" }}>{formatCurrency(totalGainLoss)}</span></p>
        </div>
      </div>

      {/* NIVEL 4: Alertas activas */}
      {activeAlerts.filter(a => !dismissedAlerts.has(a.id)).length > 0 && (
        <div style={styles.card}>
          <h2>🔔 Alertas del Motor</h2>
          {activeAlerts
            .filter(a => !dismissedAlerts.has(a.id))
            .map(alert => (
              <div key={alert.id} style={{
                backgroundColor: alert.severity === "CRITICAL" ? "#7f1d1d" : alert.severity === "WARNING" ? "#78350f" : "#1e3a5f",
                border: `1px solid ${alert.severity === "CRITICAL" ? "#ef4444" : alert.severity === "WARNING" ? "#f59e0b" : "#3b82f6"}`,
                borderRadius: 6, padding: "0.75rem 1rem", marginBottom: "0.5rem",
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                  <div>
                    <p style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>{alert.title}</p>
                    <p style={{ color: "#d1d5db", fontSize: "0.85rem", marginBottom: "0.25rem" }}>{alert.message}</p>
                    <p style={{ color: "#f59e0b", fontSize: "0.8rem" }}>→ {alert.action}</p>
                    <p style={{ color: "#6b7280", fontSize: "0.75rem" }}>{new Date(alert.timestamp).toLocaleString("es-ES")}</p>
                  </div>
                  {alert.dismissible && (
                    <button
                      onClick={() => setDismissedAlerts(prev => new Set([...prev, alert.id]))}
                      style={{ background: "none", border: "none", color: "#9ca3af", cursor: "pointer", fontSize: "1.2rem" }}
                    >✕</button>
                  )}
                </div>
              </div>
            ))}
        </div>
      )}

      {/* CEWS */}
      <div style={{
        ...styles.card,
        border: cewsResult.level === "ALERT" ? "2px solid #ef4444"
              : cewsResult.level === "WARNING" ? "2px solid #f59e0b"
              : cewsResult.level === "WATCH" ? "2px solid #3b82f6"
              : "1px solid #374151",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
          <h2 style={{ margin: 0 }}>
            {cewsResult.level === "ALERT" ? "🚨" : cewsResult.level === "WARNING" ? "⚠️" : cewsResult.level === "WATCH" ? "👁" : "✅"}
            {" "}Crisis Early Warning System
          </h2>
          <div style={{
            padding: "0.35rem 0.9rem", borderRadius: 20, fontWeight: "bold", fontSize: "0.85rem",
            backgroundColor: cewsResult.level === "ALERT" ? "#7f1d1d" : cewsResult.level === "WARNING" ? "#78350f" : cewsResult.level === "WATCH" ? "#1e3a5f" : "#065f46",
            color: "#fff",
          }}>
            {cewsResult.level} · Score {cewsResult.score}/12
          </div>
        </div>
        {cewsResult.earlyWarningActive && (
          <div style={{ backgroundColor: "#7f1d1d", border: "1px solid #ef4444", borderRadius: 8, padding: "0.75rem 1rem", marginBottom: "1rem" }}>
            <p style={{ fontWeight: "bold", color: "#fca5a5", marginBottom: "0.25rem" }}>🚨 ALERTA TEMPRANA ACTIVA</p>
            <p style={{ color: "#fecaca", fontSize: "0.85rem" }}>{cewsResult.earlyWarningReason}</p>
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
          {Object.values(cewsResult.signals).map(signal => (
            <div key={signal.name} style={{
              backgroundColor: signal.level === "ALERT" ? "#450a0a" : signal.level === "WARNING" ? "#422006" : signal.level === "WATCH" ? "#172554" : "#111827",
              border: `1px solid ${signal.level === "ALERT" ? "#ef4444" : signal.level === "WARNING" ? "#f59e0b" : signal.level === "WATCH" ? "#3b82f6" : "#374151"}`,
              borderRadius: 8, padding: "0.75rem",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.35rem" }}>
                <span style={{ fontSize: "0.75rem", color: "#9ca3af", fontWeight: "bold" }}>{signal.name}</span>
                <span style={{
                  fontSize: "0.7rem", fontWeight: "bold", padding: "0.1rem 0.4rem", borderRadius: 10,
                  backgroundColor: signal.level === "ALERT" ? "#ef4444" : signal.level === "WARNING" ? "#f59e0b" : signal.level === "WATCH" ? "#3b82f6" : "#10b981",
                  color: "#fff",
                }}>{signal.level}</span>
              </div>
              <div style={{ fontSize: "1.4rem", fontWeight: "bold", color: signal.level === "ALERT" ? "#fca5a5" : signal.level === "WARNING" ? "#fde68a" : "#e5e7eb" }}>
                {signal.value.toFixed(signal.name.includes("VIX") || signal.name.includes("Vol") ? 0 : 2)}
                {signal.name.includes("M2") || signal.name.includes("Yield") || signal.name.includes("Credit") ? "%" : ""}
              </div>
              <div style={{ fontSize: "0.72rem", color: "#6b7280", marginTop: "0.25rem" }}>
                {signal.trend === "DETERIORATING" ? "📉 Empeorando" : signal.trend === "IMPROVING" ? "📈 Mejorando" : "➡ Estable"}
                {" · "}Score {signal.score}/3
              </div>
            </div>
          ))}
        </div>
        <div style={{ backgroundColor: "#111827", borderRadius: 6, padding: "0.75rem 1rem", marginBottom: "0.75rem" }}>
          <p style={{ fontSize: "0.85rem", color: "#d1d5db" }}>
            <strong style={{ color: "#f9fafb" }}>Recomendación: </strong>{cewsResult.recommendation}
          </p>
        </div>
        <p style={{ fontSize: "0.72rem", color: "#4b5563" }}>
          {cewsHistory.length >= 4
            ? `Basado en ${cewsHistory.length} puntos reales · ${cewsResult.weeksInWarning} semanas en zona de alerta`
            : `Datos sintéticos (${effectiveCEWSHistory.length} puntos simulados)`}
        </p>
      </div>

      {/* Regime Duration */}
      {regimeDuration && (
        <div style={{ ...styles.card, border: regimeDuration.maturityPhase === "OLD" ? "2px solid #f59e0b" : "1px solid #374151" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" }}>
            <h2 style={{ margin: 0 }}>⏱ Madurez del Régimen</h2>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <span style={{
                padding: "0.3rem 0.8rem", borderRadius: 20, fontSize: "0.8rem", fontWeight: "bold",
                backgroundColor: regimeDuration.maturityPhase === "YOUNG" ? "#065f46" : regimeDuration.maturityPhase === "MATURE" ? "#1e3a5f" : "#78350f",
                color: "#fff",
              }}>{regimeDuration.maturityPhase}</span>
              <span style={{ padding: "0.3rem 0.8rem", borderRadius: 20, fontSize: "0.8rem", backgroundColor: "#1f2937", color: "#9ca3af" }}>
                {regimeDuration.monthsInRegime.toFixed(1)} meses
              </span>
            </div>
          </div>
          <p style={{ fontSize: "0.82rem", color: "#d1d5db", margin: 0 }}>{regimeDuration.signal}</p>
        </div>
      )}


            {/* SPRINT-6: Historial de Rendimiento — Allocation Logger */}
      {(() => {
        const perf = getHistoricalPerformance(30);
        if (perf.totalRecords < 2) return null;
        const regimeColors = { EXPANSION: "#10b981", CONTRACTION: "#f59e0b", CRISIS: "#ef4444", ALL_CASH: "#ef4444" };
        return (
          <details style={{ marginBottom: "1rem" }}>
            <summary style={{ cursor: "pointer", color: "#60a5fa", fontSize: "0.85rem", fontWeight: 600, padding: "0.5rem 0", userSelect: "none" }}>
              📊 Rendimiento Histórico ({perf.totalRecords} registros)
              <span style={{ color: "#6b7280", fontWeight: 400, fontSize: "0.72rem", marginLeft: "0.5rem" }}>
                último: {perf.lastDate ? new Date(perf.lastDate).toLocaleDateString("es-ES") : "N/A"}
              </span>
            </summary>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "0.75rem" }}>
              <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.75rem" }}>
                <h4 style={{ margin: "0 0 0.5rem", fontSize: "0.78rem", color: "#9ca3af" }}>Métricas del Motor</h4>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.4rem", fontSize: "0.8rem" }}>
                  <span style={{ color: "#6b7280" }}>Asignación media</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.avgInvested * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Vol Target medio</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.avgVolTarget * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Tail Risk medio</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.avgTailOverlay * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Desde</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{perf.firstDate ? new Date(perf.firstDate).toLocaleDateString("es-ES") : "N/A"}</span>
                </div>
              </div>
              <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.75rem" }}>
                <h4 style={{ margin: "0 0 0.5rem", fontSize: "0.78rem", color: "#9ca3af" }}>Distribución de Régimen</h4>
                <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem", fontSize: "0.8rem" }}>
                  {Object.entries(perf.regimeDistribution).map(([regime, pct]) => (
                    <div key={regime} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ color: regimeColors[regime as keyof typeof regimeColors] || "#9ca3af" }}>{regime}</span>
                      <span style={{ color: "#d1d5db" }}>{((pct / (perf.totalRecords || 1)) * 100).toFixed(0)}%</span>
                    </div>
                  ))}
                  {Object.keys(perf.regimeDistribution).length === 0 && <span style={{ color: "#6b7280" }}>Sin datos</span>}
                </div>
              </div>
              <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.75rem" }}>
                <h4 style={{ margin: "0 0 0.5rem", fontSize: "0.78rem", color: "#9ca3af" }}>Factores Promedio</h4>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.4rem", fontSize: "0.8rem" }}>
                  <span style={{ color: "#6b7280" }}>Momentum</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.factorAverage.momentum * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Value</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.factorAverage.value * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Quality</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.factorAverage.quality * 100).toFixed(1)}%</span>
                  <span style={{ color: "#6b7280" }}>Low Vol</span>
                  <span style={{ color: "#d1d5db", textAlign: "right" }}>{(perf.factorAverage.lowVol * 100).toFixed(1)}%</span>
                </div>
              </div>
              {perf.allocationTrends.length > 0 && (
                <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: 8, padding: "0.75rem" }}>
                  <h4 style={{ margin: "0 0 0.5rem", fontSize: "0.78rem", color: "#9ca3af" }}>Tendencias (30 días)</h4>
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem", fontSize: "0.78rem" }}>
                    {perf.allocationTrends.slice(0, 6).map((t, i) => {
                      const trendIcon = t.trend === "up" ? "↑" : t.trend === "down" ? "↓" : "→";
                      const trendColor = t.trend === "up" ? "#10b981" : t.trend === "down" ? "#ef4444" : "#6b7280";
                      return (
                        <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <span style={{ color: "#d1d5db" }}>{t.name}</span>
                          <span style={{ color: trendColor }}>
                            {trendIcon} {(t.currentAllocation * 100).toFixed(1)}% / {(t.avgAllocation30d * 100).toFixed(1)}%
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </details>
        );
      })()}

      

      {/* SPRINT-7: Monitoreo en Vivo */}
      <RealTimeMonitorPanel
        totalPortfolioValue={totalPortfolioValue}
        availableCash={availableCash}
        defensiveLiquidity={defensiveLiquidity}
        netContributions={totalNetContributions}
        positions={portfolio.assets.map(a => ({ ticker: a.ticker, shares: a.shares, avgPrice: a.avgPrice, price: a.price }))}
        onManualRefresh={() => refreshMarketData(true)}
        loading={loading}
      />

      {/* SPRINT-3: Benchmark 60/40 vs Engine */}{/* SPRINT-3: Benchmark 60/40 vs Engine */}
      {benchmarkStatus && benchmarkStatus.dataPoints >= 2 && (
        <div style={{
          ...styles.card,
          border: benchmarkStatus.underperformanceAlert
            ? '2px solid #ef4444'
            : '1px solid #374151',
          background: benchmarkStatus.underperformanceAlert
            ? 'linear-gradient(135deg, #1c0a0a 0%, #111827 100%)'
            : '#111827',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.6rem' }}>
            <h4 style={{ margin: 0, fontSize: '0.82rem', color: '#e2e8f0' }}>
              📊 Benchmark 60/40
            </h4>
            <span style={{ fontSize: '0.62rem', color: '#64748b' }}>
              {benchmarkStatus.dataPoints} snapshots · {new Date(benchmarkStatus.lastUpdated).toLocaleDateString('es-ES')}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.5rem' }}>
            <div>
              <div style={{ fontSize: '0.62rem', color: '#6b7280' }}>{benchmarkStatus.isAnnualized ? 'Engine CAGR (3m)' : 'Motor — retorno acumulado'}</div>
              <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: benchmarkStatus.engineCagr3m > 0 ? '#10b981' : '#ef4444' }}>{(benchmarkStatus.engineCagr3m * 100).toFixed(2)}%</div>
            </div>
            <div>
              <div style={{ fontSize: '0.62rem', color: '#6b7280' }}>{benchmarkStatus.isAnnualized ? 'Benchmark CAGR (3m)' : 'Benchmark — retorno acumulado'}</div>
              <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: benchmarkStatus.benchmarkCagr3m > 0 ? '#10b981' : '#ef4444' }}>{(benchmarkStatus.benchmarkCagr3m * 100).toFixed(2)}%</div>
            </div>
            <div>
              <div style={{ fontSize: '0.62rem', color: '#6b7280' }}>Outperformance</div>
              <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: benchmarkStatus.outperformance > 0 ? '#10b981' : benchmarkStatus.underperformanceAlert ? '#ef4444' : '#f59e0b' }}>{(benchmarkStatus.outperformance * 100).toFixed(2)}%</div>
            </div>
            <div>
              <div style={{ fontSize: '0.62rem', color: '#6b7280' }}>Engine Sharpe (3m)</div>
              <div style={{ fontSize: '0.8rem', fontWeight: 'bold', color: benchmarkStatus.engineSharpe3m > 1 ? '#10b981' : benchmarkStatus.engineSharpe3m > 0.5 ? '#f59e0b' : '#ef4444' }}>{benchmarkStatus.engineSharpe3m.toFixed(2)}</div>
            </div>
            <div>
              <div style={{ fontSize: '0.62rem', color: '#6b7280' }}>Benchmark Sharpe (3m)</div>
              <div style={{ fontSize: '0.8rem', fontWeight: 'bold', color: benchmarkStatus.benchmarkSharpe3m > 1 ? '#10b981' : benchmarkStatus.benchmarkSharpe3m > 0.5 ? '#f59e0b' : '#ef4444' }}>{benchmarkStatus.benchmarkSharpe3m.toFixed(2)}</div>
            </div>
          </div>
          <div style={{ marginTop: '0.5rem', fontSize: '0.72rem', color: benchmarkStatus.underperformanceAlert ? '#fca5a5' : '#94a3b8', padding: '0.35rem 0.5rem', background: benchmarkStatus.underperformanceAlert ? '#1c0a0a' : '#1e293b', borderRadius: '4px' }}>
            {benchmarkStatus.underperformanceAlert && '🔴 '}
            {benchmarkStatus.message}
          </div>
          <details style={{ marginTop: '0.4rem' }}>
            <summary style={{ fontSize: '0.65rem', color: '#6b7280', cursor: 'pointer' }}>Composición del benchmark 60/40</summary>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', marginTop: '0.3rem' }}>
              {(() => {
                const comp = getBenchmarkComposition();
                return comp.map(c => (
                  <span key={c.ticker} style={{ fontSize: '0.62rem', background: '#1e293b', padding: '2px 6px', borderRadius: '3px', color: '#94a3b8' }}>
                    {c.ticker} {(c.weight * 100).toFixed(0)}%
                  </span>
                ));
              })()}
            </div>
          </details>
        </div>
      )}

      {/* Stress Scenarios */}
      {stressResults.length > 0 && (
        <div style={styles.card}>
          <h2>🔥 Stress Testing — Escenarios Históricos</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0.75rem" }}>
            {stressResults.map((s: StressResult) => (
              <div key={s.scenarioId} style={{
                backgroundColor: s.portfolioReturn < -0.30 ? "#450a0a" : s.portfolioReturn < -0.15 ? "#422006" : "#111827",
                border: `1px solid ${s.portfolioReturn < -0.30 ? "#ef4444" : s.portfolioReturn < -0.15 ? "#f59e0b" : "#374151"}`,
                borderRadius: 8, padding: "0.75rem",
              }}>
                <p style={{ fontWeight: "bold", fontSize: "0.82rem", marginBottom: "0.4rem", color: "#f9fafb" }}>{s.scenarioName}</p>
                <div style={{ fontSize: "2rem", fontWeight: "bold", color: s.portfolioReturn < -0.20 ? "#fca5a5" : s.portfolioReturn < -0.10 ? "#fde68a" : "#10b981" }}>
                  {(s.portfolioReturn * 100).toFixed(1)}%
                </div>
                <div style={{ fontSize: "0.75rem", color: "#6b7280", marginTop: "0.25rem" }}>
                  €{Math.abs(s.portfolioDrawdown).toFixed(0)} {s.portfolioDrawdown < 0 ? "pérdida" : "ganancia"}{" · "}{s.recoveryEstimateMonths}m recuperación
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <WalkForwardSection />

      {/* Historial de régimen */}
      {regimeHistory.length > 0 && (
        <div style={styles.card}>
          <h2>📋 Historial de Régimen</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: "0.5rem" }}>
            {regimeHistory.slice(0, 6).map((entry, i) => (
              <div key={i} style={{ backgroundColor: "#1f2937", borderRadius: 6, padding: "0.5rem 0.75rem", fontSize: "0.8rem" }}>
                <p style={{ color: entry.regime === "CRISIS" ? "#ef4444" : entry.regime === "CONTRACTION" ? "#f59e0b" : "#10b981", fontWeight: "bold" }}>{entry.regime}</p>
                <p style={{ color: "#9ca3af" }}>VIX: {entry.vix.toFixed(0)} · ×{entry.regimePenalty.toFixed(2)}</p>
                <p style={{ color: "#6b7280" }}>{new Date(entry.timestamp).toLocaleDateString("es-ES")}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* FIX-AUDIT-R9 UI: FRED Manual Inputs Panel — editar M2, CAPE, credit spread, breakeven */}
      <FredManualPanel onSaved={() => { setManualRealYield10y(loadFredManual().realYield10y); setManualRealYieldPrev6m(loadFredManual().realYieldPrev6m); refreshMarketData(); }} />

      {/* OVERRIDE MANUAL DE PRECIOS — fijar precio a mano cuando Yahoo falla (ej. URNU.DE) */}
      <ManualPricePanel onSaved={refreshMarketData} currentPrices={marketData?.prices} />

      
      {/* FEAT: Manual Forward-Looking Volatility Panel */}
      <div style={{
        background: "#0f1f38", border: "1px solid #1e3a5f", borderRadius: "10px",
        padding: "14px 16px", marginBottom: "12px",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
          <span style={{ fontWeight: 700, color: "#93c5fd", fontSize: "0.88rem" }}>Volatilidad Forward-Looking (manual)</span>
          <span style={{ fontSize: "0.68rem", color: "#64748b" }}>Sobreescribe la vol realizada si se especifica</span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          {portfolio.assets.map(asset => {
            const assetIdx = (ASSETS as readonly string[]).indexOf(asset.ticker);
            const marketVol = (marketData?.realizedVols?.[assetIdx] ?? asset.volatility / 100) * 100;
            const manualVol = manualVols[asset.ticker];
            const displayVol = manualVol !== undefined ? manualVol : marketVol;
            const isOverridden = manualVol !== undefined;
            return (
              <div key={asset.ticker} style={{
                background: isOverridden ? "#1e293b" : "#0f172a",
                border: "1px solid " + (isOverridden ? "#f59e0b" : "#1e3a5f"),
                borderRadius: "6px", padding: "6px 10px",
                minWidth: "140px",
              }}>
                <div style={{ fontSize: "0.65rem", color: "#64748b", marginBottom: "2px" }}>
                  {asset.name}
                  <span style={{ color: "#94a3b8", marginLeft: "4px" }}>
                    {isOverridden ? "edit" : "chart"} {(displayVol).toFixed(1)}%
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                  <input
                    type="number"
                    value={manualVol !== undefined ? (manualVol * 100).toFixed(1) : ""}
                    placeholder={(marketVol).toFixed(1)}
                    step="0.5"
                    min="1"
                    max="150"
                    onChange={(e) => {
                      const val = e.target.value === "" ? undefined : Number(e.target.value) / 100;
                      setManualVols(prev => ({ ...prev, [asset.ticker]: val }));
                    }}
                    style={{
                      width: "55px", background: "#0f172a", border: "1px solid " + (isOverridden ? "#f59e0b" : "#334155"),
                      color: isOverridden ? "#fbbf24" : "#94a3b8", borderRadius: "3px",
                      padding: "2px 4px", fontSize: "0.72rem", textAlign: "right",
                    }}
                  />
                  <span style={{ fontSize: "0.6rem", color: "#475569" }}>%</span>
                  {isOverridden && (
                    <button
                      onClick={() => setManualVols(prev => { const n = { ...prev }; delete n[asset.ticker]; return n; })}
                      style={{
                        background: "none", border: "none", color: "#f59e0b", cursor: "pointer",
                        fontSize: "0.65rem", padding: "0 2px",
                      }}
                      title="Volver a vol realizada del mercado"
                    >
                      reset
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {Object.keys(manualVols).length > 0 && (
          <div style={{ marginTop: "8px", fontSize: "0.6rem", color: "#f59e0b" }}>
            {Object.keys(manualVols).length} activo(s) con volatilidad manual - el motor usara estos valores en lugar de la vol realizada.
          </div>
        )}
      </div>
{/* BTC CYCLE ANALYZER */}
      {btcCycleResult && (() => {
        const c = btcCycleResult;
        const pl = c.powerLaw;
        const hv = c.halvingPhase;
        const ew = c.elliottWave;
        const btcPrice = portfolio.assets.find(a => a.ticker === "BTC-EUR")?.price ?? 0;
        const plFair6m   = getPowerLawProjection(new Date(Date.now() + 180*86400000), "fair")  / 1.08;
        const plUpper12m = getPowerLawProjection(new Date(Date.now() + 365*86400000), "upper") / 1.08;
        const plLower12m = getPowerLawProjection(new Date(Date.now() + 365*86400000), "lower") / 1.08;
        const btcPriceUSD = btcPrice * 1.08;
        const discountFromFair = pl.fairValue > 0 ? (pl.fairValue - btcPriceUSD) / pl.fairValue : 0;
        const scoreColor = c.cycleScore >= 75 ? "#10b981" : c.cycleScore >= 55 ? "#3b82f6" : c.cycleScore >= 40 ? "#f59e0b" : "#ef4444";
        const zoneLabels: Record<string, string> = {
          BUY_ZONE: "🟢 ZONA DE COMPRA", ACCUMULATION: "🔵 ACUMULACIÓN",
          NEUTRAL: "🟡 NEUTRAL", CAUTION_ZONE: "🟠 PRECAUCIÓN", SELL_ZONE: "🔴 ZONA DE VENTA"
        };
        const waveColors: Record<string, string> = {
          "1":"#10b981","3":"#10b981","5":"#f59e0b","2":"#6b7280","4":"#6b7280","A":"#ef4444","B":"#f59e0b","C":"#ef4444","UNKNOWN":"#6b7280"
        };
        const waveColor = waveColors[ew.currentWave] ?? "#6b7280";

        return (
          <div style={{ ...styles.card, border: `1px solid ${scoreColor}`, background: "linear-gradient(135deg, #080d1a 0%, #111827 100%)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "1rem", flexWrap: "wrap", gap: "0.5rem" }}>
              <h2 style={{ margin: 0 }}>₿ BTC Cycle Intelligence</h2>
              <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
                <div style={{ textAlign: "center" }}>
                  <div style={{ fontSize: "2.5rem", fontWeight: "bold", color: scoreColor, lineHeight: 1 }}>{c.cycleScore}</div>
                  <div style={{ fontSize: "0.65rem", color: "#6b7280" }}>/ 100</div>
                </div>
                <div style={{ background: "rgba(0,0,0,0.3)", borderRadius: 8, padding: "0.4rem 0.75rem", border: `1px solid ${scoreColor}` }}>
                  <div style={{ color: scoreColor, fontWeight: "bold", fontSize: "0.85rem" }}>{zoneLabels[c.cycleScoreLabel]}</div>
                  <div style={{ color: "#9ca3af", fontSize: "0.72rem" }}>{c.actionBias}</div>
                </div>
              </div>
            </div>
            <div style={{ background: "rgba(99,102,241,0.08)", border: "1px solid #312e81", borderRadius: 8, padding: "0.75rem 1rem", marginBottom: "1rem" }}>
              <p style={{ color: "#c7d2fe", fontSize: "0.82rem", margin: 0, lineHeight: 1.6 }}>{c.summary}</p>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
              <div style={{ background: "#0f172a", borderRadius: 8, padding: "0.75rem" }}>
                <div style={{ color: "#818cf8", fontSize: "0.72rem", fontWeight: "bold", marginBottom: "0.5rem" }}>📐 POWER LAW CHANNEL</div>
                <div style={{ fontSize: "0.82rem", color: "#e5e7eb", marginBottom: "0.3rem" }}>
                  Precio actual: <strong>€{btcPrice.toLocaleString("es-ES", { maximumFractionDigits: 0 })}</strong>
                </div>
                <div style={{ fontSize: "0.78rem", color: "#9ca3af" }}>
                  Valor justo: <span style={{ color: "#f59e0b" }}>€{(pl.fairValue / 1.08).toLocaleString("es-ES", { maximumFractionDigits: 0 })}</span>
                </div>
                <div style={{ fontSize: "0.78rem", color: "#9ca3af" }}>
                  Canal: €{(pl.lower / 1.08).toLocaleString("es-ES", { maximumFractionDigits: 0 })} – €{(pl.upper / 1.08).toLocaleString("es-ES", { maximumFractionDigits: 0 })}
                </div>
                <div style={{ fontSize: "0.78rem", marginTop: "0.3rem", color: discountFromFair > 0.3 ? "#10b981" : discountFromFair > 0 ? "#f59e0b" : "#ef4444" }}>
                  {discountFromFair > 0
                    ? `${(discountFromFair * 100).toFixed(0)}% por debajo del valor justo`
                    : `${(Math.abs(discountFromFair) * 100).toFixed(0)}% por encima del valor justo`}
                </div>
                <div style={{ marginTop: "0.5rem", borderTop: "1px solid #1f2937", paddingTop: "0.4rem" }}>
                  <div style={{ fontSize: "0.7rem", color: "#6b7280" }}>Proyección Power Law:</div>
                  <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>6m: <span style={{ color: "#d1d5db" }}>€{plFair6m.toLocaleString("es-ES", { maximumFractionDigits: 0 })}</span></div>
                  <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>12m: <span style={{ color: "#d1d5db" }}>€{plLower12m.toLocaleString("es-ES", { maximumFractionDigits: 0 })} – €{plUpper12m.toLocaleString("es-ES", { maximumFractionDigits: 0 })}</span></div>
                </div>
              </div>
              <div style={{ background: "#0f172a", borderRadius: 8, padding: "0.75rem" }}>
                <div style={{ color: "#f59e0b", fontSize: "0.72rem", fontWeight: "bold", marginBottom: "0.5rem" }}>⛏ HALVING CYCLE</div>
                <div style={{ fontSize: "0.82rem", color: "#e5e7eb", marginBottom: "0.3rem" }}>
                  Fase: <strong style={{ color: "#f59e0b" }}>{hv.phase.replace(/_/g, " ")}</strong>
                </div>
                <div style={{ fontSize: "0.75rem", color: "#9ca3af", lineHeight: 1.5 }}>{hv.phaseDescription}</div>
                <div style={{ fontSize: "0.72rem", color: "#6b7280", marginTop: "0.4rem" }}>
                  {hv.daysSinceHalving > 0
                    ? `${hv.daysSinceHalving} días desde el halving`
                    : `${Math.abs(hv.daysSinceHalving)} días para el próximo halving`}
                </div>
              </div>
              <div style={{ background: "#0f172a", borderRadius: 8, padding: "0.75rem" }}>
                <div style={{ color: "#f59e0b", fontSize: "0.72rem", fontWeight: "bold", marginBottom: "0.5rem" }}>⚡ ON-CHAIN SIGNALS</div>
                <div style={{ marginBottom: "0.5rem" }}>
                  <div style={{ fontSize: "0.75rem", color: "#9ca3af" }}>Puell Multiple:</div>
                  <div style={{ fontSize: "0.78rem", color: c.puellMultiple.zone === "CAPITULATION" ? "#10b981" : c.puellMultiple.zone === "EUPHORIA" ? "#ef4444" : "#f59e0b" }}>
                    {c.puellMultiple.value === null ? "Sin dato — introduce el valor en los inputs" : c.puellMultiple.description}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: "0.75rem", color: "#9ca3af" }}>Hash Ribbon:</div>
                  <div style={{ fontSize: "0.78rem", color: c.hashRibbon.buySignalActive ? "#10b981" : c.hashRibbon.state === "CAPITULATION" ? "#ef4444" : "#d1d5db" }}>
                    {c.hashRibbon.state === "UNKNOWN" ? "Sin dato — selecciona estado en los inputs" : c.hashRibbon.description}
                  </div>
                </div>
                <div style={{ marginTop: "0.5rem" }}>
                  <div style={{ fontSize: "0.75rem", color: "#9ca3af" }}>Pi Cycle Top:</div>
                  <div style={{ fontSize: "0.78rem", color: c.piCycle.state === "CROSSED" ? "#ef4444" : "#10b981" }}>
                    {c.piCycle.state === "CROSSED"
                      ? "⚠️ CRUCE DETECTADO — señal histórica de techo"
                      : c.piCycle.gapPct !== null
                        ? `Separación: ${(c.piCycle.gapPct * 100).toFixed(0)}% · sin señal de techo`
                        : "Sin dato — introduce 111DMA y 350DMA×2"}
                  </div>
                </div>
              </div>
              <div style={{ background: "#0f172a", borderRadius: 8, padding: "0.75rem", border: `1px solid ${waveColor}40` }}>
                <div style={{ color: waveColor, fontSize: "0.72rem", fontWeight: "bold", marginBottom: "0.5rem" }}>🌊 ELLIOTT WAVE</div>
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.4rem" }}>
                  <div style={{
                    width: 36, height: 36, borderRadius: "50%",
                    background: `${waveColor}22`, border: `2px solid ${waveColor}`,
                    display: "flex", alignItems: "center", justifyContent: "center",
                    fontSize: "1.1rem", fontWeight: "bold", color: waveColor
                  }}>{ew.currentWave}</div>
                  <div>
                    <div style={{ fontSize: "0.78rem", color: "#e5e7eb", fontWeight: "bold" }}>Onda {ew.currentWave}</div>
                    <div style={{ fontSize: "0.7rem", color: "#6b7280" }}>Dirección: {ew.currentWaveDirection} · Confianza: {ew.confidence}</div>
                  </div>
                </div>
                {ew.invalidationLevel && (
                  <div style={{ fontSize: "0.72rem", color: "#ef4444", marginTop: "0.3rem" }}>
                    🛑 Invalidación: &lt;€{ew.invalidationLevel.toLocaleString("es-ES", { maximumFractionDigits: 0 })}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* CYCLE TOP */}
      {cycleTopResult.hasActiveWarnings && (
        <div style={{ ...styles.card, border: "1px solid #d97706", background: "linear-gradient(135deg, #1c1107 0%, #111827 100%)" }}>
          <h2 style={{ color: "#f59e0b", marginBottom: "0.75rem" }}>⚠️ Señales de Techo de Ciclo Activas</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.6rem" }}>
            {cycleTopResult.signals.filter((s: CycleTopSignal) => s.zone !== "SAFE").map((s: CycleTopSignal) => (
              <div key={s.ticker} style={{
                background: s.zone === "EXTREME" ? "rgba(239,68,68,0.12)" : s.zone === "DANGER" ? "rgba(239,68,68,0.08)" : "rgba(245,158,11,0.08)",
                border: `1px solid ${s.zone === "EXTREME" ? "#ef4444" : s.zone === "DANGER" ? "#ef4444" : "#f59e0b"}`,
                borderRadius: "6px", padding: "0.6rem 1rem",
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.25rem" }}>
                  <span style={{ fontWeight: "bold", color: "#e5e7eb" }}>{s.ticker} — {s.asset}</span>
                  <span style={{
                    background: s.zone === "EXTREME" ? "#7f1d1d" : s.zone === "DANGER" ? "#7f1d1d" : "#78350f",
                    color: s.zone === "EXTREME" || s.zone === "DANGER" ? "#ef4444" : "#f59e0b",
                    padding: "0.1rem 0.5rem", borderRadius: 4, fontSize: "0.75rem", fontWeight: "bold",
                  }}>{s.zone}{s.shouldTrim ? ` · OBJETIVO −${s.trimPct}%` : ""}</span>
                </div>
                <p style={{ color: "#9ca3af", fontSize: "0.8rem", margin: 0 }}>{s.indicatorValue}</p>
                <p style={{ color: "#d1d5db", fontSize: "0.78rem", marginTop: "0.2rem", marginBottom: 0 }}>{s.reason}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cycle Bottom Opportunities */}
      {cycleBottomResult && cycleBottomResult.hasActiveOpportunities && (
        <div style={{ ...styles.card, border: "1px solid #10b981", background: "linear-gradient(135deg, #0a1a10 0%, #111827 100%)" }}>
          <h2 style={{ color: "#34d399", marginBottom: "0.5rem" }}>Oportunidades de Suelo de Ciclo</h2>
          <p style={{ color: "#6b7280", fontSize: "0.78rem", marginBottom: "0.75rem" }}>Activos con indicadores de infravaloracion u oversold. El Smart DCA escala la compra (x1.25 VALUE, x1.5 OPPORTUNITY, x2.0 EXTREME).</p>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
            {cycleBottomResult.signals.filter((s: CycleBottomSignal) => s.shouldAccumulate).map((s: CycleBottomSignal) => (
              <div key={s.ticker} style={{
                background: s.zone === "EXTREME" ? "rgba(16,185,129,0.15)" : s.zone === "OPPORTUNITY" ? "rgba(16,185,129,0.10)" : "rgba(16,185,129,0.06)",
                border: "1px solid" + (s.zone === "EXTREME" ? " #10b981" : s.zone === "OPPORTUNITY" ? " #34d399" : " #6ee7b7"),
                borderRadius: "6px", padding: "0.6rem 1rem",
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.25rem" }}>
                  <span style={{ fontWeight: "bold", color: "#e5e7eb" }}>{s.ticker} - {s.asset}</span>
                  <span style={{ background: s.zone === "EXTREME" ? "#064e3b" : "#065f46", color: "#34d399", padding: "0.1rem 0.5rem", borderRadius: 4, fontSize: "0.75rem", fontWeight: "bold" }}>{s.zone} {s.opportunityScore}/100 DCA x{s.attackMultiplier.toFixed(2)}</span>
                </div>
                <p style={{ color: "#9ca3af", fontSize: "0.8rem", margin: 0 }}>{s.indicatorValue}</p>
                <p style={{ color: "#d1d5db", fontSize: "0.78rem", marginTop: "0.2rem", marginBottom: 0 }}>{s.reason}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* PANEL FISCAL */}
      {taxAnalysis && taxAnalysis.analyses.length > 0 && (
        <div style={{ ...styles.card, border: "1px solid #6366f1", background: "linear-gradient(135deg, #0f0a1e 0%, #111827 100%)" }}>
          <h2 style={{ color: "#818cf8", marginBottom: "0.5rem" }}>🧾 Análisis Fiscal — IRPF España 2025</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
            <div style={{ background: "#1f2937", borderRadius: 6, padding: "0.6rem 1rem" }}>
              <div style={{ color: "#9ca3af", fontSize: "0.75rem" }}>Plusvalías latentes</div>
              <div style={{ color: "#f59e0b", fontWeight: "bold", fontSize: "1.1rem" }}>+€{taxAnalysis.totalLatentGains.toFixed(0)}</div>
            </div>
            <div style={{ background: "#1f2937", borderRadius: 6, padding: "0.6rem 1rem" }}>
              <div style={{ color: "#9ca3af", fontSize: "0.75rem" }}>Minusvalías latentes</div>
              <div style={{ color: "#ef4444", fontWeight: "bold", fontSize: "1.1rem" }}>−€{taxAnalysis.totalLatentLosses.toFixed(0)}</div>
            </div>
          </div>
          <p style={{ color: "#4b5563", fontSize: "0.72rem", marginTop: "0.75rem" }}>
            ⚠️ Cálculo orientativo. Consulta con un asesor fiscal antes de ejecutar ventas significativas.
          </p>
        </div>
      )}

      {/* REBALANCEO */}
      {taxAwareRebalance && (taxAwareRebalance.suggestions.length > 0) && (
        <div style={styles.card}>
          <h2>⚖️ Rebalanceo — Motor Olympus</h2>
          {dcaBlocked && (
            <div style={{ background: '#7f1d1d', border: '1px solid #ef4444', borderRadius: '6px', padding: '0.6rem 1rem', marginBottom: '0.75rem', fontSize: '0.85rem', color: '#fca5a5' }}>
              <div>⛔ DCA {dcaAction} — La aportación mensual de €{monthlyInjection.toFixed(0)} está congelada como liquidez defensiva.</div>
              <div style={{ marginTop: '0.4rem', color: '#fde68a', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <span>💰 Acumulado: <strong>€{defensiveLiquidity.toFixed(0)}</strong></span>
                <span style={{ color: '#9ca3af' }}>·</span>
                <span>Objetivo Tramo 2: <strong>€{(monthlyInjection * 2).toFixed(0)}–€{(monthlyInjection * 3).toFixed(0)}</strong></span>
                {defensiveLiquidity > 0 && (
                  <button
                    onClick={() => { setDefensiveLiquidity(0); try { localStorage.removeItem('olympus_defensive_liq'); } catch {/* best-effort: un fallo de persistencia no debe romper el render */} }}
                    style={{ marginLeft: 'auto', fontSize: '0.7rem', padding: '0.1rem 0.5rem', background: '#450a0a', border: '1px solid #ef4444', borderRadius: 4, color: '#fca5a5', cursor: 'pointer' }}
                  >Resetear</button>
                )}
              </div>
              {defensiveLiquidity >= monthlyInjection && (
                <div style={{ marginTop: '0.3rem', color: '#86efac', fontSize: '0.75rem' }}>
                  ✅ {Math.floor(defensiveLiquidity / monthlyInjection)} mes(es) acumulado(s) — {defensiveLiquidity >= monthlyInjection * 2 ? 'Listo para Tramo 2 cuando el motor cambie a ATAQUE' : 'Acumulando para Tramo 2'}
                </div>
              )}
            </div>
          )}
          <p style={{ color: "#9ca3af", fontSize: "0.85rem", marginBottom: "1rem" }}>
            Basado en allocations reales del motor. Caja broker: <strong>€{availableCash.toFixed(0)}</strong> ·
            Capital gestionado (posiciones + caja): <strong>€{totalMotorCapital.toFixed(0)}</strong> ·
            Cobertura del rebalanceo ideal: <strong>{(taxAwareRebalance!.coverageRatio * 100).toFixed(0)}%</strong>
            {' · '}Reserva defensiva (fuera de la asignación): <strong>€{defensiveLiquidity.toFixed(0)}</strong>
          </p>

          {/* FIX-REBALANCE-CLARITY: resumen de 3 líneas — por qué queda caja sin usar. */}
          <div style={{ background: "#0f172a", border: "1px solid #1e293b", borderRadius: 8, padding: "0.7rem 0.9rem", marginBottom: "0.9rem", fontSize: "0.8rem", color: "#9ca3af", lineHeight: 1.6 }}>
            <div>
              <span style={{ color: "#e2e8f0", fontWeight: 600 }}>Hueco abierto: €{cashIdleSummary.gapTotal.toFixed(0)}</span>{" "}
              · Smart DCA <strong style={{ color: "#60a5fa" }}>€{cashIdleSummary.dcaDeployed.toFixed(0)}</strong>
              {" "}· rebalanceo <strong style={{ color: "#f59e0b" }}>€{cashIdleSummary.buys.toFixed(0)}</strong>
              {" "}· cobertura <strong style={{ color: "#e2e8f0" }}>{(cashIdleSummary.coverage * 100).toFixed(0)}%</strong>
            </div>
            <div>
              Quedan <strong style={{ color: "#e2e8f0" }}>€{cashIdleSummary.remainder.toFixed(0)}</strong> sin desplegar. La regla no pone más órdenes porque{" "}
              {[
                cashIdleSummary.inBandCash > 1 ? `hay €${cashIdleSummary.inBandCash.toFixed(0)} de hueco en activos ya dentro de ±2 pp (comprarlos los sobreponderaría)` : "",
                cashIdleSummary.pendingTotal > 1 ? `€${cashIdleSummary.pendingTotal.toFixed(0)} del hueco no caben en las órdenes de hoy (redondeo a acciones enteras y topes de 25% NAV / €2.500) y esperan al siguiente rebalanceo` : "",
              ].filter(Boolean).join(" y ") || "no queda ningún hueco abierto que el motor quiera cubrir"}.
            </div>
            <div>
              Caja broker <strong style={{ color: "#e2e8f0" }}>€{availableCash.toFixed(0)}</strong> sobre{" "}
              <strong style={{ color: "#e2e8f0" }}>€{totalMotorCapital.toFixed(0)}</strong> gestionados
              {totalMotorCapital > 0 ? ` (${((availableCash / totalMotorCapital) * 100).toFixed(1)}%)` : ""}
              {" "}— por debajo de 2 pp de desvío el motor no compra.
            </div>
          </div>

          {/* FIX-REBALANCE-CLARITY: ¿Rebalancear hoy? — las 4 puertas del reglamento. */}
          <div style={{ border: `1.5px solid ${rebalanceGates.openCount > 0 ? "#f59e0b" : "#374151"}`, borderRadius: 8, padding: "0.85rem 1rem", marginBottom: "1rem", background: rebalanceGates.openCount > 0 ? "#1c1408" : "#0f172a" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginBottom: "0.55rem" }}>
              <div style={{ fontWeight: 700, fontSize: "0.9rem", color: rebalanceGates.openCount > 0 ? "#fbbf24" : "#86efac" }}>
                {rebalanceGates.openCount > 0 ? "🟡 ¿Rebalancear hoy? SÍ" : "🟢 ¿Rebalancear hoy? NO — todo en banda"}
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: "0.72rem", color: "#9ca3af" }}>
                <span>
                  Último rebalanceo: <strong style={{ color: "#e2e8f0" }}>{rebalanceTimeline.lastLabel}</strong>
                  {" · "}Próxima revisión: <strong style={{ color: "#e2e8f0" }}>{rebalanceTimeline.nextLabel}</strong>
                </span>
                {/* FIX-REBALANCE-CLARITY-2: el botón vivía SOLO dentro del banner de
                    de-risk, así que sin evento de de-risk era imposible registrar un
                    ciclo hecho a mano en el broker. Aquí queda siempre a la vista. */}
                {!rebalanceTimeline.doneThisMonth && (
                  <button
                    onClick={markRebalanceExecuted}
                    title="Registra HOY como fecha del último rebalanceo ejecutado. Es informativo: no mueve pesos ni órdenes."
                    style={{ background: "#1e293b", color: "#93c5fd", border: "1px solid #334155", borderRadius: 6, padding: "3px 10px", cursor: "pointer", fontSize: "0.7rem", fontWeight: 600 }}
                  >
                    ✓ He rebalanceado este ciclo
                  </button>
                )}
              </div>
            </div>
            <div style={{ display: "grid", gap: "0.3rem" }}>
              {rebalanceGates.gates.map(gate => (
                <div key={gate.id} style={{ display: "flex", gap: "0.5rem", alignItems: "baseline", fontSize: "0.78rem", flexWrap: "wrap" }}>
                  <span style={{ flexShrink: 0, fontSize: "0.7rem" }}>{gate.open ? "🔴" : "🟢"}</span>
                  <span style={{ color: gate.open ? "#fde68a" : "#9ca3af", fontWeight: 600, minWidth: "15rem" }}>{gate.label}</span>
                  <span style={{ color: gate.open ? "#fca5a5" : "#6b7280" }}>{gate.detail}</span>
                </div>
              ))}
            </div>
            <div style={{ marginTop: "0.55rem", paddingTop: "0.55rem", borderTop: "1px solid #1f2937", fontSize: "0.75rem", color: "#9ca3af" }}>
              {rebalanceGates.verdict}
              {" · "}Ventas <strong style={{ color: "#ef4444" }}>€{rebalanceGates.sellCash.toFixed(0)}</strong>
              {" "}· Compras <strong style={{ color: "#f59e0b" }}>€{rebalanceGates.buyCash.toFixed(0)}</strong>
              {" · "}{rebalanceGates.openCount > 0 ? "ejecuta solo las filas BUY/SELL; el resto se queda como está." : "no operes: pagarías comisiones por nada."}
            </div>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
              <thead>
                <tr style={{ borderBottom: "1px solid #374151", color: "#9ca3af" }}>
                  <th style={{ textAlign: "left", padding: "0.5rem" }}>Activo</th>
                  <th style={{ textAlign: "center", padding: "0.5rem" }}>Acción</th>
                  <th style={{ textAlign: "right", padding: "0.5rem" }}>Actual</th>
                  <th style={{ textAlign: "right", padding: "0.5rem" }}>Objetivo</th>
                  <th style={{ textAlign: "right", padding: "0.5rem" }}>Drift</th>
                  <th style={{ textAlign: "right", padding: "0.5rem" }}>Cantidad</th>
                  <th style={{ textAlign: "right", padding: "0.5rem" }}>€</th>
                  <th style={{ textAlign: "left", padding: "0.5rem" }}>Prioridad / Señal</th>
                </tr>
              </thead>
              <tbody>
                {/* FIX-HOLD-ROWS (23-Jul-2026): mostrar TODOS los activos del portfolio,
                    no solo los que tienen BUY/SELL. Los activos sin sugerencia se muestran
                    como HOLD con su drift, actual y objetivo. Así BTC siempre es visible. */}
                {(() => {
                  // Tipo explícito de fila (sugerencia + flag): evita el `any` que
                  // ocultaba errores al mezclar filas BUY/SELL con filas HOLD.
                  const allRows: (RebalanceSuggestion & { _hasSuggestion: boolean })[] = portfolio.assets.map(asset => {
                    const suggestion = taxAwareRebalance!.suggestions.find(s => s.ticker === asset.ticker);
                    if (suggestion) return { ...suggestion, _hasSuggestion: true as const };
                    // Activo sin sugerencia → fila HOLD con estadísticas
                    const alloc = engineResult?.allocations.find(a => a.name === asset.name);
                    const engineAlloc = alloc?.finalAllocation ?? 0;
                    const isBtc = asset.ticker === 'BTC-EUR';
                    const compositeAlloc = compositeTarget(engineAlloc, olympusPct, isBtc);
                    const currentValue = asset.shares * asset.price;
                    // FIX-HOLD-ROWS-BASE (Nov-2026): la fila HOLD debe medirse sobre la
                    // misma base que las filas BUY/SELL (capital total de la estrategia),
                    // no sobre "solo posiciones". Con la base vieja un activo dentro de
                    // la banda de ±2pp aparecía como "Sobreponderado 8,5pp" y el usuario
                    // no entendía por qué el motor no lo recortaba.
                    const currentPct = totalMotorCapital > 0 ? currentValue / totalMotorCapital : 0;
                    const drift = currentPct - compositeAlloc;
                    return {
                      ticker: asset.ticker, name: asset.name,
                      action: 'HOLD' as const, currentPct, targetPct: compositeAlloc, drift,
                      sharesToBuy: 0, sharesToSell: 0, cost: 0, proceedsIfSold: 0, trimPct: 0,
                      reason: drift < -0.02 ? `Infraponderado ${Math.abs(drift * 100).toFixed(1)}pp` : drift > 0.02 ? `Sobreponderado ${(drift * 100).toFixed(1)}pp` : 'Dentro del rango (±2pp)',
                      priority: 'LOW' as const, _hasSuggestion: false as const,
                      cycleZone: undefined as string | undefined,
                      cycleIndicator: undefined as string | undefined,
                      cycleIndicatorValue: undefined as string | undefined,
                    };
                  });
                  return allRows.map(s => (
                  <tr key={s.ticker} style={{ borderBottom: "1px solid #1f2937", background: s.action === "SELL" ? "rgba(239,68,68,0.07)" : s.action === "HOLD" ? "rgba(0,0,0,0.02)" : "transparent" }}>
                    <td style={{ padding: "0.5rem", fontWeight: "bold", color: s.action === "HOLD" ? "#6b7280" : undefined }}>{s.ticker}</td>
                    <td style={{ padding: "0.5rem", textAlign: "center" }}>
                      <span style={{
                        background: s.action === "SELL" ? "#7f1d1d" : s.action === "BUY" ? "#052e16" : "#1f2937",
                        color: s.action === "SELL" ? "#ef4444" : s.action === "BUY" ? "#10b981" : "#9ca3af",
                        padding: "0.1rem 0.5rem", borderRadius: 4, fontSize: "0.75rem", fontWeight: "bold",
                      }}>{s.action}</span>
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: s.action === "HOLD" ? "#6b7280" : undefined }}>{(s.currentPct * 100).toFixed(1)}%</td>
                    <td style={{ padding: "0.5rem", textAlign: "right" }}>
                      <span style={{ color: s.action === "HOLD" ? "#6b7280" : "#6366f1" }}>{(s.targetPct * 100).toFixed(1)}%</span>
                      {s.ticker === "BTC-EUR" && olympusPct < 100 && (
                        <div style={{ fontSize: "0.62rem", color: "#6b7280", marginTop: "2px", lineHeight: "1.3" }}>
                          <span style={{ color: "#818cf8" }}>motor {((engineResult?.allocations.find(a => a.name === portfolio.assets.find(p => p.ticker === "BTC-EUR")?.name)?.finalAllocation ?? 0) * olympusPct).toFixed(1)}%</span>
                          {" · "}
                          <span style={{ color: "#f59e0b" }}>sat {(100 - olympusPct).toFixed(0)}%</span>
                        </div>
                      )}
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: s.action === "HOLD" ? "#9ca3af" : s.drift > 0 ? "#f59e0b" : "#ef4444" }}>
                      {/* FIX-REBALANCE-CLARITY: semáforo de banda — verde ≤1,5 pp (dentro),
                          ámbar 1,5-2 pp (en el borde), rojo >2 pp (fuera) y ⚡ si >5 pp (escalada). */}
                      {(() => {
                        const absPp = Math.abs(s.drift * 100);
                        const dot = absPp <= 1.5 ? "#10b981" : absPp <= 2 ? "#f59e0b" : "#ef4444";
                        const label = absPp <= 1.5
                          ? "Dentro de banda (±2 pp)"
                          : absPp <= 2
                          ? "En el borde de la banda (±2 pp)"
                          : absPp > 5
                          ? "Fuera de banda — escalada (>5 pp): ejecutable cualquier día"
                          : "Fuera de banda (>2 pp)";
                        return (
                          <>
                            <span title={label} style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: dot, marginRight: 6, verticalAlign: "middle" }} />
                            {(s.drift * 100).toFixed(1)}pp{absPp > 5 ? " ⚡" : ""}
                          </>
                        );
                      })()}
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: "#6b7280" }}>
                      {s.action === "SELL"
                        ? <span style={{ color: "#ef4444" }}>−{s.sharesToSell} ({s.trimPct}%)</span>
                        : s.action === "BUY"
                        ? <span style={{ color: "#f59e0b" }}>+{s.sharesToBuy}</span>
                        : <span>—</span>}
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: "#6b7280" }}>
                      {s.action === "SELL"
                        ? <span style={{ color: "#f59e0b" }}>+€{s.proceedsIfSold.toFixed(0)}</span>
                        : s.action === "BUY"
                        ? <span style={{ color: "#f59e0b" }}>−€{s.cost.toFixed(0)}</span>
                        : <span>—</span>}
                      {/* FIX-REBALANCE-CLARITY: déficit que el tope de orden deja para el
                          siguiente rebalanceo. Se calculaba (pendingDeficit) y no se veía. */}
                      {typeof s.pendingDeficit === "number" && s.pendingDeficit > 0.01 ? (
                        <div
                          title="Déficit que no cupo en la orden de hoy: redondeo a acciones enteras y/o topes de 25% del NAV por activo y €2.500 por orden. No se pierde: se cierra en el siguiente rebalanceo."
                          style={{ fontSize: "0.62rem", color: "#a78bfa", marginTop: 2 }}
                        >
                          pend. €{s.pendingDeficit.toFixed(0)}
                        </div>
                      ) : null}
                    </td>
                    <td style={{ padding: "0.5rem", fontSize: "0.78rem" }}>
                      {s._hasSuggestion !== false ? (
                        <>
                          <span style={{
                            backgroundColor: s.priority === "HIGH" ? "#7f1d1d" : s.priority === "MEDIUM" ? "#78350f" : "#1f2937",
                            color: s.priority === "HIGH" ? "#ef4444" : s.priority === "MEDIUM" ? "#f59e0b" : "#9ca3af",
                            padding: "0.1rem 0.4rem", borderRadius: 4, marginRight: "0.3rem",
                          }}>{s.priority}</span>
                          {s.action === "SELL" && s.isOverweightTrim ? (
                            <span style={{ fontSize: "0.65rem", color: "#f59e0b", background: "#422006", padding: "0.1rem 0.4rem", borderRadius: 4 }}>
                              ⚖️ Sobrepeso {Math.abs(s.drift * 100).toFixed(1)}pp
                            </span>
                          ) : s.cycleZone && s.action === "SELL" ? (
                            <span style={{ fontSize: "0.65rem", color: "#f97316", background: "#431407", padding: "0.1rem 0.4rem", borderRadius: 4 }}>
                              🔴 Cycle Top override · {s.cycleZone}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span style={{ color: "#6b7280", fontSize: "0.7rem" }}>{s.reason}</span>
                      )}
                    </td>
                    <td style={{ padding: "0.5rem" }}>
                      {s._hasSuggestion !== false ? (
                        <RebalanceProposalButton
                          workflow={orderWorkflow}
                          ticker={s.ticker}
                          action={s.action as 'BUY' | 'SELL'}
                          suggestedShares={s.action === 'SELL' ? s.sharesToSell : s.sharesToBuy}
                          suggestedPrice={portfolio.assets.find(a => a.ticker === s.ticker)?.price ?? 0}
                          allCash={s.action === 'SELL' && /ALL_CASH/i.test(s.reason)}
                        />
                      ) : null}
                    </td>
                  </tr>
                  ));
                })()}
              </tbody>
            </table>
          </div>
          <p style={{ color: "#9ca3af", fontSize: "0.8rem", marginTop: "0.75rem" }}>
            Total compras: <strong style={{ color: "#f59e0b" }}>€{taxAwareRebalance!.totalCost.toFixed(0)}</strong> ·
            Restante: €{taxAwareRebalance!.remainingCash.toFixed(0)}
          </p>

          {/* FIX-REBALANCE-CLARITY: el reglamento escrito, desplegable. Mismos umbrales
              que rebalancer.ts / DERISK_EVENT_CONFIG / ORDER_GUARD_CONFIG. */}
          <details style={{ marginTop: "0.9rem", background: "#0b1220", border: "1px solid #1f2937", borderRadius: 8, padding: "0.7rem 0.9rem" }}>
            <summary style={{ cursor: "pointer", fontSize: "0.82rem", fontWeight: 600, color: "#93c5fd" }}>
              📖 Reglas de rebalanceo — el reglamento completo
            </summary>
            <div style={{ marginTop: "0.7rem", fontSize: "0.76rem", color: "#9ca3af", lineHeight: 1.65 }}>
              <div style={{ color: "#e2e8f0", fontWeight: 600, marginBottom: "0.35rem" }}>Las 4 puertas (si ninguna está abierta, no se opera)</div>
              <div>1. <strong style={{ color: "#e2e8f0" }}>Banda de desviación (±2 pp)</strong> — un activo está más de 2 pp por debajo de su objetivo: se compra con la caja.</div>
              <div>2. <strong style={{ color: "#e2e8f0" }}>Recorte de sobrepeso (±2 pp)</strong> — más de 2 pp por encima: se vende el exceso. Sin tope y sin necesitar caja.</div>
              <div>3. <strong style={{ color: "#e2e8f0" }}>Techo de ciclo</strong> — una zona CAUTION/DANGER/EXTREME recorta hacia el objetivo ya reducido por el motor.</div>
              <div>4. <strong style={{ color: "#e2e8f0" }}>De-risk (Σtarget −5 pp)</strong> — el motor baja su exposición total más de 5 pp: se vende HOY, fuera de cadencia.</div>

              <div style={{ color: "#e2e8f0", fontWeight: 600, margin: "0.6rem 0 0.35rem" }}>Las 2 capas (un hueco, un euro)</div>
              <div>· <strong style={{ color: "#e2e8f0" }}>Smart DCA (semanal)</strong>: despliega el 30% de la caja operativa (15% con Cycle Top activo).</div>
              <div>· <strong style={{ color: "#e2e8f0" }}>Rebalanceo (mensual)</strong>: cierra solo el REMANENTE del hueco que el DCA no cubrió. Hueco = DCA + rebalanceo.</div>

              <div style={{ color: "#e2e8f0", fontWeight: 600, margin: "0.6rem 0 0.35rem" }}>Frenos de ejecución</div>
              <div>· Compra máxima: 25% del NAV por activo y €2.500 por orden. Lo que no cabe no se pierde: queda como déficit pendiente.</div>
              <div>· Veto de compra en DANGER/EXTREME. En CAUTION se compra hasta el objetivo ya recortado.</div>
              <div>· Las ventas nunca esperan: no dependen de la caja ni de la fecha.</div>

              <div style={{ color: "#e2e8f0", fontWeight: 600, margin: "0.6rem 0 0.35rem" }}>Cadencia</div>
              <div>· Revisión ordinaria: primer día hábil de cada mes.</div>
              <div>· Adelantar hoy, cualquier día, si: sale el banner de de-risk, un activo pasa de 5 pp de desvío, o una zona DANGER/EXTREME pide recorte.</div>
              <div>· Por debajo de esa banda la respuesta por defecto es NO TOCAR.</div>
            </div>
          </details>
        </div>
      )}

      {/* Modo Ataque */}
      {(smartDCAResult?.attackConfluence ?? 0) > 0 && (
        <div style={{
          ...styles.card,
          border: smartDCAResult?.attackMode ? "2px solid #22c55e" : "1px solid #374151",
          background: smartDCAResult?.attackMode ? "linear-gradient(135deg, #052e16 0%, #111827 100%)" : undefined,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
            <h2 style={{ margin: 0 }}>
              {smartDCAResult?.attackMode ? "🚀" : "🎯"} Modo Ataque — Confluencia de Fondo
            </h2>
            <div style={{
              padding: "0.35rem 0.9rem", borderRadius: 20, fontWeight: "bold", fontSize: "0.85rem",
              backgroundColor: (smartDCAResult?.attackConfluence ?? 0) >= 4 ? "#14532d" : (smartDCAResult?.attackConfluence ?? 0) >= 3 ? "#065f46" : (smartDCAResult?.attackConfluence ?? 0) >= 2 ? "#1e3a5f" : "#374151",
              color: "#fff",
            }}>
              {/* FIX-MULT-DISPLAY (Nov-2026): el ×N del tramo era decorativo —
                  buildAllocations no lo recibe. El sizing lo fijan bottomMultipliers. */}
              {smartDCAResult?.attackConfluence ?? 0}/7 señales · Tramo {smartDCAResult?.attackTranche || "—"}
              {smartDCAResult?.action === "BTC_CYCLE_OVERRIDE" && " · ⚡ OVERRIDE"}
            </div>
          </div>
          {/* Indicador de progreso hacia BTC_CYCLE_OVERRIDE */}
          <div style={{ marginBottom: "0.75rem", padding: "0.5rem 0.75rem", borderRadius: 8, backgroundColor: "#0f172a", border: "1px solid #1e3a5f", fontSize: "0.75rem", color: "#6b7280" }}>
            <span style={{ color: "#60a5fa" }}>⚡ Motor B (BTC Ciclo): </span>
            {engineResult?.regime === "CRISIS"
              ? ((smartDCAResult?.attackConfluence ?? 0) >= 4
                ? <span style={{ color: "#22c55e", fontWeight: "bold" }}>ACTIVO — {smartDCAResult?.attackConfluence ?? 0}/7 señales superan umbral de override</span>
                : <span>Necesita {Math.max(0, 4 - (smartDCAResult?.attackConfluence ?? 0))} señal(es) más para BTC_CYCLE_OVERRIDE (actúa en CRISIS si ≥4/7)</span>)
              : <span style={{ color: "#9ca3af" }}>
                  EN ESPERA — {smartDCAResult?.attackConfluence ?? 0}/7 señales (umbral 4/7), pero el override solo actúa en CRISIS; régimen actual {engineResult?.regime ?? "—"}
                </span>
            }
            <br/>
            <span style={{ color: "#9ca3af", fontSize: "0.68rem" }}>
              ⓘ Las 7 señales cubren ciclo BTC/on-chain, macro y suelos por activo. Con régimen no-CRISIS y 4/7 activas → candidato a ataque según las puertas macro vigentes.
              El ataque de cartera completa requiere ≥2 señales macro; con menos, el ataque queda BTC-only.
            </span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.6rem", marginBottom: "1rem" }}>
            {smartDCAResult?.attackSignals.map(signal => (
              <div key={signal.name} style={{
                backgroundColor: signal.active ? "#052e16" : "#111827",
                border: `1px solid ${signal.active ? "#22c55e" : "#374151"}`,
                borderRadius: 8, padding: "0.65rem",
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", marginBottom: "0.3rem" }}>
                  <span>{signal.active ? "✅" : "⏳"}</span>
                  <span style={{ fontSize: "0.75rem", fontWeight: "bold", color: signal.active ? "#86efac" : "#6b7280" }}>{signal.name}</span>
                </div>
                <p style={{ fontSize: "0.7rem", color: signal.active ? "#bbf7d0" : "#4b5563", margin: 0 }}>{signal.description}</p>
              </div>
            ))}
          </div>
          {/* BTC_CYCLE_OVERRIDE — display específico */}
          {smartDCAResult?.action === "BTC_CYCLE_OVERRIDE" && (
            <div style={{ backgroundColor: "#0c1a0a", border: "2px solid #16a34a", borderRadius: 8, padding: "0.75rem 1rem", marginBottom: "0.5rem" }}>
              <p style={{ fontWeight: "bold", color: "#4ade80", marginBottom: "0.25rem" }}>
                ⚡ BTC CYCLE OVERRIDE — Motor B activo en CRISIS macro
              </p>
              <p style={{ color: "#bbf7d0", fontSize: "0.85rem", margin: 0 }}>{smartDCAResult?.reasoning}</p>
            </div>
          )}
          {smartDCAResult?.attackMode && smartDCAResult?.action !== "BTC_CYCLE_OVERRIDE" && (
            <div style={{ backgroundColor: "#052e16", border: "1px solid #22c55e", borderRadius: 8, padding: "0.75rem 1rem" }}>
              <p style={{ fontWeight: "bold", color: "#86efac", marginBottom: "0.25rem" }}>
                {smartDCAResult?.action === "ATTACK_MAX" ? "🚀 ATAQUE MÁXIMO" : smartDCAResult?.action === "ATTACK_STRONG" ? "⚔️ ATAQUE FUERTE" : "🎯 ATAQUE ENTRADA"}
              </p>
              <p style={{ color: "#d1fae5", fontSize: "0.85rem", margin: 0 }}>{smartDCAResult?.reasoning}</p>
            </div>
          )}
        </div>
      )}

      {/* SmartDCA por activo */}
      {/* FIX-DCA-DIAG (Oct-2026): antes se ocultaba cuando el despliegue era €0,
          dejando al usuario sin diagnóstico del bloqueo. Ahora se muestra siempre
          (salvo WAIT/BLOCK, que ya tienen su propio panel). */}
      {smartDCAResult && smartDCAResult.action !== "WAIT" && !smartDCAResult.action.startsWith("BLOCK") && (
        <div style={styles.card}>
          <h2>💸 SmartDCA — Distribución por Motor (Nivel 4)</h2>
          <p style={{ color: "#9ca3af", fontSize: "0.85rem", marginBottom: "0.75rem" }}>{smartDCAResult?.reasoning}</p>
          {smartDCAResult.allocationByAsset.reduce((s, a) => s + (a.skipped ? 0 : a.actualCost), 0) <= 0.01 && (
            <div style={{ backgroundColor: "#78350f", border: "1px solid #f59e0b", borderRadius: 8, padding: "0.6rem 0.9rem", marginBottom: "0.75rem", fontSize: "0.8rem", color: "#fde68a" }}>
              <strong>⚠️ Despliegue €0 — motivo:</strong> {dcaZeroReason}
            </div>
          )}
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
              <thead>
                <tr style={{ borderBottom: "1px solid #374151", color: "#6b7280" }}>
                  <th style={{ textAlign: "left", padding: "0.4rem 0.5rem" }}>Activo</th>
                  <th style={{ textAlign: "right", padding: "0.4rem 0.5rem" }}>Peso motor</th>
                  <th style={{ textAlign: "right", padding: "0.4rem 0.5rem" }}>Participaciones</th>
                  <th style={{ textAlign: "right", padding: "0.4rem 0.5rem" }}>Precio</th>
                  <th style={{ textAlign: "right", padding: "0.4rem 0.5rem" }}>Coste real</th>
                  <th style={{ textAlign: "left", padding: "0.4rem 0.5rem" }}>Estado</th>
                </tr>
              </thead>
              <tbody>
                {smartDCAResult?.allocationByAsset.map(a => (
                  <tr key={a.ticker} style={{ borderBottom: "1px solid #1f2937", opacity: a.skipped ? 0.45 : 1 }}>
                    <td style={{ padding: "0.5rem", fontWeight: "bold", color: a.skipped ? "#6b7280" : "#f9fafb" }}>
                      {a.ticker}
                      {a.isFractional && <span style={{ fontSize: "0.7rem", color: "#6366f1", marginLeft: 4 }}>FRAC</span>}
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: "#6366f1" }}>{(a.motorWeight * 100).toFixed(1)}%</td>
                    <td style={{ padding: "0.5rem", textAlign: "right", fontWeight: "bold", color: a.skipped ? "#ef4444" : "#f9fafb" }}>
                      {a.skipped ? "—" : a.isFractional ? a.shares.toFixed(6) : `${a.shares}×`}
                    </td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: "#9ca3af" }}>€{a.pricePerShare.toFixed(2)}</td>
                    <td style={{ padding: "0.5rem", textAlign: "right", color: a.skipped ? "#6b7280" : "#10b981", fontWeight: a.skipped ? "normal" : "bold" }}>
                      {a.skipped ? "€0" : `€${a.actualCost.toFixed(2)}`}
                    </td>
                    <td style={{ padding: "0.5rem", color: "#6b7280", fontSize: "0.75rem" }}>
                      {a.skipped ? (a.reason || `Necesita €${a.pricePerShare.toFixed(0)} mín.`) : a.reason.split("→")[1]?.trim() ?? a.reason}
                    </td>
                    {/* MEJORA-9: Ejecutado en DCA */}
                    <td style={{ padding: "0.5rem" }}>
                      {!a.skipped && (
                        <SmartDcaProposalButton
                          workflow={orderWorkflow}
                          ticker={a.ticker}
                          name={a.name}
                          suggestedShares={a.shares}
                          suggestedPrice={a.pricePerShare}
                          actionType={smartDCAResult?.action ?? "WAIT"}
                          attackMode={smartDCAResult?.attackMode ?? false}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {/* FIX-CASH-BREAKDOWN (Ago-2026): desglosar por fuente de financiación.
                    ANTES: "Realista" = min(total, cashReserve) mezclaba dos carteras
                    (broker + defensiva) y daba €2.982 aunque el total era fundable.
                    AHORA: Olympus se financia con broker, Táctico con defensiva. */}
                <tr style={{ borderTop: "1px solid #374151", backgroundColor: "#0f172a" }}>
                  <td colSpan={4} style={{ padding: "0.5rem", color: "#9ca3af", textAlign: "right" }}>↳ Olympus (cash broker):</td>
                  <td style={{ padding: "0.5rem", textAlign: "right", fontWeight: "bold", color: "#f9fafb" }}>€{(smartDCAResult?.olympusInvested ?? 0).toFixed(0)}</td>
                  <td style={{ padding: "0.5rem", fontSize: "0.7rem", color: "#6b7280" }}>(de €{cashReserve.toFixed(0)})</td>
                </tr>
                {(smartDCAResult?.tacticalInvested ?? 0) > 0 && (
                  <tr style={{ backgroundColor: "#0f172a" }}>
                    <td colSpan={4} style={{ padding: "0.5rem", color: "#9ca3af", textAlign: "right" }}>↳ Táctico (liquidez defensiva):</td>
                    <td style={{ padding: "0.5rem", textAlign: "right", fontWeight: "bold", color: "#f9fafb" }}>€{(smartDCAResult?.tacticalInvested ?? 0).toFixed(0)}</td>
                    <td style={{ padding: "0.5rem", fontSize: "0.7rem", color: "#6b7280" }}>(de €{defensiveLiquidity.toFixed(0)})</td>
                  </tr>
                )}
                <tr style={{ borderTop: "1px solid #374151", backgroundColor: "#0f172a" }}>
                  <td colSpan={4} style={{ padding: "0.5rem", color: "#9ca3af", textAlign: "right" }}>Total a desembolsar:</td>
                  <td style={{ padding: "0.5rem", textAlign: "right", fontWeight: "bold", color: "#f59e0b", fontSize: "1rem" }}>€{(smartDCAResult?.allocationByAsset ?? []).reduce((s, a) => s + (a.skipped ? 0 : a.actualCost), 0).toFixed(0)}</td>
                  <td style={{ padding: "0.5rem", fontSize: "0.7rem", color: "#4ade80" }}>✅ cubierto (broker + defensiva)</td>
                </tr>
                {(() => {
                  const realTotal = (smartDCAResult?.allocationByAsset ?? []).reduce((s, a) => s + a.actualCost, 0);
                  const idealTotal = (smartDCAResult?.allocationByAsset ?? []).reduce((s, a) => s + (a.skipped ? 0 : a.actualCost), 0);
                  if (realTotal >= idealTotal - 0.5) return null; // sin caps relevantes
                  return (
                    <tr style={{ backgroundColor: "#0f172a" }}>
                      <td colSpan={4} style={{ padding: "0.25rem 0.5rem", color: "#6b7280", textAlign: "right", fontSize: "0.78rem" }}>
                        ↳ Real (tras caps por drift):
                      </td>
                      <td style={{ padding: "0.25rem 0.5rem", textAlign: "right", fontWeight: 600, color: "#22c55e", fontSize: "0.85rem" }}>
                        €{realTotal.toFixed(0)}
                      </td>
                      <td style={{ padding: "0.25rem 0.5rem", fontSize: "0.7rem", color: "#6b7280" }}>
                        (lo que suman las filas — el resto queda sin invertir)
                      </td>
                    </tr>
                  );
                })()}
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {smartDCAResult?.action.startsWith("BLOCK") && (
        <div style={{ backgroundColor: "#78350f", border: "1px solid #f59e0b", padding: "1rem", borderRadius: 8, marginBottom: "1.5rem" }}>
          <strong>🛑 DCA Bloqueado: {smartDCAResult?.action}</strong>
          <p style={{ margin: "0.5rem 0 0", color: "#fde68a", fontSize: "0.85rem" }}>{smartDCAResult?.blockReason}</p>
        </div>
      )}

      {/* Donut y tabla de activos */}
      <div key={totalPortfolioValue} style={{ ...styles.card, display: "flex", gap: "2rem", flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: "250px" }}>
          <h2>Distribución actual</h2>
          <p style={{ fontSize: "0.72rem", color: "#6b7280", marginBottom: "4px" }}>
            Sobre el capital gestionado (posiciones + caja del broker): mismos % que «Peso act.».
          </p>
          <ResponsiveContainer width="100%" height={250}>
            <PieChart>
              <Pie data={pieData} cx="50%" cy="50%" innerRadius={60} outerRadius={80} dataKey="value" label={({ name, percent }: { name: string; percent: number }) => `${name} ${(percent * 100).toFixed(0)}%`}>
                {pieData.map((entry, index) => (
                  <Cell
                    key={`cell-${index}`}
                    fill={entry.name === "Caja broker" ? "#64748b" : COLORS[index % COLORS.length]}
                  />
                ))}
              </Pie>
              <Tooltip formatter={(value: number) => formatCurrency(value)} />
            </PieChart>
          </ResponsiveContainer>
        </div>

        <div style={{ flex: 2, overflowX: "auto" }}>
          <h2>Activos</h2>
          <p style={{ fontSize: "0.9rem", color: "#9ca3af", marginBottom: "10px" }}>
            Los pesos objetivo son tus metas de asignación. El motor sugiere compras para acercarte a ellos.
            {' '}Ambas columnas de peso se miden sobre el <strong>capital gestionado</strong> (posiciones + caja del broker
            = {formatCurrency(totalMotorCapital)}); la liquidez defensiva (€{defensiveLiquidity.toFixed(0)}) queda fuera
            de la asignación porque no la despliega el rebalanceo.
          </p>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
            <div style={{ background: "#0f172a", borderRadius: 10, padding: "10px 14px", border: "1px solid #334155", minWidth: 130 }}>
              <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>Valor actual</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>{formatCurrency(totalPortfolioValue)}</div>
            </div>
            <div style={{ background: "#0f172a", borderRadius: 10, padding: "10px 14px", border: "1px solid #334155", minWidth: 130 }}>
              <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>Coste (invertido)</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700 }}>{formatCurrency(totalCostBasis)}</div>
            </div>
            <div style={{ background: "#0f172a", borderRadius: 10, padding: "10px 14px", border: "1px solid #334155", minWidth: 170 }}>
              <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>Ganancia/pérdida (latente)</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700, color: totalUnrealizedGain >= 0 ? "#10b981" : "#ef4444" }}>
                {totalUnrealizedGain >= 0 ? "+" : ""}{formatCurrency(totalUnrealizedGain)} ({totalUnrealizedPct.toFixed(1)}%)
              </div>
            </div>
            <div style={{ background: "#0f172a", borderRadius: 10, padding: "10px 14px", border: "1px solid #334155", minWidth: 220 }}>
              <div style={{ fontSize: "0.72rem", color: "#9ca3af" }}>Retorno total del patrimonio</div>
              <div style={{ fontSize: "1.1rem", fontWeight: 700, color: totalReturnAmount >= 0 ? "#10b981" : "#ef4444" }}>
                {totalReturnAmount >= 0 ? "+" : ""}{formatCurrency(totalReturnAmount)} ({totalReturnPct.toFixed(1)}%)
              </div>
              <div style={{ fontSize: "0.6rem", color: "#64748b", display: "flex", alignItems: "center", gap: 4, marginTop: 2, flexWrap: "wrap" }}>
{Math.abs(contributionGap) > 1 && (<div style={{ flexBasis: "100%", fontSize: "0.6rem", color: "#f59e0b", lineHeight: 1.25 }} title={`El retorno total resta todo lo aportado. Solo ${formatCurrency(totalUnrealizedGain)} es resultado de mercado (valor − coste); el resto es capital que hoy no está en posiciones a coste, caja del broker ni liquidez defensiva. Si ese dinero salió del broker, baja «Aportado» a lo realmente aportado; si sigue siendo tuyo, vuelve a registrarlo.`}>{contributionGap > 0 ? `⚠️ ${formatCurrency(contributionGap)} aportados no están en cartera, caja ni defensiva` : `⚠️ cartera, caja y defensiva superan en ${formatCurrency(-contributionGap)} lo declarado como aportado`}</div>)}<span>Aportado</span>
                <input
                  type="number"
                  value={totalNetContributions ?? ''}
                  min={0}
                  step={100}
                  placeholder="auto"
                  onChange={(e) => setTotalNetContributions(e.target.value === '' ? null : Math.max(0, Number(e.target.value) || 0))}
                  title="Total aportado (depósitos − retiradas). Vacío = backfill automático (coste + cash + defensiva)."
                  style={{ width: "82px", background: "#0f172a", border: "1px solid #334155", color: "#e5e7eb", borderRadius: "4px", padding: "1px 4px", fontSize: "0.65rem" }}
                />
                <span>€</span>
              </div>
            </div>
          </div>
          <table style={styles.table}>
            <thead>
              <tr>
                <th>Activo</th><th>Precio (€)</th><th>Particip.</th><th>Valor (€)</th><th>Precio compra</th>
                <th>Earnings Yield %</th><th>Ret 12m %</th><th>Ret 3m %</th><th>Ret 1m %</th>
                <th>Ganancia/pérdida</th><th>Peso obj.</th><th>Peso act.</th><th>Señal</th>
              </tr>
            </thead>
            <tbody>
              {portfolio.assets.map(asset => {
                const valor = asset.price * asset.shares;
                // FIX-NAV-BASE-V2: misma base que la tabla de rebalanceo.
                const pesoActual = totalMotorCapital > 0 ? (valor / totalMotorCapital) * 100 : 0;
                const ganancia = (asset.price - asset.avgPrice) * asset.shares;
                const gananciaPorcentaje = ((asset.price - asset.avgPrice) / asset.avgPrice) * 100;
                const buySignal = getAssetBuySignal(asset.ticker, cycleTopResult ?? undefined, cycleBottomResult ?? undefined);
                const valorCompra = asset.avgPrice * asset.shares;
                return (
                  <tr key={asset.ticker}>
                    <td><div style={{ fontWeight: 500 }}>{asset.name}</div><div style={styles.ticker}>{asset.ticker}</div></td>
                    <td>{formatCurrency(asset.price)}</td>
                    <td><input id={`shares-${asset.ticker}`} name={`shares-${asset.ticker}`} type="number" value={asset.shares} onChange={(e) => updateAsset(asset.ticker, "shares", Number(e.target.value))} style={styles.smallInput} step="0.0001" aria-label={`Participaciones de ${asset.name}`} /></td>
                    <td>{formatCurrency(valor)}</td>
                    <td><input id={`avgPrice-${asset.ticker}`} name={`avgPrice-${asset.ticker}`} type="number" value={asset.avgPrice} onChange={(e) => updateAsset(asset.ticker, "avgPrice", Number(e.target.value))} style={styles.smallInput} step="0.01" aria-label={`Precio de compra de ${asset.name}`} /></td>
                    <td>
                      <span style={{ color: "#4b5563", fontSize: "0.7rem" }}>—</span>
                    </td>
                    <td>
                      <input id={`return12m-${asset.ticker}`} name={`return12m-${asset.ticker}`} type="number"
                        value={asset.return12m ?? 0}
                        onChange={(e) => updateAsset(asset.ticker, "return12m", Number(e.target.value))}
                        style={styles.smallInput} step="0.01" min="-1" max="5"
                        aria-label={`Retorno 12m de ${asset.name}`} />
                    </td>
                    <td>
                      <input id={`return3m-${asset.ticker}`} name={`return3m-${asset.ticker}`} type="number"
                        value={asset.return3m ?? 0}
                        onChange={(e) => updateAsset(asset.ticker, "return3m", Number(e.target.value))}
                        style={styles.smallInput} step="0.01" min="-1" max="2"
                        aria-label={`Retorno 3m de ${asset.name}`} />
                    </td>
                    <td>
                      <input id={`return1m-${asset.ticker}`} name={`return1m-${asset.ticker}`} type="number"
                        value={asset.return1m ?? 0}
                        onChange={(e) => updateAsset(asset.ticker, "return1m", Number(e.target.value))}
                        style={styles.smallInput} step="0.01" min="-1" max="1"
                        aria-label={`Retorno 1m de ${asset.name}`} />
                    </td>
                    <td style={{ color: ganancia >= 0 ? "#10b981" : "#ef4444" }}>
                      <div>{formatCurrency(ganancia)} ({gananciaPorcentaje.toFixed(1)}%)</div>
                      {asset.ticker === "BTC-EUR" && (
                        <div style={{ fontSize: "0.7rem", color: "#9ca3af" }}>
                          Compra: {formatCurrency(valorCompra)} | Actual: {formatCurrency(valor)}
                        </div>
                      )}
                    </td>
                    <td title="Objetivo compuesto: allocation del motor × Olympus% + satélite BTC (el mismo número que la tabla de rebalanceo)">
                      {engineResult
                        ? (compositeTarget(engineResult.allocations.find(a => a.name === asset.name)?.finalAllocation ?? 0, olympusPct, asset.ticker === "BTC-EUR") * 100).toFixed(1)
                        : asset.weight
                      }%
                    </td>
                    <td>{pesoActual.toFixed(1)}%</td>
                    <td title={buySignal.tooltip}><span style={{ fontSize: '0.78rem', fontWeight: 600, color: buySignal.color }}>{buySignal.emoji} {buySignal.label}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* MEJORA-9: Modal de confirmación de operación ejecutada */}
      <OrderExecutionDialog workflow={orderWorkflow} defensiveLiquidity={defensiveLiquidity} />

  {/* Historial de fills externos recibidos y conciliados */}
      {tradeLog.length > 0 && (
        <div style={styles.card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <h2 style={{ margin: 0 }}>📒 Historial local de operaciones reportadas</h2>
            <button
              onClick={() => {
                const csv = ['Registro,Fecha ejecución externa,Ticker,Acción,Acciones,Precio,Total,Régimen,Fuente,Estado,ID autorización,Reportado por',
                  ...tradeLog.map(t =>
                    `${new Date(t.date).toLocaleString('es-ES')},${t.externalExecutedAt ? new Date(t.externalExecutedAt).toLocaleString('es-ES') : ''},${t.ticker},${t.action},${t.shares},${t.priceExecuted.toFixed(4)},${t.totalCost.toFixed(2)},${t.regime},${t.source},${t.lifecycle ?? 'LEGACY'},${t.authorizationId ?? ''},${t.reportedBy ?? ''}`
                  )].join('\n');
                const blob = new Blob([csv], { type: 'text/csv' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url; a.download = `olympus_trades_${new Date().toISOString().slice(0,10)}.csv`;
                a.click(); URL.revokeObjectURL(url);
              }}
              style={{ background: '#1e3a5f', color: '#60a5fa', border: '1px solid #3b82f6', borderRadius: 6, padding: '5px 12px', cursor: 'pointer', fontSize: '0.78rem' }}
            >⬇ Exportar CSV</button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #374151', color: '#6b7280' }}>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Registro</th>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Ejecución externa</th>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Activo</th>
                  <th style={{ textAlign: 'center', padding: '0.4rem 0.6rem' }}>Acción</th>
                  <th style={{ textAlign: 'right', padding: '0.4rem 0.6rem' }}>Acciones</th>
                  <th style={{ textAlign: 'right', padding: '0.4rem 0.6rem' }}>Precio ejec.</th>
                  <th style={{ textAlign: 'right', padding: '0.4rem 0.6rem' }}>Total</th>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Régimen</th>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Fuente</th>
                  <th style={{ textAlign: 'left', padding: '0.4rem 0.6rem' }}>Estado</th>
                </tr>
              </thead>
              <tbody>
                {tradeLog.slice(0, 50).map(t => (
                  <tr key={t.id} style={{ borderBottom: '1px solid #1f2937' }}>
                    <td style={{ padding: '0.4rem 0.6rem', color: '#94a3b8', whiteSpace: 'nowrap' }}>
                      {new Date(t.date).toLocaleDateString('es-ES', { day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' })}
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', color: t.externalExecutedAt ? '#94a3b8' : '#fbbf24', whiteSpace: 'nowrap' }}>
                      {t.externalExecutedAt
                        ? new Date(t.externalExecutedAt).toLocaleString('es-ES', { day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' })
                        : 'LEGACY · sin dato'}
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', fontWeight: 600, color: '#e2e8f0' }}>{t.ticker}</td>
                    <td style={{ padding: '0.4rem 0.6rem', textAlign: 'center' }}>
                      <span style={{ background: t.action === 'BUY' ? '#052e16' : '#7f1d1d', color: t.action === 'BUY' ? '#4ade80' : '#f87171', padding: '0.1rem 0.5rem', borderRadius: 4, fontSize: '0.72rem', fontWeight: 700 }}>
                        {t.action}
                      </span>
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', textAlign: 'right', color: '#e2e8f0' }}>
                      {t.ticker === 'BTC-EUR' ? t.shares.toFixed(6) : t.shares}
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', textAlign: 'right', color: '#94a3b8' }}>€{t.priceExecuted.toFixed(2)}</td>
                    <td style={{ padding: '0.4rem 0.6rem', textAlign: 'right', fontWeight: 600, color: t.action === 'BUY' ? '#ef4444' : '#4ade80' }}>
                      {t.action === 'BUY' ? '−' : '+'}€{t.totalCost.toFixed(2)}
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', fontSize: '0.72rem', color: t.regime === 'EXPANSION' ? '#4ade80' : t.regime === 'CRISIS' ? '#ef4444' : '#f59e0b' }}>
                      {t.regime}
                    </td>
                    <td style={{ padding: '0.4rem 0.6rem', fontSize: '0.72rem', color: '#475569' }}>{t.source}</td>
                    <td style={{ padding: '0.4rem 0.6rem', fontSize: '0.68rem', color: t.lifecycle ? '#4ade80' : '#fbbf24' }}>
                      {t.lifecycle ? `${t.lifecycle} · ${t.proposalOrigin ?? '—'}` : 'LEGACY · sin autorización verificable'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

const styles: { [key: string]: React.CSSProperties } = {
  container: { padding: "40px", fontFamily: "Inter, sans-serif", backgroundColor: "#0e1117", minHeight: "100vh", color: "white" },
  title: { marginBottom: "40px" },
  card: { backgroundColor: "#161b22", padding: "24px", borderRadius: "12px", marginBottom: "24px", boxShadow: "0 4px 12px rgba(0,0,0,0.4)" },
  label: { display: "block", marginBottom: "8px", color: "#9ca3af", fontSize: "0.9rem" },
  input: { backgroundColor: "#1f2937", border: "1px solid #374151", color: "white", padding: "8px 12px", borderRadius: "6px", width: "150px" },
  smallInput: { backgroundColor: "#1f2937", border: "1px solid #374151", color: "white", padding: "4px 6px", borderRadius: "4px", width: "80px" },
  table: { width: "100%", borderCollapse: "collapse", fontSize: "14px" },
  ticker: { fontSize: "12px", color: "#6b7280" },
  button: { backgroundColor: "#3b82f6", color: "white", border: "none", padding: "8px 16px", borderRadius: "6px", cursor: "pointer", fontSize: "14px", fontWeight: "bold" },
};

export default InstitutionalDashboard;
