import React from "react";
import type { OrderExecutionWorkflow } from "@/core/execution/useOrderExecutionWorkflow";
import type { OrderAction } from "@/core/execution/globalOrderGuard";

export function OrderProposalButton({
  onClick,
  tone = "blue",
  label = "Ver propuesta",
}: {
  onClick: () => void;
  tone?: "blue" | "green";
  label?: string;
}) {
  const palette = tone === "green"
    ? { background: "#052e16", color: "#4ade80", border: "1px solid #16a34a" }
    : { background: "#1e3a5f", color: "#60a5fa", border: "1px solid #3b82f6" };
  return (
    <button onClick={onClick} style={{
      ...palette, borderRadius: 4, padding: "0.2rem 0.5rem", cursor: "pointer",
      fontSize: "0.72rem", whiteSpace: "nowrap",
    }}>
      {label}
    </button>
  );
}

export function RebalanceProposalButton({
  workflow,
  ticker,
  action,
  suggestedShares,
  suggestedPrice,
  allCash,
  label,
}: {
  workflow: Pick<OrderExecutionWorkflow, "proposeRebalance">;
  ticker: string;
  action: OrderAction;
  suggestedShares: number;
  suggestedPrice: number;
  allCash: boolean;
  label?: string;
}) {
  return <OrderProposalButton tone="blue" label={label} onClick={() => workflow.proposeRebalance({
    ticker, name: ticker, action, suggestedShares, suggestedPrice,
    source: "REBALANCE", allCash,
  })} />;
}

export function SmartDcaProposalButton({
  workflow,
  ticker,
  name,
  suggestedShares,
  suggestedPrice,
  actionType,
  attackMode,
  label,
}: {
  workflow: Pick<OrderExecutionWorkflow, "proposeSmartDca">;
  ticker: string;
  name: string;
  suggestedShares: number;
  suggestedPrice: number;
  actionType: string;
  attackMode: boolean;
  label?: string;
}) {
  return <OrderProposalButton tone="green" label={label} onClick={() => workflow.proposeSmartDca({
    ticker, name, action: "BUY", suggestedShares, suggestedPrice,
    source: "DCA", actionType, attackMode,
  })} />;
}

export function OrderExecutionDialog({
  workflow,
  defensiveLiquidity,
}: {
  workflow: OrderExecutionWorkflow;
  defensiveLiquidity: number;
}) {
  const pendingTrade = workflow.pendingTrade;
  if (!pendingTrade) return null;
  const decision = workflow.orderAuthorization;
  const authorized = decision?.authorized === true;
  const canReportFill = authorized && workflow.externalExecutionReported;
  const estimatedFillTotal = workflow.execPrice * workflow.execShares;
  // FASE 0: propuesta en modo auditoría cuando la ejecución está congelada.
  const frozen = !workflow.executionEnabled;

  return (
    <div style={{
      position: "fixed", inset: 0, background: "rgba(0,0,0,0.75)",
      display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999,
    }}>
      <div style={{ background: "#1e293b", borderRadius: 12, padding: 28, width: 560, maxWidth: "94vw", border: "1px solid #3b82f6" }}>
        <h3 style={{ color: "#60a5fa", marginBottom: 16, fontSize: "1rem" }}>
          Propuesta Olympus · {pendingTrade.origin}{frozen ? " · NO EJECUTABLE" : ""}
        </h3>
        {frozen && (
          <div role="status" style={{
            background: "#450a0a", border: "1px solid #dc2626", color: "#fecaca",
            padding: 10, borderRadius: 6, fontSize: "0.78rem", marginBottom: 12, fontWeight: 600,
          }}>
            🔒 Ejecución congelada (EXECUTION_ENABLED = false). La propuesta se calcula y se muestra,
            pero no es ejecutable y no se registra ningún fill.
          </div>
        )}
        <div style={{ color: "#fbbf24", fontSize: "0.78rem", marginBottom: 10 }}>
          Esta propuesta no está ejecutada. La autorización solo permite una ejecución externa; el fill se registra después.
        </div>
        <label style={{ display: "block", color: "#cbd5e1", fontSize: "0.78rem", marginBottom: 10 }}>
          <input type="checkbox" checked={workflow.portfolioFreshnessConfirmed}
            onChange={e => workflow.setPortfolioFreshnessConfirmed(e.target.checked)} />
          Confirmo que las posiciones y caja persistidas reflejan mi cartera actual.
        </label>
        <div style={{ background: "#0f172a", borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: "0.85rem" }}>
          <div style={{ color: "#94a3b8", marginBottom: 4 }}>Motor sugería:</div>
          <div style={{ color: "#e2e8f0", fontWeight: 600 }}>
            {pendingTrade.action} {pendingTrade.suggestedShares} × {pendingTrade.ticker} @ €{pendingTrade.suggestedPrice.toFixed(2)}
          </div>
          <div style={{ color: "#475569", fontSize: "0.72rem", marginTop: 2 }}>
            Coste estimado: €{(pendingTrade.suggestedShares * pendingTrade.suggestedPrice).toFixed(2)}
          </div>
        </div>
        {pendingTrade.origin === "ALL_CASH" && (
          <label style={{ display: "block", color: "#fecaca", fontSize: "0.8rem", marginBottom: 12 }}>
            <input type="checkbox" checked={workflow.allCashConfirmed}
              onChange={e => workflow.setAllCashConfirmed(e.target.checked)} />
            Confirmo expresamente la propuesta ALL_CASH.
          </label>
        )}
        <button onClick={workflow.authorizePendingTrade} disabled={frozen} style={{
          width: "100%", background: frozen ? "#374151" : "#1d4ed8", color: "white", border: 0,
          borderRadius: 6, padding: 9, marginBottom: 8,
          cursor: frozen ? "not-allowed" : "pointer",
        }}>
          Validar pretrade con guard global
        </button>
        {decision && (
          <div role="status" style={{
            background: authorized ? "#052e16" : "#450a0a",
            color: authorized ? "#86efac" : "#fecaca",
            padding: 9, borderRadius: 6, fontSize: "0.75rem", marginBottom: 10,
          }}>
            {authorized
              ? `AUTORIZADA para ejecución externa · política ${decision.policyVersion}`
              : `NO AUTORIZADA · ${decision.reasons.join(", ")}`}
          </div>
        )}
        {authorized && (
          <label style={{ display: "block", color: "#cbd5e1", fontSize: "0.78rem", marginBottom: 10 }}>
            <input type="checkbox" checked={workflow.externalExecutionReported}
              onChange={e => workflow.setExternalExecutionReported(e.target.checked)} />
            Confirmo que la operación se ejecutó externamente y reporto el fill real.
          </label>
        )}
        {canReportFill && (
          <div style={{ marginBottom: 12 }}>
            <label style={{ fontSize: "0.78rem", color: "#94a3b8", display: "block", marginBottom: 4 }}>
              Fecha y hora real de ejecución externa
            </label>
            <input type="datetime-local" value={workflow.externalFillExecutedAt}
              onChange={e => workflow.setExternalFillExecutedAt(e.target.value)}
              style={{ width: "100%", boxSizing: "border-box", background: "#0f172a", border: "1px solid #f59e0b", color: "#fbbf24", borderRadius: 6, padding: "8px 12px", fontSize: "0.9rem" }} />
          </div>
        )}
        <div style={{ marginBottom: 12 }}>
          <label style={{ fontSize: "0.78rem", color: "#94a3b8", display: "block", marginBottom: 4 }}>
            Precio del fill externo (EUR por participación)
          </label>
          <input type="number" value={workflow.execPrice} step="0.01" min={0}
            disabled={!canReportFill}
            onChange={e => workflow.setExecPrice(Number(e.target.value))}
            style={{ width: "100%", boxSizing: "border-box", background: "#0f172a", border: "1px solid #f59e0b", color: "#fbbf24", borderRadius: 6, padding: "8px 12px", fontSize: "0.9rem" }} />
        </div>
        <div style={{ marginBottom: 16 }}>
          <label style={{ fontSize: "0.78rem", color: "#94a3b8", display: "block", marginBottom: 4 }}>
            Participaciones realmente {pendingTrade.action === "BUY" ? "compradas" : "vendidas"}
          </label>
          <input type="number" value={workflow.execShares}
            step={pendingTrade.ticker === "BTC-EUR" ? "0.000001" : "1"} min={0}
            disabled={!canReportFill}
            onChange={e => workflow.setExecShares(Number(e.target.value))}
            style={{ width: "100%", boxSizing: "border-box", background: "#0f172a", border: "1px solid #f59e0b", color: "#fbbf24", borderRadius: 6, padding: "8px 12px", fontSize: "0.9rem" }} />
        </div>
        {workflow.execPrice > 0 && workflow.execShares > 0 && (
          <div style={{ background: "#052e16", borderRadius: 6, padding: "8px 12px", marginBottom: 14, fontSize: "0.82rem" }}>
            <div style={{ color: "#4ade80" }}>
              Total {pendingTrade.action === "BUY" ? "gastado" : "recibido"}: <strong>€{estimatedFillTotal.toFixed(2)}</strong>
            </div>
            <div style={{ color: "#166534", fontSize: "0.72rem", marginTop: 2 }}>
              CashReserve {pendingTrade.action === "BUY" ? "bajará" : "subirá"} a €{pendingTrade.action === "BUY"
                ? Math.max(0, workflow.cashReserve - estimatedFillTotal).toFixed(2)
                : (workflow.cashReserve + estimatedFillTotal).toFixed(2)}
              {pendingTrade.action === "BUY" && defensiveLiquidity > 0
                ? ` · Liquidez defensiva disponible: €${defensiveLiquidity.toFixed(2)}` : ""}
            </div>
          </div>
        )}
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={workflow.confirmTradeExecution}
            disabled={frozen || !authorized || !workflow.externalExecutionReported || !workflow.externalFillExecutedAt
              || !Number.isFinite(Date.parse(workflow.externalFillExecutedAt))
              || Date.parse(workflow.externalFillExecutedAt) > Date.now()
              || workflow.execPrice <= 0 || workflow.execShares <= 0}
            style={{ flex: 1, background: !frozen && authorized && workflow.execPrice > 0 && workflow.execShares > 0 ? "#16a34a" : "#374151", color: "white", border: "none", borderRadius: 6, padding: 10, cursor: !frozen && authorized ? "pointer" : "not-allowed", fontWeight: 700, fontSize: "0.85rem" }}>
            Registrar fill conciliado
          </button>
          <button onClick={workflow.cancelPendingTrade}
            style={{ background: "#374151", color: "#9ca3af", border: "none", borderRadius: 6, padding: "10px 16px", cursor: "pointer", fontSize: "0.85rem" }}>
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
}
