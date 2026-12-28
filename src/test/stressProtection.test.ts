// ============================================================
// Protección en escenarios de estrés sintéticos (sin optimizar nada)
// ============================================================
import { describe, test, expect } from "vitest";
import { runBacktest, type BacktestInput } from "../core/backtest/backtestEngine";
import { ASSETS } from "../lib/constants";

const LOOK = 252, CALM = 220, CRASH = 80, REC = 120;
const N = LOOK + CALM + CRASH + REC;

type Kind = "panic" | "grind";

function syntheticStress(kind: Kind): BacktestInput {
  const drift: Record<string, number> = kind === "panic"
    ? { "BTC-EUR": -0.016, "VVSM.DE": -0.014, "EMXC.DE": -0.012, "URNU.DE": -0.012, "0P00000WLG.F": -0.010, "PPFB.DE": -0.004 }
    : { "BTC-EUR": -0.006, "VVSM.DE": -0.005, "EMXC.DE": -0.0045, "URNU.DE": -0.0045, "0P00000WLG.F": -0.004, "PPFB.DE": -0.0015 };

  const closes: Record<string, number[]> = {};
  ASSETS.forEach((t, k) => {
    const arr: number[] = [];
    let p = 100;
    for (let i = 0; i < N; i++) {
      let d = 0.0006;
      if (i >= LOOK + CALM && i < LOOK + CALM + CRASH) d = drift[t];
      else if (i >= LOOK + CALM + CRASH) d = 0.002;
      const noise = Math.sin(i * 1.3 + k) * 0.0008 + Math.cos(i * 0.7 + k * 2) * 0.0006;
      p *= 1 + d + noise;
      arr.push(p);
    }
    closes[t] = arr;
  });

  const vix: number[] = [], credit: number[] = [], move: number[] = [],
        dxy: number[] = [], btcVol: number[] = [], ys: number[] = [];
  for (let i = 0; i < N; i++) {
    let v = 16, c = 2.2, m = 100, bv = 0.5, y = 0.5;
    if (kind === "panic") {
      const cs = LOOK + CALM, ce = LOOK + CALM + CRASH;
      if (i >= cs && i < ce) {
        const k = Math.min(1, (i - cs) / 15);
        v = 16 + 64 * k; c = 2.2 + 5.8 * k; m = 100 + 80 * k; bv = 0.5 + 0.7 * k; y = 0.5 - 1.3 * k;
      } else if (i >= ce) {
        const k = Math.min(1, (i - ce) / 40);
        v = 70 - 40 * k; c = 8 - 4 * k; m = 180 - 60 * k; bv = 1.2 - 0.5 * k; y = -0.8 + 0.8 * k;
      }
    }
    vix.push(v); credit.push(c); move.push(m); dxy.push(0); btcVol.push(bv); ys.push(y);
  }

  return {
    closesHistory: closes,
    macroHistory: { vix, yieldSpread: ys, creditSpread: credit, move, dxyTrend: dxy, btcVol },
    lookbackDays: LOOK, rebalanceDays: 21, initialCapital: 10_000,
    transactionCostBps: 15, periodsPerYear: 365,
  };
}

function crashWindowStats(bt: ReturnType<typeof runBacktest>) {
  const seg = bt.dailyRecords.slice(CALM, CALM + CRASH);
  const exposures = seg.map(r => ASSETS.reduce((s, t) => s + (r.allocations[t] ?? 0), 0));
  return {
    avgExposure: exposures.reduce((a, b) => a + b, 0) / exposures.length,
    minExposure: Math.min(...exposures),
    maxDrawdownInWindow: Math.min(...seg.map(r => r.drawdown)),
  };
}

describe("protección en estrés sintético", () => {
  test("pánico (VIX 80 + crédito 8): el perfil con capas defensivas cae mucho menos que CORE sin ellas", () => {
    const input = syntheticStress("panic");
    const legacy = runBacktest(input);
    const core = runBacktest({ ...input, coreMode: true });
    expect(legacy.metrics.maxDrawdown).toBeGreaterThan(core.metrics.maxDrawdown + 0.05);
    const s = crashWindowStats(legacy);
    expect(s.minExposure).toBeLessThan(0.10);
    expect(s.maxDrawdownInWindow).toBeLessThan(-0.10);
  });

  test("goteo bajista sin pico de VIX: el Kill Switch por drawdown reduce la caída frente al mismo motor sin KS", () => {
    const input = syntheticStress("grind");
    const withKs = runBacktest(input);
    const withoutKs = runBacktest({ ...input, portfolioDrawdownOverride: () => 0 });
    expect(withKs.metrics.maxDrawdown).toBeGreaterThan(withoutKs.metrics.maxDrawdown + 0.005);
    const a = crashWindowStats(withKs);
    const b = crashWindowStats(withoutKs);
    expect(a.avgExposure).toBeLessThan(b.avgExposure);
    expect(a.minExposure).toBeLessThanOrEqual(b.minExposure);
  });
});
