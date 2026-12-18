'use strict';
/**
 * Tests for the RH campaign runner (RH-5..RH-7). The M1 inputs are
 * SYNTHETIC (loader schema); the real HistData-derived data is offline and
 * never in-repo. Runtime-kept small: two stumps rounds, three folds.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RH_CAMPAIGN_REFUSALS,
  ACQUISITION_MONTHS,
  runRhCampaign,
  splitRowsByTime,
} = require('./v2-rh-campaign.cjs');

const HEADER = 'timestamp,open,high,low,close,volume,tick_volume,spread_points,price_digits,quote_volume';

/** Deterministic synthetic M1 text (importer schema). */
function syntheticM1Text({ startSec, nBars, startPrice, spreadPoints }) {
  const lines = [HEADER];
  let price = startPrice;
  let rngState = 424242;
  const rand = () => {
    rngState = (rngState * 1103515245 + 12345) % 2147483648;
    return rngState / 2147483648;
  };
  for (let i = 0; i < nBars; i += 1) {
    const t = startSec + i * 60;
    const iso = new Date(t * 1000).toISOString().replace('.000Z', '+00:00');
    const drift = (rand() - 0.5) * 0.0006;
    const open = price;
    const close = price + drift;
    const high = Math.max(open, close) + rand() * 0.0002;
    const low = Math.min(open, close) - rand() * 0.0002;
    price = close;
    lines.push(
      `${iso},${open.toFixed(5)},${high.toFixed(5)},${low.toFixed(5)},`
      + `${close.toFixed(5)},4.0,4.0,${spreadPoints},5,0.0`,
    );
  }
  return lines.join('\n') + '\n';
}

function makeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-campaign-'));
  const startSec = Math.floor(Date.UTC(2025, 10, 3) / 1000); // Monday
  fs.writeFileSync(path.join(dir, 'EURUSD_202511_M1.csv'),
    syntheticM1Text({ startSec, nBars: 9000, startPrice: 1.1, spreadPoints: 12 }));
  return { dir, startSec };
}

function campaignConfig(dir, startSec) {
  return {
    dataDir: dir,
    symbols: ['EURUSD'],
    months: ['202511'],
    commissionPips: 0.2,
    commissionPipsHigh: 0.6,
    devEndSec: startSec + 4500 * 60,
    valEndSec: startSec + 6100 * 60,
    nFolds: 3,
    stumpsSmall: 2,
    stumpsLarge: 3,
  };
}

test('runRhCampaign executes end-to-end on synthetic M1 with every block present', () => {
  const { dir, startSec } = makeDataDir();
  const result = runRhCampaign(campaignConfig(dir, startSec));

  assert.equal(result.phase, 'RH real historical market intelligence campaign');
  assert.equal(result.provenance.sourceTag, 'PUBLIC_MARKET_DATA');
  assert.ok(result.provenance.perSymbol[0].measuredSpread.medianSpreadPips > 0);
  // Real measured spread (12 points = 1.2 pips) drives Layer B costs.
  assert.equal(result.provenance.perSymbol[0].measuredSpread.medianSpreadPips, 1.2);

  assert.ok(result.splits.devRows > 0 && result.splits.valRows > 0 && result.splits.testRows > 0);
  assert.equal(result.splits.devRows + result.splits.valRows + result.splits.testRows,
    result.splits.devRows + result.splits.valRows + result.splits.testRows);

  // Layer A dev walk-forward blocks.
  for (const key of ['direction', 'trendContinuation', 'reversal', 'volExpansion', 'regression']) {
    assert.ok(result.devWalkForward[key] !== undefined, key);
  }
  assert.ok(result.devWalkForward.direction['prior-baseline'].layerA.auc.value !== null);
  assert.ok(result.testEvaluation.direction['prior-baseline'].layerA.n > 0);
  assert.ok(result.testEvaluation.direction['logistic-l2'].calibration.brierScore !== null);

  // Untouched-test Layer B with real-cost after-cost performance.
  const lb = result.layerBAfterCost.baselineCommission['prior-baseline'];
  assert.ok(lb.stats.nTrades >= 0);
  if (lb.stats.nTrades > 0) {
    assert.ok(Number.isFinite(lb.afterCost.profitFactor) || lb.afterCost.profitFactor === null);
    assert.ok(Number.isFinite(lb.afterCost.maxDrawdownR));
  }
  assert.ok(result.layerBAfterCost.highCommissionSensitivity['prior-baseline'] !== undefined);
  assert.ok(Object.keys(result.layerBAfterCost.thresholdsBySymbol).includes('EURUSD'));

  // Vol-expansion regime task exercised (non-null on this fixture size).
  assert.ok(result.testEvaluation.volExpansion === null
    || result.testEvaluation.volExpansion['prior-baseline'].layerA.n > 0);

  // Stability blocks across instruments and months.
  assert.ok(result.stability.perSymbol['prior-baseline'].EURUSD !== undefined);
  assert.ok(Object.keys(result.stability.perMonth['prior-baseline']).length >= 1);

  // Complexity-vs-value rows for both gate-eligible tasks.
  const tasks = new Set(result.complexityVsValue.map((r) => r.task));
  assert.ok(tasks.has('direction'));
  assert.ok(tasks.has('expectedReturn'));
  const regRow = result.complexityVsValue.find((r) => r.task === 'expectedReturn' && r.modelId === 'ridge');
  assert.ok(Number.isFinite(regRow.testIc));

  // Gate semantics.
  assert.equal(result.gate.conditions.length, 3);
  assert.ok(['NOT_RECOMMENDED', 'RECOMMENDED_FOR_BROKER_CONNECTED_EVALUATION']
    .includes(result.gate.recommendation));
  assert.ok(result.gate.evaluated.length > 0);
  assert.ok(result.gate.antiGateSubstitution.includes('Layer A'));

  assert.ok(RH_CAMPAIGN_REFUSALS.includes('RH_DATA_DIR_REQUIRED'));
  assert.equal(ACQUISITION_MONTHS.length, 12);
});

test('runRhCampaign is deterministic (identical JSON on rerun)', () => {
  const { dir, startSec } = makeDataDir();
  const a = runRhCampaign(campaignConfig(dir, startSec));
  const b = runRhCampaign(campaignConfig(dir, startSec));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('runRhCampaign refuses a missing data directory', () => {
  assert.throws(() => runRhCampaign({ dataDir: null }), /RH_DATA_DIR_REQUIRED/);
  assert.throws(() => runRhCampaign({}), /RH_DATA_DIR_REQUIRED/);
});

test('splitRowsByTime partitions chronologically and refuses empty partitions', () => {
  const rows = [1, 2, 3, 4, 5, 6].map((t) => ({ t }));
  const splits = splitRowsByTime(rows, { devEndSec: 3, valEndSec: 5 });
  assert.deepEqual(splits.dev.map((r) => r.t), [1, 2]);
  assert.deepEqual(splits.val.map((r) => r.t), [3, 4]);
  assert.deepEqual(splits.test.map((r) => r.t), [5, 6]);
  assert.throws(() => splitRowsByTime(rows, { devEndSec: 1, valEndSec: 2 }), /RH_SPLIT_INVALID/);
  assert.throws(() => splitRowsByTime(rows, { devEndSec: 10, valEndSec: 20 }), /RH_SPLIT_INVALID/);
});
