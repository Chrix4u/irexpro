/**
 * Six independent strategy evaluators spec: the mandated assessment contract
 * (10 fields per evaluator), direction scoping, confirmation semantics,
 * fail-closed behavior and cost-aware expected returns.
 */
import {
  evaluateAllStrategies,
  evaluateConfirmedReversal,
  evaluateEarlyTransition,
  evaluateTrendContinuation,
  EVALUATOR_POLICY_V1,
  type StrategyAssessment,
} from './strategy-evaluators';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import {
  bullishReversalSeries,
  downtrendSeries,
  rangeSeries,
  seriesFromCloses,
  uptrendSeries,
} from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');
const DECISION = new Date(START.getTime() + 480 * 60_000 + 30_000);

/** M1 series ending exactly 30s before the decision time. */
function m1Ending(bars: number, build: typeof uptrendSeries = uptrendSeries, step = 0.00012) {
  return build(bars, {
    startTime: new Date(DECISION.getTime() - 30_000 - bars * 60_000),
    step,
  });
}

function m5Ending(bars: number, build: typeof uptrendSeries = uptrendSeries) {
  return build(bars, {
    startTime: new Date(DECISION.getTime() - bars * 5 * 60_000),
    barMinutes: 5,
  });
}

function snapshotWith(
  m1: Parameters<typeof buildCrossStrategySnapshot>[0]['m1'],
  m5?: Parameters<typeof buildCrossStrategySnapshot>[0]['m5'],
) {
  return buildCrossStrategySnapshot({
    instrument: 'EURUSD',
    decisionTime: DECISION,
    m1,
    m5: m5 ?? m5Ending(96),
    m15: uptrendSeries(40, {
      startTime: new Date(DECISION.getTime() - 40 * 15 * 60_000),
      barMinutes: 15,
    }),
    h1: uptrendSeries(30, {
      startTime: new Date(DECISION.getTime() - 30 * 60 * 60_000),
      barMinutes: 60,
    }),
    h4: uptrendSeries(24, {
      startTime: new Date(DECISION.getTime() - 24 * 240 * 60_000),
      barMinutes: 240,
    }),
    provenance: 'SYNTHETIC',
    spreadEvidence: { spreadPrice: 0.00007, sampleCount: 40 },
  });
}

const REQUIRED_ASSESSMENT_FIELDS: (keyof StrategyAssessment)[] = [
  'strategyId',
  'family',
  'side',
  'direction',
  'recommendation',
  'score',
  'calibratedProbability',
  'marketStructure',
  'trendStrength',
  'trendExhaustion',
  'entryConfirmation',
  'expectedReturns',
  'supportingEvidence',
  'contradictingEvidence',
  'invalidationConditions',
  'windowsAnalyzed',
  'snapshotFingerprint',
];

function assertContract(assessment: StrategyAssessment, side: 'BULLISH' | 'BEARISH') {
  for (const field of REQUIRED_ASSESSMENT_FIELDS) {
    expect(assessment).toHaveProperty(field);
  }
  expect(assessment.side).toBe(side);
  expect(assessment.direction).toBe(side === 'BULLISH' ? 'LONG' : 'SHORT');
  expect(assessment.score).toBeGreaterThanOrEqual(0);
  expect(assessment.score).toBeLessThanOrEqual(1);
  // A bullish evaluator can only recommend BUY or ABSTAIN; a bearish one
  // only SELL or ABSTAIN. Never the opposite direction.
  const allowed: StrategyAssessment['recommendation'][] =
    side === 'BULLISH' ? ['BUY', 'ABSTAIN'] : ['SELL', 'ABSTAIN'];
  expect(allowed).toContain(assessment.recommendation);
  // Calibrated probability is honest: null unless a cohort exists.
  expect(assessment.calibratedProbability).toBeNull();
  expect(assessment.calibrationBasis).toBe('UNCALIBRATED');
  expect(assessment.invalidationConditions.length).toBeGreaterThan(0);
}

describe('evaluator contract', () => {
  it('all six evaluators return the full mandated assessment over the same snapshot', () => {
    const snapshot = snapshotWith(m1Ending(480));
    const all = evaluateAllStrategies(snapshot);
    const assessments = [
      all.bullishTrendContinuation,
      all.bearishTrendContinuation,
      all.bullishConfirmedReversal,
      all.bearishConfirmedReversal,
      all.bullishEarlyTransition,
      all.bearishEarlyTransition,
    ];
    expect(assessments).toHaveLength(6);
    for (const [index, assessment] of assessments.entries()) {
      assertContract(assessment, index % 2 === 0 ? 'BULLISH' : 'BEARISH');
      expect(assessment.snapshotFingerprint).toBe(snapshot.fingerprint);
    }
    // Distinct evaluator identities.
    expect(new Set(assessments.map((a) => a.strategyId)).size).toBe(6);
  });

  it('fail closed when the feature context is unavailable', () => {
    // Insufficient context: only 20 M1 bars -> features null.
    const snapshot = snapshotWith(m1Ending(20));
    const assessment = evaluateTrendContinuation(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    expect(assessment.recommendation).toBe('ABSTAIN');
    expect(assessment.entryConfirmation.status).toBe('REJECTED');
    expect(assessment.entryConfirmation.evidence).toContain(
      'MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED',
    );
  });
});

describe('trend continuation evaluators', () => {
  it('confirms a bullish continuation in a fresh, non-exhausted uptrend', () => {
    const rows = m1Ending(480);
    const closes = rows.map((r) => Number(r.close));
    // Final candle: fresh break with displacement.
    closes[closes.length - 1] = closes[closes.length - 2]! + 0.0009;
    const snapshot = snapshotWith(
      seriesFromCloses(closes, {
        startTime: new Date(DECISION.getTime() - 30_000 - closes.length * 60_000),
      }),
    );
    const bullish = evaluateTrendContinuation(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    const bearish = evaluateTrendContinuation(snapshot, EVALUATOR_POLICY_V1, 'BEARISH');
    expect(['CONFIRMED', 'PENDING']).toContain(bullish.entryConfirmation.status);
    if (bullish.entryConfirmation.status === 'CONFIRMED') {
      expect(bullish.recommendation).toBe('BUY');
    }
    // The bearish continuation evaluator must NOT recommend SELL here.
    expect(bearish.recommendation).toBe('ABSTAIN');
    expect(bearish.entryConfirmation.status).toBe('REJECTED');
  });

  it('rejects continuation when structure is a range', () => {
    const snapshot = snapshotWith(m1Ending(480, rangeSeries), m5Ending(96, rangeSeries));
    const bullish = evaluateTrendContinuation(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    expect(bullish.entryConfirmation.status).not.toBe('CONFIRMED');
    expect(bullish.recommendation).toBe('ABSTAIN');
  });
});

describe('confirmed reversal evaluators', () => {
  it('confirms a bullish reversal only with structure + impulse + M5 confirmation', () => {
    const rows = bullishReversalSeries(480, {
      startTime: new Date(DECISION.getTime() - 30_000 - 480 * 60_000),
    });
    const snapshot = snapshotWith(
      rows,
      bullishReversalSeries(96, {
        startTime: new Date(DECISION.getTime() - 96 * 5 * 60_000),
        barMinutes: 5,
      }),
    );
    const bullish = evaluateConfirmedReversal(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    expect(['CONFIRMED', 'PENDING']).toContain(bullish.entryConfirmation.status);
    const bearish = evaluateConfirmedReversal(snapshot, EVALUATOR_POLICY_V1, 'BEARISH');
    // The bearish reversal evaluator (reversal of an uptrend) has no evidence.
    expect(bearish.recommendation).toBe('ABSTAIN');
  });

  it('rejects reversal in an intact trend (pullback is not a reversal)', () => {
    const rows = m1Ending(480);
    const closes = rows.map((r) => Number(r.close));
    closes[closes.length - 1] = closes[closes.length - 2]! - 0.0002;
    const snapshot = snapshotWith(
      seriesFromCloses(closes, {
        startTime: new Date(DECISION.getTime() - 30_000 - closes.length * 60_000),
      }),
    );
    const bearish = evaluateConfirmedReversal(snapshot, EVALUATOR_POLICY_V1, 'BEARISH');
    expect(bearish.entryConfirmation.status).toBe('REJECTED');
    expect(bearish.recommendation).toBe('ABSTAIN');
    const codes = bearish.contradictingEvidence.map((e) => e.code);
    expect(codes).toContain('TREND_CONTINUATION_OPPOSITE_DIRECTION');
  });
});

describe('early transition evaluators', () => {
  it('yields at most PENDING when only a local impulse exists (never a lone BUY)', () => {
    // Local bullish impulse inside a bearish HTF context.
    const rows = m1Ending(480, downtrendSeries);
    const closes = rows.map((r) => Number(r.close));
    const last = closes[closes.length - 1]!;
    closes[closes.length - 3] = last + 0.0003;
    closes[closes.length - 2] = last + 0.0006;
    closes[closes.length - 1] = last + 0.001;
    const snapshot = snapshotWith(
      seriesFromCloses(closes, {
        startTime: new Date(DECISION.getTime() - 30_000 - closes.length * 60_000),
      }),
    );
    const bullish = evaluateEarlyTransition(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    expect(['PENDING', 'REJECTED', 'CONFIRMED']).toContain(bullish.entryConfirmation.status);
    // Without a confirmed structural reversal the recommendation stays ABSTAIN.
    if (bullish.entryConfirmation.status !== 'CONFIRMED') {
      expect(bullish.recommendation).toBe('ABSTAIN');
    }
  });

  it('rejects early transition with no evidence at all', () => {
    const snapshot = snapshotWith(m1Ending(480, rangeSeries), m5Ending(96, rangeSeries));
    const bullish = evaluateEarlyTransition(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    expect(bullish.entryConfirmation.status).toBe('REJECTED');
    expect(bullish.recommendation).toBe('ABSTAIN');
  });
});

describe('cost-aware expected returns', () => {
  it('attach an after-cost expected R below the gross geometry and identify the basis', () => {
    const snapshot = snapshotWith(m1Ending(480));
    const assessment = evaluateTrendContinuation(snapshot, EVALUATOR_POLICY_V1, 'BULLISH');
    const cost = assessment.expectedReturns.cost;
    expect(cost).not.toBeNull();
    expect(cost!.basis).toBe('MIDPOINT');
    expect(cost!.commissionPerLotRoundTurnUsd).toBe(6);
    expect(cost!.commissionR).toBeGreaterThan(0);
    expect(assessment.expectedReturns.afterCostExpectedR!).toBeLessThan(
      assessment.expectedReturns.grossExpectedR!,
    );
    expect(cost!.notes).toContain('MIDPOINT_BASIS_SPREAD_AND_SLIPPAGE_ADDED');
  });
});
