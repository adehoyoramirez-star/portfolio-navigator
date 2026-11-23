import { describe, it, expect } from "vitest";
import { fitLocalRows, MAX_LOCAL_CHARS, type LocalDecisionRow } from "@/lib/decisionLog";

function row(i: number, sync: "pending" | "synced", pad = 1_000): LocalDecisionRow {
  return {
    id: i,
    created_at: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
    engine_version: "v5.5.0",
    regime: "CONTRACTION",
    record_hash: `hash-${i}`,
    prev_hash: i === 0 ? null : `hash-${i - 1}`,
    sync,
    record: { pad: "x".repeat(pad) } as unknown as LocalDecisionRow["record"],
  };
}

describe("fitLocalRows — tope por tamaño del audit trail (FIX-QUOTA-02)", () => {
  it("conserva TODAS las filas pendientes aunque superen el presupuesto", () => {
    const rows = [row(0, "pending"), row(1, "pending"), row(2, "pending")];
    const out = fitLocalRows(rows, 0);
    expect(out).toHaveLength(3);
    expect(out.every((r) => r.sync === "pending")).toBe(true);
  });

  it("evicta primero las sincronizadas y respeta el presupuesto", () => {
    const rows = [
      row(0, "synced"),
      row(1, "synced"),
      row(2, "pending"),
      row(3, "synced"),
    ];
    const sizeOf = (r: LocalDecisionRow) => JSON.stringify(r).length + 1;
    // Presupuesto exacto para 1 pendiente + 1 sincronizada (la fila pendiente
    // ocupa un par de caracteres más porque "pending" > "synced").
    const out = fitLocalRows(rows, sizeOf(rows[2]) + sizeOf(rows[0]));
    expect(out.map((r) => r.id)).toEqual([0, 2]);
    expect(out.some((r) => r.sync === "pending")).toBe(true);
  });

  it("mantiene el orden newest-first original", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i, i < 5 ? "synced" : "pending"));
    const out = fitLocalRows(rows, MAX_LOCAL_CHARS);
    expect(out.map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it("con el presupuesto por defecto, 200 filas de 17 k chars ya no caben", () => {
    const rows = Array.from({ length: 200 }, (_, i) => row(i, "synced", 17_000));
    const out = fitLocalRows(rows);
    const chars = JSON.stringify(out).length;
    expect(chars).toBeLessThanOrEqual(MAX_LOCAL_CHARS + 16); // corchetes/comas
    expect(out.length).toBeLessThan(200);
  });
});
