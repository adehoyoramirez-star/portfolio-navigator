// ===============================================
// ARCHIVO: src/core/execution/globalRiskPolicy.ts
// POLÍTICA GLOBAL DE RIESGO POR DEFECTO (Olympus)
// ===============================================
//
// Crea y guarda en localStorage la política versionada que exige
// `authorizeOrderIntent`. Sin esta política el guard rechaza toda orden con
// MISSING_POLICY_LIMIT (fail-closed).
//
// Límites por defecto (alineados con los caps del motor):
//   - maxAssetWeight: 0.40 BTC, 0.45 resto de activos (optimizador: 0.40)
//   - maxAggregateBtcWeight: 0.40
//   - maxBuyPerOrderEur: 2.500 € · maxBuyPerSessionEur: 5.000 €
//   - maxSellPerOrderEur: 5.000 € · maxSellPerSessionEur: 10.000 €
//   - maxQuoteAgeMs: 7 días (fondos con NAV retrasado y fines de semana)
//   - sesión: día UTC corriente (se renueva al montar el dashboard)
//
// Para usar límites propios, edita la clave `olympus_global_risk_policy_v1`
// en localStorage con una versión distinta: no se sobrescribe.

import { ASSETS } from "@/lib/constants";
import { parseGlobalRiskPolicy, type GlobalRiskPolicy } from "@/core/execution/globalOrderGuard";

export const GLOBAL_RISK_POLICY_KEY = "olympus_global_risk_policy_v1";
export const DEFAULT_POLICY_VERSION = "olympus-default-v1";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_QUOTE_AGE_MS = 7 * DAY_MS;
const MAX_ASSET_WEIGHT_BTC = 0.40;
const MAX_ASSET_WEIGHT_OTHER = 0.45;
const MAX_AGGREGATE_BTC_WEIGHT = 0.40;
const MAX_BUY_PER_ORDER_EUR = 2_500;
const MAX_SELL_PER_ORDER_EUR = 5_000;
const MAX_BUY_PER_SESSION_EUR = 5_000;
const MAX_SELL_PER_SESSION_EUR = 10_000;

export function buildDefaultGlobalRiskPolicy(now: Date = new Date()): GlobalRiskPolicy {
  const sessionStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const sessionEnd = new Date(sessionStart.getTime() + DAY_MS - 1);
  const maxAssetWeight: Record<string, number> = {};
  for (const ticker of ASSETS) {
    maxAssetWeight[ticker] = ticker === "BTC-EUR" ? MAX_ASSET_WEIGHT_BTC : MAX_ASSET_WEIGHT_OTHER;
  }
  return {
    version: DEFAULT_POLICY_VERSION,
    effectiveAt: sessionStart.toISOString(),
    maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
    sessionStartAt: sessionStart.toISOString(),
    sessionEndAt: sessionEnd.toISOString(),
    maxAggregateBtcWeight: MAX_AGGREGATE_BTC_WEIGHT,
    maxAssetWeight,
    maxBuyPerOrderEur: MAX_BUY_PER_ORDER_EUR,
    maxSellPerOrderEur: MAX_SELL_PER_ORDER_EUR,
    maxBuyPerSessionEur: MAX_BUY_PER_SESSION_EUR,
    maxSellPerSessionEur: MAX_SELL_PER_SESSION_EUR,
  };
}

/**
 * Garantiza una política activa en localStorage:
 *   - ausente o corrupta → escribe la política por defecto;
 *   - por defecto con sesión vencida → renueva la sesión al día UTC actual;
 *   - personalizada (versión distinta) → no se toca; si venció, el guard decide.
 */
export function ensureGlobalRiskPolicy(now: Date = new Date()): GlobalRiskPolicy {
  const fallback = buildDefaultGlobalRiskPolicy(now);
  let existing: GlobalRiskPolicy | null = null;
  try {
    existing = parseGlobalRiskPolicy(localStorage.getItem(GLOBAL_RISK_POLICY_KEY));
  } catch {
    return fallback;
  }
  const nowMs = now.getTime();
  const sessionIsCurrent = Boolean(existing?.sessionStartAt && existing?.sessionEndAt
    && Number.isFinite(Date.parse(existing.sessionStartAt))
    && Number.isFinite(Date.parse(existing.sessionEndAt))
    && Date.parse(existing.sessionStartAt) <= nowMs
    && nowMs <= Date.parse(existing.sessionEndAt));
  if (existing && sessionIsCurrent) return existing;
  if (existing && existing.version !== DEFAULT_POLICY_VERSION) return existing;
  try {
    localStorage.setItem(GLOBAL_RISK_POLICY_KEY, JSON.stringify(fallback));
  } catch {
    /* best-effort: el guard seguirá fail-closed si no se puede guardar */
  }
  return fallback;
}
