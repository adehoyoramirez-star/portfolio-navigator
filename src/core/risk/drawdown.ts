// ============================================================
// src/core/risk/drawdown.ts
// LIVE/BACKTEST CONTRACT v1.0.1 — denominador de drawdown unificado.
//
// PROBLEMA (Phase 11 §11, brecha HIGH #1):
//   LIVE (InstitutionalDashboard) y BACKTEST (backtestEngine) calculaban el
//   drawdown con fórmulas duplicadas en archivos distintos. Dos
//   implementaciones = riesgo de divergencia silenciosa ante cualquier cambio
//   unilateral (el bug de clase que la auditoría persigue).
//
// CONTRATO ÚNICO (identidad canónica, idéntica en ambos lados desde Jul-2026):
//   DD = currentTotal <= 0 ? 0 : min(0, (currentTotal - peak) / peak)
//   peak = HWM externo si existe (>0), si no currentTotal (DD = 0 en arranque).
//
//   - Denominador: patrimonio TOTAL real (el caller decide qué incluye: en
//     live = posiciones + cash + defensiveLiquidity; en backtest = sleeve o
//     composite según el override de acoplamiento del satélite).
//   - Denominador SIN look-ahead: el peak solo puede crecer con valores ya
//     observados (HWM persistido en live; peakValue causal en backtest).
//   - HWM resettable: el caller puede inyectar reset/inflación de composición
//     vía getPeak() (ver handleResetHWM en InstitutionalDashboard).
//
// REGLA: cualquier cambio futuro de esta definición es un cambio de CONTRATO
// (change-control v1.x, spec §18) y debe tocar EXACTAMENTE este archivo.
// ============================================================

// FIX-DD-SINGLE-SOURCE (22-Nov-2026): clave de persistencia del HWM, exportada
// para que dashboard y monitor en vivo lean EXACTAMENTE el mismo pico. Antes el
// monitor guardaba su propio pico en memoria (arrancaba en 6.622 €) y el panel
// mostraba −20,4% mientras Portfolio Analytics mostraba −17,9%.
export const HWM_STORAGE_KEY = "olympus_hwm_v2";

export interface DrawdownArgs {
  currentTotal: number;
  /** High-Water Mark externo. >0 → peak = hwm; <=0/undefined → peak = currentTotal (DD 0). */
  hwm?: number;
}

/**
 * Definición canónica y única de drawdown del sistema.
 * Devuelve SIEMPRE un valor <= 0 (0 = sin drawdown / nuevo máximo).
 */
export function computeUnifiedDrawdown({ currentTotal, hwm }: DrawdownArgs): number {
  if (!Number.isFinite(currentTotal) || currentTotal <= 0) return 0;
  const peak = hwm !== undefined && Number.isFinite(hwm) && hwm > 0 ? hwm : currentTotal;
  if (currentTotal > peak) return 0; // nuevo máximo → DD 0%
  return Math.min(0, (currentTotal - peak) / peak);
}

/**
 * Helper de HWM para callers con persistencia (live). Encapsula la regla:
 * el HWM solo sube cuando el valor actual supera el máximo histórico real.
 * Devuelve el HWM actualizado y si debe persistirse.
 */
export function updateHighWaterMark(
  currentTotal: number,
  previousHwm: number,
): { hwm: number; changed: boolean } {
  if (Number.isFinite(currentTotal) && currentTotal > previousHwm) {
    return { hwm: currentTotal, changed: true };
  }
  return { hwm: previousHwm, changed: false };
}

export interface CashFlowArgs {
  /** HWM vigente ANTES del flujo externo. */
  hwm: number;
  /** Flujo externo: +depósito, −retirada. No incluye traspasos internos (Def↔Cash). */
  cashFlow: number;
  /** Patrimonio total DESPUÉS del flujo. */
  currentTotal: number;
}

/**
 * FIX-HWM-FLOWS (Nov-2026): un flujo externo de capital NO es rendimiento.
 *
 * PROBLEMA: el HWM se comparaba contra el NAV en euros. Al retirar dinero el
 * NAV bajaba y el HWM quedaba alto para siempre → drawdown fantasma permanente
 * (caso real: −17,5% con un retorno real de −6,1%) y Kill Switch espurio.
 *
 * CONTRATO: el HWM se reescala en la MISMA proporción que el NAV, de modo que
 * el drawdown porcentual es idéntico antes y después del flujo:
 *
 *   factor     = currentTotal / (currentTotal − cashFlow)
 *   nuevo HWM  = max(currentTotal, hwm × factor)
 *
 * Propiedades:
 *   - Retirada: el HWM baja en la misma proporción → no crea DD fantasma.
 *   - Depósito: el HWM sube en la misma proporción → el DD% no se diluye
 *     artificialmente (aportar no es recuperarse de una pérdida).
 *   - Sin flujo (0) o sin HWM previo (≤0) → no-op / baseline = currentTotal.
 *   - Nunca devuelve un peak por debajo del NAV actual (DD no positivo).
 */
// ════════════════════════════════════════════════════════════════════════════
// RECONCILIACIÓN DEL HWM (v1.2.0 additivo, Nov-2026)
//
// PROBLEMA: `updateHighWaterMark` solo sube el pico. Un HWM envenenado —por
// precios fallback, por una composición antigua o por un NAV que incluía
// aportaciones sin reescalar— es INMORTAL: el drawdown queda inflado para
// siempre y el Kill Switch actúa sobre una pérdida inexistente. El único
// remedio era pulsar «Reset HWM» a mano.
//
// CONTRATO: el pico persistido no puede superar el mayor NAV OBSERVADO en el
// histórico diario por más de una tolerancia, y además debe ser corroborado por
// el capital aportado (un pico que implica más de un 5% de rentabilidad sobre
// lo aportado es sospechoso). Sin evidencia histórica NO se toca nada: mejor un
// DD conservador que borrar un pico legítimo.
// ════════════════════════════════════════════════════════════════════════════

/** Margen sobre el pico observado y sobre el capital aportado. */
export const HWM_RECONCILE_TOLERANCE = 0.05;

export interface ReconcileHwmArgs {
  /** HWM persistido actual (0 si no existe). */
  storedHwm: number;
  /** NAV actual: posiciones + caja + liquidez defensiva. */
  currentTotal: number;
  /** Capital neto aportado (depósitos − retiradas), si se conoce. */
  netContributions?: number | null;
  /** NAVs históricos observados (snapshots diarios). */
  observedTotals?: readonly number[];
  tolerance?: number;
}

export type HwmReconcileAction = "unchanged" | "initialized" | "raised" | "phantom_corrected";

export interface ReconcileHwmResult {
  /** HWM que debe quedar persistido. */
  hwm: number;
  action: HwmReconcileAction;
  reason: string;
  /** Mayor NAV visto en el histórico (0 = sin evidencia). */
  observedPeak: number;
}

export function reconcileHighWaterMark({
  storedHwm,
  currentTotal,
  netContributions,
  observedTotals = [],
  tolerance = HWM_RECONCILE_TOLERANCE,
}: ReconcileHwmArgs): ReconcileHwmResult {
  const current = Number.isFinite(currentTotal) && currentTotal > 0 ? currentTotal : 0;
  const stored = Number.isFinite(storedHwm) && storedHwm > 0 ? storedHwm : 0;
  const observed = observedTotals.filter((v) => Number.isFinite(v) && v > 0);
  const historyPeak = observed.length > 0 ? Math.max(...observed, 0) : 0;
  const observedPeak = Math.max(historyPeak, current);

  if (current <= 0) {
    return { hwm: stored, action: "unchanged", reason: "NAV no disponible: el pico no se toca", observedPeak };
  }
  if (stored <= 0) {
    return { hwm: current, action: "initialized", reason: "sin HWM previo: pico = NAV actual", observedPeak };
  }

  // 1) HWM imposible: por encima del mayor NAV observado. Sólo se actúa con
  //    evidencia histórica y, si se conoce, corroboración por aportaciones.
  const margin = 1 + tolerance;
  const aboveHistory = historyPeak > 0 && stored > observedPeak * margin;
  const contributions =
    typeof netContributions === "number" && Number.isFinite(netContributions) && netContributions > 0
      ? netContributions
      : 0;
  const corroborated = contributions > 0
    ? stored > contributions * margin
    : stored > observedPeak * 1.2; // sin aportaciones: evidencia mucho más exigente

  if (aboveHistory && corroborated) {
    return {
      hwm: observedPeak,
      action: "phantom_corrected",
      reason:
        `HWM ${stored.toFixed(2)}€ supera el mayor NAV observado ${observedPeak.toFixed(2)}€` +
        (contributions > 0 ? ` y el capital aportado ${contributions.toFixed(2)}€` : ""),
      observedPeak,
    };
  }

  // 2) Nuevo máximo: el NAV supera el pico guardado.
  if (stored < current) {
    return { hwm: current, action: "raised", reason: "el NAV supera el pico guardado", observedPeak };
  }

  return { hwm: stored, action: "unchanged", reason: "HWM coherente con el histórico", observedPeak };
}

// ════════════════════════════════════════════════════════════════════════════
// DRAWDOWN REAL — INDEPENDIENTE DEL HWM (v1.1.0 additivo, Nov-2026)
//
// PROBLEMA: el DD vs pico depende de DOS cosas que no son rendimiento: el HWM
// persistido (que puede venir inflado de un NAV con aportaciones) y el historial
// de flujos. Con un HWM fantasma, la «pérdida» mostrada puede ser mayor que la
// pérdida real del inversor.
//
// DEFINICIÓN (money-weighted, sin HWM):
//   pérdida real = (patrimonio actual − capital neto aportado) / capital aportado
//
//   - Negativo = el inversor tiene menos dinero del que puso (pérdida REAL).
//   - Positivo = ganancia acumulada.
//   - NO USA peak ni HWM: el denominador es lo que salió del bolsillo.
//   - Un depósito NO la mejora ni la empeora (sube numerador y denominador).
//   - Una retirada tampoco la distorsiona (baja ambos en la misma cuantía).
//
// RELACIÓN CON computeUnifiedDrawdown: son métricas distintas y complementarias.
// El DD vs pico responde «cuánto he caído desde el máximo»; ésta responde «cuánto
// dinero he perdido de verdad». NO sustituye al HWM como stop-loss de cartera.
// ════════════════════════════════════════════════════════════════════════════

export interface RealDrawdownArgs {
  /** Patrimonio total actual (posiciones + caja + liquidez defensiva). */
  currentTotal: number;
  /** Capital neto aportado por el inversor. <=0 / null → no computable. */
  netContributions: number | null | undefined;
}

export interface RealDrawdownResult {
  /** Retorno sobre capital aportado. Negativo = pérdida real. 0 si no disponible. */
  pct: number;
  /** € de ganancia (positivo) o pérdida (negativo) vs capital aportado. */
  amount: number;
  /** false = no hay base de aportaciones válida; no se inventa un número. */
  available: boolean;
}

export function computeRealDrawdown({ currentTotal, netContributions }: RealDrawdownArgs): RealDrawdownResult {
  const total = Number.isFinite(currentTotal) ? currentTotal : 0;
  const contrib = netContributions ?? 0;
  if (!Number.isFinite(contrib) || contrib <= 0) {
    return { pct: 0, amount: 0, available: false };
  }
  const amount = total - contrib;
  return { pct: amount / contrib, amount, available: true };
}

export function adjustHighWaterMarkForCashFlow({
  hwm,
  cashFlow,
  currentTotal,
}: CashFlowArgs): number {
  if (!Number.isFinite(currentTotal) || currentTotal <= 0) return Number.isFinite(hwm) ? hwm : 0;
  if (!Number.isFinite(cashFlow) || cashFlow === 0) return hwm > 0 ? hwm : currentTotal;
  if (!Number.isFinite(hwm) || hwm <= 0) return currentTotal;
  const before = currentTotal - cashFlow;
  if (!(before > 0)) return currentTotal;
  const scaled = hwm * (currentTotal / before);
  return Math.max(currentTotal, scaled);
}
