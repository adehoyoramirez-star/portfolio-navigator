// ============================================================
// src/core/persistence/storageHygiene.ts
// FIX-QUOTA-01 (22-Nov-2026) — localStorage lleno: las escrituras fallan en
// silencio y el motor pierde estado crítico.
//
// SÍNTOMA REAL (consola del 22-Nov-2026):
//   saveMacro error: QuotaExceededError … exceeded the quota
//   [ManualPrices]  localStorage lleno — no se guardó 0P00000WLG.F
//   [DecisionLog]   localStorage lleno — no se pudo conservar la cola local
//   [Benchmark]     localStorage lleno — no se pudieron guardar snapshots/retornos
//
// CONSECUENCIA: el precio manual no se aplica (el motor optimiza con un precio
// distinto al real), el HWM se queda congelado o viejo (drawdown fantasma) y el
// audit trail pierde filas. No es cosmético: rompe la fiabilidad del motor.
//
// ESTRATEGIA:
//   1. Los históricos append-only tienen TOPE DURO en registros, no en bytes.
//      Se recortan por la cola (lo más reciente es lo que importa).
//   2. Al arrancar se comprueba el uso y se libera espacio SOLO si hace falta.
//   3. Toda escritura puede pasar por safeSetItem: si falla por cuota, libera y
//      reintenta UNA vez. Así un pico de datos no vuelve a perder el estado.
//
// NUNCA se tocan las claves de estado del usuario (portfolio, HWM, liquidez
// defensiva, precios manuales, aportaciones): son la fuente de verdad.
// ============================================================

/**
 * Objetivo de ocupación tras la limpieza, en caracteres UTF-16.
 * La cuota de Chrome es ~5 MB, que en UTF-16 son ~2,6 M de caracteres; dejamos
 * margen para que quepan las escrituras de una sesión completa.
 */
export const DEFAULT_TARGET_CHARS = 2_000_000;

/**
 * Presupuesto máximo por clave histórica, en caracteres. Un histórico con
 * POCAS entradas puede pesar megabytes si cada entrada guarda un snapshot
 * completo del motor (caso real: 180 entradas de shadow history ≈ 3,6 M chars).
 * Por eso el recorte es por tamaño, no solo por número de registros.
 */
export const PER_KEY_BUDGET_CHARS = 200_000;

/** Claves que NUNCA se recortan ni se borran. */
export const PROTECTED_KEYS: readonly string[] = [
  "olympus_portfolio_v1",
  "olympus_hwm_v2",
  "olympus_defensive_liq",
  "olympus_manual_prices",
  "olympus_global_risk_policy_v1",
];

/**
 * Históricos append-only con recorte conocido. `minKeep` es el mínimo que se
 * conserva incluso con el almacén al límite (nunca se vacía del todo).
 */
export const PRUNE_RULES: readonly { key: string; minKeep: number; dropIfExhausted?: boolean }[] = [
  // FIX-QUOTA-02 (22-Nov-2026): la clave CANÓNICA del audit trail era el 89%
  // del almacén (3,4 M de 3,8 M chars). La regla anterior solo cubría
  // `olympus_decision_log`, que es la clave HEREDADA (60 k). Cada fila guarda
  // el registro completo con allocations, risk_chain y breadth (~17 k chars),
  // y las filas pendientes de sincronizar no se recortaban nunca.
  { key: "olympus_decision_log_v1", minKeep: 20 },
  { key: "olympus_daily_snapshots_v1", minKeep: 90 },
  { key: "olympus_allocation_history", minKeep: 60 },
  { key: "olympus_regime_history_v1", minKeep: 40 },
  { key: "olympus_cews_history_v1", minKeep: 24 },
  { key: "olympus_trade_log", minKeep: 40 },
  { key: "olympus_benchmark_snapshots", minKeep: 20, dropIfExhausted: true },
  { key: "olympus_benchmark_returns", minKeep: 20, dropIfExhausted: true },
  { key: "olympus_decision_log", minKeep: 20 },
];

export interface StorageEntry {
  key: string;
  chars: number;
}

export interface StorageUsage {
  /** Caracteres UTF-16 totales (× 2 ≈ bytes en la cuota del navegador). */
  total: number;
  entries: StorageEntry[];
}

/** Uso actual del localStorage, ordenado de mayor a menor. */
export function measureStorage(): StorageUsage {
  const entries: StorageEntry[] = [];
  let total = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null) continue;
      const value = localStorage.getItem(key) ?? "";
      const chars = key.length + value.length;
      entries.push({ key, chars });
      total += chars;
    }
  } catch {
    return { total: 0, entries: [] };
  }
  entries.sort((a, b) => b.chars - a.chars);
  return { total, entries };
}

/**
 * Devuelve el JSON con solo los `keep` últimos elementos, o null si no es un
 * array o no hace falta recortar. Lo más reciente va al final por convención
 * en todos los históricos del proyecto.
 */
export function trimJsonArrayTail(raw: string, keep: number): string | null {
  const min = Math.max(0, Math.floor(keep));
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length <= min) return null;
    return JSON.stringify(parsed.slice(-min));
  } catch {
    return null;
  }
}

/**
 * Recorta un array JSON a la mayor cola que quepa en `maxChars`, conservando
 * SIEMPRE los elementos más recientes. Devuelve null si no es un array o si ya
 * cabe entero.
 */
export function trimJsonArrayToChars(raw: string, maxChars: number): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const items: unknown[] = parsed;
  const serialize = (n: number) => JSON.stringify(items.slice(-n));
  if (raw.length <= maxChars) return null;
  if (serialize(items.length).length <= maxChars) return null;

  // Búsqueda binaria del mayor sufijo que entra en el presupuesto.
  let lo = 1;
  let hi = items.length - 1;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (serialize(mid).length <= maxChars) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return serialize(best);
}

interface HeadroomResult {
  before: number;
  after: number;
  /** Claves que se han recortado (o borrado) para liberar espacio. */
  pruned: string[];
}

/**
 * Deja el almacén por debajo de `targetChars`. Idempotente y silenciosa cuando
 * ya hay espacio: si el uso está por debajo del objetivo no toca NADA.
 *
 * Orden: primero las reglas conocidas (de mayor a menor tamaño), recortando a
 * la mitad de forma progresiva hasta `minKeep`; después, cualquier clave
 * `olympus_*` que sea un array enorme (red de seguridad para claves nuevas).
 */
export function ensureStorageHeadroom(targetChars: number = DEFAULT_TARGET_CHARS): HeadroomResult {
  const before = measureStorage().total;
  const pruned: string[] = [];
  if (before <= targetChars) return { before, after: before, pruned };

  const currentTotal = () => measureStorage().total;
  const protectedSet = new Set(PROTECTED_KEYS);

  // 1) Reglas explícitas, ordenadas por tamaño actual descendente.
  const rules = [...PRUNE_RULES]
    .map((rule) => {
      let chars = 0;
      try {
        chars = (localStorage.getItem(rule.key) ?? "").length;
      } catch {
        chars = 0;
      }
      return { rule, chars };
    })
    .filter(({ chars }) => chars > 0)
    .sort((a, b) => b.chars - a.chars);

  for (const { rule } of rules) {
    if (currentTotal() <= targetChars) break;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(rule.key);
    } catch {
      raw = null;
    }
    if (raw === null) continue;

    let parsedLength = 0;
    try {
      const parsed: unknown = JSON.parse(raw);
      parsedLength = Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      parsedLength = 0;
    }
    if (parsedLength === 0) continue;

    // Recorta a la mitad repetidamente hasta alcanzar el objetivo o el mínimo.
    let keep = Math.max(rule.minKeep, Math.floor(parsedLength / 2));
    let trimmed: string | null = null;
    while (keep >= rule.minKeep) {
      trimmed = trimJsonArrayTail(raw, keep);
      if (trimmed === null) break;
      try {
        localStorage.setItem(rule.key, trimmed);
      } catch {
        // Si ni siquiera cabe el recorte, se abandona esta clave.
        break;
      }
      pruned.push(`${rule.key}→${keep}`);
      if (currentTotal() <= targetChars) break;
      if (keep === rule.minKeep) break;
      keep = Math.max(rule.minKeep, Math.floor(keep / 2));
      raw = trimmed;
    }

    if (currentTotal() > targetChars && rule.dropIfExhausted && keep <= rule.minKeep) {
      try {
        localStorage.removeItem(rule.key);
        pruned.push(`${rule.key}→drop`);
      } catch {
        /* best-effort */
      }
    }
  }

  // 2) Red de seguridad por TAMAÑO (no por número de registros): cualquier
  //    histórico `olympus_*` que pese más que el presupuesto se recorta a la
  //    mayor cola que quepa. Presupuestos decrecientes: 200k → 50k → 10k.
  //    Es lo que neutraliza un histórico con pocas entradas pero enormes.
  for (const budget of [PER_KEY_BUDGET_CHARS, 50_000, 10_000]) {
    if (currentTotal() <= targetChars) break;
    for (const entry of measureStorage().entries) {
      if (currentTotal() <= targetChars) break;
      if (protectedSet.has(entry.key) || !entry.key.startsWith("olympus_")) continue;
      try {
        const raw = localStorage.getItem(entry.key);
        if (raw === null || raw.length <= budget) continue;
        const trimmed = trimJsonArrayToChars(raw, budget);
        if (trimmed === null) continue;
        localStorage.setItem(entry.key, trimmed);
        pruned.push(`${entry.key}→${Math.round(trimmed.length / 1000)}k chars`);
      } catch {
        /* no es un array JSON o no se puede escribir: se ignora */
      }
    }
  }

  return { before, after: currentTotal(), pruned };
}

/**
 * Escritura tolerante a cuota: si el navegador la rechaza, libera espacio y
 * reintenta UNA vez. Devuelve false solo si sigue sin caber.
 *
 * Usar en todo estado que no podamos permitirnos perder (portafolio, macro,
 * HWM, precios manuales, cola del audit trail, snapshots de benchmark).
 */
export function safeSetItem(
  key: string,
  value: string,
  targetChars: number = DEFAULT_TARGET_CHARS,
): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    // Sin espacio: intentamos recuperarlo antes de darnos por vencidos.
  }
  const { before, after } = ensureStorageHeadroom(targetChars);
  if (after >= before) return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
