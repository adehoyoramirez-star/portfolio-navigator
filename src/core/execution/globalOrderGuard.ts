/**
 * Contrato tipado para autorización global de órdenes Olympus (Fase H2.1).
 *
 * Este archivo define el límite entre propuestas y operaciones autorizadas.
 * No autoriza ni ejecuta órdenes por sí mismo. Los límites cuantitativos no
 * presentes en una política versionada se representan como ausentes y deben
 * producir una decisión no ejecutable en las fases de implementación.
 */

export type OrderAction = "BUY" | "SELL";

export type OrderOrigin =
  | "REBALANCE"
  | "SMART_DCA"
  | "ATTACK_ENGINE"
  | "BTC_ATTACK"
  | "BTC_OVERRIDE"
  | "ALL_CASH"
  | "MANUAL";

export function rebalanceOrderOrigin(action: OrderAction, allCash: boolean): OrderOrigin {
  return action === "SELL" && allCash ? "ALL_CASH" : "REBALANCE";
}

export function smartDcaOrderOrigin(action: string, attackMode: boolean, ticker: string): OrderOrigin {
  if (action === "BTC_CYCLE_OVERRIDE") return "BTC_OVERRIDE";
  if (attackMode) return /^BTC(?:$|[-./])/i.test(ticker) ? "BTC_ATTACK" : "ATTACK_ENGINE";
  return "SMART_DCA";
}

/** Estado del flujo: una propuesta no equivale a autorización ni a fill. */
export type OrderLifecycleState =
  | "PROPOSED"
  | "AUTHORIZED_EXTERNAL"
  | "EXTERNAL_EXECUTION_REPORTED"
  | "FILL_RECORDED_RECONCILED"
  | "REJECTED";

export type DataProvenance = "USER_MANUAL" | "YAHOO" | "BROKER_IMPORT" | "SIMULATED";

export interface GuardedQuote {
  readonly ticker: string;
  readonly price: number;
  /** Momento al que corresponde el precio, no el momento de introducirlo. */
  readonly asOf: string | null;
  /** Momento en que el usuario/sistema introdujo el dato. */
  readonly enteredAt: string | null;
  readonly provenance: DataProvenance;
  /** Confirmación explícita de que el precio sigue vigente. */
  readonly freshnessConfirmed: boolean;
  readonly simulated: boolean;
}

export interface GuardedHolding {
  readonly ticker: string;
  readonly shares: number;
  readonly provenance: Exclude<DataProvenance, "SIMULATED">;
  readonly enteredAt: string | null;
  readonly version: string;
}

export interface GuardedCash {
  readonly available: number;
  readonly defensiveLiquidity: number;
  readonly currency: "EUR";
  readonly provenance: Exclude<DataProvenance, "SIMULATED">;
  readonly enteredAt: string | null;
  readonly version: string;
}

export interface GlobalRiskPolicy {
  readonly version: string;
  readonly effectiveAt: string;
  readonly maxQuoteAgeMs: number | null;
  readonly sessionStartAt: string | null;
  readonly sessionEndAt: string | null;
  /** null = política ausente; las operaciones que dependen de ella se bloquean. */
  readonly maxAggregateBtcWeight: number | null;
  readonly maxAssetWeight: Readonly<Record<string, number>>;
  readonly maxBuyPerOrderEur: number | null;
  readonly maxSellPerOrderEur: number | null;
  readonly maxBuyPerSessionEur: number | null;
  readonly maxSellPerSessionEur: number | null;
}

export interface GlobalRiskState {
  readonly asOf: string | null;
  readonly killSwitchLevel: number | null;
  readonly killSwitchActive: boolean | null;
  readonly motorVersion: string | null;
  readonly motorState: "READY" | "STALE" | "ERROR" | "UNKNOWN";
  readonly portfolioVersion: string;
  readonly portfolioFreshnessConfirmed: boolean;
  readonly duplicateHoldingTickers: readonly string[];
  readonly quotes: Readonly<Record<string, GuardedQuote | undefined>>;
  readonly holdings: Readonly<Record<string, GuardedHolding | undefined>>;
  readonly cash: GuardedCash | null;
  readonly managedNav: number | null;
  /** Exposición BTC consolidada de todas las fuentes de cartera conocidas. */
  readonly aggregateBtcMarketValue: number | null;
  readonly sessionBuyUsedEur: number | null;
  readonly sessionSellUsedEur: number | null;
}

export interface OrderIntent {
  readonly idempotencyKey: string;
  readonly origin: OrderOrigin;
  readonly action: OrderAction;
  readonly ticker: string;
  readonly shares: number;
  readonly price: number;
  readonly allCashExplicitlyConfirmed: boolean;
  readonly proposedAt: string;
  readonly strategyVersion: string | null;
  readonly expectedPortfolioVersion: string;
}

export type GuardRejectionCode =
  | "MISSING_POLICY_LIMIT"
  | "INVALID_ORDER"
  | "INVALID_OR_SIMULATED_DATA"
  | "STALE_OR_UNCONFIRMED_QUOTE"
  | "QUOTE_TIMESTAMP_MISSING"
  | "QUOTE_TOO_OLD"
  | "QUOTE_PRICE_MISMATCH"
  | "PORTFOLIO_VERSION_CONFLICT"
  | "POLICY_VERSION_CONFLICT"
  | "PORTFOLIO_NOT_CONFIRMED"
  | "UNKNOWN_HOLDINGS"
  | "DUPLICATE_HOLDINGS_SOURCE"
  | "INSUFFICIENT_HOLDINGS"
  | "UNKNOWN_CASH"
  | "INSUFFICIENT_CASH"
  | "KILL_SWITCH_ACTIVE"
  | "BTC_LIMIT_EXCEEDED"
  | "ASSET_LIMIT_EXCEEDED"
  | "SESSION_LIMIT_EXCEEDED"
  | "MOTOR_NOT_READY"
  | "ALL_CASH_CONFIRMATION_REQUIRED"
  | "DUPLICATE_INTENT"
  | "EXECUTION_DISABLED"
  | "FILL_DOES_NOT_RECONCILE";

export type GlobalOrderGuardDecision =
  | {
      readonly authorized: true;
      readonly lifecycle: "AUTHORIZED_EXTERNAL";
      readonly intent: OrderIntent;
      readonly policyVersion: string;
      readonly policyFingerprint: string;
      readonly portfolioVersion: string;
      readonly authorizedAt: string;
    }
  | {
      readonly authorized: false;
      readonly lifecycle: "REJECTED";
      readonly intentId: string;
      readonly reasons: readonly GuardRejectionCode[];
    };

/** Implementación pura futura: validar un intent contra snapshot y política. */
export type GlobalOrderGuard = (
  intent: OrderIntent,
  state: GlobalRiskState,
  policy: GlobalRiskPolicy | null,
) => GlobalOrderGuardDecision;

export interface ExternalFillReport {
  readonly fillId: string;
  readonly authorizationId: string;
  readonly ticker: string;
  readonly action: OrderAction;
  readonly shares: number;
  readonly price: number;
  readonly feesEur: number;
  readonly executedAt: string;
  readonly reportedBy: "USER" | "BROKER_IMPORT";
}

export interface ReconciledFill {
  readonly lifecycle: "FILL_RECORDED_RECONCILED";
  readonly fill: ExternalFillReport;
  readonly previousPortfolioVersion: string;
  readonly resultingPortfolioVersion: string;
  readonly recordedAt: string;
}

export interface OrderDataValidationContext {
  readonly now: string;
  /** Política explícita. null/ausente significa que no puede autorizarse. */
  readonly maxQuoteAgeMs: number | null;
  readonly expectedPolicyFingerprint?: string;
  /**
   * FASE 0: interruptor global de ejecución. Fail-closed: solo `true` permite
   * autorizar. Ausente o `false` produce EXECUTION_DISABLED.
   */
  readonly executionEnabled?: boolean;
}

/**
 * Validaciones de datos y capacidad contable para una intención individual.
 * La función es pura: no reserva caja, no cambia NAV y no registra fills.
 */
export function validateOrderData(
  intent: OrderIntent,
  state: GlobalRiskState,
  context: OrderDataValidationContext,
): readonly GuardRejectionCode[] {
  const errors = new Set<GuardRejectionCode>();
  const positiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0;
  const nonNegativeFinite = (value: number): boolean => Number.isFinite(value) && value >= 0;

  if (!positiveFinite(intent.shares) || !positiveFinite(intent.price)) errors.add("INVALID_ORDER");
  if (intent.expectedPortfolioVersion !== state.portfolioVersion) errors.add("PORTFOLIO_VERSION_CONFLICT");
  if (!state.portfolioFreshnessConfirmed) errors.add("PORTFOLIO_NOT_CONFIRMED");
  if (state.motorState !== "READY") errors.add("MOTOR_NOT_READY");
  if (intent.action === "SELL" && intent.origin === "ALL_CASH" && !intent.allCashExplicitlyConfirmed) {
    errors.add("ALL_CASH_CONFIRMATION_REQUIRED");
  }

  const quote = state.quotes[intent.ticker];
  if (!quote || quote.simulated || quote.provenance === "SIMULATED") {
    errors.add("INVALID_OR_SIMULATED_DATA");
  } else {
    if (!positiveFinite(quote.price)) errors.add("INVALID_OR_SIMULATED_DATA");
    if (!quote.asOf || !quote.enteredAt
      || !Number.isFinite(Date.parse(quote.asOf))
      || !Number.isFinite(Date.parse(quote.enteredAt))) errors.add("QUOTE_TIMESTAMP_MISSING");
    else if (Date.parse(quote.enteredAt) > Date.parse(context.now)) errors.add("QUOTE_TIMESTAMP_MISSING");
    if (!quote.freshnessConfirmed) errors.add("STALE_OR_UNCONFIRMED_QUOTE");
    if (!["USER_MANUAL", "YAHOO", "BROKER_IMPORT"].includes(quote.provenance)) errors.add("INVALID_OR_SIMULATED_DATA");
    if (!Number.isFinite(context.maxQuoteAgeMs) || (context.maxQuoteAgeMs ?? 0) < 0) {
      errors.add("MISSING_POLICY_LIMIT");
    } else if (quote.asOf) {
      const ageMs = Date.parse(context.now) - Date.parse(quote.asOf);
      if (!Number.isFinite(ageMs) || ageMs < 0) errors.add("QUOTE_TIMESTAMP_MISSING");
      else if (ageMs > (context.maxQuoteAgeMs as number)) errors.add("QUOTE_TOO_OLD");
    }
    if (positiveFinite(intent.price) && quote.price !== intent.price) errors.add("QUOTE_PRICE_MISMATCH");
  }

  const holding = state.holdings[intent.ticker];
  if (state.duplicateHoldingTickers.includes(intent.ticker)) errors.add("DUPLICATE_HOLDINGS_SOURCE");
  if (!holding || !nonNegativeFinite(holding.shares) || !holding.enteredAt
    || !Number.isFinite(Date.parse(holding.enteredAt)) || !holding.version
    || !["USER_MANUAL", "YAHOO", "BROKER_IMPORT"].includes(holding.provenance)) {
    errors.add("UNKNOWN_HOLDINGS");
  } else if (intent.action === "SELL" && positiveFinite(intent.shares) && intent.shares > holding.shares) {
    errors.add("INSUFFICIENT_HOLDINGS");
  }

  if (intent.action === "BUY") {
    const cash = state.cash;
    if (!cash || !nonNegativeFinite(cash.available) || !nonNegativeFinite(cash.defensiveLiquidity)
      || !cash.enteredAt || !Number.isFinite(Date.parse(cash.enteredAt)) || !cash.version
      || !["USER_MANUAL", "YAHOO", "BROKER_IMPORT"].includes(cash.provenance)) {
      errors.add("UNKNOWN_CASH");
    } else if (positiveFinite(intent.shares) && positiveFinite(intent.price)
      && intent.shares * intent.price > cash.available) {
      errors.add("INSUFFICIENT_CASH");
    }
  }

  return [...errors];
}

/** Comprueba que el fill externo reportado cabe en la autorización original. */
export function validateAuthorizedFill(
  authorizedIntent: OrderIntent,
  fill: { readonly shares: number; readonly price: number },
  state: GlobalRiskState,
): readonly GuardRejectionCode[] {
  const errors = new Set<GuardRejectionCode>();
  const notional = fill.shares * fill.price;
  if (!Number.isFinite(fill.shares) || fill.shares <= 0 || !Number.isFinite(fill.price)
    || fill.price <= 0 || !Number.isFinite(notional)) errors.add("INVALID_ORDER");
  if (fill.shares > authorizedIntent.shares + 1e-12
    || notional > authorizedIntent.shares * authorizedIntent.price + 1e-8) errors.add("INVALID_ORDER");

  const holding = state.holdings[authorizedIntent.ticker];
  if (!holding || !Number.isFinite(holding.shares) || holding.shares < 0) errors.add("UNKNOWN_HOLDINGS");
  else if (authorizedIntent.action === "SELL" && fill.shares > holding.shares) errors.add("INSUFFICIENT_HOLDINGS");

  if (authorizedIntent.action === "BUY") {
    const cash = state.cash;
    if (!cash || !Number.isFinite(cash.available) || cash.available < 0) errors.add("UNKNOWN_CASH");
    else if (Number.isFinite(notional) && notional > cash.available) errors.add("INSUFFICIENT_CASH");
  }
  return [...errors];
}

/** Parte H2.3 del guard: riesgo global de BTC y Kill Switch. */
export function validateBtcAndKillSwitch(
  intent: OrderIntent,
  state: GlobalRiskState,
  policy: GlobalRiskPolicy | null,
): readonly GuardRejectionCode[] {
  const errors = new Set<GuardRejectionCode>();
  const isBuy = intent.action === "BUY";
  const isAllCash = intent.origin === "ALL_CASH";

  if (state.killSwitchActive === null || state.killSwitchLevel === null
    || !Number.isFinite(state.killSwitchLevel)
    || state.killSwitchActive !== (state.killSwitchLevel >= 4)) {
    errors.add("MOTOR_NOT_READY");
  } else if (state.killSwitchActive && (isBuy || isAllCash)) {
    errors.add("KILL_SWITCH_ACTIVE");
  }

  if (isBuy) {
    if (!policy?.version || !policy.effectiveAt) errors.add("MISSING_POLICY_LIMIT");
    const maxAssetWeight = policy?.maxAssetWeight[intent.ticker];
    if (maxAssetWeight === undefined || !Number.isFinite(maxAssetWeight) || maxAssetWeight < 0 || maxAssetWeight > 1) {
      errors.add("MISSING_POLICY_LIMIT");
    } else if (state.managedNav === null || !Number.isFinite(state.managedNav) || state.managedNav <= 0) {
      errors.add("MOTOR_NOT_READY");
    } else {
      const current = state.holdings[intent.ticker];
      const quote = state.quotes[intent.ticker];
      if (!current || !quote || !Number.isFinite(current.shares) || !Number.isFinite(quote.price)) {
        errors.add("UNKNOWN_HOLDINGS");
      } else if (((current.shares + intent.shares) * quote.price) / state.managedNav > maxAssetWeight + 1e-12) {
        errors.add("ASSET_LIMIT_EXCEEDED");
      }
    }

    if (isBitcoinTicker(intent.ticker)) {
      const cap = policy?.maxAggregateBtcWeight;
      if (cap === null || cap === undefined || !Number.isFinite(cap) || cap < 0 || cap > 1) {
        errors.add("MISSING_POLICY_LIMIT");
      } else if (state.managedNav === null || !Number.isFinite(state.managedNav) || state.managedNav <= 0
        || state.aggregateBtcMarketValue === null || !Number.isFinite(state.aggregateBtcMarketValue)
        || !Number.isFinite(intent.shares) || !Number.isFinite(intent.price)) {
        errors.add("MOTOR_NOT_READY");
      } else if ((state.aggregateBtcMarketValue + intent.shares * intent.price) / state.managedNav > cap + 1e-12) {
        errors.add("BTC_LIMIT_EXCEEDED");
      }
    }
  }

  return [...errors];
}

/** Evaluación cerrada que reúne validaciones de datos y todos los límites globales. */
export function authorizeOrderIntent(
  intent: OrderIntent,
  state: GlobalRiskState,
  policy: GlobalRiskPolicy | null,
  context: OrderDataValidationContext,
): GlobalOrderGuardDecision {
  const errors = new Set<GuardRejectionCode>([]);
  // FASE 0: sin interruptor explícito en `true`, ninguna orden se autoriza.
  if (context.executionEnabled !== true) errors.add("EXECUTION_DISABLED");
  for (const code of validateOrderData(intent, state, {
    ...context,
    maxQuoteAgeMs: policy?.maxQuoteAgeMs ?? null,
  })) errors.add(code);
  for (const code of validateBtcAndKillSwitch(intent, state, policy)) errors.add(code);
  const notional = intent.shares * intent.price;

  if (!policy?.version || !policy.effectiveAt || !Number.isFinite(Date.parse(policy.effectiveAt))) {
    errors.add("MISSING_POLICY_LIMIT");
  } else if (Date.parse(policy.effectiveAt) > Date.parse(context.now)) {
    errors.add("MISSING_POLICY_LIMIT");
  }
  const sessionStart = policy?.sessionStartAt ? Date.parse(policy.sessionStartAt) : Number.NaN;
  const sessionEnd = policy?.sessionEndAt ? Date.parse(policy.sessionEndAt) : Number.NaN;
  const decisionTime = Date.parse(context.now);
  if (!Number.isFinite(sessionStart) || !Number.isFinite(sessionEnd) || sessionStart > sessionEnd
    || !Number.isFinite(decisionTime) || decisionTime < sessionStart || decisionTime > sessionEnd) {
    errors.add("MISSING_POLICY_LIMIT");
  }
  if (context.expectedPolicyFingerprint
    && (!policy || policyFingerprint(policy) !== context.expectedPolicyFingerprint)) {
    errors.add("POLICY_VERSION_CONFLICT");
  }
  if (!Number.isFinite(notional)) errors.add("INVALID_ORDER");
  if (intent.strategyVersion === null || intent.strategyVersion !== state.motorVersion) {
    errors.add("MOTOR_NOT_READY");
  }

  if (intent.action === "BUY") {
    if (policy?.maxBuyPerOrderEur === null || policy?.maxBuyPerOrderEur === undefined
      || policy?.maxBuyPerSessionEur === null || policy?.maxBuyPerSessionEur === undefined
      || state.sessionBuyUsedEur === null || !Number.isFinite(state.sessionBuyUsedEur)) {
      errors.add("MISSING_POLICY_LIMIT");
    } else if (notional > policy.maxBuyPerOrderEur
      || state.sessionBuyUsedEur + notional > policy.maxBuyPerSessionEur) {
      errors.add("SESSION_LIMIT_EXCEEDED");
    }
  } else {
    if (policy?.maxSellPerOrderEur === null || policy?.maxSellPerOrderEur === undefined
      || policy?.maxSellPerSessionEur === null || policy?.maxSellPerSessionEur === undefined
      || state.sessionSellUsedEur === null || !Number.isFinite(state.sessionSellUsedEur)) {
      errors.add("MISSING_POLICY_LIMIT");
    } else if (notional > policy.maxSellPerOrderEur
      || state.sessionSellUsedEur + notional > policy.maxSellPerSessionEur) {
      errors.add("SESSION_LIMIT_EXCEEDED");
    }
  }

  if (errors.size > 0) {
    return { authorized: false, lifecycle: "REJECTED", intentId: intent.idempotencyKey, reasons: [...errors] };
  }

  return {
    authorized: true,
    lifecycle: "AUTHORIZED_EXTERNAL",
    intent,
    policyVersion: policy!.version,
    policyFingerprint: policyFingerprint(policy!),
    portfolioVersion: state.portfolioVersion,
    authorizedAt: context.now,
  };
}

export function policyFingerprint(policy: GlobalRiskPolicy): string {
  const canonical = {
    ...policy,
    maxAssetWeight: Object.fromEntries(Object.entries(policy.maxAssetWeight).sort(([a], [b]) => a.localeCompare(b))),
  };
  return JSON.stringify(canonical);
}

/** Analiza la política local versionada; nunca completa campos faltantes. */
export function parseGlobalRiskPolicy(raw: string | null): GlobalRiskPolicy | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const candidate = value as Partial<GlobalRiskPolicy>;
    if (typeof candidate.version !== "string" || !candidate.version.trim()
      || typeof candidate.effectiveAt !== "string" || !Number.isFinite(Date.parse(candidate.effectiveAt))
      || !candidate.maxAssetWeight || typeof candidate.maxAssetWeight !== "object") return null;
    const policy: GlobalRiskPolicy = {
      version: candidate.version,
      effectiveAt: candidate.effectiveAt,
      maxQuoteAgeMs: typeof candidate.maxQuoteAgeMs === "number" && Number.isFinite(candidate.maxQuoteAgeMs)
        && candidate.maxQuoteAgeMs >= 0 ? candidate.maxQuoteAgeMs : null,
      sessionStartAt: validIsoOrNull(candidate.sessionStartAt),
      sessionEndAt: validIsoOrNull(candidate.sessionEndAt),
      maxAggregateBtcWeight: typeof candidate.maxAggregateBtcWeight === "number"
        && Number.isFinite(candidate.maxAggregateBtcWeight) ? candidate.maxAggregateBtcWeight : null,
      maxAssetWeight: candidate.maxAssetWeight as Readonly<Record<string, number>>,
      maxBuyPerOrderEur: finiteOrNull(candidate.maxBuyPerOrderEur),
      maxSellPerOrderEur: finiteOrNull(candidate.maxSellPerOrderEur),
      maxBuyPerSessionEur: finiteOrNull(candidate.maxBuyPerSessionEur),
      maxSellPerSessionEur: finiteOrNull(candidate.maxSellPerSessionEur),
    };
    return policy;
  } catch {
    return null;
  }
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function validIsoOrNull(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function isBitcoinTicker(ticker: string): boolean {
  return /^BTC(?:$|[-./])/i.test(ticker.trim());
}
