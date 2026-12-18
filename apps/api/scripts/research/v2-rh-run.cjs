#!/usr/bin/env node
'use strict';
/**
 * V2 RH real historical market-data campaign runner (CLI, RH-5..RH-7).
 *
 * Executes the RH campaign at full scale on GENUINE public market data:
 *
 *   six symbols (EURUSD, GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF),
 *   12 complete months of real HistData-derived canonical UTC M1 bars
 *   (2025-11 .. 2026-10), aggregated through the PI-1 contract into
 *   M5/M15/H1/H4 context with strict closed-candle controls,
 *   chronological partitions: dev (< 2026-07-01) / validation
 *   (2026-07 .. 2026-08) / untouched test (2026-09 .. 2026-10, sealed),
 *   five-fold chronological walk-forward with purge + embargo on dev,
 *   candidate classes: prior, L2 logistic, recency-weighted logistic,
 *   boosted stumps (25/100 rounds); ridge, AR(5), boosted regression;
 *   vol-expansion regime task; REAL measured spreads from the tick data;
 *   commission baseline 0.2 pips + 0.6 pips high-cost sensitivity.
 *
 * The offline M1 directory is REQUIRED (real data is never in-repo):
 *   --data DIR  (default: /home/z/my-project/data/m1)
 * Deterministic: two runs over the same data produce identical JSON.
 * Usage: node v2-rh-run.cjs [--data DIR] [--out DIR]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { runRhCampaign } = require('./v2-rh-campaign.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

function argValue(name, fallback) {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  return fallback;
}

const dataDir = argValue('data', '/home/z/my-project/data/m1');
const outDir = path.join(repoRoot, 'runs', 'v2-rh-campaign-20261128');

if (!fs.existsSync(dataDir)) {
  console.error('[rh-run] REFUSED: data directory not found: %s', dataDir);
  process.exit(2);
}

console.log('[rh-run] full-scale REAL-DATA campaign: months=12 symbols=6 folds=5 stumps=25/100');
console.log('[rh-run] data dir: %s', dataDir);
console.log('[rh-run] partitions: dev <2026-07-01 < val <2026-09-01 <= untouched-test');

const result = runRhCampaign({
  dataDir,
  symbols: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'],
  nFolds: 5,
  stumpsSmall: 25,
  stumpsLarge: 100,
});

const json = JSON.stringify(result, null, 2);
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'rh-results.json');
fs.writeFileSync(outFile, json + '\n');
const sha256 = crypto.createHash('sha256').update(json).digest('hex');

console.log('[rh-run] artifact: %s', path.relative(repoRoot, outFile));
console.log('[rh-run] bytes: %d', Buffer.byteLength(json));
console.log('[rh-run] sha256: %s', sha256);

// Key honest numbers for the record.
const splits = result.splits;
console.log('[rh-run] rows: dev=%d val=%d test(untouched)=%d',
  splits.devRows, splits.valRows, splits.testRows);
for (const sym of result.provenance.perSymbol) {
  console.log('[rh-run] %s: M1=%d spread median %s pips (p10 %s p90 %s)',
    sym.symbol, sym.m1Bars,
    sym.measuredSpread.medianSpreadPips.toFixed(2),
    sym.measuredSpread.p10SpreadPips.toFixed(2),
    sym.measuredSpread.p90SpreadPips.toFixed(2));
}
const dirTest = result.testEvaluation.direction;
for (const [modelId, block] of Object.entries(dirTest)) {
  const auc = block.layerA.auc.value;
  console.log('[rh-run] direction test AUC %s: %s (z=%s)',
    modelId,
    auc === null ? 'null' : auc.toFixed(4),
    block.layerA.auc.z === null ? 'null' : block.layerA.auc.z.toFixed(2));
}
const lb = result.layerBAfterCost.baselineCommission;
for (const [modelId, block] of Object.entries(lb)) {
  const s = block.stats;
  console.log('[rh-run] Layer B after-cost %s: nTrades=%d meanR=%s ci95=[%s, %s]',
    modelId, s.nTrades,
    s.meanRPerTrade === null ? 'null' : s.meanRPerTrade.toFixed(4),
    s.ci95 === null || s.ci95[0] === null ? 'null' : s.ci95[0].toFixed(4),
    s.ci95 === null || s.ci95[1] === null ? 'null' : s.ci95[1].toFixed(4));
}
console.log('[rh-run] gate: %s (anyModelPasses=%s)',
  result.gate.recommendation, result.gate.anyModelPasses);
console.log('[rh-run] done.');
