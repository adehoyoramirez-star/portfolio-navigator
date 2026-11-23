import { describe, it, expect, beforeEach } from "vitest";
import { computeUnifiedDrawdown, reconcileHighWaterMark, HWM_RECONCILE_TOLERANCE } from "@/core/risk/drawdown";
import { reconcilePersistedHwm } from "@/core/risk/hwmReconcile";
import { computeTailRiskOverlay } from "@/core/risk/tailRisk";

beforeEach(() => {
  localStorage.clear();
});

describe("reconcileHighWaterMark — pico contra evidencia histórica", () => {
  it("inicializa el HWM cuando no existe", () => {
    const r = reconcileHighWaterMark({ storedHwm: 0, currentTotal: 20_451 });
    expect(r.action).toBe("initialized");
    expect(r.hwm).toBe(20_451);
  });

  it("sube el HWM cuando el NAV marca un nuevo máximo", () => {
    const r = reconcileHighWaterMark({ storedHwm: 19_000, currentTotal: 21_910, observedTotals: [20_000] });
    expect(r.action).toBe("raised");
    expect(r.hwm).toBe(21_910);
  });

  it("no toca un HWM coherente con el histórico", () => {
    const r = reconcileHighWaterMark({
      storedHwm: 21_910,
      currentTotal: 20_451,
      netContributions: 23_000,
      observedTotals: [21_910, 20_800, 20_451],
    });
    expect(r.action).toBe("unchanged");
    expect(r.hwm).toBe(21_910);
  });

  it("corrige el pico fantasma del caso real (24.900 con histórico máximo 21.910)", () => {
    const r = reconcileHighWaterMark({
      storedHwm: 24_900,
      currentTotal: 20_451,
      netContributions: 23_000,
      observedTotals: [21_910, 20_800, 20_451],
    });
    expect(r.action).toBe("phantom_corrected");
    expect(r.hwm).toBe(21_910);
    expect(r.reason).toContain("supera el mayor NAV observado");
  });

  it("NO corrige sin evidencia histórica (no se borra un pico legítimo)", () => {
    const r = reconcileHighWaterMark({ storedHwm: 24_900, currentTotal: 20_451, netContributions: 23_000 });
    expect(r.action).toBe("unchanged");
    expect(r.hwm).toBe(24_900);
  });

  it("NO corrige si las aportaciones corroboran el pico", () => {
    const r = reconcileHighWaterMark({
      storedHwm: 23_500,
      currentTotal: 20_451,
      netContributions: 23_000,
      observedTotals: [23_400, 21_000],
    });
    expect(r.action).toBe("unchanged");
    expect(r.hwm).toBe(23_500);
  });

  it("con NAV no disponible no modifica el pico", () => {
    const r = reconcileHighWaterMark({ storedHwm: 21_000, currentTotal: 0, observedTotals: [20_000] });
    expect(r.action).toBe("unchanged");
    expect(r.hwm).toBe(21_000);
  });

  it("la tolerancia por defecto es del 5% (margen muestral diario)", () => {
    expect(HWM_RECONCILE_TOLERANCE).toBeCloseTo(0.05, 10);
  });
});

describe("Kill Switch alimentado por el pico reconciliado", () => {
  const tail = (drawdown: number) =>
    computeTailRiskOverlay({ drawdown, vix: 0, creditSpread: 0, stressScore: 0 });

  it("sin reconciliar el HWM fantasma dispara L2; con el pico corregido queda en L0", () => {
    const current = 20_451;
    const stored = 24_900;
    const observed = [21_910, 20_800, 20_451];

    const rawDd = computeUnifiedDrawdown({ currentTotal: current, hwm: stored });
    const peak = reconcileHighWaterMark({
      storedHwm: stored,
      currentTotal: current,
      netContributions: 23_000,
      observedTotals: observed,
    }).hwm;
    const fixedDd = computeUnifiedDrawdown({ currentTotal: current, hwm: peak });

    expect(Math.abs(rawDd)).toBeGreaterThan(0.15);      // −17,9%: pide vender
    expect(tail(rawDd).killSwitchLevel).toBe(2);
    expect(Math.abs(fixedDd)).toBeLessThan(0.10);       // −6,7%: sin trigger
    expect(tail(fixedDd).killSwitchLevel).toBe(0);
    expect(tail(fixedDd).overlay).toBe(1);
  });

  it("un pico legítimo conserva su nivel de Kill Switch", () => {
    const current = 17_250;
    const stored = 21_910;
    const peak = reconcileHighWaterMark({
      storedHwm: stored,
      currentTotal: current,
      netContributions: 23_000,
      observedTotals: [21_910, 20_800, current],
    }).hwm;
    const dd = computeUnifiedDrawdown({ currentTotal: current, hwm: peak });
    expect(peak).toBe(stored);
    expect(tail(dd).killSwitchLevel).toBeGreaterThan(0);
  });
});

describe("reconcilePersistedHwm — persistencia e idempotencia", () => {
  it("escribe el HWM corregido y reporta el valor anterior", () => {
    localStorage.setItem("olympus_hwm_v2", "24900");
    localStorage.setItem(
      "olympus_daily_snapshots_v1",
      JSON.stringify([
        { date: "2026-11-20", portfolioValue: 21_910 },
        { date: "2026-11-21", portfolioValue: 20_800 },
      ]),
    );

    const r = reconcilePersistedHwm({ currentTotal: 20_451, netContributions: 23_000 });
    expect(r.changed).toBe(true);
    expect(r.previousHwm).toBe(24_900);
    expect(r.hwm).toBe(21_910);
    expect(localStorage.getItem("olympus_hwm_v2")).toBe("21910");
  });

  it("la segunda pasada no escribe nada (idempotente)", () => {
    localStorage.setItem("olympus_hwm_v2", "24900");
    localStorage.setItem("olympus_daily_snapshots_v1", JSON.stringify([{ portfolioValue: 21_910 }]));
    reconcilePersistedHwm({ currentTotal: 20_451, netContributions: 23_000 });
    const second = reconcilePersistedHwm({ currentTotal: 20_451, netContributions: 23_000 });
    expect(second.changed).toBe(false);
    expect(second.action).toBe("unchanged");
  });

  it("ignora snapshots corruptos sin lanzar", () => {
    localStorage.setItem("olympus_hwm_v2", "21910");
    localStorage.setItem("olympus_daily_snapshots_v1", "{no-es-json");
    const r = reconcilePersistedHwm({ currentTotal: 20_451, netContributions: 23_000 });
    expect(r.changed).toBe(false);
    expect(r.hwm).toBe(21_910);
  });
});
