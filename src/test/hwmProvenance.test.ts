// ============================================================
// P5 · El monitor MUESTRA el pico crudo y el reconciliado, y no los cambia
// en silencio. Esta prueba fija el contrato: el drawdown sigue midiéndose
// contra el HWM persistido; la reconciliación es solo informativa.
// ============================================================
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HWM_STORAGE_KEY } from "@/core/risk/drawdown";
import { DAILY_SNAPSHOTS_KEY } from "@/core/persistence/portfolioStorage";
import { getLiveMonitor, resetLiveMonitor } from "@/core/monitor/liveMonitor";

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
  resetLiveMonitor();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("trazabilidad del pico (sin aplicar la reconciliación)", () => {
  it("expone crudo y reconciliado con su origen", () => {
    localStorage.setItem(HWM_STORAGE_KEY, "20000");
    localStorage.setItem(DAILY_SNAPSHOTS_KEY, JSON.stringify([
      { date: "2026-12-10", portfolioValue: 12_000 },
      { date: "2026-12-11", portfolioValue: 13_000 },
    ]));

    const monitor = getLiveMonitor();
    monitor.syncPortfolio({
      positions: [{ ticker: "0P00000WLG.F", shares: 120, avgPrice: 100, price: 100 }],
      cash: 0,
    });

    const provenance = monitor.getState().hwmProvenance;
    expect(provenance).not.toBeNull();
    expect(provenance!.raw).toBe(20_000);
    expect(provenance!.reconciled).toBe(13_000);
    expect(provenance!.action).toBe("phantom_corrected");
    expect(provenance!.observedPeak).toBe(13_000);
    expect(provenance!.informationalOnly).toBe(true);
    expect(provenance!.source).toContain("olympus_hwm_v2");
  });

  it("el drawdown sigue usando el HWM crudo (no se reduce solo)", () => {
    localStorage.setItem(HWM_STORAGE_KEY, "20000");
    localStorage.setItem(DAILY_SNAPSHOTS_KEY, JSON.stringify([
      { date: "2026-12-10", portfolioValue: 12_000 },
    ]));

    const monitor = getLiveMonitor();
    monitor.syncPortfolio({
      positions: [{ ticker: "0P00000WLG.F", shares: 120, avgPrice: 100, price: 100 }],
      cash: 0,
    });

    // 12.000 € contra un pico de 20.000 € = 40% de caída (el monitor guarda la
    // magnitud en positivo). Si alguien aplica la reconciliación sin prueba,
    // este número bajaría a 7,7% y el test falla.
    expect(monitor.getState().drawdown.currentDrawdown).toBeCloseTo(0.4, 10);
    expect(monitor.getState().drawdown.peakEquity).toBe(20_000);
  });

  it("sin HWM persistido no inventa un pico", () => {
    const monitor = getLiveMonitor();
    monitor.syncPortfolio({
      positions: [{ ticker: "0P00000WLG.F", shares: 100, avgPrice: 100, price: 100 }],
      cash: 0,
    });
    expect(monitor.getState().drawdown.peakEquity).toBe(10_000);
    expect(monitor.getState().drawdown.currentDrawdown).toBe(0);
  });
});
