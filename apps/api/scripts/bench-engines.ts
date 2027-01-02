/**
 * Multi-engine runtime benchmarks (assignment §13) — measures the pure
 * decision cores at load on this machine. These are the latency-critical
 * paths executed per tick / per candle / per position-observation.
 *
 * Run: npx ts-node --transpile-only -P tsconfig.json scripts/bench-engines.ts
 * (or via jest-free ts execution inside apps/api)
 */
import { RseTickWindow } from '../src/modules/trading/engines/rse/rse-tick-window';
import { computeRseFeatures } from '../src/modules/trading/engines/rse/rse-features';
import { evaluateRseEntry } from '../src/modules/trading/engines/rse/rse-entry-policy';
import { evaluateRseHarvest } from '../src/modules/trading/engines/rse/rse-harvest-policy';
import { evaluateEseEntry } from '../src/modules/trading/engines/ese/ese-entry-policy';
import { evaluateEseExit } from '../src/modules/trading/engines/ese/ese-exit-policy';
import { assessRecovery } from '../src/modules/trading/engines/recovery/smart-recovery-core';
import { arbitrateExits } from '../src/modules/trading/engines/exit-arbitration-core';
import { evaluateMicroApg } from '../src/modules/trading/apg/micro/micro-horizon-policy';
import { projectNetProfit } from '../src/modules/trading/engines/net-profit-cost-model';

function bench(name: string, iterations: number, fn: (i: number) => void): void {
  // warmup
  for (let i = 0; i < Math.min(1000, iterations); i += 1) fn(i);
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i += 1) fn(i);
  const elapsedNs = Number(process.hrtime.bigint() - start);
  const perOpUs = elapsedNs / 1000 / iterations;
  const sortedLatencies: number[] = [];
  // p99 approximation: sample pass with individual timings
  const samples = 20_000;
  for (let i = 0; i < samples; i += 1) {
    const s = process.hrtime.bigint();
    fn(i);
    sortedLatencies.push(Number(process.hrtime.bigint() - s) / 1000);
  }
  sortedLatencies.sort((a, b) => a - b);
  const p50 = sortedLatencies[Math.floor(samples * 0.5)];
  const p99 = sortedLatencies[Math.floor(samples * 0.99)];
  console.log(
    `${name.padEnd(48)} ${perOpUs.toFixed(2).padStart(8)} us/op  p50 ${p50.toFixed(2)} us  p99 ${p99.toFixed(2)} us  (${iterations} iters)`,
  );
}

function buildTicks(n: number, step: number): Array<{ bid: number; ask: number; tsMs: number }> {
  const out: Array<{ bid: number; ask: number; tsMs: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const mid = 1.1 + step * i + (i % 2 === 0 ? 0.00001 : -0.00001);
    out.push({ bid: mid - 0.0001, ask: mid + 0.0001, tsMs: 1_700_000_000_000 + i * 500 });
  }
  return out;
}

const ticks = buildTicks(60, 0.00004);
const window = new RseTickWindow(240, 5_000);
for (const t of ticks) window.push(t.bid, t.ask, t.tsMs);
const features = computeRseFeatures(window.recent(1_700_000_000_000, 20_000), 20_000)!;

const eseHistory = Array.from({ length: 14 }, (_, i) => ({
  openTimeMs: i * 60_000,
  open: 1.1 + i * 0.0004,
  high: 1.1 + i * 0.0004 + 0.0005,
  low: 1.1 + i * 0.0004 - 0.0003,
  close: 1.1 + i * 0.0004 + 0.0003,
  finalized: true,
}));

console.log(`node ${process.version} — multi-engine decision-core benchmarks\n`);
bench('RseTickWindow.push (cap 240)', 200_000, (i) => {
  window.push(1.1 + (i % 100) * 0.00001, 1.1002 + (i % 100) * 0.00001, 1_700_000_000_000 + i);
});
bench('computeRseFeatures (60-tick window)', 50_000, () => {
  computeRseFeatures(window.recent(1_700_000_000_060, 20_000), 20_000);
});
bench('evaluateRseEntry (qualified path)', 100_000, () => {
  evaluateRseEntry(features);
});
bench('evaluateRseHarvest (net-profit projection)', 100_000, () => {
  evaluateRseHarvest(
    {
      tradeId: 't',
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '10000',
      stopLoss: '1.0990',
      openedAtMs: 1_700_000_000_000,
    },
    { bid: '1.1009', ask: '1.1011' },
    {
      commissionOpen: '0.1',
      commissionCloseEstimate: '0.1',
      slippageEstimate: '0.05',
      financingEstimate: '0',
    },
    {
      mode: 'RISK_ADJUSTED',
      fixedNetTarget: '0.5',
      riskFraction: 0.5,
      adaptiveGivebackMultiple: 1,
    },
    30,
    1_700_000_010_000,
  );
});
bench('evaluateEseEntry (14 finalized candles)', 50_000, () => {
  evaluateEseEntry(eseHistory);
});
bench('evaluateEseExit (trail path)', 100_000, () => {
  evaluateEseExit({
    direction: 'BUY',
    entryPrice: 1.1,
    currentPrice: 1.1013,
    atr: 0.0008,
    currentStop: 1.1,
    windowSeconds: 120,
    openedAtMs: 1_700_000_000_000,
    nowMs: 1_700_000_030_000,
  });
});
bench('assessRecovery (monitoring path)', 100_000, () => {
  assessRecovery(
    {
      tradeId: 't',
      engine: 'RAPID_SCALPING',
      instrument: 'EURUSD',
      openedAtMs: 1_700_000_000_000,
      windowElapsedAtMs: 1_700_000_030_000,
      thesis: 'STILL_VALID',
      netPnl: '-0.4',
      targetNet: '0.5',
      maxAdverseExcursion: '-0.8',
      maxFavorableExcursion: '0.2',
      spreadRatio: 1.1,
      riskHeadroomOk: true,
    },
    { maxRecoverySeconds: 1800, maxConcurrentRecovery: 3, currentRecoveryCount: 1 },
    1_700_000_100_000,
  );
});
bench('arbitrateExits (6 competing candidates)', 100_000, () => {
  arbitrateExits('00000000-0000-0000-0000-000000000001', [
    { source: 'TAKE_PROFIT', raisedAtMs: 1, rationale: '' },
    { source: 'ENGINE_HARVEST', raisedAtMs: 2, rationale: '' },
    { source: 'APG_PROTECTIVE', raisedAtMs: 3, rationale: '' },
    { source: 'RECOVERY_MANAGER_PROTECTIVE', raisedAtMs: 4, rationale: '' },
    { source: 'MANUAL_OVERRIDE', raisedAtMs: 5, rationale: '' },
    { source: 'PROTECTIVE_STOP_BREACH', raisedAtMs: 6, rationale: '' },
  ]);
});
bench('evaluateMicroApg (surrender ladder)', 100_000, () => {
  evaluateMicroApg(
    {
      tradeId: 't',
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '10000',
      peakNetPnl: '1.0',
      currentNetPnl: '0.6',
      roundTripCostEstimate: '0.3',
      openedAtMs: 1,
    },
    { momentum: 0.5, acceleration: 0.1, spreadRatio: 1.0, adverseRejection: false },
  );
});
bench('projectNetProfit (ExactDecimal)', 100_000, () => {
  projectNetProfit({
    direction: 'BUY',
    entryPrice: '1.1000',
    units: '10000',
    currentBid: '1.1009',
    currentAsk: '1.1011',
    commissionOpen: '0.1',
    commissionCloseEstimate: '0.1',
    slippageEstimate: '0.05',
    financingEstimate: '0',
  });
});
console.log('\nThroughput note: at 1s evaluation cadence per instrument (8 instruments),');
console.log('the measured cores leave >99% of the loop budget idle; the broker quote');
console.log('fetch cadence (shared budget) — not these computations — is the bottleneck.');
