// ============================================================
// scripts/validation/stress_protection.ts
// Prueba de la PROTECCIÓN (vol target, Kill Switch, capas defensivas)
// en escenarios de estrés históricos (dataset largo con proxies reales)
// y en un escenario sintético. NO optimiza parámetros y NO compara con K.
// Ejecutar: npx tsx scripts/validation/stress_protection.ts
// Lectura de src/; no modifica nada.
// ============================================================
import { loadLongDataset } from './data_long';
import { runBacktest, type BacktestInput } from '../../src/core/backtest/backtestEngine';
import { ASSETS } from '../../src/lib/constants';
import { observationsPerYear } from '../../src/lib/stats';

const LOOKBACK = 252;
const pct = (x: number, d = 1) => (x * 100).toFixed(d) + '%';

interface Row {
  label: string;
  rows: number;
  total: number;
  maxDD: number;
  minDD: number;
  avgExp: number;
  minExp: number;
  crisisPct: number;
}

function windowRow(label: string, bt: ReturnType<typeof runBacktest>, dates: string[], from: string, to: string): Row | null {
  const recs = bt.dailyRecords;
  const idx: number[] = [];
  for (let i = 0; i < recs.length; i++) {
    const d = dates[i + LOOKBACK];
    if (d && d >= from && d <= to) idx.push(i);
  }
  if (idx.length < 5) return null;
  const first = idx[0];
  let value = first > 0 ? recs[first - 1].portfolioValue : 10000;
  let g = 1;
  let peak = value, maxDD = 0;
  let invSum = 0, invMin = 1, crisis = 0;
  let minDDfield = 0;
  for (const i of idx) {
    const r = recs[i];
    const ret = Number.isFinite(r.dailyReturn) ? (r.dailyReturn as number) : 0;
    g *= 1 + ret;
    value = r.portfolioValue;
    if (r.portfolioValue > peak) peak = r.portfolioValue;
    const dd = r.portfolioValue / peak - 1;
    if (dd < maxDD) maxDD = dd;
    if (r.drawdown < minDDfield) minDDfield = r.drawdown;
    const inv = ASSETS.reduce((s, t) => s + (r.allocations[t] ?? 0), 0);
    invSum += inv; if (inv < invMin) invMin = inv;
    if (r.regime === 'CRISIS') crisis++;
  }
  return { label, rows: idx.length, total: g - 1, maxDD, minDD: minDDfield, avgExp: invSum / idx.length, minExp: invMin, crisisPct: crisis / idx.length };
}

function printTable(title: string, rows: Row[]) {
  console.log('\n' + title);
  console.log(`  ${'variante'.padEnd(20)} ${'días'.padStart(5)} ${'retorno'.padStart(8)} ${'MaxDD'.padStart(7)} ${'expo med'.padStart(9)} ${'expo mín'.padStart(9)} ${'CRISIS'.padStart(7)}`);
  for (const r of rows) {
    console.log(`  ${r.label.padEnd(20)} ${String(r.rows).padStart(5)} ${pct(r.total).padStart(8)} ${pct(r.maxDD).padStart(7)} ${pct(r.avgExp, 0).padStart(9)} ${pct(r.minExp, 0).padStart(9)} ${pct(r.crisisPct, 0).padStart(7)}`);
  }
}

async function main() {
  // ── 1. Escenarios HISTÓRICOS (dataset largo con proxies reales) ──
  const ds = await loadLongDataset();
  const { dates, closes, macro } = ds;
  const yieldSpread = macro.tnx.map((v, i) => v - macro.irx[i]);
  const creditSpread = macro.hyg.map((v, i) => {
    if (v > 0 && macro.lqd[i] > 0) {
      const hy = 0.045 + (1 - v / 100) * 0.03, ly = 0.035 + (1 - macro.lqd[i] / 100) * 0.02;
      return Math.max(1, Math.min(9, (hy - ly) * 100));
    }
    return 2.5 + macro.vix[i] / 20;
  });
  const dxyTrend = macro.dxy.map((_, i) => (i < 20 || !(macro.dxy[i - 20] > 0) ? 0 : ((macro.dxy[i] - macro.dxy[i - 20]) / macro.dxy[i - 20]) * 100));
  const dpy = observationsPerYear(dates.slice(LOOKBACK));
  const base: BacktestInput = {
    closesHistory: closes,
    macroHistory: { vix: macro.vix, yieldSpread, creditSpread, move: macro.move, dxyTrend, btcVol: macro.btcVol },
    lookbackDays: LOOKBACK, rebalanceDays: 21, initialCapital: 10_000, transactionCostBps: 15, periodsPerYear: dpy,
  };
  const variants: Array<{ label: string; input: BacktestInput }> = [
    { label: 'LEGACY (default)', input: base },
    { label: 'sin KS por DD', input: { ...base, portfolioDrawdownOverride: () => 0 } },
    { label: 'CORE (sin defensas)', input: { ...base, coreMode: true } },
    { label: 'CORE-DEF', input: { ...base, coreMode: true, coreDefensive: { volTarget: true, killSwitch: true } } },
  ];
  const WINDOWS: Array<[string, string, string]> = [
    ['Q4-2018', '2018-09-01', '2018-12-31'],
    ['COVID-2020', '2020-02-20', '2020-03-23'],
    ['Bear-2022', '2022-01-01', '2022-10-12'],
    ['2025-2026', '2025-01-01', '2026-10-01'],
  ];
  console.log('='.repeat(112));
  console.log(`  PROTECCIÓN EN ESTRÉS HISTÓRICO — dataset largo ${dates[0]} → ${dates[dates.length - 1]} · ${dates.length} filas · ${dpy.toFixed(1)} obs/año · lookback ${LOOKBACK}d`);
  console.log(`  (proxies Yahoo: EMXC/GLD/URA/SOXX/URTH/BTC, convertidos a EUR; costes por activo; sin optimización)`);
  console.log('  Proxies (data_long.ts): BTC-EUR=BTC-USD/EURUSD=X · EMXC.DE=EMXC · PPFB.DE=GLD · URNU.DE=URA · VVSM.DE=SOXX · 0P00000WLG.F=URTH · ^VIX/^TNX/^IRX/HYG/LQD/^MOVE/DX-Y.NYB');
  console.log('  Ventanas definidas antes de ejecutar: Q4-2018 2018-09-01→2018-12-31 · COVID-2020 2020-02-20→2020-03-23 · Bear-2022 2022-01-01→2022-10-12 · 2025-2026 2025-01-01→2026-10-01');
  console.log('  Variantes definidas antes de ejecutar (mismo input, mismo periodo, mismos costes por activo):');
  console.log('    LEGACY = motor por defecto · sin KS por DD = LEGACY con portfolioDrawdownOverride → 0 · CORE = coreMode (vol target/KS/régimen off) · CORE-DEF = coreMode + volTarget + killSwitch');
  console.log('='.repeat(112));
  const runs = variants.map(v => ({ ...v, bt: runBacktest(v.input) }));
  for (const [name, from, to] of WINDOWS) {
    const rows: Row[] = [];
    for (const r of runs) {
      const row = windowRow(r.label, r.bt, dates, from, to);
      if (row) rows.push(row);
    }
    if (rows.length) printTable(`── ${name} (${from} → ${to})`, rows);
  }

  // ── 2. Escenario SINTÉTICO: pánico y goteo bajista ──
  const CALM = 220, CRASH = 80, REC = 120;
  const N = LOOKBACK + CALM + CRASH + REC;
  const mk = (kind: 'panic' | 'grind'): BacktestInput => {
    const drift: Record<string, number> = kind === 'panic'
      ? { 'BTC-EUR': -0.016, 'VVSM.DE': -0.014, 'EMXC.DE': -0.012, 'URNU.DE': -0.012, '0P00000WLG.F': -0.010, 'PPFB.DE': -0.004 }
      : { 'BTC-EUR': -0.006, 'VVSM.DE': -0.005, 'EMXC.DE': -0.0045, 'URNU.DE': -0.0045, '0P00000WLG.F': -0.004, 'PPFB.DE': -0.0015 };
    const cs: Record<string, number[]> = {};
    ASSETS.forEach((t, k) => {
      const arr: number[] = []; let p = 100;
      for (let i = 0; i < N; i++) {
        let d = 0.0006;
        if (i >= LOOKBACK + CALM && i < LOOKBACK + CALM + CRASH) d = drift[t];
        else if (i >= LOOKBACK + CALM + CRASH) d = 0.002;
        const noise = Math.sin(i * 1.3 + k) * 0.0008 + Math.cos(i * 0.7 + k * 2) * 0.0006;
        p *= 1 + d + noise; arr.push(p);
      }
      cs[t] = arr;
    });
    const vix: number[] = [], credit: number[] = [], move: number[] = [], dxy: number[] = [], btcVol: number[] = [], ys: number[] = [];
    for (let i = 0; i < N; i++) {
      let v = 16, c = 2.2, m = 100, bv = 0.5, y = 0.5;
      if (kind === 'panic') {
        const s = LOOKBACK + CALM, e = LOOKBACK + CALM + CRASH;
        if (i >= s && i < e) { const k = Math.min(1, (i - s) / 15); v = 16 + 64 * k; c = 2.2 + 5.8 * k; m = 100 + 80 * k; bv = 0.5 + 0.7 * k; y = 0.5 - 1.3 * k; }
        else if (i >= e) { const k = Math.min(1, (i - e) / 40); v = 70 - 40 * k; c = 8 - 4 * k; m = 180 - 60 * k; bv = 1.2 - 0.5 * k; y = -0.8 + 0.8 * k; }
      }
      vix.push(v); credit.push(c); move.push(m); dxy.push(0); btcVol.push(bv); ys.push(y);
    }
    return { closesHistory: cs, macroHistory: { vix, yieldSpread: ys, creditSpread: credit, move, dxyTrend: dxy, btcVol }, lookbackDays: LOOKBACK, rebalanceDays: 21, initialCapital: 10_000, transactionCostBps: 15, periodsPerYear: 365 };
  };
  // Escenarios sintéticos (definidos aquí ANTES de correr):
  //   · 252d lookback + 220d calma (+0,06%/d) + 80d caída + 120d recuperación (+0,2%/d), ruido determinista.
  //   · panic: caída fuerte (BTC −1,6%/d … oro −0,4%/d) con VIX 16→80 y crédito 2,2→8.
  //   · grind: caída suave (BTC −0,6%/d … oro −0,15%/d) SIN estrés macro (VIX 16, crédito 2,2).
  console.log('\n  SINTÉTICOS definidos antes de ejecutar: 252 lookback + 220 calma + 80 caída + 120 recuperación;' );
  console.log('  panic = caída fuerte + VIX 16→80 + crédito 2,2→8 · grind = caída suave (BTC −0,6%/d) con VIX 16 y crédito 2,2');
  for (const kind of ['panic', 'grind'] as const) {
    const input = mk(kind);
    const rows: Row[] = [];
    for (const v of [
      { label: 'LEGACY (default)', input },
      { label: 'sin KS por DD', input: { ...input, portfolioDrawdownOverride: () => 0 } },
      { label: 'CORE (sin defensas)', input: { ...input, coreMode: true } },
      { label: 'CORE-DEF', input: { ...input, coreMode: true, coreDefensive: { volTarget: true, killSwitch: true } } },
    ]) {
      const bt = runBacktest(v.input);
      const seg = bt.dailyRecords.slice(CALM, CALM + CRASH);
      let g = 1; for (const r of seg) g *= 1 + (r.dailyReturn ?? 0);
      const expo = seg.map(r => ASSETS.reduce((s, t) => s + (r.allocations[t] ?? 0), 0));
      rows.push({
        label: v.label, rows: seg.length, total: g - 1,
        maxDD: Math.min(...seg.map(r => r.drawdown)), minDD: Math.min(...seg.map(r => r.drawdown)),
        avgExp: expo.reduce((a, b) => a + b, 0) / expo.length, minExp: Math.min(...expo),
        crisisPct: seg.filter(r => r.regime === 'CRISIS').length / seg.length,
      });
    }
    printTable(`── SINTÉTICO "${kind}" (${CRASH} días de caída, ${kind === 'panic' ? 'VIX 16→80 y crédito 2,2→8' : 'sin pico macro (VIX 16)'})`, rows);
  }
  console.log('\n' + '='.repeat(112));
  console.log('  Lectura: retorno y MaxDD son la ventana de estrés; expo = suma de pesos del motor (1 − caja).');
  console.log('  No es una conclusión de rendimiento ni una comparación con K: solo mide si las capas defensivas actúan.');
  console.log('='.repeat(112));
}

main();
