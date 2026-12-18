import { describe, expect, test } from "vitest";
import {
  GlobalRiskState,
  OrderIntent,
  authorizeOrderIntent,
  parseGlobalRiskPolicy,
  rebalanceOrderOrigin,
  smartDcaOrderOrigin,
  validateAuthorizedFill,
  GlobalRiskPolicy,
  validateBtcAndKillSwitch,
  validateOrderData,
} from "../core/execution/globalOrderGuard";

const now = "2026-11-19T12:00:00.000Z";

function fixture(): { intent: OrderIntent; state: GlobalRiskState } {
  return {
    intent: {
      idempotencyKey: "intent-1",
      origin: "MANUAL",
      action: "BUY",
      ticker: "BTC-EUR",
      shares: 0.01,
      price: 50000,
      allCashExplicitlyConfirmed: false,
      proposedAt: now,
      strategyVersion: "v1",
      expectedPortfolioVersion: "portfolio-1",
    },
    state: {
      asOf: now,
      killSwitchLevel: 0,
      killSwitchActive: false,
      motorVersion: "v1",
      motorState: "READY",
      portfolioVersion: "portfolio-1",
      portfolioFreshnessConfirmed: true,
      duplicateHoldingTickers: [],
      quotes: {
        "BTC-EUR": {
          ticker: "BTC-EUR",
          price: 50000,
          asOf: now,
          enteredAt: now,
          provenance: "USER_MANUAL",
          freshnessConfirmed: true,
          simulated: false,
        },
      },
      holdings: {
        "BTC-EUR": {
          ticker: "BTC-EUR",
          shares: 0.02,
          provenance: "USER_MANUAL",
          enteredAt: now,
          version: "holding-1",
        },
      },
      cash: {
        available: 1000,
        defensiveLiquidity: 500,
        currency: "EUR",
        provenance: "USER_MANUAL",
        enteredAt: now,
        version: "cash-1",
      },
      managedNav: 2000,
      aggregateBtcMarketValue: 1000,
      sessionBuyUsedEur: 0,
      sessionSellUsedEur: 0,
    },
  };
}

const context = { now, maxQuoteAgeMs: 60_000, executionEnabled: true } as const;
const policy: GlobalRiskPolicy = {
  version: "risk-v1",
  effectiveAt: now,
  maxQuoteAgeMs: 60_000,
  sessionStartAt: "2026-11-19T00:00:00.000Z",
  sessionEndAt: "2026-11-20T00:00:00.000Z",
  maxAggregateBtcWeight: 0.6,
  maxAssetWeight: { "BTC-EUR": 0.6 },
  maxBuyPerOrderEur: 1000,
  maxSellPerOrderEur: null,
  maxBuyPerSessionEur: 2000,
  maxSellPerSessionEur: null,
};

describe("H2.2 · validación de datos y capacidad contable", () => {
  test("acepta una cotización manual confirmada y vigente, dentro de efectivo", () => {
    const { intent, state } = fixture();
    expect(validateOrderData(intent, state, context)).toEqual([]);
  });

  test("rechaza precios simulados, fechas ausentes, caducadas y precio editado", () => {
    const { intent, state } = fixture();
    const simulated = { ...state, quotes: { "BTC-EUR": { ...state.quotes["BTC-EUR"]!, simulated: true } } };
    expect(validateOrderData(intent, simulated, context)).toContain("INVALID_OR_SIMULATED_DATA");

    const missingTime = { ...state, quotes: { "BTC-EUR": { ...state.quotes["BTC-EUR"]!, asOf: null } } };
    expect(validateOrderData(intent, missingTime, context)).toContain("QUOTE_TIMESTAMP_MISSING");

    const unconfirmed = { ...state, quotes: { "BTC-EUR": { ...state.quotes["BTC-EUR"]!, freshnessConfirmed: false } } };
    expect(validateOrderData(intent, unconfirmed, context)).toContain("STALE_OR_UNCONFIRMED_QUOTE");

    const noQuoteSource = { ...state, quotes: {} };
    expect(validateOrderData(intent, noQuoteSource, context)).toContain("INVALID_OR_SIMULATED_DATA");
    const invalidPrice = { ...state, quotes: { "BTC-EUR": { ...state.quotes["BTC-EUR"]!, price: Number.NaN } } };
    expect(validateOrderData(intent, invalidPrice, context)).toContain("INVALID_OR_SIMULATED_DATA");

    const stale = { ...state, quotes: { "BTC-EUR": { ...state.quotes["BTC-EUR"]!, asOf: "2026-11-19T11:00:00.000Z" } } };
    expect(validateOrderData(intent, stale, context)).toContain("QUOTE_TOO_OLD");

    expect(validateOrderData({ ...intent, price: 50001 }, state, context)).toContain("QUOTE_PRICE_MISMATCH");
  });

  test("rechaza compras por encima de caja sin consumir liquidez defensiva", () => {
    const { intent, state } = fixture();
    expect(validateOrderData({ ...intent, shares: 0.03 }, state, context)).toContain("INSUFFICIENT_CASH");
  });

  test("rechaza ventas superiores a participaciones y datos contables inválidos", () => {
    const { intent, state } = fixture();
    const sell: OrderIntent = { ...intent, action: "SELL", shares: 0.03 };
    expect(validateOrderData(sell, state, context)).toContain("INSUFFICIENT_HOLDINGS");

    const invalidCash = { ...state, cash: { ...state.cash!, available: Number.NaN } };
    expect(validateOrderData(intent, invalidCash, context)).toContain("UNKNOWN_CASH");
    expect(state.managedNav).toBe(2000); // Validación pura: rechazo no muta NAV.
  });

  test("rechaza ticker con posiciones duplicadas entre fuentes", () => {
    const { intent, state } = fixture();
    expect(validateOrderData(intent, { ...state, duplicateHoldingTickers: ["BTC-EUR"] }, context))
      .toContain("DUPLICATE_HOLDINGS_SOURCE");
  });

  test("bloquea cuando no hay política temporal explícita o cambia la versión de cartera", () => {
    const { intent, state } = fixture();
    expect(validateOrderData(intent, state, { now, maxQuoteAgeMs: null })).toContain("MISSING_POLICY_LIMIT");
    expect(validateOrderData({ ...intent, expectedPortfolioVersion: "old" }, state, context))
      .toContain("PORTFOLIO_VERSION_CONFLICT");
  });

  test("Kill Switch L5 bloquea BTC aunque el motor proponga y haya caja", () => {
    const { intent, state } = fixture();
    const l5 = { ...state, killSwitchLevel: 5, killSwitchActive: true };
    expect(validateBtcAndKillSwitch(intent, l5, policy)).toContain("KILL_SWITCH_ACTIVE");
  });

  test("el cap BTC agrega exposición previa (incluido satélite) más compra nueva", () => {
    const { intent, state } = fixture();
    const closeToCap = { ...state, aggregateBtcMarketValue: 1190, managedNav: 2000 };
    expect(validateBtcAndKillSwitch(intent, closeToCap, policy)).toContain("BTC_LIMIT_EXCEEDED");
  });

  test("sin cap BTC versionado o exposición agregada conocida, no autoriza compra BTC", () => {
    const { intent, state } = fixture();
    expect(validateBtcAndKillSwitch(intent, state, { ...policy, maxAggregateBtcWeight: null }))
      .toContain("MISSING_POLICY_LIMIT");
    expect(validateBtcAndKillSwitch(intent, { ...state, aggregateBtcMarketValue: null }, policy))
      .toContain("MOTOR_NOT_READY");
  });

  test("la autorización cerrada incluye origen, límites por orden/sesión y versión del motor", () => {
    const { intent, state } = fixture();
    const permissive: GlobalRiskPolicy = {
      ...policy,
      maxAggregateBtcWeight: 0.8,
      maxAssetWeight: { "BTC-EUR": 0.8 },
    };
    const approved = authorizeOrderIntent(intent, state, permissive, context);
    expect(approved.authorized).toBe(true);
    if (approved.authorized) {
      expect(approved.lifecycle).toBe("AUTHORIZED_EXTERNAL");
      const changedPolicy = { ...permissive, maxBuyPerSessionEur: 5000 };
      expect(authorizeOrderIntent(intent, state, changedPolicy, {
        ...context, expectedPolicyFingerprint: approved.policyFingerprint,
      })).toMatchObject({ authorized: false, reasons: expect.arrayContaining(["POLICY_VERSION_CONFLICT"]) });
    }

    const noSellPolicy = { ...permissive, maxSellPerOrderEur: null, maxSellPerSessionEur: null };
    const sell = { ...intent, action: "SELL" as const, shares: 0.01 };
    expect(authorizeOrderIntent(sell, state, noSellPolicy, context)).toMatchObject({
      authorized: false,
      reasons: expect.arrayContaining(["MISSING_POLICY_LIMIT"]),
    });

    expect(authorizeOrderIntent({ ...intent, strategyVersion: "old" }, state, permissive, context))
      .toMatchObject({ authorized: false, reasons: expect.arrayContaining(["MOTOR_NOT_READY"]) });
  });

  test("rebalanceo, Smart DCA, Attack BTC, override, ALL_CASH y manual pasan por el mismo contrato", () => {
    const { intent, state } = fixture();
    const origins = ["REBALANCE", "SMART_DCA", "ATTACK_ENGINE", "BTC_ATTACK", "BTC_OVERRIDE", "ALL_CASH", "MANUAL"] as const;
    for (const origin of origins) {
      const candidate = {
        ...intent,
        origin,
        action: origin === "ALL_CASH" ? "SELL" as const : "BUY" as const,
        allCashExplicitlyConfirmed: origin === "ALL_CASH",
      };
      const decision = authorizeOrderIntent(candidate, state, null, context);
      expect(decision.authorized, `${origin} must fail closed without policy`).toBe(false);
    }
  });

  test("todas las clases de ruta válida obtienen decisión del mismo evaluador", () => {
    const { intent, state } = fixture();
    const configuredPolicy: GlobalRiskPolicy = {
      ...policy,
      maxAggregateBtcWeight: 0.8,
      maxAssetWeight: { "BTC-EUR": 0.8 },
      maxSellPerOrderEur: 1000,
      maxSellPerSessionEur: 2000,
    };
    const origins = ["REBALANCE", "SMART_DCA", "ATTACK_ENGINE", "BTC_ATTACK", "BTC_OVERRIDE", "MANUAL", "ALL_CASH"] as const;
    for (const origin of origins) {
      const isAllCash = origin === "ALL_CASH";
      const candidate: OrderIntent = {
        ...intent,
        origin,
        action: isAllCash ? "SELL" : "BUY",
        shares: isAllCash ? 0.01 : intent.shares,
        allCashExplicitlyConfirmed: isAllCash,
      };
      expect(authorizeOrderIntent(candidate, state, configuredPolicy, context).authorized, origin).toBe(true);
    }
  });

  test("ALL_CASH sin confirmación expresa queda rechazado por el guard", () => {
    const { intent, state } = fixture();
    const decision = authorizeOrderIntent({ ...intent, action: "SELL", origin: "ALL_CASH" }, state, {
      ...policy, maxSellPerOrderEur: 1000, maxSellPerSessionEur: 2000,
    }, context);
    expect(decision).toMatchObject({ authorized: false, reasons: expect.arrayContaining(["ALL_CASH_CONFIRMATION_REQUIRED"]) });
  });

  test("el parser de política no inventa los límites ausentes", () => {
    const parsed = parseGlobalRiskPolicy(JSON.stringify({
      version: "risk-v2", effectiveAt: now, maxAssetWeight: {},
    }));
    expect(parsed?.maxAggregateBtcWeight).toBeNull();
    expect(parsed?.maxSellPerOrderEur).toBeNull();
    expect(parsed?.maxSellPerSessionEur).toBeNull();
    expect(parsed?.maxQuoteAgeMs).toBeNull();
    expect(parsed?.sessionStartAt).toBeNull();
    expect(parseGlobalRiskPolicy("not-json")).toBeNull();
  });

  test("clasificadores reales conservan el origen de cada ruta propuesta", () => {
    expect(rebalanceOrderOrigin("SELL", true)).toBe("ALL_CASH");
    expect(rebalanceOrderOrigin("BUY", true)).toBe("REBALANCE");
    expect(smartDcaOrderOrigin("BTC_CYCLE_OVERRIDE", true, "BTC-EUR")).toBe("BTC_OVERRIDE");
    expect(smartDcaOrderOrigin("ATTACK_ENTRY", true, "BTC-EUR")).toBe("BTC_ATTACK");
    expect(smartDcaOrderOrigin("ATTACK_ENTRY", true, "VVSM.DE")).toBe("ATTACK_ENGINE");
    expect(smartDcaOrderOrigin("DCA", false, "VVSM.DE")).toBe("SMART_DCA");
  });

  test("un fill superior a autorización, holdings o caja no puede conciliarse", () => {
    const { intent, state } = fixture();
    expect(validateAuthorizedFill(intent, { shares: 0.03, price: 50000 }, state)).toContain("INVALID_ORDER");
    expect(validateAuthorizedFill(intent, { shares: 0.01, price: 200000 }, state)).toContain("INVALID_ORDER");
    const sale = { ...intent, action: "SELL" as const, shares: 0.015 };
    expect(validateAuthorizedFill(sale, { shares: 0.03, price: 50000 }, state)).toContain("INSUFFICIENT_HOLDINGS");
    expect(state.managedNav).toBe(2000);
  });

  test("rechazo por falta de política no altera posiciones, efectivo ni NAV", () => {
    const { intent, state } = fixture();
    const before = JSON.stringify(state);
    const decision = authorizeOrderIntent(intent, state, null, context);
    expect(decision.authorized).toBe(false);
    expect(JSON.stringify(state)).toBe(before);
  });
});
