// ============================================================
// scripts/validation/freeze_canonical_baseline.ts
// Congela el baseline del RUNNER CANÓNICO con fecha, commit y dataset.
// Escribe scripts/validation/canonical_baseline.json.
// Ejecutar: npx tsx scripts/validation/freeze_canonical_baseline.ts
// No modifica src/. No optimiza nada.
// ============================================================
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execSync } from 'child_process';
import { runBacktest, computeMetrics, type DailyRecord } from '../../src/core/backtest/backtestEngine';
import { ASSETS } from '../../src/lib/constants';
import { observationsPerYear } from '../../src/lib/stats';
import { hashReturns } from '../../src/core/validation/baseline';
import { ENGINE_VERSION } from '../../src/core/engine/olympusV3';
import { ENGINE_CONFIG_VERSION } from '../../src/core/config/engineConfig';

const CFG = {
  lookbackDays: 252,
  rebalanceDays: 21,
  initialCapital: 10_000,
  transactionCostBps: 15,
  splitRatio: 0.35,
} as const;

const dsPath = path.join(process.cwd(), 'historical_data_daily_augmented.csv');
const raw = fs.readFileSync(dsPath);
const datasetSha256 = crypto.createHash('sha256').update(raw).digest('hex');
const lines = raw.toString('utf8').split('\n').filter(l => l.trim());
const headers = lines[0].split(',');

const closes: Record<string, number[]> = {};
for (const a of ASSETS) closes[a] = [];
const vix: number[] = [], tnx: number[] = [], irx: number[] = [], hyg: number[] = [],
      lqd: number[] = [], move: number[] = [], dxy: number[] = [], btcVol: number[] = [], dates: string[] = [];
for (let i = 1; i < lines.length; i++) {
  const p = lines[i].split(',');
  if (p.length < headers.length) continue;
  dates.push(p[0]);
  for (const a of ASSETS) { const k = headers.indexOf(a); if (k !== -1) closes[a].push(parseFloat(p[k]) || 0); }
  const g = (n: string, d: number) => { const k = headers.indexOf(n); return k === -1 ? d : parseFloat(p[k]) || d; };
  vix.push(g('^VIX', 0)); tnx.push(g('^TNX', 0)); irx.push(g('^IRX', 0));
  hyg.push(g('HYG', 0)); lqd.push(g('LQD', 0));
  move.push(g('^MOVE', 95)); dxy.push(g('DX-Y.NYB', 103)); btcVol.push(g('BTC_VOL', 30));
}
const minLen = Math.min(...ASSETS.map(a => closes[a].length), vix.length, tnx.length, irx.length, move.length, dxy.length);
for (const a of ASSETS) closes[a] = closes[a].slice(0, minLen);
const D = dates.slice(0, minLen);
const yieldSpread = tnx.map((v, i) => v - irx[i]);
const creditSpread = hyg.map((v, i) => {
  if (v > 0 && lqd[i] > 0) {
    const hy = 0.045 + (1 - v / 100) * 0.03, ly = 0.035 + (1 - lqd[i] / 100) * 0.02;
    return Math.max(1, Math.min(9, (hy - ly) * 100));
  }
  return 2.5 + vix[i] / 20;
});
const dxyTrend = dxy.map((_, i) => (i < 20 ? 0 : (dxy[i - 20] > 0 ? ((dxy[i] - dxy[i - 20]) / dxy[i - 20]) * 100 : 0)));

const dpy = observationsPerYear(D.slice(CFG.lookbackDays));
const bt = runBacktest({
  closesHistory: closes,
  macroHistory: { vix, yieldSpread, creditSpread, move, dxyTrend, btcVol },
  lookbackDays: CFG.lookbackDays, rebalanceDays: CFG.rebalanceDays,
  initialCapital: CFG.initialCapital, transactionCostBps: CFG.transactionCostBps,
  periodsPerYear: dpy,
});

const recs = bt.dailyRecords;
const splitIdx = Math.floor(minLen * CFG.splitRatio);
const splitDate = D[splitIdx];
const iSplit = recs.findIndex((_, i) => (D[i + CFG.lookbackDays] ?? '') >= splitDate);
const retsOf = (slice: DailyRecord[]) => slice.map(r => Number.isFinite(r.dailyReturn) ? (r.dailyReturn as number) : 0);
const core = (slice: DailyRecord[], initial: number) => {
  const m = computeMetrics(retsOf(slice), initial, slice[slice.length - 1].portfolioValue, undefined, dpy);
  return { n: slice.length, cagr: m.cagr, sharpe: m.sharpe, sortino: m.sortino, maxDrawdown: m.maxDrawdown, volatility: m.volatility, totalReturn: m.totalReturn, finalValue: m.finalValue };
};
const isSlice = recs.slice(0, iSplit);
const oosSlice = recs.slice(iSplit);

function git(cmd: string): string | null {
  try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; }
}

const baseline = {
  label: 'canonical runner — legacy v5.5.0 · Ledoit-Wolf estático · 21d · €10k · costes por activo',
  generatedAt: new Date().toISOString(),
  gitCommit: git('git rev-parse HEAD'),
  gitBranch: git('git rev-parse --abbrev-ref HEAD'),
  // Árbol sucio = cambios en archivos YA versionados (excluye el propio JSON de salida
  // y archivos untracked ajenos, que se listan aparte para auditoría).
  workingTreeDirty: (git('git status --porcelain --untracked-files=no') ?? '')
    .split('\n').filter(l => l.trim().length > 0).length > 0,
  untrackedAjenos: (git('git status --porcelain') ?? '')
    .split('\n')
    .filter(l => l.startsWith('?? ') && !l.includes('scripts/validation/canonical_baseline.json'))
    .map(l => l.slice(3).trim()),
  note: 'workingTreeDirty solo mira archivos versionados; untrackedAjenos lista ficheros no trackeados presentes al generar (ajenos a este baseline).',
  engineVersion: ENGINE_VERSION,
  engineConfigVersion: ENGINE_CONFIG_VERSION,
  dataset: {
    file: 'historical_data_daily_augmented.csv',
    sha256: datasetSha256,
    rows: minLen,
    firstDate: D[0],
    lastDate: D[minLen - 1],
  },
  config: {
    command: 'npx tsx scripts/validation/canonical.ts',
    lookbackDays: CFG.lookbackDays,
    rebalanceDays: CFG.rebalanceDays,
    initialCapital: CFG.initialCapital,
    transactionCostBps: CFG.transactionCostBps,
    periodsPerYear: Number(dpy.toFixed(4)),
    periodsPerYearSource: 'observationsPerYear(dates) — derivada de las fechas',
    splitDate,
    useDynamicCovariance: false,
    benchmark: 'equal-weight con rebalanceo y costes 15 bps',
  },
  metrics: {
    FULL: core(recs, CFG.initialCapital),
    IS: core(isSlice, CFG.initialCapital),
    OOS: core(oosSlice, isSlice[isSlice.length - 1]?.portfolioValue ?? CFG.initialCapital),
  },
  regimeDays: bt.regimeDays,
  rebalanceCount: bt.rebalanceCount,
  totalTransactionCosts: bt.totalTransactionCosts,
  returnsSignature: hashReturns(retsOf(recs)),
};

const out = path.join(process.cwd(), 'scripts/validation/canonical_baseline.json');
fs.writeFileSync(out, JSON.stringify(baseline, null, 2), 'utf8');
console.log('[freeze-canonical-baseline] escrito scripts/validation/canonical_baseline.json');
console.log(`  commit=${baseline.gitCommit ?? '?'} (dirty=${baseline.workingTreeDirty}) · dataset=${baseline.dataset.rows} filas sha256=${baseline.dataset.sha256.slice(0, 12)}…`);
console.log(`  dpy=${dpy.toFixed(2)} · FULL CAGR=${(baseline.metrics.FULL.cagr * 100).toFixed(2)}% Sharpe=${baseline.metrics.FULL.sharpe.toFixed(3)} MaxDD=${(baseline.metrics.FULL.maxDrawdown * 100).toFixed(1)}% · signature=${baseline.returnsSignature}`);
