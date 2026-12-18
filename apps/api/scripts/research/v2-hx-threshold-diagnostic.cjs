'use strict';
/**
 * V2 HX threshold-transfer diagnostic (operator directive 2026-11-29 item 6:
 * "Investigate why development-optimized confidence thresholds fail to
 * generate trades on unseen data").
 *
 *   node v2-hx-threshold-diagnostic.cjs [--data DIR] [--out FILE]
 *
 * Recomputes the campaign's exact threshold-selection mechanics per
 * (symbol x horizon) for the primary model (logistic-l2) and measures,
 * per partition (dev-OOF, val, test, fresh):
 *   - the frozen threshold and the trade rate it implies on dev OOF;
 *   - the SAME absolute cutoff's trade rate on unseen partitions;
 *   - score contraction: mean |p-0.5| per partition (sealed vs OOF);
 *   - the dev-OOF quantile of the cutoff vs the unseen-partitions
 *     quantile of |p-0.5| (how far into the tail the frozen cutoff sits
 *     once the score distribution shifts);
 *   - covariate shift: per-feature (test mean - dev mean)/dev std for
 *     the top drifting features.
 *
 * Also cross-checks every recomputed threshold against the committed
 * campaign checkpoints (exact equality required; mismatch => refusal).
 * Deterministic. Research-only; never order authority.
 */

const fs = require('node:fs');
const path = require('node:path');

const { buildRhFixture } = require('./v2-rh-data-loader.cjs');
const {
  buildHxDataset,
  defaultHxPartitionBoundaries,
  partitionByAvailability,
  synchronizedFoldBoundaries,
  HX_HORIZON_MINUTES,
} = require('./v2-hx-dataset.cjs');
const {
  walkForwardOof,
  predictRows,
  tradesFromPreds,
} = require('./v2-hx-campaign.cjs');
const { FEATURE_NAMES } = require('./v2-prediction-dataset.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const SYMBOLS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'];
const PIP = {
  EURUSD: 0.0001, GBPUSD: 0.0001, USDJPY: 0.01,
  AUDUSD: 0.0001, USDCAD: 0.0001, USDCHF: 0.0001,
};
const MODEL_ID = 'logistic-l2';
const THRESHOLD_GRID = [0.0, 0.05, 0.10, 0.15];

function argValue(name, fallback) {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  return fallback;
}

function stdevValues(values) {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const acc = values.reduce((s, v) => s + (v - mean) * (v - mean), 0);
  return Math.sqrt(acc / (n - 1));
}

const absP = (p) => Math.abs(p - 0.5);

function meanAbsP(preds) {
  if (preds.length === 0) return null;
  return preds.reduce((s, p) => s + absP(p.p), 0) / preds.length;
}

function tradeRateAt(preds, thr) {
  if (preds.length === 0) return null;
  const n = preds.filter((p) => absP(p.p) >= thr && !p.spansClosure).length;
  return n / preds.length;
}

/** Quantile position of `thr` within the |p-0.5| distribution. */
function quantilePos(preds, thr) {
  if (preds.length === 0) return null;
  const vals = preds.map((p) => absP(p.p)).sort((a, b) => a - b);
  let count = 0;
  for (const v of vals) if (v >= thr) count += 1;
  return count / vals.length;
}

function main() {
  const dataDir = argValue('data', '/home/z/my-project/data/m1');
  const outPath = argValue('out',
    path.join(repoRoot, 'runs', 'v2-hx-threshold-diagnostic-20261129',
      'threshold-diagnostic.json'));
  const stateDir = path.join(repoRoot, 'runs', 'v2-hx-campaign-20261129');

  const months = [];
  for (let y = 2021, m = 11; months.length < 61;) {
    months.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1;
    if (m === 13) { y += 1; m = 1; }
  }
  const boundaries = defaultHxPartitionBoundaries();
  const foldBoundaries = synchronizedFoldBoundaries(
    Math.round(Date.parse('2021-11-01T00:00:00Z') / 1000), boundaries.devEnd, 5,
  );

  const cells = [];
  for (const symbol of SYMBOLS) {
    const fixture = buildRhFixture({ dataDir, symbols: [symbol], months });
    const prov = fixture.perSymbol[0];
    const dataset = buildHxDataset(fixture, { horizons: HX_HORIZON_MINUTES });
    const entryPrice = dataset.rows[Math.floor(dataset.rows.length / 2)].entryPrice;
    const measuredSpreadPips = prov.measuredSpread.medianSpreadPips;
    const roundTripPips = 2 * measuredSpreadPips + 0.2;
    const pip = PIP[symbol];

    // checkpoint cross-check (thresholds + counts must match the campaign)
    const checkpoint = JSON.parse(fs.readFileSync(
      path.join(stateDir, `symbol-${symbol}.json`), 'utf8'));
    const cpCells = new Map(checkpoint.cells.map((c) => [c.horizonMinutes, c]));

    const partitionsAll = partitionByAvailability(dataset, boundaries);
    for (const h of HX_HORIZON_MINUTES) {
      const parts = partitionsAll[h];
      const sigma = stdevValues(parts.dev.map((r) => r.horizons[h].fwdRet));
      if (sigma === null || sigma <= 0) continue;
      const costRet = (roundTripPips * pip) / entryPrice;

      const oof = walkForwardOof(parts.dev, {
        nFolds: 5, horizonMinutes: h, modelId: MODEL_ID, foldBoundaries,
      });
      // Identical selection to evaluateHxCell: maximize meanR on dev OOF.
      let bestThr = 0;
      let bestMeanR = -Infinity;
      for (const thr of THRESHOLD_GRID) {
        const trades = tradesFromPreds(oof.preds, {
          threshold: thr, sigma, costRet,
        });
        if (trades.length === 0) continue;
        const meanR = trades.reduce((s, v) => s + v, 0) / trades.length;
        if (meanR > bestMeanR) { bestMeanR = meanR; bestThr = thr; }
      }
      const cp = cpCells.get(h);
      const cpThr = cp.models[MODEL_ID].test.threshold;
      if (cpThr !== bestThr) {
        console.error('[thr] REFUSED: threshold mismatch %s h=%d: checkpoint'
          + ' %s != recomputed %s', symbol, h, cpThr, bestThr);
        process.exit(2);
      }

      const valPreds = predictRows(MODEL_ID, parts.dev, parts.val, h);
      const testPreds = predictRows(MODEL_ID, [...parts.dev, ...parts.val], parts.test, h);
      const freshPreds = predictRows(MODEL_ID,
        [...parts.dev, ...parts.val, ...parts.test], parts.fresh, h);

      // Covariate shift: raw feature means on dev vs test.
      const shift = {};
      for (const fname of FEATURE_NAMES) {
        const devVals = parts.dev.map((r) => r.features[fname]);
        const testVals = parts.test.map((r) => r.features[fname]);
        const devMean = devVals.reduce((s, v) => s + v, 0) / devVals.length;
        const testMean = testVals.reduce((s, v) => s + v, 0) / testVals.length;
        const sd = stdevValues(devVals);
        if (sd && sd > 0) shift[fname] = (testMean - devMean) / sd;
      }
      const topShift = Object.entries(shift)
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 3);

      cells.push(Object.freeze({
        symbol,
        horizonMinutes: h,
        thresholdFrozen: bestThr,
        devOofTradeRate: tradeRateAt(oof.preds, bestThr),
        valTradeRate: tradeRateAt(valPreds, bestThr),
        testTradeRate: tradeRateAt(testPreds, bestThr),
        freshTradeRate: tradeRateAt(freshPreds, bestThr),
        devOofMeanAbsP: meanAbsP(oof.preds),
        valMeanAbsP: meanAbsP(valPreds),
        testMeanAbsP: meanAbsP(testPreds),
        freshMeanAbsP: meanAbsP(freshPreds),
        cutoffDevOofQuantile: quantilePos(oof.preds, bestThr),
        cutoffTestQuantile: quantilePos(testPreds, bestThr),
        cutoffFreshQuantile: quantilePos(freshPreds, bestThr),
        topFeatureShifts: topShift.map(([f, v]) => ({ feature: f, sdUnits: Number(v.toFixed(3)) })),
        nOofPreds: oof.preds.length,
      }));
      console.log('[thr] %s h=%dm thr=%.2f devRate=%s testRate=%s freshRate=%s',
        symbol, h, bestThr,
        tradeRateAt(oof.preds, bestThr) === null ? 'null'
          : tradeRateAt(oof.preds, bestThr).toFixed(4),
        tradeRateAt(testPreds, bestThr) === null ? 'null'
          : tradeRateAt(testPreds, bestThr).toFixed(4),
        tradeRateAt(freshPreds, bestThr) === null ? 'null'
          : tradeRateAt(freshPreds, bestThr).toFixed(4));
    }
  }

  // Aggregates over the 30 primary cells.
  const withRates = cells.filter((c) => c.devOofTradeRate !== null
    && c.testTradeRate !== null);
  const agg = {
    cells: cells.length,
    meanDevOofTradeRate: withRates.reduce((s, c) => s + c.devOofTradeRate, 0) / withRates.length,
    meanTestTradeRate: withRates.reduce((s, c) => s + c.testTradeRate, 0) / withRates.length,
    meanFreshTradeRate: withRates.reduce((s, c) => s + (c.freshTradeRate ?? 0), 0) / withRates.length,
    zeroTradeTestCells: cells.filter((c) => c.testTradeRate === 0).length,
    zeroTradeFreshCells: cells.filter((c) => c.freshTradeRate === 0).length,
  };
  const contraction = cells.filter((c) => c.devOofMeanAbsP && c.testMeanAbsP);
  agg.meanOofMeanAbsP = contraction.reduce((s, c) => s + c.devOofMeanAbsP, 0) / contraction.length;
  agg.meanTestMeanAbsP = contraction.reduce((s, c) => s + c.testMeanAbsP, 0) / contraction.length;
  agg.meanContractionRatioTestVsOof = contraction.reduce(
    (s, c) => s + c.testMeanAbsP / c.devOofMeanAbsP, 0) / contraction.length;
  agg.meanFreshMeanAbsP = contraction.reduce(
    (s, c) => s + (c.freshMeanAbsP ?? 0), 0) / contraction.length;

  const artifact = {
    scenario: 'HX_THRESHOLD_TRANSFER_DIAGNOSTIC',
    runDate: '2026-11-29',
    modelId: MODEL_ID,
    question: 'Why do dev-optimized confidence thresholds produce zero/few trades on unseen data?',
    perCell: cells,
    aggregates: agg,
    note: 'thresholds recomputed with campaign mechanics and cross-checked equal to committed checkpoints',
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const json = JSON.stringify(artifact, null, 1);
  fs.writeFileSync(outPath, `${json}\n`);
  console.log('[thr] artifact: %s (%d bytes)', path.relative(repoRoot, outPath),
    Buffer.byteLength(json));
  console.log('[thr] aggregates: %s', JSON.stringify(agg, null, 1));
}

if (require.main === module) {
  main();
}

module.exports = {
  absP,
  meanAbsP,
  tradeRateAt,
  quantilePos,
};
