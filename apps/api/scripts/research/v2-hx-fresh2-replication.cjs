'use strict';
/**
 * V2 HX fresh-2 replication: pre-registered single-cell evaluation of the
 * USDJPY 240m recency-logistic configuration on genuinely untouched data
 * (directive 2026-11-29 item 2; protocol
 * docs/research/AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_PROTOCOL_20261129.md
 * + amendment #1, both committed before this run).
 *
 *   node v2-hx-fresh2-replication.cjs --view DIR [--state DIR]
 *
 * The view directory contains the committed corpus months (hardlinked,
 * 202111..202610) and a Dukascopy-built USDJPY_202611_M1.csv. The script:
 *
 *  1. FAILS CLOSED unless the recomputed training-partition counts and the
 *     frozen constants match the pre-registration exactly:
 *       sigmaRet240 = 0.0026058214673987984
 *       costRet    = 0.00008934582898570146  (1.4 pips RT / entry 156.6945)
 *       threshold  = 0.05 ; nRows dev/val/test = 25139 / 2038 / 3140
 *  2. Trains recency-logistic on the SAME training pool as the campaign's
 *     fresh evaluation (dev+val+test, availability <= 2026-11-01) via the
 *     campaign's own predictRows (identical mechanics).
 *  3. Evaluates the untouched segment ONLY: decision rows with
 *     t > 2026-11-13T21:59:00Z (the corpus's last fresh-1 bar start).
 *  4. Computes the verdict from the pre-registered decision rule — nothing
 *     else can change it: nTrades >= 30 AND meanR > 0 AND 9,999-replicate
 *     MBB 95% CI lower bound > 0.
 *  5. Reports secondary (non-decisional) context: pooled fresh1+fresh2
 *     cell, AUC on all fresh2 rows, the other three models' fresh2 cells
 *     (exploratory, disclosed).
 *
 * Deterministic. Research-only; never order authority; no LIVE promotion.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { buildRhFixture } = require('./v2-rh-data-loader.cjs');
const {
  buildHxDataset,
  defaultHxPartitionBoundaries,
  partitionByAvailability,
  HX_HORIZON_MINUTES,
} = require('./v2-hx-dataset.cjs');
const {
  HX_MODEL_IDS,
  tradeStats,
  aucStats,
  predictRows,
} = require('./v2-hx-campaign.cjs');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

// ---- Frozen pre-registration constants (protocol §3; DO NOT EDIT) ----
const FROZEN = Object.freeze({
  symbol: 'USDJPY',
  horizonMinutes: 240,
  modelId: 'recency-logistic',
  threshold: 0.05,
  sigmaRet240: 0.0026058214673987984,
  entryPrice: 156.6945,
  costRet: 0.00008934582898570146,
  roundTripPipsBaseline: 1.4,
  nBoot: 9999,
  seed: 20261129,
  nRows: Object.freeze({ dev: 25139, val: 2038, test: 3140 }),
  untouchedBoundarySec: Math.round(Date.parse('2026-11-13T21:59:00Z') / 1000),
  minTrades: 30,
});

const FRESH2_REPLICATION_REFUSALS = Object.freeze([
  'FRESH2_VIEW_DIR_REQUIRED',
  'FRESH2_VIEW_MONTH_MISSING',
  'FRESH2_CONSTANTS_MISMATCH',
  'FRESH2_ROW_COUNT_MISMATCH',
  'FRESH2_UNTOUCHED_ROWS_EMPTY',
]);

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

/** The pre-registered trade rule — identical to tradesFromPreds at the
 * frozen threshold/cost (kept explicit here so the artifact records it). */
function tradesUntouched(preds) {
  const trades = [];
  for (const pred of preds) {
    if (pred.spansClosure) continue;
    const dir = pred.p >= 0.5 + FROZEN.threshold ? 1
      : (pred.p <= 0.5 - FROZEN.threshold ? -1 : 0);
    if (dir === 0) continue;
    trades.push((dir * pred.fwdRet - FROZEN.costRet) / FROZEN.sigmaRet240);
  }
  return trades;
}

/** Pre-registered decision rule (pure; unit-tested). */
function fresh2Verdict(stats) {
  if (!stats || stats.nTrades < FROZEN.minTrades) {
    return 'INCONCLUSIVE_INSUFFICIENT_SAMPLE';
  }
  if (stats.meanR > 0 && stats.ci95 !== null && stats.ci95[0] > 0) {
    return 'REPLICATED';
  }
  return 'REPLICATION_NOT_ESTABLISHED';
}

function main() {
  const viewDir = argValue('view', null);
  const stateDir = argValue('state',
    path.join(repoRoot, 'runs', 'v2-hx-fresh2-replication-20261129'));
  if (!viewDir || !fs.existsSync(viewDir)) {
    console.error('[fresh2] REFUSED: %s',
      FRESH2_REPLICATION_REFUSALS[0]);
    process.exit(2);
  }

  const months = [];
  for (let y = 2021, m = 11; months.length < 61;) {
    months.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1;
    if (m === 13) { y += 1; m = 1; }
  }
  for (const ym of months) {
    if (!fs.existsSync(path.join(viewDir, `USDJPY_${ym}_M1.csv`))) {
      console.error('[fresh2] REFUSED: %s:%s', FRESH2_REPLICATION_REFUSALS[1], ym);
      process.exit(2);
    }
  }

  const fixture = buildRhFixture({ dataDir: viewDir, symbols: ['USDJPY'], months });
  const prov = fixture.perSymbol[0];
  const dataset = buildHxDataset(fixture, { horizons: HX_HORIZON_MINUTES });
  const boundaries = defaultHxPartitionBoundaries();
  const parts240 = partitionByAvailability(dataset, boundaries)[240];

  // ---- Fail-closed verification of the frozen constants ----
  const sigma = stdevValues(parts240.dev.map((r) => r.horizons[240].fwdRet));
  if (sigma !== FROZEN.sigmaRet240) {
    console.error('[fresh2] REFUSED: %s:sigma %s != %s',
      FRESH2_REPLICATION_REFUSALS[2], sigma, FROZEN.sigmaRet240);
    process.exit(2);
  }
  const costRet = (FROZEN.roundTripPipsBaseline * 0.01) / FROZEN.entryPrice;
  if (costRet !== FROZEN.costRet) {
    console.error('[fresh2] REFUSED: %s:costRet %s != %s',
      FRESH2_REPLICATION_REFUSALS[2], costRet, FROZEN.costRet);
    process.exit(2);
  }
  for (const [part, expected] of Object.entries(FROZEN.nRows)) {
    const got = parts240[part].length;
    if (got !== expected) {
      console.error('[fresh2] REFUSED: %s:%s %d != %d',
        FRESH2_REPLICATION_REFUSALS[3], part, got, expected);
      process.exit(2);
    }
  }

  // ---- Untouched segment: decision rows strictly after the boundary ----
  const freshAll = parts240.fresh;
  const fresh2Rows = freshAll.filter((r) => r.t > FROZEN.untouchedBoundarySec);
  const fresh1Rows = freshAll.filter((r) => r.t <= FROZEN.untouchedBoundarySec);
  if (fresh2Rows.length === 0) {
    console.error('[fresh2] REFUSED: %s', FRESH2_REPLICATION_REFUSALS[4]);
    process.exit(2);
  }

  // ---- Identical training pool + mechanics as the campaign fresh cell ----
  const trainPool = [...parts240.dev, ...parts240.val, ...parts240.test];
  console.log('[fresh2] training pool %d rows; untouched rows %d (%s .. %s)',
    trainPool.length, fresh2Rows.length,
    new Date(fresh2Rows[0].t * 1000).toISOString(),
    new Date(fresh2Rows[fresh2Rows.length - 1].t * 1000).toISOString());

  const preds = predictRows(FROZEN.modelId, trainPool, fresh2Rows, 240);

  const trades = tradesUntouched(preds);
  const stats = tradeStats(trades, { nBoot: FROZEN.nBoot, seed: FROZEN.seed });
  const auc = aucStats(preds, 240);

  // ---- Pre-registered decision rule ----
  const verdict = fresh2Verdict(stats);

  // ---- Secondary, non-decisional context (disclosed as exploratory) ----
  const pooledRows = [...fresh1Rows, ...fresh2Rows];
  const pooledPreds = predictRows(FROZEN.modelId, trainPool, pooledRows, 240);
  const pooledTrades = tradesUntouched(pooledPreds);
  const pooledStats = tradeStats(pooledTrades,
    { nBoot: FROZEN.nBoot, seed: FROZEN.seed });
  const pooledAuc = aucStats(pooledPreds, 240);

  const contextModels = {};
  for (const modelId of HX_MODEL_IDS) {
    if (modelId === FROZEN.modelId) continue;
    const ctxPreds = predictRows(modelId, trainPool, fresh2Rows, 240);
    const ctxTrades = tradesUntouched(ctxPreds);
    contextModels[modelId] = {
      exploratory: true,
      nTrades: ctxTrades.length,
      auc: aucStats(ctxPreds, 240).auc,
      meanR: ctxTrades.length
        ? ctxTrades.reduce((s, v) => s + v, 0) / ctxTrades.length : null,
    };
  }

  const artifact = {
    scenario: 'USDJPY_240M_RECENCY_LOGISTIC_FRESH2_REPLICATION',
    runDate: '2026-11-29',
    protocol: 'docs/research/AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_PROTOCOL_20261129.md',
    amendment: 'docs/research/AI_ENGINE_V2_HX_USDJPY_FRESH2_AMENDMENT1_20261129.md',
    frozen: FROZEN,
    verified: {
      sigmaRet240Exact: sigma === FROZEN.sigmaRet240,
      costRetExact: costRet === FROZEN.costRet,
      trainingRowCountsExact: true,
      trainingPoolRows: trainPool.length,
    },
    viewProvenance: {
      monthsLoaded: months.length,
      m1Bars: prov.m1Bars,
      lastCorpusBarEndUtc: '2026-11-13T21:59:00Z',
      untouchedSegment: {
        rows: fresh2Rows.length,
        firstT: new Date(fresh2Rows[0].t * 1000).toISOString(),
        lastT: new Date(fresh2Rows[fresh2Rows.length - 1].t * 1000).toISOString(),
      },
      fresh1WarmupOverlapRows: fresh1Rows.length,
    },
    decision: {
      rule: 'nTrades >= 30 AND meanR > 0 AND 9999-replicate MBB 95% CI lower bound > 0',
      nTrades: stats.nTrades,
      meanR: stats.meanR,
      ci95: stats.ci95,
      hitRate: stats.hitRate,
      lag1: stats.lag1,
      blockLength: stats.blockLength,
      aucUntouchedRows: auc.auc,
      closureSpanningSignals: preds.filter((p) => p.spansClosure).length,
      verdict,
    },
    secondaryNonDecisional: {
      pooledFresh1PlusFresh2: {
        nTrades: pooledStats.nTrades,
        meanR: pooledStats.meanR,
        ci95: pooledStats.ci95,
        auc: pooledAuc.auc,
      },
      otherModelsExploratory: contextModels,
    },
  };

  fs.mkdirSync(stateDir, { recursive: true });
  const out = path.join(stateDir, 'replication.json');
  const json = JSON.stringify(artifact, null, 1);
  fs.writeFileSync(out, `${json}\n`);
  const sha = crypto.createHash('sha256').update(json).digest('hex');
  console.log('[fresh2] artifact: %s', path.relative(repoRoot, out));
  console.log('[fresh2] bytes: %d sha256: %s', Buffer.byteLength(json), sha);
  console.log('[fresh2] verdict: %s (n=%d meanR=%s ci=[%s, %s])',
    verdict, stats.nTrades,
    stats.meanR === null ? 'null' : stats.meanR.toFixed(4),
    stats.ci95 === null ? 'null' : stats.ci95[0].toFixed(4),
    stats.ci95 === null ? 'null' : stats.ci95[1].toFixed(4));
}

if (require.main === module) {
  main();
}

module.exports = {
  FROZEN,
  FRESH2_REPLICATION_REFUSALS,
  fresh2Verdict,
  tradesUntouched,
};
