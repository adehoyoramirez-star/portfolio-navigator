import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  measureStorage,
  trimJsonArrayTail,
  trimJsonArrayToChars,
  ensureStorageHeadroom,
  safeSetItem,
  PROTECTED_KEYS,
} from "@/core/persistence/storageHygiene";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

/**
 * jsdom no aplica cuota, así que se simula el almacén real de Chrome.
 * throwAlways → toda escritura falla (cuota llena).
 * throwOnce   → la primera escritura falla y las siguientes funcionan.
 */
function makeStorage(
  init: Record<string, string>,
  opts: { throwAlways?: boolean; throwOnce?: boolean } = {},
): Storage {
  const map = new Map(Object.entries(init));
  let thrown = false;
  const storage = {
    get length() {
      return map.size;
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (opts.throwAlways || (opts.throwOnce && !thrown)) {
        thrown = true;
        throw new DOMException("quota", "QuotaExceededError");
      }
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
  return storage as unknown as Storage;
}

describe("trimJsonArrayTail", () => {
  it("conserva los últimos elementos (lo más reciente)", () => {
    const raw = JSON.stringify([1, 2, 3, 4, 5, 6]);
    expect(JSON.parse(trimJsonArrayTail(raw, 2) as string)).toEqual([5, 6]);
  });

  it("no toca un array que ya cabe", () => {
    expect(trimJsonArrayTail(JSON.stringify([1, 2]), 5)).toBeNull();
  });

  it("ignora objetos y JSON corrupto", () => {
    expect(trimJsonArrayTail(JSON.stringify({ a: 1 }), 0)).toBeNull();
    expect(trimJsonArrayTail("{no-es-json", 1)).toBeNull();
  });
});

describe("trimJsonArrayToChars (por tamaño, no por registros)", () => {
  it("recorta un histórico con pocas entradas pero enormes", () => {
    const raw = JSON.stringify(
      Array.from({ length: 180 }, (_, i) => ({ i, snapshot: "x".repeat(2_000) })),
    );
    const out = trimJsonArrayToChars(raw, 100_000) as string;
    expect(out.length).toBeLessThanOrEqual(100_000);
    const parsed = JSON.parse(out);
    expect(parsed.length).toBeLessThan(180);
    expect(parsed[parsed.length - 1].i).toBe(179); // se conserva la cola
  });

  it("no toca un array que ya cabe en el presupuesto", () => {
    expect(trimJsonArrayToChars(JSON.stringify([1, 2, 3]), 10_000)).toBeNull();
  });

  it("ignora valores que no son arrays", () => {
    expect(trimJsonArrayToChars(JSON.stringify({ a: 1 }), 1)).toBeNull();
    expect(trimJsonArrayToChars("no-json", 1)).toBeNull();
  });
});

describe("measureStorage", () => {
  it("cuenta claves y valores y ordena de mayor a menor", () => {
    localStorage.setItem("a", "12345");
    localStorage.setItem("bb", "1");
    const { total, entries } = measureStorage();
    expect(total).toBe(1 + 5 + 2 + 1);
    expect(entries[0].key).toBe("a");
  });
});

describe("ensureStorageHeadroom", () => {
  it("es no-op cuando hay espacio (no destruye datos)", () => {
    localStorage.setItem("olympus_daily_snapshots_v1", JSON.stringify([1, 2, 3]));
    const r = ensureStorageHeadroom(1_000_000);
    expect(r.pruned).toEqual([]);
    expect(localStorage.getItem("olympus_daily_snapshots_v1")).not.toBeNull();
  });

  it("recorta el histórico más grande hasta bajar del objetivo", () => {
    const history = Array.from({ length: 400 }, (_, i) => ({ i, pad: "x".repeat(40) }));
    localStorage.setItem("olympus_allocation_history", JSON.stringify(history));
    const before = measureStorage().total;
    // Objetivo alcanzable respetando minKeep (60 registros de este tamaño).
    const r = ensureStorageHeadroom(4_000);
    expect(r.before).toBe(before);
    expect(r.after).toBeLessThanOrEqual(4_000);
    expect(r.pruned.some((p) => p.startsWith("olympus_allocation_history"))).toBe(true);
    const kept = JSON.parse(localStorage.getItem("olympus_allocation_history") as string);
    expect(Array.isArray(kept)).toBe(true);
    expect(kept.length).toBeLessThan(400);
    expect(kept[kept.length - 1].i).toBe(399); // se conserva la cola
  });

  it("recorta por tamaño un histórico con pocas entradas enormes", () => {
    const shadow = JSON.stringify(
      Array.from({ length: 180 }, (_, i) => ({ i, snapshot: "x".repeat(2_000) })),
    );
    localStorage.setItem("olympus_shadow_history", shadow);
    const r = ensureStorageHeadroom(300_000);
    expect(r.after).toBeLessThanOrEqual(300_000);
    expect(r.pruned.some((p) => p.startsWith("olympus_shadow_history"))).toBe(true);
  });

  it("nunca recorta las claves protegidas", () => {
    localStorage.setItem("olympus_portfolio_v1", JSON.stringify(Array.from({ length: 500 }, (_, i) => i)));
    ensureStorageHeadroom(10);
    expect(localStorage.getItem("olympus_portfolio_v1")).not.toBeNull();
    expect(PROTECTED_KEYS).toContain("olympus_portfolio_v1");
  });
});

describe("safeSetItem", () => {
  it("escribe normalmente cuando hay espacio", () => {
    expect(safeSetItem("olympus_manual_prices", "{}")).toBe(true);
    expect(localStorage.getItem("olympus_manual_prices")).toBe("{}");
  });

  it("con la cuota llena y nada que liberar devuelve false y no pisa el valor previo", () => {
    vi.stubGlobal("localStorage", makeStorage({ olympus_hwm_v2: "21910" }, { throwAlways: true }));
    expect(safeSetItem("olympus_hwm_v2", "999")).toBe(false);
    expect(localStorage.getItem("olympus_hwm_v2")).toBe("21910");
  });

  it("libera históricos recortables y reintenta con éxito tras un QuotaExceededError", () => {
    const bigHistory = JSON.stringify(
      Array.from({ length: 400 }, (_, i) => ({ i, pad: "x".repeat(40) })),
    );
    vi.stubGlobal(
      "localStorage",
      makeStorage({ olympus_allocation_history: bigHistory }, { throwOnce: true }),
    );

    // Objetivo pequeño para que la limpieza tenga algo que recortar en el fixture.
    expect(safeSetItem("olympus_manual_prices", "{}", 4_000)).toBe(true);
    expect(localStorage.getItem("olympus_manual_prices")).toBe("{}");
    const trimmed = JSON.parse(localStorage.getItem("olympus_allocation_history") as string);
    expect(trimmed.length).toBeLessThan(400);
  });
});
