'use strict';
// Offline tests for rejection-cause consolidation. Run with:
//   node --test apps/api/scripts/research-rejection-consolidation.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  consolidateRejection,
  toReadinessDisplay,
} = require('./research-rejection-consolidation.cjs');

// The verified production shape: one REGIME_TREND_EXTENDED rejection
// surfacing as four dependent codes across three layers.
const REGIME_CASE = {
  blockers: [
    'MULTIMODEL_PLAN_B_NOT_ADMITTED',
    'MULTIMODEL_GOVERNANCE_BLOCKED',
    'ENSEMBLE_NOT_PAPER_ADMITTED',
    'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
  ],
  planBReasons: ['REGIME_TREND_EXTENDED'],
};

test('one regime rejection with four dependent wrapper codes consolidates to a single primary cause', () => {
  const result = consolidateRejection(REGIME_CASE);
  assert.equal(result.valid, true);
  assert.equal(result.executionAuthority, 'NONE');
  assert.equal(result.primaryCauses.length, 1);
  assert.equal(result.primaryCauses[0].code, 'REGIME_TREND_EXTENDED');
  assert.equal(result.primaryCauses[0].family, 'REGIME_CLASSIFICATION');
  assert.equal(result.consolidatedCount, 1);
  assert.equal(result.consequentialWrappers.length, 4);
  for (const wrapper of result.consequentialWrappers) {
    assert.equal(wrapper.causedBy, 'REGIME_TREND_EXTENDED');
    assert.equal(wrapper.relation, 'DEPENDENT_WRAPPER');
  }
  assert.deepEqual(
    result.consequentialWrappers.map((w) => w.code).sort(),
    [
      'ENSEMBLE_NOT_PAPER_ADMITTED',
      'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
      'MULTIMODEL_GOVERNANCE_BLOCKED',
      'MULTIMODEL_PLAN_B_NOT_ADMITTED',
    ],
  );
});

test('readiness display folds the four dependent codes into one explanation', () => {
  const display = toReadinessDisplay(consolidateRejection(REGIME_CASE));
  assert.equal(display.valid, true);
  assert.equal(display.lines.length, 1);
  assert.equal(display.lines[0].primaryCause, 'REGIME_TREND_EXTENDED');
  assert.equal(display.lines[0].dependentCodes.length, 4);
  assert.match(
    display.lines[0].display,
    /Trend classified as extended beyond the permitted regime \(also reported as: /,
  );
});

test('reliability and drift blockers are independent causes, never wrappers', () => {
  const result = consolidateRejection({
    blockers: [
      'MULTIMODEL_PLAN_B_NOT_ADMITTED',
      'MULTIMODEL_GOVERNANCE_BLOCKED',
      'ENSEMBLE_NOT_PAPER_ADMITTED',
      'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
      'M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK',
      'DRIFT_OUT_OF_DISTRIBUTION',
      'EVENT_RISK_HIGH_IMPACT_BLOCK',
    ],
    planBReasons: ['REGIME_TREND_EXTENDED', 'DIRECTION_QUALITY'],
  });
  const codes = result.primaryCauses.map((c) => c.code);
  assert.ok(codes.includes('REGIME_TREND_EXTENDED'));
  assert.ok(codes.includes('DIRECTION_QUALITY'));
  assert.ok(codes.includes('M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK'));
  assert.ok(codes.includes('DRIFT_OUT_OF_DISTRIBUTION'));
  assert.ok(codes.includes('EVENT_RISK_HIGH_IMPACT_BLOCK'));
  // The four wrappers remain grouped under the Plan B causes.
  assert.equal(result.consequentialWrappers.length, 4);
});

test('fallback probation is consequential when Plan B failed, independent otherwise', () => {
  const dependent = consolidateRejection({
    blockers: ['M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION', 'MULTIMODEL_PLAN_B_NOT_ADMITTED'],
    planBReasons: ['REGIME_TREND_WEAK'],
  });
  const probation = dependent.consequentialWrappers.find(
    (w) => w.code === 'M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION',
  );
  assert.ok(probation);
  assert.equal(probation.causedBy, 'REGIME_TREND_WEAK');

  // With no primary Plan B failure the probation blocker is its own cause.
  const standalone = consolidateRejection({
    blockers: ['M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION'],
    planBReasons: [],
  });
  assert.equal(standalone.consequentialWrappers.length, 0);
});

test('a timing hold with an admitted Plan B candidate is an independent classification disagreement', () => {
  const result = consolidateRejection({
    blockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
    planBReasons: [],
  });
  assert.equal(result.consequentialWrappers.length, 0);
  assert.equal(result.primaryCauses.length, 1);
  assert.equal(result.primaryCauses[0].family, 'TIMING_CLASSIFICATION');
});

test('a timing hold caused by a regime classification failure stays grouped', () => {
  const result = consolidateRejection({
    blockers: [
      'MULTIMODEL_PLAN_B_NOT_ADMITTED',
      'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
    ],
    planBReasons: ['REGIME_TREND_EXTENDED'],
  });
  const hold = result.consequentialWrappers.find(
    (w) => w.code === 'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
  );
  assert.ok(hold);
  assert.equal(hold.relation, 'TIMING_HOLD_FROM_CLASSIFICATION');
  assert.equal(hold.causedBy, 'REGIME_TREND_EXTENDED');
  assert.equal(result.primaryCauses.length, 1);
});

test('unknown codes are preserved verbatim, never dropped', () => {
  const result = consolidateRejection({
    blockers: ['SOME_FUTURE_BLOCKER_CODE', 'MULTIMODEL_PLAN_B_NOT_ADMITTED'],
    planBReasons: ['REGIME_TREND_EXTENDED'],
  });
  assert.deepEqual(result.unclassifiedBlockers, ['SOME_FUTURE_BLOCKER_CODE']);
  const display = toReadinessDisplay(result);
  assert.ok(display.lines.some((line) => line.primaryCause === 'SOME_FUTURE_BLOCKER_CODE'));
});

test('wrapper with no matching primary cause is reported independent, not absorbed', () => {
  const result = consolidateRejection({
    blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
    planBReasons: [],
  });
  assert.equal(result.consequentialWrappers.length, 0);
  assert.ok(result.unclassifiedBlockers.includes('MULTIMODEL_PLAN_B_NOT_ADMITTED'));
});

test('invalid input fails closed', () => {
  assert.equal(consolidateRejection(null).valid, false);
  assert.equal(consolidateRejection(null).error, 'INPUT_NOT_OBJECT');
  assert.equal(consolidateRejection({ blockers: 'not-an-array', planBReasons: 5 }).valid, true);
  assert.equal(toReadinessDisplay(null).valid, false);
});

test('consolidation never increases the number of reported problems', () => {
  const cases = [
    REGIME_CASE,
    {
      blockers: [
        'MULTIMODEL_PLAN_B_NOT_ADMITTED',
        'MULTIMODEL_GOVERNANCE_BLOCKED',
        'ENSEMBLE_NOT_PAPER_ADMITTED',
        'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
        'M1_DEMO_PRIMARY_ONLY_ROUTE_PROBATION',
      ],
      planBReasons: ['REGIME_TREND_EXTENDED', 'EXPECTED_R', 'SESSION_QUALITY'],
    },
    {
      blockers: ['DRIFT_STRESSED', 'EXECUTION_SPREAD_UNAVAILABLE'],
      planBReasons: [],
    },
  ];
  for (const input of cases) {
    const result = consolidateRejection(input);
    assert.ok(
      result.consolidatedCount <= result.rawCodeCount,
      `consolidated ${result.consolidatedCount} must not exceed raw ${result.rawCodeCount}`,
    );
  }
});
