'use strict';
// Offline tests for the stop-loss geometry study. Run with:
//   node --test apps/api/scripts/research-stop-loss-geometry.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  INSTRUMENTS,
  DEFAULT_MIN_STOP_PIPS,
  instrumentSpec,
  executableStopDistancePips,
  decomposeStopDistanceGap,
  gridNormalizeTowardEntry,
  gridNormalizePreserveMinimum,
  rebaseProtectionGeometry,
  evaluateStopDistanceCase,
  buildStopDistanceRegressionMatrix,
  simulateVerifiedStopRejections,
} = require('./research-stop-loss-geometry.cjs');

test('instrument geometry covers all six supported instruments with exact pip sizes', () => {
  assert.deepEqual(Object.keys(INSTRUMENTS).sort(), [
    'AUDUSD',
    'EURUSD',
    'GBPUSD',
    'USDCAD',
    'USDCHF',
    'USDJPY',
  ]);
  assert.equal(instrumentSpec('USDJPY').pipSize, 0.01);
  assert.equal(instrumentSpec('USDJPY').digits, 3);
  assert.equal(instrumentSpec('EURUSD').pipSize, 0.0001);
  assert.equal(instrumentSpec('usdcad').pipSize, 0.0001);
  assert.equal(instrumentSpec('XAUUSD'), null);
});

test('candle-anchored 5.0-pip stop measures 4.0-4.9 pips after adverse quote drift', () => {
  // BUY EURUSD, reference 1.08423, stop exactly 5.0 pips below.
  const referenceEntry = 1.08423;
  const stopLoss = 1.08423 - 0.0005;
  // Executable ask dropped 0.6 pips below the reference close.
  const executableEntry = 1.08423 - 0.00006;
  const decomposition = decomposeStopDistanceGap({
    direction: 'BUY',
    referenceEntry,
    stopLoss,
    executableEntry,
    quoteMid: executableEntry - 0.00001,
    pipSize: 0.0001,
  });
  assert.equal(decomposition.referenceDistancePips, 5);
  assert.equal(decomposition.executableDistancePips, 4.4);
  assert.equal(decomposition.adverseDriftPips, 0.6);
  assert.equal(decomposition.halfSpreadPips, 0.1);
  // SELL symmetric: executable bid rose above the reference close.
  const sell = decomposeStopDistanceGap({
    direction: 'SELL',
    referenceEntry: 1.09157,
    stopLoss: 1.09157 + 0.0005,
    executableEntry: 1.09157 + 0.00003,
    quoteMid: 1.09157 + 0.00003 + 0.00001,
    pipSize: 0.0001,
  });
  assert.equal(sell.referenceDistancePips, 5);
  assert.equal(sell.executableDistancePips, 4.7);
  assert.equal(sell.adverseDriftPips, 0.3);
});

test('favourable drift never shrinks the executable distance (no false alarm)', () => {
  const decomposition = decomposeStopDistanceGap({
    direction: 'BUY',
    referenceEntry: 1.08423,
    stopLoss: 1.08423 - 0.0005,
    executableEntry: 1.08423 + 0.0001,
    quoteMid: 1.08423 + 0.00005,
    pipSize: 0.0001,
  });
  assert.equal(decomposition.executableDistancePips, 6);
  assert.equal(decomposition.adverseDriftPips, -1);
});

test('JPY pip size is applied exactly (0.01, not 0.0001)', () => {
  const distance = executableStopDistancePips({
    direction: 'BUY',
    entry: 156.842,
    stopLoss: 156.842 - 0.5,
    pipSize: 0.01,
  });
  assert.equal(distance, 50);
});

test('the production-style validation rejects an at-floor stop after adverse drift', () => {
  const result = evaluateStopDistanceCase({
    instrument: 'EURUSD',
    direction: 'BUY',
    referenceEntry: 1.08423,
    stopLoss: 1.08423 - 0.0005,
    takeProfit: 1.08423 + 0.0008,
    executableEntry: 1.08423 - 0.00006,
    quoteMid: 1.08423 - 0.00007,
    minStopPips: 5,
  });
  assert.equal(result.valid, true);
  assert.equal(result.current.rejected, true);
  assert.match(result.current.rejectionWouldBe, /4\.4 pips is below minimum 5 pips/);
  assert.equal(result.executionAuthority, 'NONE');
});

test('rebase preserves the exact intended distances and R:R geometry', () => {
  const referenceEntry = 1.08423;
  const stopDistance = 0.0005;
  const targetDistance = 0.0008;
  const rebased = rebaseProtectionGeometry({
    direction: 'BUY',
    referenceEntry,
    stopLoss: referenceEntry - stopDistance,
    takeProfit: referenceEntry + targetDistance,
    executableEntry: referenceEntry - 0.00006,
  });
  assert.equal(rebased.entry, 1.08417);
  assert.equal(Math.abs(rebased.stopLoss - (rebased.entry - stopDistance)) < 1e-12, true);
  assert.equal(Math.abs(rebased.takeProfit - (rebased.entry + targetDistance)) < 1e-12, true);
  assert.equal(rebased.stopDistancePreserved, true);
  assert.equal(rebased.targetDistancePreserved, true);
  // SELL symmetry.
  const sellRebased = rebaseProtectionGeometry({
    direction: 'SELL',
    referenceEntry,
    stopLoss: referenceEntry + stopDistance,
    takeProfit: referenceEntry - targetDistance,
    executableEntry: referenceEntry + 0.00003,
  });
  assert.equal(Math.abs(sellRebased.stopLoss - (sellRebased.entry + stopDistance)) < 1e-12, true);
  // Invalid geometry fails closed.
  assert.equal(
    rebaseProtectionGeometry({
      direction: 'BUY',
      referenceEntry,
      stopLoss: referenceEntry + stopDistance,
      takeProfit: referenceEntry + targetDistance,
      executableEntry: referenceEntry,
    }),
    null,
  );
});

test('the eight verified 4.0-4.9 pip rejections are reproduced and resolved by the rebase', () => {
  const replay = simulateVerifiedStopRejections();
  assert.equal(replay.verifiedCaseCount, 8);
  assert.equal(replay.executionAuthority, 'NONE');
  assert.equal(replay.summary.currentRejected, 8);
  assert.equal(replay.summary.allCurrentInReportedBand, true);
  for (const distance of replay.summary.executableDistancesPips) {
    assert.ok(distance >= 4.0 && distance <= 4.9, `distance ${distance} outside 4.0-4.9 band`);
  }
  assert.equal(replay.summary.allRebasedPass, true);
  assert.equal(replay.summary.minRebasedDistancePips, 5);
  // Every rebased case preserves the configured minimum.
  for (const c of replay.cases) {
    assert.equal(c.rebased.rejected, false);
    assert.equal(c.rebased.stopDistancePips, 5);
  }
});

test('full regression matrix: BUY and SELL across all six instruments', () => {
  const matrix = buildStopDistanceRegressionMatrix();
  assert.equal(matrix.summary.cases, 12);
  assert.equal(matrix.researchOnly, true);
  // Current behaviour rejects every at-floor stop under a 0.5-pip adverse
  // drift - the defect is systematic, not instrument-specific.
  assert.equal(matrix.summary.currentRejected, 12);
  // The rebase resolves all twelve while preserving the 5-pip minimum.
  assert.equal(matrix.summary.rebasedRejected, 0);
  assert.equal(matrix.summary.preservesMinimumAfterRebase, true);
  assert.equal(matrix.summary.minRebasedStopDistancePips, 5);
  for (const row of matrix.rows) {
    assert.equal(row.referenceDistancePips, 5);
    assert.equal(row.adverseDriftPips, 0.5);
  }
});

test('grid rounding toward the entry can shave up to one grid unit (0.1 pip)', () => {
  // A BUY stop that already lies on the 1e-5 grid is untouched.
  const onGrid = gridNormalizeTowardEntry({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.08373,
    takeProfit: 1.08503,
    digits: 5,
  });
  assert.equal(onGrid.stopLoss, 1.08373);
  assert.equal(onGrid.takeProfit, 1.08503);
  // A BUY stop one 1e-6 below the grid rounds UP toward the entry: the
  // distance shrinks by 0.1 pip.
  const offGrid = gridNormalizeTowardEntry({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.083726,
    takeProfit: 1.08503,
    digits: 5,
  });
  assert.equal(offGrid.stopLoss, 1.08373);
  const before = executableStopDistancePips({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.083726,
    pipSize: 0.0001,
  });
  const after = executableStopDistancePips({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.08373,
    pipSize: 0.0001,
  });
  assert.ok(before - after > 0.04 && before - after < 0.06);
});

test('grid-tolerant candidate rounds the stop away instead of below the minimum', () => {
  // 5.0-pip stop on the grid: no widening needed.
  const safe = gridNormalizePreserveMinimum({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.08373,
    takeProfit: 1.08503,
    digits: 5,
    minStopPips: 5,
    pipSize: 0.0001,
  });
  assert.equal(safe.widenedForMinimum, false);
  // 4.96-pip stop after toward-entry rounding: candidate widens by one unit.
  const tight = gridNormalizePreserveMinimum({
    direction: 'BUY',
    entry: 1.08423,
    stopLoss: 1.083734,
    takeProfit: 1.08503,
    digits: 5,
    minStopPips: 5,
    pipSize: 0.0001,
  });
  assert.equal(tight.widenedForMinimum, true);
  const distance = executableStopDistancePips({
    direction: 'BUY',
    entry: tight.entry,
    stopLoss: tight.stopLoss,
    pipSize: 0.0001,
  });
  assert.ok(distance >= 5 - 1e-9);
  // SELL symmetry: stop above entry rounds up away from entry.
  const sellTight = gridNormalizePreserveMinimum({
    direction: 'SELL',
    entry: 1.08423,
    stopLoss: 1.084726,
    takeProfit: 1.08343,
    digits: 5,
    minStopPips: 5,
    pipSize: 0.0001,
  });
  assert.equal(sellTight.widenedForMinimum, true);
  const sellDistance = executableStopDistancePips({
    direction: 'SELL',
    entry: sellTight.entry,
    stopLoss: sellTight.stopLoss,
    pipSize: 0.0001,
  });
  assert.ok(sellDistance >= 5 - 1e-9);
});

test('unsupported instruments fail closed', () => {
  assert.equal(evaluateStopDistanceCase({ instrument: 'XAUUSD' }).error, 'UNSUPPORTED_INSTRUMENT');
});

test('a genuinely tight stop is still rejected after rebase (risk limits preserved)', () => {
  // The rebase preserves INTENT; it can never manufacture distance. A model
  // stop of 4.2 pips must stay rejected before and after the rebase.
  const result = evaluateStopDistanceCase({
    instrument: 'EURUSD',
    direction: 'BUY',
    referenceEntry: 1.08423,
    stopLoss: 1.08423 - 0.00042,
    takeProfit: 1.08423 + 0.00067,
    executableEntry: 1.08423,
    quoteMid: 1.08422,
    minStopPips: 5,
  });
  assert.equal(result.current.rejected, true);
  assert.equal(result.rebased.rejected, true);
  assert.ok(Math.abs(result.rebased.stopDistancePips - 4.2) < 1e-9);
});

test('higher configured minimums are honoured by the matrix', () => {
  const matrix = buildStopDistanceRegressionMatrix({ minStopPips: 10 });
  assert.equal(matrix.summary.cases, 12);
  assert.equal(matrix.summary.currentRejected, 12);
  assert.equal(matrix.summary.rebasedRejected, 0);
  assert.equal(matrix.summary.minRebasedStopDistancePips, 10);
});
