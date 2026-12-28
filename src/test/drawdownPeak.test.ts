// ============================================================
// Drawdown del backtest — contrato único contra el pico observado
// ============================================================
import { describe, test, expect } from "vitest";
import { runBacktest } from "../core/backtest/backtestEngine";
import { computeUnifiedDrawdown, reconcileHighWaterMark } from "../core/risk/drawdown";

function syntheticInput(days = 900) {
  const closes: Record<string, number[]> = {};
  for (const t of ["BTC-EUR", "EMXC.DE", "PPFB.DE", "URNU.DE", "VVSM.DE", "0P00000WLG.F"]) {
    const arr: number[] = [];
    let p = 100;
    for (let i = 0; i < days; i++) {
      const inCrash = i >= 500 && i < 560;
      const drift = inCrash ? -0.012 : 0.0008;
      const noise = Math.sin(i * 1.7) * 0.002 + Math.cos(i * 0.9) * 0.0015;
      p *= 1 + drift + noise;
      arr.push(p);
    }
    closes[t] = arr;
  }
  const series = (v: number) => Array(days).fill(v);
  return {
    closesHistory: closes,
    macroHistory: {
      vix: series(16), yieldSpread: series(0.8), creditSpread: series(2.5),
      erpValue: series(0.03), avgCorrelation: series(0.35),
    },
    lookbackDays: 252, rebalanceDays: 21, initialCapital: 10_000,
    transactionCostBps: 15, useDynamicCovariance: false, periodsPerYear: 365,
  };
}

describe("drawdown del backtest contra el pico observado", () => {
  test("cada registro cumple el contrato único contra el máximo causal (pico no decrece)", () => {
    const bt = runBacktest(syntheticInput());
    let peak = -Infinity;
    for (const rec of bt.dailyRecords) {
      if (rec.portfolioValue > peak) peak = rec.portfolioValue;
      const expected = computeUnifiedDrawdown({ currentTotal: rec.portfolioValue, hwm: peak });
      expect(rec.drawdown).toBeCloseTo(expected, 10);
      expect(rec.drawdown).toBeLessThanOrEqual(0);
    }
    // Hay al menos una caída real registrada (el crash sintético)
    expect(Math.min(...bt.dailyRecords.map(r => r.drawdown))).toBeLessThan(-0.05);
  });

  test("caso sintético de pico fantasma: el pico reconciliado es el máximo observado", () => {
    const observedTotals = [21_910, 20_800, 20_451];
    const r = reconcileHighWaterMark({
      storedHwm: 24_900,            // pico fantasma guardado
      currentTotal: 20_451,
      netContributions: 23_000,
      observedTotals,
    });
    expect(r.action).toBe("phantom_corrected");
    expect(r.hwm).toBe(Math.max(...observedTotals)); // 21.910

    // Drawdown contra el pico reconciliado vs contra el fantasma
    const ddReconciled = computeUnifiedDrawdown({ currentTotal: 20_451, hwm: r.hwm });
    const ddPhantom = computeUnifiedDrawdown({ currentTotal: 20_451, hwm: 24_900 });
    expect(ddReconciled).toBeCloseTo(20_451 / 21_910 - 1, 12);   // ≈ −6,66%
    expect(ddPhantom).toBeCloseTo(20_451 / 24_900 - 1, 12);      // ≈ −17,87%
    expect(Math.abs(ddReconciled)).toBeLessThan(0.10);
    expect(Math.abs(ddPhantom)).toBeGreaterThan(0.15);
  });
});
