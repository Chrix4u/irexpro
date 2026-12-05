'use strict';
/** Unit tests for v2-hx-campaign.cjs (chunked cell evaluation, cost grid,
 *  vol arms, corrections, gate). Synthetic data only — no real corpus. */

const test = require('node:test');
const assert = require('node:assert');

const {
  HX_MODEL_IDS,
  HX_STAT_MIN_NBOOT,
  createExtendedLogisticL2,
  createHxModel,
  evaluateHxCell,
  assembleHxCampaign,
  tradesFromPreds,
  tradeStats,
  walkForwardOof,
} = require('./v2-hx-campaign.cjs');
const {
  buildHxDataset,
  fixtureFromM1Bars,
  defaultHxPartitionBoundaries,
  partitionByAvailability,
  synchronizedFoldBoundaries,
} = require('./v2-hx-dataset.cjs');

const T = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 1000);

function makeM1Bars(startSec, nBars) {
  const bars = [];
  let close = 1.2;
  for (let i = 0; i < nBars; i += 1) {
    const t = startSec + i * 60;
    const drift = Math.sin((i % 360) / 180) * 0.0004;
    const open = close;
    close += drift;
    bars.push(Object.freeze({
      t, open, high: Math.max(open, close) + 0.0002,
      low: Math.min(open, close) - 0.0002, close, volume: 10, spreadPoints: 2,
    }));
  }
  return bars;
}

test('extended logistic (vol arm) learns a separable volatility pattern', () => {
  // Rows whose up-label is a deterministic function of a volatility
  // extra: high volRatio -> up=1, low -> up=0.
  const rows = [];
  for (let i = 0; i < 400; i += 1) {
    const volRatio = 0.5 + (i % 2 === 0 ? 2.0 : 0.1);
    rows.push({
      features: {
        m1Mom: 0, m1Vol: 0.001, m5Mom: 0, m5Vol: 0.002, m5RangePos: 0.5,
        m5Body: 0.5, m15Mom: 0, m15Vol: 0.002, h1Mom: 0, h1Vol: 0.002,
        h4Mom: 0, h4Vol: volRatio === 2.5 ? 0.0004 : 0.02,
        volRatio, momSharp: 0, microVolRatio: 0.5,
      },
      labels: { up: i % 2 === 0 ? 1 : 0 },
    });
  }
  const model = createExtendedLogisticL2(
    ['m5Vol', 'h4Vol', 'volRatio', 'momSharp'],
    { iterations: 200 },
  );
  model.fit(rows);
  const pHigh = model.predict(rows[0].features).p;
  const pLow = model.predict(rows[1].features).p;
  assert.ok(pHigh > 0.85, `pHigh=${pHigh}`);
  assert.ok(pLow < 0.15, `pLow=${pLow}`);
});

test('tradesFromPreds respects thresholds and closure exclusion', () => {
  const preds = [
    { p: 0.8, fwdRet: 0.002, spansClosure: false },
    { p: 0.5, fwdRet: 0.002, spansClosure: false }, // no signal, no trade
    { p: 0.2, fwdRet: -0.001, spansClosure: false },
    { p: 0.9, fwdRet: 0.001, spansClosure: true },  // weekend hold
  ];
  const trades = tradesFromPreds(preds, { threshold: 0.1, sigma: 0.001, costRet: 0.0002 });
  assert.strictEqual(trades.length, 2); // long + short; closure excluded
  assert.ok(Math.abs(trades[0] - (0.002 - 0.0002) / 0.001) < 1e-9);
  assert.ok(Math.abs(trades[1] - (-(-0.001) - 0.0002) / 0.001) < 1e-9);
  const withClosure = tradesFromPreds(preds, {
    threshold: 0.1, sigma: 0.001, costRet: 0.0002, includeClosure: true,
  });
  assert.strictEqual(withClosure.length, 3);
});

test('tradeStats reports MBB CI, hit rate and dependence', () => {
  const stats = tradeStats([1, -0.5, 1, -0.5, 1, 1, -0.5, 1], { nBoot: 500 });
  assert.strictEqual(stats.nTrades, 8);
  assert.strictEqual(stats.hitRate, 0.625);
  assert.ok(stats.ci95[0] < stats.meanR && stats.meanR < stats.ci95[1]);
  assert.ok(Number.isFinite(stats.lag1));
  assert.ok(stats.blockLength >= 2);
  assert.deepStrictEqual(tradeStats([]).nTrades, 0);
  assert.strictEqual(tradeStats([]).meanR, null);
});

test('tradeStats default bootstrap resolution is at least 9,999 replicates', () => {
  const series = Array.from({ length: 200 }, (_, i) => (i % 3 ? 0.4 : -0.8));
  const stats = tradeStats(series); // no explicit nBoot: must default >= 9999
  assert.ok(HX_STAT_MIN_NBOOT >= 9999, `floor ${HX_STAT_MIN_NBOOT} < 9999`);
  assert.ok(stats.ci95[0] <= stats.meanR && stats.meanR <= stats.ci95[1]);
});

test('walkForwardOof purges train rows whose labels cross the boundary', () => {
  // 300 hourly rows; horizon 240m. Fold boundary at row 100's t + 1200s.
  const t0 = T('2025-10-01');
  const rows = [];
  for (let i = 0; i < 300; i += 1) {
    const t = t0 + i * 3600;
    rows.push(Object.freeze({
      t,
      features: { m1Mom: 0, m1Vol: 1, m5Mom: 0, m5Vol: 1, m5RangePos: 0.5,
        m5Body: 0.5, m15Mom: 0, m15Vol: 1, h1Mom: 0, h1Vol: 1, h4Mom: 0, h4Vol: 1 },
      horizons: {
        240: Object.freeze({
          up: i % 2, fwdRet: (i % 2 ? 1 : -1) * 0.001,
          availableAt: t + 240 * 60, gapSeconds: 0, spansClosure: false,
        }),
      },
    }));
  }
  const boundary = rows[100].t + 1200; // row 100's t + 20min
  const { preds, folds } = walkForwardOof(rows, {
    nFolds: 3, horizonMinutes: 240, modelId: 'prior',
    foldBoundaries: [boundary, rows[200].t],
  });
  // Fold 1 trains on rows t <= boundary AND availableAt <= boundary.
  // Rows 97..100 have t <= boundary but availableAt = t + 4h > boundary
  // -> purged (4 rows; the fold boundary is 20min past row 100's t).
  const fold1 = folds[1];
  assert.strictEqual(fold1.purgedByAvailability, 4, `purged=${fold1.purgedByAvailability}`);
  assert.strictEqual(fold1.nTrain, 97);
  assert.strictEqual(fold1.nEval, 100);
  assert.ok(preds.length > 0);
});

test('evaluateHxCell evaluates the full grid on synthetic data', () => {
  // ~14.3 months of continuous synthetic M1 across all four partitions
  // (through 2026-11-10, covering the fresh segment after 2026-11-01).
  const start = T('2025-10-01');
  const bars = makeM1Bars(start, 14 * 30 * 24 * 60 + 9 * 24 * 60);
  const fixture = fixtureFromM1Bars({ EURUSD: bars });
  const dataset = buildHxDataset(fixture, { horizons: [60] });
  const boundaries = defaultHxPartitionBoundaries();
  const parts = partitionByAvailability(dataset, boundaries)[60];
  const devT0 = T('2025-10-01');
  const devT1 = boundaries.devEnd;
  const cell = evaluateHxCell({
    symbol: 'EURUSD', horizonMinutes: 60,
    devRows: parts.dev, valRows: parts.val, testRows: parts.test, freshRows: parts.fresh,
    nFolds: 3,
    foldBoundaries: synchronizedFoldBoundaries(devT0, devT1, 3),
    measuredSpreadPips: 0.2, pip: 0.0001, entryPrice: 1.2,
    thresholdGrid: [0.0, 0.05],
  });

  assert.deepStrictEqual([...HX_MODEL_IDS], ['prior', 'logistic-l2', 'recency-logistic', 'logistic-vol']);
  for (const modelId of HX_MODEL_IDS) {
    const m = cell.models[modelId];
    assert.ok(m.oof.n > 0, `${modelId} OOF rows`);
    assert.ok(Number.isFinite(m.oof.threshold));
    assert.ok(m.oof.folds.length === 3);
    for (const partition of ['val', 'test', 'fresh']) {
      assert.ok(m[partition] && m[partition].n > 0, `${modelId} ${partition}`);
      const variants = Object.keys(m[partition].trades);
      assert.ok(variants.includes('baseline'));
      // Threshold 0 on closure-free synthetic data must produce trades.
      if (m[partition].trades.baseline.nTrades !== undefined) {
        assert.ok(m[partition].trades.baseline.nTrades > 0,
          `${modelId} ${partition} produced zero trades (shape regression)`);
        assert.ok(m[partition].trades.baseline.ci95 !== null,
          `${modelId} ${partition} MBB CI must be present for n>=8 trades`);
      }
      assert.ok(variants.includes('highCommission'));
      assert.ok(variants.includes('slippage0_5'));
      assert.ok(variants.includes('slippage1_0'));
      assert.ok(variants.includes('financedAllHolds'));
      const fin = m[partition].trades.financedAllHolds;
      const base = m[partition].trades.baseline;
      if (fin.meanR !== null && base.meanR !== null && fin.nTrades === base.nTrades) {
        // Closure-free synthetic data: the only difference is the financing
        // deduction of 0.5R/24h x (h/60) hours per trade.
        const expectedDrop = (0.5 / 24) * (60 / 60);
        assert.ok(
          Math.abs((base.meanR - fin.meanR) - expectedDrop) < 0.05,
          `financing must deduct ~${expectedDrop.toFixed(3)}R, got ${(base.meanR - fin.meanR).toFixed(4)}`,
        );
      }
      assert.ok(typeof m[partition].closureSpanningSignals === 'number');
      assert.ok(m[partition].auc.auc === null || (m[partition].auc.auc > 0 && m[partition].auc.auc < 1));
    }
    assert.ok(m.volGate.band.length === 2);
    assert.ok(m.volGate.testTrades !== undefined);
  }
});

test('assembleHxCampaign applies corrections and gates honestly', () => {
  const mkCell = (symbol, meanR, ci) => ({
    symbol, horizonMinutes: 60,
    models: {
      'logistic-l2': {
        test: { trades: { baseline: { meanR, ci95: ci } }, auc: { auc: 0.5 } },
        val: { trades: { baseline: { meanR, ci95: ci } }, auc: { auc: 0.5 } },
        fresh: { trades: { baseline: { meanR, ci95: ci } }, auc: { auc: 0.5 } },
      },
      prior: {
        test: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
        val: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
        fresh: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
      },
    },
  });
  // A failing case: negative mean R with CI excluding zero.
  const cells = [mkCell('EURUSD', -0.05, [-0.08, -0.02]), mkCell('USDJPY', -0.02, [-0.04, 0.01])];
  const assembled = assembleHxCampaign(cells);
  assert.strictEqual(assembled.gate.recommendation, 'NOT_RECOMMENDED');
  assert.strictEqual(assembled.gate.anyFamilyPass, false);
  // A passing case survives MBB CI and family-wise correction and the
  // USDJPY fresh replication check.
  const goodCells = [
    mkCell('EURUSD', 0.12, [0.05, 0.19]),
    { ...mkCell('USDJPY', 0.14, [0.06, 0.22]),
      models: {
        'logistic-l2': {
          test: { trades: { baseline: { meanR: 0.14, ci95: [0.06, 0.22] } }, auc: { auc: 0.53 } },
          val: { trades: { baseline: { meanR: 0.14, ci95: [0.06, 0.22] } }, auc: { auc: 0.53 } },
          fresh: { trades: { baseline: { meanR: 0.14, ci95: [0.06, 0.22] } }, auc: { auc: 0.53 } },
        },
        prior: {
          test: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
          val: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
          fresh: { trades: { baseline: { meanR: 0, ci95: [-0.1, 0.1] } }, auc: { auc: 0.5 } },
        },
      } },
  ];
  const goodAssembled = assembleHxCampaign(goodCells);
  assert.strictEqual(goodAssembled.gate.anyFamilyPass, true);
  assert.strictEqual(goodAssembled.gate.recommendation, 'BROKER_CONNECTED_DEMO_EVALUATION_ONLY');
  assert.strictEqual(goodAssembled.corrections.holmFamilySize, 2);
  assert.strictEqual(goodAssembled.corrections.bhTableSize, 4);
});

test('createHxModel refuses unknown ids and stats stay deterministic', () => {
  assert.throws(() => createHxModel('xgboost'), /HX_CAMPAIGN_MODEL_UNKNOWN/);
  const a = tradeStats([0.1, 0.2, 0.3, -0.1, 0.05], { seed: 77 });
  const b = tradeStats([0.1, 0.2, 0.3, -0.1, 0.05], { seed: 77 });
  assert.deepStrictEqual(a, b);
});
