import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { portfolio as initialPortfolio, type Portfolio } from "@/core/types/portfolio";
import { savePortfolio } from "@/core/persistence/portfolioStorage";
import { useOrderExecutionWorkflow, type PortfolioCash, type TradeRecord } from "@/core/execution/useOrderExecutionWorkflow";
import { OrderExecutionDialog, RebalanceProposalButton, SmartDcaProposalButton } from "@/dashboard/OrderExecutionFlow";
import type { EngineOutput } from "@/core/engine/olympusV3";
import type { MarketData } from "@/lib/marketData";

// FASE 0: el interruptor global está en false. Este archivo prueba la mecánica
// del guard (autorizaciones, conflictos de versión, límites), así que lo fuerza
// a true SOLO dentro del test. El congelamiento se prueba en executionFreeze.test.tsx.
vi.mock("@/core/execution/executionPolicy", () => ({
  EXECUTION_ENABLED: true,
  EXECUTION_FROZEN_NOTICE: "test-only",
}));

const NOW = new Date("2026-11-19T12:00:00.000Z");
const PORTFOLIO_VERSION = "2026-11-19T11:59:00.000Z";
const POLICY_KEY = "olympus_global_risk_policy_v1";

function policy(overrides: Record<string, unknown> = {}) {
  return {
    version: "test-policy-v1",
    effectiveAt: "2026-11-19T00:00:00.000Z",
    maxQuoteAgeMs: 60_000,
    sessionStartAt: "2026-11-19T00:00:00.000Z",
    sessionEndAt: "2026-11-19T23:59:59.999Z",
    maxAggregateBtcWeight: 0.8,
    maxAssetWeight: { "BTC-EUR": 0.8, WLG: 0.8 },
    maxBuyPerOrderEur: 10_000,
    maxSellPerOrderEur: 10_000,
    maxBuyPerSessionEur: 100_000,
    maxSellPerSessionEur: 100_000,
    ...overrides,
  };
}

function makePortfolio(): Portfolio {
  return {
    ...initialPortfolio,
    cashReserve: 500,
    assets: [
      { ...initialPortfolio.assets[0], ticker: "BTC-EUR", name: "Bitcoin", shares: 0.01, price: 50_000, avgPrice: 45_000 },
      { ...initialPortfolio.assets[1], ticker: "WLG", name: "WLG", shares: 10, price: 50, avgPrice: 45 },
    ],
  };
}

function seedPortfolio(version = PORTFOLIO_VERSION) {
  savePortfolio({
    positions: [
      { ticker: "BTC-EUR", shares: 0.01, avgPrice: 45_000 },
      { ticker: "WLG", shares: 10, avgPrice: 45 },
    ],
    cashReserve: 500,
    defensiveLiquidity: 200,
    monthlyInjection: 0,
    savedAt: version,
  });
}

function marketData(options: { ageMs?: number; provenance?: "USER_MANUAL" | "YAHOO" | "SIMULATED" } = {}) {
  const enteredAt = new Date(NOW.getTime() - 10_000).toISOString();
  const asOf = new Date(NOW.getTime() - (options.ageMs ?? 10_000)).toISOString();
  return {
    prices: { "BTC-EUR": 50_000, WLG: 50 },
    priceMetadata: Object.fromEntries(["BTC-EUR", "WLG"].map(ticker => [ticker, {
      asOf,
      enteredAt,
      provenance: options.provenance ?? "USER_MANUAL",
      freshnessConfirmed: true,
    }])),
  } as unknown as MarketData;
}

const engine = {
  engineVersion: "v5.4.6",
  killSwitchLevel: 0,
  regime: "EXPANSION",
} as unknown as EngineOutput;

function Harness({
  selectedMarketData = marketData(),
  selectedEngine = engine,
}: {
  selectedMarketData?: MarketData;
  selectedEngine?: EngineOutput;
}) {
  const [portfolio, setPortfolio] = useState<Portfolio>(makePortfolio);
  const [cash, setCash] = useState<PortfolioCash>({ operational: 500, defensive: 200 });
  const [trades, setTrades] = useState<TradeRecord[]>([]);
  const workflow = useOrderExecutionWorkflow({
    portfolio,
    setPortfolio,
    portfolioCash: cash,
    setPortfolioCash: setCash,
    marketData: selectedMarketData,
    engineResult: selectedEngine,
    staleDataBlock: false,
    apiError: null,
    tradeLog: trades,
    setTradeLog: setTrades,
    currentTotalTarget: 1,
    onRebalanceFill: vi.fn(),
  });
  const view = {
    holdings: portfolio.assets.map(asset => ({ ticker: asset.ticker, shares: asset.shares })),
    cash,
    nav: portfolio.assets.reduce((sum, asset) => sum + asset.shares * (selectedMarketData.prices[asset.ticker] ?? 0), 0)
      + cash.operational + cash.defensive,
    trades,
  };
  return (
    <>
      <RebalanceProposalButton label="Rebalance BUY" workflow={workflow} ticker="WLG" action="BUY" suggestedShares={1} suggestedPrice={50} allCash={false} />
      <RebalanceProposalButton label="Rebalance SELL" workflow={workflow} ticker="WLG" action="SELL" suggestedShares={1} suggestedPrice={50} allCash={false} />
      <SmartDcaProposalButton label="Smart DCA" workflow={workflow} ticker="WLG" name="WLG" suggestedShares={1} suggestedPrice={50} actionType="DCA" attackMode={false} />
      <SmartDcaProposalButton label="Attack Engine" workflow={workflow} ticker="WLG" name="WLG" suggestedShares={1} suggestedPrice={50} actionType="ATTACK" attackMode />
      <SmartDcaProposalButton label="BTC Attack" workflow={workflow} ticker="BTC-EUR" name="Bitcoin" suggestedShares={0.001} suggestedPrice={50_000} actionType="ATTACK" attackMode />
      <SmartDcaProposalButton label="BTC Override" workflow={workflow} ticker="BTC-EUR" name="Bitcoin" suggestedShares={0.001} suggestedPrice={50_000} actionType="BTC_CYCLE_OVERRIDE" attackMode={false} />
      <RebalanceProposalButton label="ALL_CASH" workflow={workflow} ticker="WLG" action="SELL" suggestedShares={10} suggestedPrice={50} allCash />
      <button onClick={() => {
        setCash({ operational: 0, defensive: 0 });
        savePortfolio({
          positions: portfolio.assets.map(asset => ({ ticker: asset.ticker, shares: asset.shares, avgPrice: asset.avgPrice })),
          cashReserve: 0, defensiveLiquidity: 0, monthlyInjection: 0, savedAt: PORTFOLIO_VERSION,
        });
      }}>Set cash zero</button>
      <RebalanceProposalButton label="Oversell test" workflow={workflow} ticker="WLG" action="SELL" suggestedShares={20} suggestedPrice={50} allCash={false} />
      <OrderExecutionDialog workflow={workflow} defensiveLiquidity={cash.defensive} />
      <output data-testid="ledger">{JSON.stringify(view)}</output>
    </>
  );
}

function renderHarness(options?: Parameters<typeof Harness>[0]) {
  return render(<Harness {...options} />);
}

function openProposal(button: string) {
  fireEvent.click(screen.getByRole("button", { name: button }));
  return screen.getByText(/Propuesta Olympus/).closest("div")?.parentElement as HTMLElement;
}

function authorize(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByLabelText(/Confirmo que las posiciones/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Validar pretrade con guard global" }));
}

function ledger() {
  return JSON.parse(screen.getByTestId("ledger").textContent ?? "{}") as {
    holdings: Array<{ ticker: string; shares: number }>;
    cash: PortfolioCash;
    nav: number;
    trades: TradeRecord[];
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(window, "alert").mockImplementation(() => undefined);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  seedPortfolio();
  localStorage.setItem(POLICY_KEY, JSON.stringify(policy()));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("H2.4-B shared dashboard order workflow", () => {
  it.each([
    ["Rebalance BUY", "REBALANCE"],
    ["Rebalance SELL", "REBALANCE"],
    ["Smart DCA", "SMART_DCA"],
    ["Attack Engine", "ATTACK_ENGINE"],
    ["BTC Attack", "BTC_ATTACK"],
    ["BTC Override", "BTC_OVERRIDE"],
  ])("uses the dashboard proposal and authorization callbacks for %s", (button, origin) => {
    renderHarness();
    const dialog = openProposal(button);
    expect(within(dialog).getByText(new RegExp(`Propuesta Olympus.*${origin}`))).toBeTruthy();
    authorize(dialog);
    expect(within(dialog).getByRole("status").textContent).toContain("AUTORIZADA");
    expect(ledger().trades).toHaveLength(0);
  });

  it("requires explicit ALL_CASH confirmation and still validates the sell", () => {
    renderHarness();
    const dialog = openProposal("ALL_CASH");
    authorize(dialog);
    expect(within(dialog).getByRole("status").textContent).toContain("ALL_CASH_CONFIRMATION_REQUIRED");
    fireEvent.click(within(dialog).getByLabelText(/Confirmo expresamente/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Validar pretrade con guard global" }));
    expect(within(dialog).getByRole("status").textContent).toContain("AUTORIZADA");
  });

  it.each([
    ["missing policy", () => localStorage.removeItem(POLICY_KEY), marketData(), engine],
    ["invalid policy", () => localStorage.setItem(POLICY_KEY, "{"), marketData(), engine],
    ["stale quote", () => undefined, marketData({ ageMs: 120_000 }), engine],
    ["simulated quote", () => undefined, marketData({ provenance: "SIMULATED" }), engine],
    ["Kill Switch L5", () => undefined, marketData(), { ...engine, killSwitchLevel: 5 } as EngineOutput],
    ["aggregate BTC limit", () => localStorage.setItem(POLICY_KEY, JSON.stringify(policy({ maxAggregateBtcWeight: 0.2 }))), marketData(), engine],
  ])("rejects %s without changing the ledger", (_case, setup, md, engineState) => {
    setup();
    renderHarness({ selectedMarketData: md, selectedEngine: engineState });
    const initial = ledger();
    const dialog = openProposal("BTC Attack");
    authorize(dialog);
    expect(within(dialog).getByRole("status").textContent).toContain("NO AUTORIZADA");
    expect(ledger()).toEqual(initial);
    expect(within(dialog).queryByLabelText(/reporto el fill real/)).toBeNull();
  });

  it("does not authorize an order larger than available holdings or cash", () => {
    renderHarness();
    let dialog = openProposal("Oversell test");
    authorize(dialog);
    expect(within(dialog).getByRole("status").textContent).toContain("INSUFFICIENT_HOLDINGS");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("button", { name: "Smart DCA" }));
    fireEvent.click(screen.getByRole("button", { name: "Set cash zero" }));
    const freshDialog = screen.getByText(/Propuesta Olympus/).closest("div")?.parentElement as HTMLElement;
    authorize(freshDialog);
    expect(within(freshDialog).getByRole("status").textContent).toContain("INSUFFICIENT_CASH");
    expect(ledger().trades).toHaveLength(0);
  });

  it("revalidates policy and portfolio versions before recording the externally reported fill", () => {
    renderHarness();
    const dialog = openProposal("Rebalance BUY");
    authorize(dialog);
    expect(within(dialog).getByRole("status").textContent).toContain("AUTORIZADA");
    fireEvent.click(within(dialog).getByLabelText(/reporto el fill real/));
    const dateInput = dialog.querySelector('input[type="datetime-local"]')!;
    fireEvent.change(dateInput, { target: { value: "2026-11-19T11:30" } });
    const numeric = within(dialog).getAllByRole("spinbutton");
    fireEvent.change(numeric[0], { target: { value: "50" } });
    fireEvent.change(numeric[1], { target: { value: "1" } });

    const initial = ledger();
    localStorage.setItem(POLICY_KEY, JSON.stringify(policy({ version: "test-policy-v2" })));
    fireEvent.click(within(dialog).getByRole("button", { name: "Registrar fill conciliado" }));
    expect(ledger()).toEqual(initial);
    expect(within(dialog).getByRole("status").textContent).toContain("POLICY_VERSION_CONFLICT");

    localStorage.setItem(POLICY_KEY, JSON.stringify(policy()));
    fireEvent.click(within(dialog).getByRole("button", { name: "Validar pretrade con guard global" }));
    expect(within(dialog).getByRole("status").textContent).toContain("AUTORIZADA");
    seedPortfolio("2026-11-19T11:59:30.000Z");
    fireEvent.click(within(dialog).getByRole("button", { name: "Registrar fill conciliado" }));
    expect(ledger()).toEqual(initial);
    expect(within(dialog).getByRole("status").textContent).toContain("PORTFOLIO_VERSION_CONFLICT");
  });

  it("records only a reconciled external fill after current authorization", () => {
    renderHarness();
    const dialog = openProposal("Rebalance BUY");
    authorize(dialog);
    fireEvent.click(within(dialog).getByLabelText(/reporto el fill real/));
    fireEvent.change(dialog.querySelector('input[type="datetime-local"]')!, { target: { value: "2026-11-19T11:30" } });
    const numeric = within(dialog).getAllByRole("spinbutton");
    fireEvent.change(numeric[0], { target: { value: "50" } });
    fireEvent.change(numeric[1], { target: { value: "1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Registrar fill conciliado" }));
    expect(ledger().holdings.find(item => item.ticker === "WLG")?.shares).toBe(11);
    expect(ledger().cash).toEqual({ operational: 450, defensive: 200 });
    expect(ledger().nav).toBe(1_700);
    expect(ledger().trades).toHaveLength(1);
    expect(ledger().trades[0]).toMatchObject({
      lifecycle: "FILL_RECORDED_RECONCILED",
      proposalOrigin: "REBALANCE",
      authorizationId: expect.any(String),
      reportedBy: "USER",
    });
  });
});
