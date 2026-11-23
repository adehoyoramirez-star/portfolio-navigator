import { describe, it, expect } from "vitest";
import { computeRealDrawdown } from "@/core/risk/drawdown";

describe("computeRealDrawdown — pérdida real sin HWM", () => {
  it("caso real: patrimonio 20.451 € sobre 23.000 € aportados → −11,1%", () => {
    const r = computeRealDrawdown({ currentTotal: 20451, netContributions: 23000 });
    expect(r.available).toBe(true);
    expect(r.amount).toBeCloseTo(-2549, 6);
    expect(r.pct).toBeCloseTo(-0.110826, 5);
  });

  it("no depende de ningún pico: mismo aportado → mismo resultado", () => {
    const a = computeRealDrawdown({ currentTotal: 20451, netContributions: 23000 });
    const b = computeRealDrawdown({ currentTotal: 20451, netContributions: 23000 });
    expect(a.pct).toBe(b.pct);
    expect(a.amount).toBe(b.amount);
  });

  it("no inventa un número sin base de aportaciones", () => {
    expect(computeRealDrawdown({ currentTotal: 20451, netContributions: 0 })).toEqual({
      pct: 0, amount: 0, available: false,
    });
    expect(computeRealDrawdown({ currentTotal: 20451, netContributions: null }).available).toBe(false);
    expect(computeRealDrawdown({ currentTotal: 20451, netContributions: undefined }).available).toBe(false);
  });

  it("convención de signo: ganancia → positivo, pérdida → negativo", () => {
    expect(computeRealDrawdown({ currentTotal: 25300, netContributions: 23000 }).pct).toBeCloseTo(0.1, 6);
    expect(computeRealDrawdown({ currentTotal: 18400, netContributions: 23000 }).pct).toBeLessThan(0);
  });
});
