import { useState, type Dispatch, type SetStateAction } from "react";
import type { EngineOutput } from "@/core/engine/olympusV3";
import type { Asset, Portfolio } from "@/core/types/portfolio";
import { loadPortfolio } from "@/core/persistence/portfolioStorage";
import type { MarketData } from "@/lib/marketData";
import { EXECUTION_ENABLED } from "@/core/execution/executionPolicy";
import {
  authorizeOrderIntent,
  parseGlobalRiskPolicy,
  rebalanceOrderOrigin,
  smartDcaOrderOrigin,
  validateAuthorizedFill,
  type GuardedHolding,
  type GuardedQuote,
  type GlobalOrderGuardDecision,
  type GlobalRiskState,
  type OrderIntent,
  type OrderOrigin,
} from "@/core/execution/globalOrderGuard";

export interface PortfolioCash {
  operational: number;
  defensive: number;
}

export interface TradeRecord {
  id: string;
  date: string;
  ticker: string;
  name: string;
  action: "BUY" | "SELL";
  shares: number;
  priceExecuted: number;
  totalCost: number;
  source: "DCA" | "REBALANCE" | "MANUAL";
  regime: string;
  lifecycle?: "FILL_RECORDED_RECONCILED";
  authorizationId?: string;
  proposalOrigin?: OrderOrigin;
  externalExecutedAt?: string;
  reportedBy?: "USER";
  notes?: string;
}

export interface OrderProposal {
  ticker: string;
  name: string;
  action: "BUY" | "SELL";
  suggestedShares: number;
  suggestedPrice: number;
  source: "DCA" | "REBALANCE";
  origin: OrderOrigin;
  proposalId: string;
  proposedAt: string;
}

export interface OrderExecutionWorkflowOptions {
  portfolio: Portfolio;
  setPortfolio: Dispatch<SetStateAction<Portfolio>>;
  portfolioCash: PortfolioCash;
  setPortfolioCash: Dispatch<SetStateAction<PortfolioCash>>;
  marketData: MarketData | null;
  engineResult: EngineOutput | null;
  staleDataBlock: boolean;
  apiError: string | null;
  tradeLog: TradeRecord[];
  setTradeLog: Dispatch<SetStateAction<TradeRecord[]>>;
  currentTotalTarget: number;
  onRebalanceFill: () => void;
}

export interface OrderExecutionWorkflow {
  /** FASE 0: false = propuestas visibles pero no ejecutables. */
  executionEnabled: boolean;
  pendingTrade: OrderProposal | null;
  execPrice: number;
  execShares: number;
  orderAuthorization: GlobalOrderGuardDecision | null;
  allCashConfirmed: boolean;
  portfolioFreshnessConfirmed: boolean;
  externalExecutionReported: boolean;
  externalFillExecutedAt: string;
  cashReserve: number;
  proposeRebalance: (proposal: Omit<OrderProposal, "origin" | "proposalId" | "proposedAt"> & { allCash: boolean }) => void;
  proposeSmartDca: (proposal: Omit<OrderProposal, "origin" | "proposalId" | "proposedAt"> & {
    actionType: string;
    attackMode: boolean;
  }) => void;
  authorizePendingTrade: () => void;
  confirmTradeExecution: () => void;
  cancelPendingTrade: () => void;
  setExecPrice: (price: number) => void;
  setExecShares: (shares: number) => void;
  setAllCashConfirmed: (confirmed: boolean) => void;
  setPortfolioFreshnessConfirmed: (confirmed: boolean) => void;
  setExternalExecutionReported: (reported: boolean) => void;
  setExternalFillExecutedAt: (timestamp: string) => void;
}

export function useOrderExecutionWorkflow(options: OrderExecutionWorkflowOptions): OrderExecutionWorkflow {
  // FASE 0: el interruptor global es la única fuente; no hay override por opción.
  const executionEnabled = EXECUTION_ENABLED;
  const [pendingTrade, setPendingTrade] = useState<OrderProposal | null>(null);
  const [execPrice, setExecPrice] = useState(0);
  const [execShares, setExecShares] = useState(0);
  const [orderAuthorization, setOrderAuthorization] = useState<GlobalOrderGuardDecision | null>(null);
  const [allCashConfirmed, setAllCashConfirmed] = useState(false);
  const [portfolioFreshnessConfirmed, setPortfolioFreshnessConfirmed] = useState(false);
  const [externalExecutionReported, setExternalExecutionReported] = useState(false);
  const [externalFillExecutedAt, setExternalFillExecutedAt] = useState("");

  const reset = () => {
    setPendingTrade(null);
    setExecPrice(0);
    setExecShares(0);
    setOrderAuthorization(null);
    setAllCashConfirmed(false);
    setPortfolioFreshnessConfirmed(false);
    setExternalExecutionReported(false);
    setExternalFillExecutedAt("");
  };

  const propose = (proposal: Omit<OrderProposal, "proposalId" | "proposedAt">) => {
    const proposedAt = new Date().toISOString();
    setPendingTrade({
      ...proposal,
      proposalId: `${Date.now()}-${proposal.ticker}-${proposal.origin}`,
      proposedAt,
    });
    setExecShares(proposal.suggestedShares);
    setExecPrice(proposal.suggestedPrice);
    setOrderAuthorization(null);
    setAllCashConfirmed(false);
    setPortfolioFreshnessConfirmed(false);
    setExternalExecutionReported(false);
    setExternalFillExecutedAt("");
  };

  const buildOrderGuardSnapshot = (): {
    state: GlobalRiskState;
    policy: ReturnType<typeof parseGlobalRiskPolicy>;
  } => {
    const saved = loadPortfolio();
    const policy = parseGlobalRiskPolicy(localStorage.getItem("olympus_global_risk_policy_v1"));
    const quotes: Record<string, GuardedQuote | undefined> = {};
    const holdings: Record<string, GuardedHolding | undefined> = {};
    let positionValue = 0;
    let allPositionPricesKnown = Boolean(saved?.savedAt);
    let btcMarketValue = 0;
    const tickerCounts = new Map<string, number>();
    for (const ticker of [
      ...options.portfolio.assets.map(asset => asset.ticker),
      ...(saved?.positions.map(position => position.ticker) ?? []),
    ]) tickerCounts.set(ticker, (tickerCounts.get(ticker) ?? 0) + 1);
    const duplicateHoldingTickers = [...tickerCounts.entries()]
      .filter(([, count]) => count > 2).map(([ticker]) => ticker);
    if (duplicateHoldingTickers.length > 0) allPositionPricesKnown = false;
    const persistedDefensive = saved?.defensiveLiquidity ?? options.portfolioCash.defensive;
    const cashMatchesCurrent = Boolean(saved
      && Number.isFinite(saved.cashReserve) && Number.isFinite(persistedDefensive)
      && Math.abs(saved.cashReserve - options.portfolioCash.operational) < 0.005
      && Math.abs(persistedDefensive - options.portfolioCash.defensive) < 0.005);
    if (!cashMatchesCurrent) allPositionPricesKnown = false;
    if (saved && saved.positions.some(position => !options.portfolio.assets.some(asset => asset.ticker === position.ticker))) {
      allPositionPricesKnown = false;
    }

    for (const asset of options.portfolio.assets) {
      const storedPosition = saved?.positions.find(position => position.ticker === asset.ticker);
      const shares = storedPosition?.shares;
      const price = options.marketData?.prices[asset.ticker];
      const metadata = options.marketData?.priceMetadata[asset.ticker];
      if (!storedPosition || !Number.isFinite(shares) || (shares ?? -1) < 0
        || Math.abs((shares ?? 0) - asset.shares) > 1e-12) {
        allPositionPricesKnown = false;
      }
      if (saved && storedPosition && Number.isFinite(shares) && (shares ?? -1) >= 0) {
        holdings[asset.ticker] = {
          ticker: asset.ticker,
          shares: shares!,
          provenance: "USER_MANUAL",
          enteredAt: saved.savedAt,
          version: saved.savedAt,
        };
      }
      if (metadata && typeof price === "number") {
        quotes[asset.ticker] = {
          ticker: asset.ticker,
          price,
          asOf: metadata.asOf,
          enteredAt: metadata.enteredAt,
          provenance: metadata.provenance,
          freshnessConfirmed: metadata.freshnessConfirmed,
          simulated: metadata.provenance === "SIMULATED",
        };
      }
      if ((shares ?? 0) > 0) {
        const quoteAgeMs = metadata?.asOf ? Date.now() - Date.parse(metadata.asOf) : Number.NaN;
        if (!Number.isFinite(price) || (price ?? 0) <= 0 || !metadata?.asOf || !metadata.enteredAt
          || metadata.provenance === "SIMULATED" || !metadata.freshnessConfirmed
          || !Number.isFinite(policy?.maxQuoteAgeMs) || !Number.isFinite(quoteAgeMs)
          || quoteAgeMs < 0 || quoteAgeMs > (policy?.maxQuoteAgeMs ?? -1)) {
          allPositionPricesKnown = false;
        } else {
          positionValue += shares! * price!;
          if (/^BTC(?:$|[-./])/i.test(asset.ticker)) btcMarketValue += shares! * price!;
        }
      }
    }

    const level = options.engineResult?.killSwitchLevel;
    const nowMs = Date.now();
    const sessionStartMs = policy?.sessionStartAt ? Date.parse(policy.sessionStartAt) : Number.NaN;
    const sessionEndMs = policy?.sessionEndAt ? Date.parse(policy.sessionEndAt) : Number.NaN;
    const sessionIsCurrent = Number.isFinite(sessionStartMs) && Number.isFinite(sessionEndMs)
      && sessionStartMs <= nowMs && nowMs <= sessionEndMs;
    const sessionTrades = sessionIsCurrent ? options.tradeLog.filter(record => {
      const timestamp = Date.parse(record.date);
      return Number.isFinite(timestamp) && timestamp >= sessionStartMs && timestamp <= nowMs;
    }) : [];
    const state: GlobalRiskState = {
      asOf: new Date().toISOString(),
      killSwitchLevel: typeof level === "number" ? level : null,
      killSwitchActive: typeof level === "number" ? level >= 4 : null,
      motorVersion: options.engineResult?.engineVersion ?? null,
      motorState: !options.engineResult || !options.marketData || !saved || !allPositionPricesKnown
        ? "UNKNOWN" : options.staleDataBlock || options.apiError ? "STALE" : "READY",
      portfolioVersion: saved?.savedAt ?? "",
      portfolioFreshnessConfirmed,
      duplicateHoldingTickers,
      quotes,
      holdings,
      cash: saved && cashMatchesCurrent ? {
        available: options.portfolioCash.operational + options.portfolioCash.defensive,
        defensiveLiquidity: options.portfolioCash.defensive,
        currency: "EUR",
        provenance: "USER_MANUAL",
        enteredAt: saved.savedAt,
        version: saved.savedAt,
      } : null,
      managedNav: saved && allPositionPricesKnown
        ? positionValue + options.portfolioCash.operational + options.portfolioCash.defensive
        : null,
      aggregateBtcMarketValue: saved && allPositionPricesKnown ? btcMarketValue : null,
      sessionBuyUsedEur: sessionIsCurrent
        ? sessionTrades.filter(record => record.action === "BUY").reduce((sum, record) => sum + record.totalCost, 0)
        : null,
      sessionSellUsedEur: sessionIsCurrent
        ? sessionTrades.filter(record => record.action === "SELL").reduce((sum, record) => sum + record.totalCost, 0)
        : null,
    };
    return { state, policy };
  };

  const authorizePendingTrade = () => {
    if (!pendingTrade) return;
    const { state, policy } = buildOrderGuardSnapshot();
    const intent: OrderIntent = {
      idempotencyKey: pendingTrade.proposalId,
      origin: pendingTrade.origin,
      action: pendingTrade.action,
      ticker: pendingTrade.ticker,
      shares: pendingTrade.suggestedShares,
      price: pendingTrade.suggestedPrice,
      allCashExplicitlyConfirmed: pendingTrade.origin !== "ALL_CASH" || allCashConfirmed,
      proposedAt: pendingTrade.proposedAt,
      strategyVersion: options.engineResult?.engineVersion ?? null,
      expectedPortfolioVersion: state.portfolioVersion,
    };
    setOrderAuthorization(authorizeOrderIntent(intent, state, policy, {
      now: new Date().toISOString(),
      maxQuoteAgeMs: policy?.maxQuoteAgeMs ?? null,
      executionEnabled,
    }));
  };

  const confirmTradeExecution = () => {
    // FASE 0: con la ejecución congelada no se registra ningún fill.
    if (!executionEnabled) return;
    if (!pendingTrade || !orderAuthorization?.authorized || !externalExecutionReported || !externalFillExecutedAt
      || !Number.isFinite(Date.parse(externalFillExecutedAt)) || Date.parse(externalFillExecutedAt) > Date.now()
      || !Number.isFinite(execShares) || !Number.isFinite(execPrice) || execShares <= 0 || execPrice <= 0) return;
    const { ticker, name, action, source } = pendingTrade;
    const totalCost = execShares * execPrice;
    const authorizedIntent = orderAuthorization.intent;
    const { state: currentRiskState, policy } = buildOrderGuardSnapshot();
    const recheck = authorizeOrderIntent(authorizedIntent, currentRiskState, policy, {
      now: new Date().toISOString(),
      maxQuoteAgeMs: policy?.maxQuoteAgeMs ?? null,
      expectedPolicyFingerprint: orderAuthorization.policyFingerprint,
      executionEnabled,
    });
    if (!recheck.authorized) {
      setOrderAuthorization(recheck);
      window.alert(`Autorización vencida o inválida: ${recheck.reasons.join(", ")}`);
      return;
    }
    if (authorizedIntent.origin === "ALL_CASH" && !allCashConfirmed) {
      window.alert("ALL_CASH requiere confirmación expresa.");
      return;
    }
    const fillErrors = validateAuthorizedFill(authorizedIntent, { shares: execShares, price: execPrice }, currentRiskState);
    if (fillErrors.length > 0) {
      window.alert(`Fill no conciliado: ${fillErrors.join(", ")}. No se modificó la cartera.`);
      return;
    }
    const currentHolding = options.portfolio.assets.find(asset => asset.ticker === ticker)?.shares;
    if (!Number.isFinite(currentHolding) || (action === "SELL" && execShares > (currentHolding ?? 0))) {
      window.alert("Fill rechazado: participaciones insuficientes o desconocidas. No se modificó la cartera.");
      return;
    }

    if (action === "BUY") {
      const shortfall = totalCost - options.portfolioCash.operational;
      if (shortfall > options.portfolioCash.defensive + 1e-9) {
        window.alert(
          `Fondos insuficientes para registrar la compra.\n\n` +
          `Coste: €${totalCost.toFixed(2)}\n` +
          `Caja operativa: €${options.portfolioCash.operational.toFixed(2)}\n` +
          `Liquidez defensiva: €${options.portfolioCash.defensive.toFixed(2)}\n\n` +
          `Transfiere liquidez defensiva a la caja del bróker antes de ejecutar.`
        );
        return;
      }
    }

    options.setPortfolio(prev => ({
      ...prev,
      assets: prev.assets.map(asset => {
        if (asset.ticker !== ticker) return asset;
        if (action === "BUY") {
          const newShares = asset.shares + execShares;
          const newAvg = newShares > 0
            ? (asset.shares * asset.avgPrice + execShares * execPrice) / newShares
            : execPrice;
          return { ...asset, shares: newShares, avgPrice: Math.round(newAvg * 100) / 100 };
        }
        return { ...asset, shares: asset.shares - execShares };
      }),
    }));

    if (action === "BUY") {
      options.setPortfolioCash(prev => {
        const fromOperational = Math.min(prev.operational, totalCost);
        const fromDefensive = Math.round((totalCost - fromOperational) * 100) / 100;
        const newDefensive = Math.max(0, Math.round((prev.defensive - fromDefensive) * 100) / 100);
        if (fromDefensive > 0) {
          try { localStorage.setItem("olympus_defensive_liq", String(newDefensive)); } catch { /* best-effort */ }
        }
        return {
          operational: Math.round((prev.operational - fromOperational) * 100) / 100,
          defensive: newDefensive,
        };
      });
    } else {
      options.setPortfolioCash(prev => ({ ...prev, operational: Math.round((prev.operational + totalCost) * 100) / 100 }));
    }

    const record: TradeRecord = {
      id: `${Date.now()}-${ticker}`,
      date: new Date().toISOString(),
      ticker,
      name,
      action,
      shares: execShares,
      priceExecuted: execPrice,
      totalCost,
      source,
      regime: options.engineResult?.regime ?? "UNKNOWN",
      lifecycle: "FILL_RECORDED_RECONCILED",
      authorizationId: authorizedIntent.idempotencyKey,
      proposalOrigin: authorizedIntent.origin,
      externalExecutedAt: new Date(externalFillExecutedAt).toISOString(),
      reportedBy: "USER",
    };
    const newLog = [record, ...options.tradeLog];
    options.setTradeLog(newLog);
    try { localStorage.setItem("olympus_trade_log", JSON.stringify(newLog.slice(0, 200))); } catch { /* best-effort */ }
    if (source === "REBALANCE") options.onRebalanceFill();
    reset();
  };

  const cancelPendingTrade = () => reset();

  return {
    executionEnabled,
    pendingTrade,
    execPrice,
    execShares,
    orderAuthorization,
    allCashConfirmed,
    portfolioFreshnessConfirmed,
    externalExecutionReported,
    externalFillExecutedAt,
    cashReserve: options.portfolioCash.operational,
    proposeRebalance: proposal => propose({
      ticker: proposal.ticker,
      name: proposal.name,
      action: proposal.action,
      suggestedShares: proposal.suggestedShares,
      suggestedPrice: proposal.suggestedPrice,
      source: proposal.source,
      origin: rebalanceOrderOrigin(proposal.action, proposal.allCash),
    }),
    proposeSmartDca: proposal => propose({
      ticker: proposal.ticker,
      name: proposal.name,
      action: proposal.action,
      suggestedShares: proposal.suggestedShares,
      suggestedPrice: proposal.suggestedPrice,
      source: proposal.source,
      origin: smartDcaOrderOrigin(proposal.actionType, proposal.attackMode, proposal.ticker),
    }),
    authorizePendingTrade,
    confirmTradeExecution,
    cancelPendingTrade,
    setExecPrice,
    setExecShares,
    setAllCashConfirmed,
    setPortfolioFreshnessConfirmed,
    setExternalExecutionReported,
    setExternalFillExecutedAt,
  };
}

export type { Asset };
