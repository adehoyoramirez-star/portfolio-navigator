// ============================================================
// src/core/risk/hwmReconcile.ts
// FIX-HWM-RECONCILE (22-Nov-2026)
//
// El HWM persistido sólo se actualizaba hacia arriba. Si quedó envenenado (por
// precios fallback de un primer render, por una composición anterior o por un
// NAV que incluía aportaciones sin reescalar), el drawdown mostraba una pérdida
// inexistente y el Kill Switch pedía vender — el único remedio era que el
// operador pulsara «Reset HWM».
//
// Aquí se contrasta el pico guardado con la ÚNICA evidencia durable que existe:
// el NAV de los snapshots diarios (un punto por día, sin sobreescritura) y el
// capital neto aportado. La lógica pura vive en drawdown.ts
// (`reconcileHighWaterMark`); este módulo sólo lee, aplica y reporta.
// ============================================================

import {
  HWM_STORAGE_KEY,
  reconcileHighWaterMark,
  type ReconcileHwmResult,
} from "@/core/risk/drawdown";
import { DAILY_SNAPSHOTS_KEY } from "@/core/persistence/portfolioStorage";

function readNumber(key: string): number {
  try {
    const raw = localStorage.getItem(key);
    const v = raw === null ? NaN : Number(raw);
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

/** NAVs de los snapshots diarios, la serie histórica oficial del dashboard. */
export function loadObservedTotals(): number[] {
  try {
    const raw = localStorage.getItem(DAILY_SNAPSHOTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((s) => {
        const value = (s as { portfolioValue?: unknown } | null)?.portfolioValue;
        return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : NaN;
      })
      .filter((v): v is number => Number.isFinite(v));
  } catch {
    return [];
  }
}

export interface ReconcilePersistedHwmResult extends ReconcileHwmResult {
  /** true si se reescribió `olympus_hwm_v2`. */
  changed: boolean;
  /** HWM que había antes de reconciliar. */
  previousHwm: number;
}

/**
 * Lee el HWM persistido, lo contrasta con el histórico y, si es imposible, lo
 * corrige y persiste. Idempotente: si ya es coherente no escribe nada.
 */
export function reconcilePersistedHwm(input: {
  currentTotal: number;
  netContributions?: number | null;
}): ReconcilePersistedHwmResult {
  const previousHwm = readNumber(HWM_STORAGE_KEY);
  const result = reconcileHighWaterMark({
    storedHwm: previousHwm,
    currentTotal: input.currentTotal,
    netContributions: input.netContributions,
    observedTotals: loadObservedTotals(),
  });

  const changed = result.hwm > 0 && Math.abs(result.hwm - previousHwm) > 1e-6;
  if (changed) {
    try {
      localStorage.setItem(HWM_STORAGE_KEY, String(result.hwm));
      console.warn(
        `[HWM] ${result.action} — ${result.reason}. ` +
          `HWM ${previousHwm.toFixed(2)}€ → ${result.hwm.toFixed(2)}€ ` +
          `(drawdown recalculado: ${(Math.abs((input.currentTotal - result.hwm) / result.hwm) * 100).toFixed(1)}%).`,
      );
    } catch {
      /* sin localStorage: se usará el valor en memoria */
    }
  }

  return { ...result, changed, previousHwm };
}
