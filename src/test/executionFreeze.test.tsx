import React, { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  authorizeOrderIntent,
  type GlobalRiskPolicy,
  type GlobalRiskState,
  type OrderIntent,
} from "@/core/execution/globalOrderGuard";
import { EXECUTION_ENABLED } from "@/core/execution/executionPolicy";
import { useOrderExecutionWorkflow, type PortfolioCash, type TradeRecord } from "@/core/execution/useOrderExecutionWorkflow";
import { OrderExecutionDialog, SmartDcaProposalButton } from "@/dashboard/OrderExecutionFlow";
import { portfolio as initialPortfolio, type Portfolio } from "@/core/types/portfolio";

// ── Interruptor global de ejecución ──────────────────────────────────────────
// Con EXECUTION_ENABLED = false ninguna ruta puede autorizar ni registrar una
// orden. Activado el 18/12/2026 tras crear la política global por defecto.

const NOW = new Date("2026-12-12T12:00:00.000Z");
const ENTERED_AT = new Date(NOW.getTime() - 5_000).toISOString();
const PORTFOLIO_VERSION = "2026-12-12T11:59:00.000Z";

const policy: GlobalRiskPolicy = {
  version: "phase0-v1",
  effectiveAt: "2026-12-12T00:00:00.000Z",
  maxQuoteAgeMs: 60_000,
  sessionStartAt: "2026-12-12T00:00:00.000Z",
  sessionEndAt: "2026-12-12T23:59:59.999Z",
  maxAggregateBtcWeight: 0.8,
  maxAssetWeight: { WLG: 0.8 },
  maxBuyPerOrderEur: 10_000,
  maxSellPerOrderEur: 10_000,
  maxBuyPerSessionEur: 100_000,
  maxSellPerSessionEur: 100_000,
};

const state: GlobalRiskState = {
  asOf: NOW.toISOString(),
  killSwitchLevel: 0,
  killSwitchActive: false,
  motorVersion: "v5.5.0",
  motorState: "READY",
  portfolioVersion: PORTFOLIO_VERSION,
  portfolioFreshnessConfirmed: true,
  duplicateHoldingTickers: [],
  quotes: {
    WLG: {
      ticker: "WLG",
      price: 50,
      asOf: ENTERED_AT,
      enteredAt: ENTERED_AT,
      provenance: "USER_MANUAL",
      freshnessConfirmed: true,
      simulated: false,
    },
  },
  holdings: {
    WLG: { ticker: "WLG", shares: 10, provenance: "USER_MANUAL", enteredAt: ENTERED_AT, version: PORTFOLIO_VERSION },
  },
  cash: {
    available: 5_000,
    defensiveLiquidity: 0,
    currency: "EUR",
    provenance: "USER_MANUAL",
    enteredAt: ENTERED_AT,
    version: PORTFOLIO_VERSION,
  },
  managedNav: 5_500,
  aggregateBtcMarketValue: 0,
  sessionBuyUsedEur: 0,
  sessionSellUsedEur: 0,
};

const intent: OrderIntent = {
  idempotencyKey: "freeze-1",
  origin: "REBALANCE",
  action: "BUY",
  ticker: "WLG",
  shares: 1,
  price: 50,
  allCashExplicitlyConfirmed: false,
  proposedAt: NOW.toISOString(),
  strategyVersion: "v5.5.0",
  expectedPortfolioVersion: PORTFOLIO_VERSION,
};

describe("interruptor global EXECUTION_ENABLED", () => {
  it("está activado", () => {
    expect(EXECUTION_ENABLED).toBe(true);
  });

  it("autoriza una orden válida solo cuando el interruptor explícito está en true", () => {
    // Control: la misma orden es válida si la ejecución estuviera habilitada.
    const decision = authorizeOrderIntent(intent, state, policy, {
      now: NOW.toISOString(),
      maxQuoteAgeMs: policy.maxQuoteAgeMs,
      executionEnabled: true,
    });
    expect(decision.authorized).toBe(true);
  });

  it("rechaza con EXECUTION_DISABLED cuando el interruptor está en false", () => {
    const decision = authorizeOrderIntent(intent, state, policy, {
      now: NOW.toISOString(),
      maxQuoteAgeMs: policy.maxQuoteAgeMs,
      executionEnabled: false,
    });
    expect(decision.authorized).toBe(false);
    expect(decision.authorized ? [] : decision.reasons).toContain("EXECUTION_DISABLED");
    expect(decision.authorized ? [] : decision.reasons).toEqual(["EXECUTION_DISABLED"]);
  });

  it("rechaza (fail-closed) cuando el contexto no declara el interruptor", () => {
    const decision = authorizeOrderIntent(intent, state, policy, {
      now: NOW.toISOString(),
      maxQuoteAgeMs: policy.maxQuoteAgeMs,
    });
    expect(decision.authorized).toBe(false);
    expect(decision.authorized ? [] : decision.reasons).toEqual(["EXECUTION_DISABLED"]);
  });
});

function ExecutionHarness() {
  const [portfolio, setPortfolio] = useState<Portfolio>(initialPortfolio);
  const [cash, setCash] = useState<PortfolioCash>({ operational: 500, defensive: 0 });
  const [trades, setTrades] = useState<TradeRecord[]>([]);
  const workflow = useOrderExecutionWorkflow({
    portfolio,
    setPortfolio,
    portfolioCash: cash,
    setPortfolioCash: setCash,
    marketData: null,
    engineResult: null,
    staleDataBlock: false,
    apiError: null,
    tradeLog: trades,
    setTradeLog: setTrades,
    currentTotalTarget: 1,
    onRebalanceFill: vi.fn(),
  });
  const shares = portfolio.assets.reduce((sum, asset) => sum + asset.shares, 0);
  return (
    <>
      <SmartDcaProposalButton
        workflow={workflow}
        ticker="WLG"
        name="WLG"
        suggestedShares={1}
        suggestedPrice={50}
        actionType="ATTACK"
        attackMode
      />
      <OrderExecutionDialog workflow={workflow} defensiveLiquidity={cash.defensive} />
      <output data-testid="ledger">
        {JSON.stringify({ shares, trades: trades.length, cash })}
      </output>
    </>
  );
}

describe("dashboard con ejecución habilitada", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it("muestra la propuesta ejecutable y no registra fills sin autorización", () => {
    render(<ExecutionHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Ver propuesta" }));

    expect(screen.getByText(/Propuesta Olympus · ATTACK_ENGINE/)).toBeTruthy();
    expect(screen.queryByText(/Ejecución congelada/)).toBeNull();

    const before = JSON.parse(screen.getByTestId("ledger").textContent ?? "{}");

    const validate = screen.getByRole("button", { name: "Validar pretrade con guard global" }) as HTMLButtonElement;
    const confirm = screen.getByRole("button", { name: "Registrar fill conciliado" }) as HTMLButtonElement;
    expect(validate.disabled).toBe(false);
    expect(confirm.disabled).toBe(true);

    // Sin cartera persistida ni datos de mercado, el guard rechaza: no hay fill.
    fireEvent.click(validate);
    expect(screen.getByText(/NO AUTORIZADA/)).toBeTruthy();
    fireEvent.click(confirm);
    expect(JSON.parse(screen.getByTestId("ledger").textContent ?? "{}")).toEqual(before);

    cleanup();
    vi.useRealTimers();
  });
});
