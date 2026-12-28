// ============================================================
// Anualización — UNA sola densidad por corrida (FIX-ANNUALIZATION-SINGLE-SOURCE)
// ============================================================
import { describe, test, expect } from "vitest";
import { computeMetrics } from "../core/backtest/backtestEngine";
import { observationsPerYear } from "../lib/stats";
import { RISK_FREE_RATE_ANNUAL } from "../lib/constants";

describe("observationsPerYear — densidad derivada de las fechas", () => {
  test("serie diaria de calendario (365 filas en 1 año) → 365 observaciones/año", () => {
    const dates = Array.from({ length: 365 }, (_, i) =>
      new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10));
    // 365 filas = 364 intervalos en 364 días → 365,25 observaciones/año.
    expect(observationsPerYear(dates)).toBeCloseTo(365.25, 2);
  });

  test("serie de 252 sesiones repartidas en un año → ≈252 observaciones/año", () => {
    const dates = Array.from({ length: 253 }, (_, i) =>
      new Date(Date.UTC(2023, 0, 1 + Math.round((i * 365) / 252))).toISOString().slice(0, 10));
    const dpy = observationsPerYear(dates);
    expect(dpy).toBeGreaterThan(250);
    expect(dpy).toBeLessThan(254);
  });

  test("serie demasiado corta o inválida → fallback 252", () => {
    expect(observationsPerYear([])).toBe(252);
    expect(observationsPerYear(["2023-01-01", "2023-01-02"])).toBe(252);
    expect(observationsPerYear(["no-es-fecha", "x", "y"])).toBe(252);
  });
});

describe("computeMetrics — CAGR, volatilidad y Sharpe con la MISMA densidad", () => {
  const rets = Array(365).fill(0.0001);
  const initial = 10_000;
  const final = initial * Math.pow(1.0001, 365);

  test("misma serie: con dpy 365 el CAGR usa 365/año; con el default usa 252/año", () => {
    const m365 = computeMetrics(rets, initial, final, undefined, 365);
    const m252 = computeMetrics(rets, initial, final);
    expect(m365.cagr).toBeCloseTo(Math.pow(1.0001, 365) - 1, 10);
    expect(m252.cagr).toBeCloseTo(Math.pow(1.0001, 252) - 1, 10);
    // La misma serie no puede anualizarse con dos divisores a la vez.
    expect(Math.abs(m365.cagr - m252.cagr)).toBeGreaterThan(0.01);
  });

  test("el tipo libre de riesgo diario se deriva de la densidad (rf anual / dpy)", () => {
    // Retornos variables para que la desviación no sea cero.
    const r = Array.from({ length: 365 }, (_, i) => 0.0002 + Math.sin(i * 0.7) * 0.00002);
    const m = computeMetrics(r, 10_000, 10_000 * r.reduce((g, x) => g * (1 + x), 1), undefined, 365);
    const mu = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((s, x) => s + (x - mu) ** 2, 0) / (r.length - 1));
    const expected = (mu * 365 - RISK_FREE_RATE_ANNUAL) / (sd * Math.sqrt(365));
    expect(m.sharpe).toBeCloseTo(expected, 9);
  });

  test("MaxDD con una caída conocida (−50% desde el pico)", () => {
    const r = [0.1, 0.1, -0.5, 0.2];
    const m = computeMetrics(r, 10_000, 10_000 * 1.1 * 1.1 * 0.5 * 1.2);
    expect(m.maxDrawdown).toBeCloseTo(-0.5, 10);
  });
});
