import { afterEach, describe, expect, it } from "vitest";
import { ASSETS } from "@/lib/constants";
import {
  authorizeOrderIntent,
  type GlobalRiskState,
  type OrderIntent,
} from "@/core/execution/globalOrderGuard";
import {
  DEFAULT_POLICY_VERSION,
  GLOBAL_RISK_POLICY_KEY,
  buildDefaultGlobalRiskPolicy,
  ensureGlobalRiskPolicy,
} from "@/core/execution/globalRiskPolicy";

const NOW = new Date("2026-12-18T12:00:00.000Z");

afterEach(() => localStorage.clear());

describe("política global de riesgo por defecto", () => {
  it("cubre todos los activos y la ventana de sesión del día", () => {
    const policy = buildDefaultGlobalRiskPolicy(NOW);
    expect(policy.version).toBe(DEFAULT_POLICY_VERSION);
    for (const ticker of ASSETS) expect(policy.maxAssetWeight[ticker]).toBeGreaterThan(0);
    expect(Date.parse(policy.sessionStartAt!)).toBeLessThanOrEqual(NOW.getTime());
    expect(Date.parse(policy.sessionEndAt!)).toBeGreaterThanOrEqual(NOW.getTime());
  });

  it("se siembra si falta y no pisa una política personalizada", () => {
    const seeded = ensureGlobalRiskPolicy(NOW);
    expect(localStorage.getItem(GLOBAL_RISK_POLICY_KEY)).toContain(DEFAULT_POLICY_VERSION);
    expect(seeded.maxBuyPerOrderEur).toBe(2_500);

    localStorage.setItem(GLOBAL_RISK_POLICY_KEY, JSON.stringify({ ...seeded, version: "custom-v1" }));
    const kept = ensureGlobalRiskPolicy(NOW);
    expect(kept.version).toBe("custom-v1");
  });

  it("autoriza una compra de URNU.DE dentro de los límites", () => {
    const policy = ensureGlobalRiskPolicy(NOW);
    const enteredAt = new Date(NOW.getTime() - 5_000).toISOString();
    const state: GlobalRiskState = {
      asOf: NOW.toISOString(),
      killSwitchLevel: 0,
      killSwitchActive: false,
      motorVersion: "v5.5.0",
      motorState: "READY",
      portfolioVersion: "p1",
      portfolioFreshnessConfirmed: true,
      duplicateHoldingTickers: [],
      quotes: {
        "URNU.DE": {
          ticker: "URNU.DE", price: 16.29, asOf: enteredAt, enteredAt,
          provenance: "YAHOO", freshnessConfirmed: true, simulated: false,
        },
      },
      holdings: {
        "URNU.DE": {
          ticker: "URNU.DE", shares: 13, provenance: "USER_MANUAL",
          enteredAt, version: "p1",
        },
      },
      cash: {
        available: 5_000, defensiveLiquidity: 0, currency: "EUR",
        provenance: "USER_MANUAL", enteredAt, version: "p1",
      },
      managedNav: 10_000,
      aggregateBtcMarketValue: 0,
      sessionBuyUsedEur: 0,
      sessionSellUsedEur: 0,
    };
    const intent: OrderIntent = {
      idempotencyKey: "pol-1",
      origin: "ATTACK_ENGINE",
      action: "BUY",
      ticker: "URNU.DE",
      shares: 20,
      price: 16.29,
      allCashExplicitlyConfirmed: false,
      proposedAt: NOW.toISOString(),
      strategyVersion: "v5.5.0",
      expectedPortfolioVersion: "p1",
    };
    const decision = authorizeOrderIntent(intent, state, policy, {
      now: NOW.toISOString(),
      maxQuoteAgeMs: policy.maxQuoteAgeMs,
      executionEnabled: true,
    });
    expect(decision.authorized).toBe(true);
  });
});
