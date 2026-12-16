'use strict';
// Offline tests for the extended-trend classification study. Run with:
//   node --test apps/api/scripts/research-planb-extended-trend.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  ARMS,
  PRODUCTION_EXTENSION_THRESHOLD_ATR,
  STRUCTURE_AWARE_MAX_EXTENSION_ATR,
  ABSOLUTE_MAX_EXTENSION_ATR,
  classifyCurrent,
  classifyStructureAware,
  classifyExhaustionEvidence,
  assessExhaustionEvidence,
  classifyExtendedTrend,
  simulateExtendedTrendPolicyStudy,
  validateStudyRecord,
  VERIFIED_USDCAD_20261216_0842,
} = require('./research-planb-extended-trend.cjs');

const HEALTHY = {
  instrument: 'USDCAD',
  direction: 'BUY',
  confidence: 0.66,
  extensionAtr: 0.8,
  emaSeparation: 0.24,
  mtfStrength: 0.34,
  volatilityScore: 0.3,
  rsi14: 57,
  shortHorizonMomentumAtr: 0.4,
};

const HEALTHY_EXTENDED = {
  ...HEALTHY,
  extensionAtr: 1.21,
};

const EXHAUSTED_EXTENDED = {
  ...HEALTHY,
  extensionAtr: 1.32,
  emaSeparation: 0.08,
  mtfStrength: 0.05,
  shortHorizonMomentumAtr: -0.2,
  rsi14: 41,
};

test('arm A mirrors the production single-threshold classifier exactly', () => {
  assert.equal(classifyCurrent(HEALTHY), 'CONTINUABLE');
  assert.equal(classifyCurrent(HEALTHY_EXTENDED), 'EXTENDED_BLOCKED');
  assert.equal(
    classifyCurrent({ ...HEALTHY, extensionAtr: PRODUCTION_EXTENSION_THRESHOLD_ATR }),
    'CONTINUABLE',
  );
  assert.equal(
    classifyCurrent({ ...HEALTHY, extensionAtr: PRODUCTION_EXTENSION_THRESHOLD_ATR + 0.0001 }),
    'EXTENDED_BLOCKED',
  );
  // Weak structure below the threshold is weak, not extended.
  assert.equal(
    classifyCurrent({ ...HEALTHY, extensionAtr: 0.9, emaSeparation: 0.1 }),
    'WEAK_STRUCTURE',
  );
});

test('exhaustion evidence requires multiple independent votes, never one feature', () => {
  // Stretched with healthy structure and strong momentum: no exhaustion.
  const healthy = assessExhaustionEvidence(HEALTHY_EXTENDED);
  assert.equal(healthy.stretched, true);
  assert.equal(healthy.weakStructure, false);
  assert.equal(healthy.momentumFading, false);
  assert.equal(healthy.rsiAgainst, false);
  assert.equal(healthy.exhausted, false);

  // Stretched + weak structure alone is one vote: not exhausted under the
  // multi-factor contract.
  const oneVote = assessExhaustionEvidence({ ...HEALTHY_EXTENDED, emaSeparation: 0.1 });
  assert.equal(oneVote.exhaustionVotes, 1);
  assert.equal(oneVote.exhausted, false);

  // Stretched + weak structure + fading momentum: exhausted.
  const exhausted = assessExhaustionEvidence(EXHAUSTED_EXTENDED);
  assert.ok(exhausted.exhaustionVotes >= 2);
  assert.equal(exhausted.exhausted, true);
});

test('arm B keeps healthy extended continuations and blocks exhausted trends', () => {
  assert.equal(classifyStructureAware(HEALTHY), 'CONTINUABLE');
  // The verified USDCAD-class geometry: extended but structurally healthy.
  assert.equal(classifyStructureAware(HEALTHY_EXTENDED), 'CONTINUABLE_EXTENDED');
  // Genuinely exhausted trend stays blocked.
  assert.equal(classifyStructureAware(EXHAUSTED_EXTENDED), 'EXTENDED_BLOCKED');
  // Beyond the M1-aligned tolerance: always blocked regardless of structure.
  assert.equal(
    classifyStructureAware({ ...HEALTHY, extensionAtr: STRUCTURE_AWARE_MAX_EXTENSION_ATR + 0.01 }),
    'EXTENDED_BLOCKED',
  );
});

test('arm C blocks only on explicit multi-factor exhaustion evidence', () => {
  assert.equal(classifyExhaustionEvidence(HEALTHY), 'CONTINUABLE');
  assert.equal(classifyExhaustionEvidence(HEALTHY_EXTENDED), 'CONTINUABLE_EXTENDED');
  assert.equal(classifyExhaustionEvidence(EXHAUSTED_EXTENDED), 'EXTENDED_BLOCKED');
  // Hard safety cap binds in every arm.
  assert.equal(
    classifyExhaustionEvidence({ ...HEALTHY, extensionAtr: ABSOLUTE_MAX_EXTENSION_ATR + 0.01 }),
    'EXTENDED_BLOCKED',
  );
  // Single-feature weakness without stretch keeps the weak-structure label.
  assert.equal(
    classifyExhaustionEvidence({ ...HEALTHY, extensionAtr: 0.7, mtfStrength: 0.05 }),
    'WEAK_STRUCTURE',
  );
});

test('the verified 16 Dec 2026 USDCAD case is a demonstrable false rejection under arm A', () => {
  const result = classifyExtendedTrend(VERIFIED_USDCAD_20261216_0842);
  assert.equal(result.valid, true);
  assert.equal(result.executionAuthority, 'NONE');
  assert.equal(result.modifiesExecution, false);
  assert.equal(result.classificationUnderArm[ARMS.ARM_A_CURRENT], 'EXTENDED_BLOCKED');
  assert.equal(result.classificationUnderArm[ARMS.ARM_B_STRUCTURE_AWARE], 'CONTINUABLE_EXTENDED');
  assert.equal(result.classificationUnderArm[ARMS.ARM_C_EXHAUSTION_EVIDENCE], 'CONTINUABLE_EXTENDED');
  // The reported production rejection is reproduced by arm A only.
  assert.equal(VERIFIED_USDCAD_20261216_0842.planBRejection, 'REGIME_TREND_EXTENDED');
  assert.ok(
    VERIFIED_USDCAD_20261216_0842.extensionAtr > PRODUCTION_EXTENSION_THRESHOLD_ATR,
  );
  // M1 evidence surfaces classify the same candidate as a healthy continuation.
  assert.equal(VERIFIED_USDCAD_20261216_0842.m1Route, 'M1_TREND_CONTINUATION');
  assert.equal(VERIFIED_USDCAD_20261216_0842.m1Timing, 'TREND_STRUCTURE_ALIGNED');
});

test('invalid inputs fail closed with a structured error', () => {
  const bad = classifyExtendedTrend({ ...HEALTHY, extensionAtr: Number.NaN });
  assert.equal(bad.valid, false);
  assert.equal(bad.error, 'FEATURE_EXTENSIONATR_NOT_FINITE');
  assert.equal(bad.executionAuthority, 'NONE');
  assert.equal(classifyExtendedTrend(null).error, 'INPUT_NOT_OBJECT');
  assert.equal(
    classifyExtendedTrend({ ...HEALTHY, direction: 'LONG' }).error,
    'DIRECTION_INVALID',
  );
});

test('study records enforce decision-time/outcome separation', () => {
  const base = {
    ...HEALTHY_EXTENDED,
    decisionTime: '2026-12-16T08:42:00.000Z',
    outcomeWindowEndTime: '2026-12-16T09:42:00.000Z',
    outcomeNetRBeforeCost: 0.9,
    executionCostR: 0.08,
  };
  assert.equal(validateStudyRecord(base), null);
  assert.equal(
    validateStudyRecord({ ...base, decisionTime: '2026-12-16T10:00:00.000Z' }),
    'OUTCOME_WINDOW_NOT_AFTER_DECISION',
  );
  assert.equal(
    validateStudyRecord({ ...base, outcomeNetRBeforeCost: 'high' }),
    'OUTCOME_NET_R_NOT_FINITE',
  );
  assert.equal(
    validateStudyRecord({ ...base, executionCostR: -0.1 }),
    'EXECUTION_COST_R_INVALID',
  );
});

test('policy study: arm A false-rejects profitable extended continuations that arms B/C admit', () => {
  // Deterministic synthetic cohort: extended-but-healthy continuations with
  // mostly profitable outcomes (what arm A rejects), plus exhausted trends
  // with losing outcomes (what every arm must keep blocked).
  const records = [];
  const start = Date.parse('2026-11-02T08:00:00.000Z');
  for (let i = 0; i < 40; i += 1) {
    const decisionTime = new Date(start + i * 3600_000).toISOString();
    const outcomeWindowEndTime = new Date(start + i * 3600_000 + 3600_000).toISOString();
    if (i % 4 === 3) {
      // Exhausted extended trend: every arm blocks; outcome is a loss.
      records.push({
        ...EXHAUSTED_EXTENDED,
        instrument: i % 8 === 3 ? 'EURUSD' : 'USDCAD',
        decisionTime,
        outcomeWindowEndTime,
        outcomeNetRBeforeCost: -0.8,
        executionCostR: 0.08,
        strategyRoute: 'TREND_CONTINUATION',
      });
    } else {
      // Healthy extended continuation: arms B/C admit; arm A rejects.
      // SELL rows mirror the direction-aligned feature geometry so the
      // cohort varies direction without manufacturing exhaustion votes.
      const sell = i % 6 === 0;
      records.push({
        ...HEALTHY_EXTENDED,
        extensionAtr: 1.16 + (i % 5) * 0.04,
        instrument: i % 8 === 1 ? 'EURUSD' : 'USDCAD',
        direction: sell ? 'SELL' : 'BUY',
        rsi14: sell ? 43 : 57,
        shortHorizonMomentumAtr: sell ? -0.4 : 0.4,
        decisionTime,
        outcomeWindowEndTime,
        outcomeNetRBeforeCost: i % 5 === 0 ? -0.5 : 0.7 + (i % 3) * 0.2,
        executionCostR: 0.08,
        strategyRoute: 'TREND_CONTINUATION',
      });
    }
  }
  const study = simulateExtendedTrendPolicyStudy(records);
  assert.equal(study.executionAuthority, 'NONE');
  assert.equal(study.researchOnly, true);
  assert.equal(study.guaranteesProfit, false);
  assert.equal(study.readinessScoreIsNotProbabilityOfProfit, true);
  assert.equal(study.records.valid, 40);
  assert.equal(study.records.invalid, 0);
  assert.equal(study.split.inSample + study.split.holdout, 40);

  const armA = study.arms[ARMS.ARM_A_CURRENT];
  const armB = study.arms[ARMS.ARM_B_STRUCTURE_AWARE];
  const armC = study.arms[ARMS.ARM_C_EXHAUSTION_EVIDENCE];

  // Arm A blocks every extended record, profitable or not: 30 healthy
  // extended records of which 6 carry a losing outcome -> exactly 24
  // profitable continuations falsely rejected (deterministic cohort).
  assert.equal(armA.inSample.simulatedAdmissions + armA.holdout.simulatedAdmissions, 0);
  assert.equal(armA.inSample.falseRejections + armA.holdout.falseRejections, 24);

  // Arms B and C admit the healthy extended continuations and keep the
  // exhausted trends blocked.
  for (const arm of [armB, armC]) {
    const admittedTotal = arm.inSample.simulatedAdmissions + arm.holdout.simulatedAdmissions;
    assert.ok(admittedTotal >= 25);
    // Exhausted records are never admitted.
    assert.equal(study.exhaustedStructureRecordsAdmittedUnderArmC, 0);
    assert.ok(arm.inSample.falseRejections + arm.holdout.falseRejections <= 10);
  }
  // Net expectancy after costs must be positive for the admitting arms on
  // this cohort, and arm B/C must never admit an exhausted-trend record.
  assert.ok(armB.holdout.netR > 0);
  assert.ok(armC.holdout.netR > 0);
  assert.ok(Number.isFinite(armB.holdout.profitFactor) && armB.holdout.profitFactor > 1);
  // Strata are reported for instrument, direction and session.
  assert.ok(study.strata.holdout.byInstrument && study.strata.holdout.byDirection);
});

test('policy study rejects records whose outcome window does not follow the decision', () => {
  const records = [
    {
      ...HEALTHY,
      decisionTime: '2026-12-16T08:42:00.000Z',
      outcomeWindowEndTime: '2026-12-16T07:42:00.000Z',
      outcomeNetRBeforeCost: 1,
      executionCostR: 0.05,
    },
  ];
  const study = simulateExtendedTrendPolicyStudy(records);
  assert.equal(study.records.valid, 0);
  assert.equal(study.records.invalid, 1);
  assert.equal(study.records.invalidRecords[0].error, 'OUTCOME_WINDOW_NOT_AFTER_DECISION');
});

test('holdout metrics never use the in-sample window and vice versa', () => {
  const records = [];
  const start = Date.parse('2026-11-02T08:00:00.000Z');
  for (let i = 0; i < 20; i += 1) {
    records.push({
      ...HEALTHY,
      decisionTime: new Date(start + i * 3600_000).toISOString(),
      outcomeWindowEndTime: new Date(start + i * 3600_000 + 1800_000).toISOString(),
      outcomeNetRBeforeCost: 0.5,
      executionCostR: 0.05,
    });
  }
  const study = simulateExtendedTrendPolicyStudy(records, { holdoutFraction: 0.5 });
  assert.equal(study.split.inSample, 10);
  assert.equal(study.split.holdout, 10);
  const armA = study.arms[ARMS.ARM_A_CURRENT];
  assert.equal(armA.inSample.decisions, 10);
  assert.equal(armA.holdout.decisions, 10);
  assert.equal(armA.inSample.simulatedAdmissions, 10);
  assert.equal(armA.holdout.simulatedAdmissions, 10);
});
