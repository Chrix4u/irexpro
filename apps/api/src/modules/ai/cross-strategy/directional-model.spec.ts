/**
 * Trained directional model spec: scoring parity, honest calibration
 * provenance, the cost-hurdle math (including the JPY pip-value correction),
 * and the arbiter's MODEL_EDGE_VS_HURDLE refusal.
 */
import { scoreDirectionalModel, scoreDirectionalFeatures, costHurdleR } from './directional-model';
import { extractDirectionalFeatures, DIRECTIONAL_FEATURE_NAMES } from './directional-features';
import { DIRECTIONAL_MODEL_V1 } from './directional-model-v1.frozen';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import { uptrendSeries } from './cross-strategy-fixtures.shared.spec';
import { arbitrateCrossStrategy } from './cross-strategy-arbiter';
import {
  evaluateAllStrategies,
  EVALUATOR_POLICY_V1,
  type CrossStrategyAssessments,
  type StrategyAssessment,
} from './strategy-evaluators';
import { STRATEGY_EVALUATOR_VERSION } from './strategy-evaluators';

const START = new Date('2026-11-20T10:00:00Z');

function snapshotWithBars(bars: number): ReturnType<typeof buildCrossStrategySnapshot> {
  const decisionTime = new Date(START.getTime() + bars * 60_000 + 30_000);
  const at = (count: number, minutes: number) =>
    uptrendSeries(count, {
      startTime: new Date(decisionTime.getTime() - count * minutes * 60_000),
      barMinutes: minutes,
    });
  return buildCrossStrategySnapshot({
    instrument: 'EURUSD',
    decisionTime,
    m1: at(bars, 1),
    m5: at(96, 5),
    m15: at(40, 15),
    h1: at(30, 60),
    h4: at(24, 240),
    provenance: 'SYNTHETIC',
    spreadEvidence: { spreadPrice: 0.00007, sampleCount: 30 },
  });
}

describe('directional-features', () => {
  it('produces the full fixed-order vector with sufficient history', () => {
    const snapshot = snapshotWithBars(520);
    const extraction = extractDirectionalFeatures({
      instrument: 'EURUSD',
      decisionTime: snapshot.decisionTime,
      m1: snapshot.m1.candles,
      m5: snapshot.m5.candles,
    });
    expect(extraction).not.toBeNull();
    expect(extraction!.features).toHaveLength(DIRECTIONAL_FEATURE_NAMES.length);
    for (const value of extraction!.features) expect(Number.isFinite(value)).toBe(true);
    expect(extraction!.names).toEqual(DIRECTIONAL_FEATURE_NAMES);
  });

  it('refuses insufficient history (fail closed, never a partial vector)', () => {
    const snapshot = snapshotWithBars(300);
    const extraction = extractDirectionalFeatures({
      instrument: 'EURUSD',
      decisionTime: snapshot.decisionTime,
      m1: snapshot.m1.candles,
      m5: snapshot.m5.candles,
    });
    expect(extraction).toBeNull();
  });

  it('is a pure function of completed candles (no look-ahead)', () => {
    const snapshot = snapshotWithBars(520);
    const before = extractDirectionalFeatures({
      instrument: 'EURUSD',
      decisionTime: snapshot.decisionTime,
      m1: snapshot.m1.candles,
      m5: snapshot.m5.candles,
    });
    // Appending future candles must not change the vector at the same decision time.
    const future = uptrendSeries(40, {
      startTime: new Date(snapshot.decisionTime.getTime() + 60_000),
    });
    const after = extractDirectionalFeatures({
      instrument: 'EURUSD',
      decisionTime: snapshot.decisionTime,
      m1: [...snapshot.m1.candles, ...future],
      m5: snapshot.m5.candles,
    });
    expect(after!.features).toEqual(before!.features);
  });
});

describe('scoreDirectionalModel', () => {
  it('scores a snapshot deterministically in [0,1] with model provenance', () => {
    const snapshot = snapshotWithBars(520);
    const first = scoreDirectionalModel(snapshot);
    const second = scoreDirectionalModel(snapshot);
    expect(first).not.toBeNull();
    expect(first!.pUp).toBeGreaterThan(0);
    expect(first!.pUp).toBeLessThan(1);
    expect(first!.pUp).toBe(second!.pUp);
    expect(first!.modelVersion).toBe(DIRECTIONAL_MODEL_V1.version);
    expect(first!.calibration).toBe('HISTORICAL_COHORT');
  });

  it('returns null when the snapshot history is insufficient', () => {
    expect(scoreDirectionalModel(snapshotWithBars(300))).toBeNull();
  });

  it('matches a manual computation of the frozen weights (parity)', () => {
    const snapshot = snapshotWithBars(520);
    const extraction = extractDirectionalFeatures({
      instrument: 'EURUSD',
      decisionTime: snapshot.decisionTime,
      m1: snapshot.m1.candles,
      m5: snapshot.m5.candles,
    })!;
    const score = scoreDirectionalFeatures(extraction);
    let z = DIRECTIONAL_MODEL_V1.intercept;
    extraction.features.forEach((value, index) => {
      z +=
        DIRECTIONAL_MODEL_V1.weights[index]! *
        ((value - DIRECTIONAL_MODEL_V1.means[index]!) / DIRECTIONAL_MODEL_V1.stds[index]!);
    });
    expect(score.pUp).toBeCloseTo(1 / (1 + Math.exp(-z)), 12);
  });
});

describe('costHurdleR', () => {
  it('prices commission, spread and slippage in R against the stop', () => {
    const hurdle = costHurdleR({
      instrument: 'EURUSD',
      spreadPrice: 0.00007, // 0.7 pips
      commissionPerLotRoundTurnUsd: 6, // 0.6 pips at $10/pip
      slippagePips: 0.3, // 0.6 pips round turn
      stopDistancePrice: 0.005, // 50 pips
      price: 1.1,
    });
    expect(hurdle).not.toBeNull();
    expect(hurdle!.spreadPips).toBeCloseTo(0.7, 6);
    expect(hurdle!.commissionPips).toBeCloseTo(0.6, 6);
    expect(hurdle!.slippagePips).toBeCloseTo(0.6, 6);
    expect(hurdle!.totalPips).toBeCloseTo(1.9, 6);
    expect(hurdle!.hurdleR).toBeCloseTo(1.9 / 50, 6);
  });

  it('uses the corrected JPY pip value (1000/price, NOT 10/price)', () => {
    // USDJPY at 150: one pip (0.01 JPY) per lot = ¥1000 = $6.67.
    const hurdle = costHurdleR({
      instrument: 'USDJPY',
      spreadPrice: 0.012, // 1.2 pips
      commissionPerLotRoundTurnUsd: 6,
      slippagePips: 0.3,
      stopDistancePrice: 0.8, // 80 pips
      price: 150,
    });
    expect(hurdle!.commissionPips).toBeCloseTo(6 / (1000 / 150), 4); // 0.9 pips
    expect(hurdle!.totalPips).toBeCloseTo(1.2 + 0.9 + 0.6, 4);
    expect(hurdle!.hurdleR).toBeCloseTo(2.7 / 80, 6);
  });

  it('returns null for a non-positive stop', () => {
    expect(
      costHurdleR({
        instrument: 'EURUSD',
        spreadPrice: 0.00007,
        commissionPerLotRoundTurnUsd: 6,
        slippagePips: 0.3,
        stopDistancePrice: 0,
        price: 1.1,
      }),
    ).toBeNull();
  });
});

describe('model integration into evaluators and arbiter', () => {
  it('populates calibrated probability from the shared model score (bullish = pUp, bearish = 1 - pUp)', () => {
    const snapshot = snapshotWithBars(520);
    const model = scoreDirectionalModel(snapshot);
    expect(model).not.toBeNull();
    const assessments: CrossStrategyAssessments = evaluateAllStrategies(snapshot);
    expect(assessments.bullishTrendContinuation.calibratedProbability).toBeCloseTo(model!.pUp, 12);
    expect(assessments.bearishTrendContinuation.calibratedProbability).toBeCloseTo(
      1 - model!.pUp,
      12,
    );
    expect(assessments.bullishTrendContinuation.calibrationBasis).toBe('HISTORICAL_COHORT');
    expect(assessments.bullishTrendContinuation.directionalModel?.modelVersion).toBe(
      model!.modelVersion,
    );
  });

  it('keeps UNCALIBRATED when the harness explicitly disables the model', () => {
    const snapshot = snapshotWithBars(520);
    const assessments = evaluateAllStrategies(snapshot, EVALUATOR_POLICY_V1, undefined, null);
    expect(assessments.bullishTrendContinuation.calibratedProbability).toBeNull();
    expect(assessments.bullishTrendContinuation.calibrationBasis).toBe('UNCALIBRATED');
  });

  it('the arbiter REFUSES model-informed candidates until a verified positive edge exists', () => {
    const snapshot = snapshotWithBars(520);
    const assessments = evaluateAllStrategies(snapshot);
    const decision = arbitrateCrossStrategy({ snapshot, assessments });
    const gate = decision.ruleTrace.find((t) => t.rule === 'MODEL_EDGE_VS_HURDLE');
    // Whether or not a rule selected a candidate on this fixture, when one IS
    // selected the gate must refuse it (no verified positive edge exists).
    if (decision.outcome === 'ABSTAIN_EDGE_BELOW_COST_HURDLE') {
      expect(gate!.outcome).toBe('APPLY');
      expect(decision.authorized).toBe(false);
      expect(decision.failClosedReasons).toContain('MODEL_EDGE_NOT_VERIFIED_OVER_COST_HURDLE');
      expect(gate!.detail).toContain('verifiedPositiveEdge=false');
    } else if (gate && gate.outcome === 'APPLY') {
      expect(decision.authorized).toBe(false);
    }
  });

  it('an authorization that reaches the model gate with HISTORICAL_COHORT calibration is refused', () => {
    const snapshot = snapshotWithBars(520);
    const fp = snapshot.fingerprint;
    const base = (id: string, side: 'BULLISH' | 'BEARISH', strong = false): StrategyAssessment => ({
      strategyId: id as StrategyAssessment['strategyId'],
      family: id.includes('TREND_CONTINUATION')
        ? 'TREND_CONTINUATION'
        : id.includes('CONFIRMED_REVERSAL')
          ? 'CONFIRMED_REVERSAL'
          : 'EARLY_TRANSITION',
      side,
      direction: side === 'BULLISH' ? 'LONG' : 'SHORT',
      recommendation: strong && side === 'BULLISH' ? 'BUY' : 'ABSTAIN',
      score: strong ? 0.85 : 0.1,
      calibratedProbability: 0.6,
      calibrationBasis: 'HISTORICAL_COHORT',
      marketStructure: {
        classification: 'TREND_CONTINUATION',
        direction: side === 'BULLISH' ? 'LONG' : 'SHORT',
        trendState: side === 'BULLISH' ? 'UPTREND' : 'DOWNTREND',
        reasons: [],
        window: 480,
      },
      trendStrength: 0.8,
      trendExhaustion: 0.1,
      entryConfirmation: {
        status: strong ? 'CONFIRMED' : 'REJECTED',
        evidence: strong ? ['FIXTURE'] : ['NO_EVIDENCE'],
      },
      expectedReturns: {
        grossExpectedR: 1.6,
        afterCostExpectedR: 1.2,
        probabilityAdjustedR: null,
        cost: {
          costModelVersion: 'cross-strategy-cost-v1',
          basis: 'MIDPOINT',
          stopPips: 12,
          pipValuePerLotUsd: 10,
          riskPerLotUsd: 120,
          commissionR: 0.05,
          spreadR: 0.06,
          slippageR: 0.05,
          totalCostR: 0.16,
          grossExpectedR: 1.6,
          afterCostExpectedR: 1.2,
          commissionPerLotRoundTurnUsd: 6,
          notes: [],
        },
      },
      supportingEvidence: strong
        ? [
            { code: 'A', detail: 'structure', family: 'STRUCTURE' },
            { code: 'B', detail: 'momentum', family: 'MOMENTUM' },
          ]
        : [],
      contradictingEvidence: [],
      invalidationConditions: [],
      windowsAnalyzed: [],
      snapshotFingerprint: fp,
      evaluatorVersion: STRATEGY_EVALUATOR_VERSION,
      directionalModel: { modelVersion: 'directional-logistic-v1', pDirection: 0.6 },
    });
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: {
        bullishTrendContinuation: base('BULLISH_TREND_CONTINUATION', 'BULLISH', true),
        bearishTrendContinuation: base('BEARISH_TREND_CONTINUATION', 'BEARISH'),
        bullishConfirmedReversal: base('BULLISH_CONFIRMED_REVERSAL', 'BULLISH'),
        bearishConfirmedReversal: base('BEARISH_CONFIRMED_REVERSAL', 'BEARISH'),
        bullishEarlyTransition: base('BULLISH_EARLY_TRANSITION', 'BULLISH'),
        bearishEarlyTransition: base('BEARISH_EARLY_TRANSITION', 'BEARISH'),
        snapshotFingerprint: fp,
      },
    });
    const gate = decision.ruleTrace.find((t) => t.rule === 'MODEL_EDGE_VS_HURDLE')!;
    expect(gate.outcome).toBe('APPLY');
    expect(gate.detail).toContain('costHurdleR=0.160');
    expect(decision.authorized).toBe(false);
    expect(decision.outcome).toBe('ABSTAIN_EDGE_BELOW_COST_HURDLE');
  });
});
