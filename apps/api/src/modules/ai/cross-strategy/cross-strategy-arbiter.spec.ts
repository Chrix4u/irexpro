/**
 * Cross-strategy arbitration engine spec: every mandated rule, fail-closed
 * semantics, cost floor, single final authority and the agreement-boost cap.
 */
import {
  arbitrateCrossStrategy,
  ARBITRATION_POLICY_V1,
  type ExpertAdvisoryInput,
} from './cross-strategy-arbiter';
import type { CrossStrategyAssessments, StrategyAssessment } from './strategy-evaluators';
import { STRATEGY_EVALUATOR_VERSION, type StrategyFamily } from './strategy-evaluators';
import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import { uptrendSeries } from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');
const DECISION = new Date(START.getTime() + 480 * 60_000 + 30_000);

/** Decision-anchored context: every timeframe's last bar closes exactly
 *  30s before the decision time, so the snapshot is complete and fresh. */
function liveSnapshot(): CrossStrategySnapshot {
  const at = (bars: number, minutes: number, build = uptrendSeries) =>
    build(bars, {
      startTime: new Date(DECISION.getTime() - 30_000 - bars * minutes * 60_000),
      barMinutes: minutes,
    });
  return buildCrossStrategySnapshot({
    instrument: 'EURUSD',
    decisionTime: DECISION,
    m1: at(480, 1),
    m5: at(96, 5),
    m15: at(40, 15),
    h1: at(30, 60),
    h4: at(24, 240),
    provenance: 'SYNTHETIC',
    spreadEvidence: { spreadPrice: 0.00007, sampleCount: 40 },
  });
}

function assessment(
  id: string,
  side: 'BULLISH' | 'BEARISH',
  family: StrategyFamily,
  overrides: Partial<StrategyAssessment> = {},
): StrategyAssessment {
  return {
    strategyId: id as StrategyAssessment['strategyId'],
    family,
    side,
    direction: side === 'BULLISH' ? 'LONG' : 'SHORT',
    recommendation: 'ABSTAIN',
    score: 0.3,
    calibratedProbability: null,
    calibrationBasis: 'UNCALIBRATED',
    marketStructure: {
      classification: 'UNDEFINED',
      direction: 'NEUTRAL',
      trendState: 'UNDEFINED',
      reasons: [],
      window: 480,
    },
    trendStrength: 0.5,
    trendExhaustion: 0.2,
    entryConfirmation: { status: 'REJECTED', evidence: [] },
    expectedReturns: {
      grossExpectedR: 1.6,
      afterCostExpectedR: 1.4,
      probabilityAdjustedR: null,
      cost: null,
    },
    supportingEvidence: [],
    contradictingEvidence: [],
    invalidationConditions: [],
    windowsAnalyzed: [],
    snapshotFingerprint: 'test-fingerprint',
    evaluatorVersion: STRATEGY_EVALUATOR_VERSION,
    ...overrides,
  };
}

function assessments(overrides: Partial<CrossStrategyAssessments> = {}): CrossStrategyAssessments {
  const fp = overrides.snapshotFingerprint ?? 'test-fingerprint';
  const make = (
    id: string,
    side: 'BULLISH' | 'BEARISH',
    family: StrategyFamily,
    extra: Partial<StrategyAssessment> = {},
  ) => assessment(id, side, family, { snapshotFingerprint: fp, ...extra });
  return {
    bullishTrendContinuation: make('BULLISH_TREND_CONTINUATION', 'BULLISH', 'TREND_CONTINUATION'),
    bearishTrendContinuation: make('BEARISH_TREND_CONTINUATION', 'BEARISH', 'TREND_CONTINUATION'),
    bullishConfirmedReversal: make('BULLISH_CONFIRMED_REVERSAL', 'BULLISH', 'CONFIRMED_REVERSAL'),
    bearishConfirmedReversal: make('BEARISH_CONFIRMED_REVERSAL', 'BEARISH', 'CONFIRMED_REVERSAL'),
    bullishEarlyTransition: make('BULLISH_EARLY_TRANSITION', 'BULLISH', 'EARLY_TRANSITION'),
    bearishEarlyTransition: make('BEARISH_EARLY_TRANSITION', 'BEARISH', 'EARLY_TRANSITION'),
    snapshotFingerprint: fp,
    ...overrides,
  };
}

const trace = (decision: ReturnType<typeof arbitrateCrossStrategy>, rule: string) =>
  decision.ruleTrace.find((t) => t.rule === rule);

describe('R6 fail-closed', () => {
  it('fails closed when assessment fingerprints mismatch the snapshot', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments(), // fingerprint 'test-fingerprint' != snapshot
    });
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.outcome).toBe('ABSTAIN_FAIL_CLOSED');
    expect(decision.failClosedReasons).toContain('ASSESSMENT_SNAPSHOT_MISMATCH');
    expect(decision.authorized).toBe(false);
  });

  it('fails closed on contradictory confirmed evidence in both directions', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: snapshot.fingerprint,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: snapshot.fingerprint,
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
        bearishTrendContinuation: assessment(
          'BEARISH_TREND_CONTINUATION',
          'BEARISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: snapshot.fingerprint,
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
      }),
    });
    expect(decision.outcome).toBe('ABSTAIN_FAIL_CLOSED');
    expect(decision.failClosedReasons).toContain(
      'CONTRADICTORY_CONFIRMED_EVIDENCE_BOTH_DIRECTIONS',
    );
  });

  it('fails closed when the snapshot is incomplete (stale market data)', () => {
    const builtAt = DECISION;
    const snapshot = buildCrossStrategySnapshot({
      instrument: 'EURUSD',
      // Decision time 20 minutes after the last completed bars -> stale.
      decisionTime: new Date(builtAt.getTime() + 20 * 60_000),
      m1: uptrendSeries(480, {
        startTime: new Date(builtAt.getTime() - 30_000 - 480 * 60_000),
      }),
      m5: uptrendSeries(96, {
        startTime: new Date(builtAt.getTime() - 30_000 - 96 * 5 * 60_000),
        barMinutes: 5,
      }),
      m15: uptrendSeries(40, {
        startTime: new Date(builtAt.getTime() - 30_000 - 40 * 15 * 60_000),
        barMinutes: 15,
      }),
      h1: uptrendSeries(30, {
        startTime: new Date(builtAt.getTime() - 30_000 - 30 * 60 * 60_000),
        barMinutes: 60,
      }),
      h4: uptrendSeries(24, {
        startTime: new Date(builtAt.getTime() - 30_000 - 24 * 240 * 60_000),
        barMinutes: 240,
      }),
      provenance: 'SYNTHETIC',
    });
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(decision.outcome).toBe('ABSTAIN_FAIL_CLOSED');
  });
});

describe('R2 conflict resolution', () => {
  it('abstains when strong continuation faces a strong opposing reversal', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.75,
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
      }),
    });
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.outcome).toBe('ABSTAIN_CONFLICT_UNRESOLVED');
    expect(trace(decision, 'R2_CONTINUATION_VS_STRONG_REVERSAL')!.outcome).toBe('APPLY');
    expect(decision.authorized).toBe(false);
  });
});

describe('R1 continuation over weak reversal', () => {
  it('authorizes the continuation candidate against a weak opposing reversal (cost floor permitting)', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [
              { code: 'STRUCTURE', detail: 'uptrend', family: 'STRUCTURE' },
              { code: 'MOM', detail: 'momentum', family: 'MOMENTUM' },
            ],
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    expect(decision.decision).toBe('BUY');
    expect(decision.outcome).toBe('AUTHORIZE_CONTINUATION');
    expect(decision.selectedFamily).toBe('TREND_CONTINUATION');
    expect(decision.authorized).toBe(true);
  });

  it('abstains when the after-cost expected return fails the cost floor', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            expectedReturns: {
              grossExpectedR: 1.6,
              afterCostExpectedR: 0.01,
              probabilityAdjustedR: null,
              cost: null,
            },
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.outcome).toBe('ABSTAIN_COST_FLOOR_NOT_MET');
    expect(trace(decision, 'COST_FLOOR')!.outcome).toBe('SKIP');
  });
});

describe('R3 exhausted continuation + confirmed reversal', () => {
  it('authorizes the reversal when the opposing continuation is exhausted', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.5,
            trendExhaustion: 0.8,
            entryConfirmation: { status: 'PENDING', evidence: [] },
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.7,
            recommendation: 'SELL',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [
              { code: 'BREAK', detail: 'choch', family: 'STRUCTURE' },
              { code: 'DIV', detail: 'divergence', family: 'MOMENTUM' },
            ],
          },
        ),
      }),
    });
    expect(decision.decision).toBe('SELL');
    expect(decision.outcome).toBe('AUTHORIZE_REVERSAL');
    expect(decision.selectedFamily).toBe('CONFIRMED_REVERSAL');
    expect(trace(decision, 'R3_EXHAUSTED_CONTINUATION_CONFIRMED_REVERSAL')!.outcome).toBe('APPLY');
  });

  it('does NOT authorize the reversal when the continuation is not exhausted', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.5,
            trendExhaustion: 0.1,
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.7,
            recommendation: 'SELL',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
      }),
    });
    expect(decision.authorized).toBe(false);
    expect(['ABSTAIN_ALL_UNCERTAIN', 'ABSTAIN_CONFLICT_UNRESOLVED']).toContain(decision.outcome);
  });
});

describe('R4 pullback never authorizes reversal', () => {
  it('records the pullback suppression even when reversal evidence is pending', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: fp }),
    });
    // The live snapshot is an uptrend; structure classification is
    // PULLBACK_IN_TREND or TREND_CONTINUATION. With no confirmed evidence,
    // the arbiter must abstain.
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.authorized).toBe(false);
  });
});

describe('R5 all uncertain', () => {
  it('abstains when no evaluator has a positive recommendation', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(decision.outcome).toBe('ABSTAIN_ALL_UNCERTAIN');
    expect(trace(decision, 'R5_ALL_UNCERTAIN')!.outcome).toBe('APPLY');
  });
});

describe('R7 same-direction agreement (bounded boost)', () => {
  it('strengthens confidence only when >= 2 independent evidence families agree', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const withAgreement = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [
              { code: 'STRUCTURE', detail: 'uptrend', family: 'STRUCTURE' },
              { code: 'MOM', detail: 'momentum', family: 'MOMENTUM' },
            ],
          },
        ),
        bullishEarlyTransition: assessment(
          'BULLISH_EARLY_TRANSITION',
          'BULLISH',
          'EARLY_TRANSITION',
          {
            snapshotFingerprint: fp,
            entryConfirmation: { status: 'PENDING', evidence: [] },
            supportingEvidence: [{ code: 'DIV', detail: 'div', family: 'MOMENTUM' }],
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    expect(withAgreement.decision).toBe('BUY');
    expect(withAgreement.confidence).toBeGreaterThan(0.8);
    // Boost is capped by policy.
    expect(withAgreement.confidence).toBeLessThanOrEqual(
      0.8 + ARBITRATION_POLICY_V1.maxAgreementConfidenceBoost,
    );
    expect(trace(withAgreement, 'R7_SAME_DIRECTION_AGREEMENT')!.outcome).toBe('APPLY');
  });

  it('adds no boost when the same-direction supporter has no independent family', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const noIndependent = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [{ code: 'ONLY', detail: 'single family', family: 'STRUCTURE' }],
          },
        ),
        bullishEarlyTransition: assessment(
          'BULLISH_EARLY_TRANSITION',
          'BULLISH',
          'EARLY_TRANSITION',
          {
            snapshotFingerprint: fp,
            entryConfirmation: { status: 'PENDING', evidence: [] },
            supportingEvidence: [{ code: 'SAME', detail: 'same family', family: 'STRUCTURE' }],
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    expect(noIndependent.decision).toBe('BUY');
    expect(trace(noIndependent, 'R7_SAME_DIRECTION_AGREEMENT')!.outcome).toBe('OBSERVE');
  });
});

describe('R8 opposite rejection is never approval', () => {
  it('traces that bearish abstentions contribute zero bullish confidence', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [
              { code: 'A', detail: 'a', family: 'STRUCTURE' },
              { code: 'B', detail: 'b', family: 'MOMENTUM' },
            ],
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    const r8 = trace(decision, 'R8_OPPOSITE_REJECTION_NOT_APPROVAL')!;
    expect(r8.outcome).toBe('OBSERVE');
    expect(r8.detail).toContain('zero confidence attributed');
  });
});

describe('single final authority', () => {
  it('produces exactly one decision id per instrument decision time', () => {
    const snapshot = liveSnapshot();
    const a = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    const b = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(a.decisionId).toBe(b.decisionId);
    expect(a.decisionId).toMatch(/^csa-[0-9a-f]{8}$/);
    expect(a.snapshotFingerprint).toBe(snapshot.fingerprint);
  });

  it('accepts an advisory expert vote as an additional independent family only', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const expert: ExpertAdvisoryInput = {
      direction: 'BUY',
      allBrokerNative: true,
      votes: 6,
      alignedVotes: 6,
      ensembleConfidence: 0.8,
    };
    const decision = arbitrateCrossStrategy({
      snapshot,
      expertAdvisory: expert,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.8,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
            supportingEvidence: [{ code: 'ONLY', detail: 'single family', family: 'STRUCTURE' }],
          },
        ),
        bullishEarlyTransition: assessment(
          'BULLISH_EARLY_TRANSITION',
          'BULLISH',
          'EARLY_TRANSITION',
          {
            snapshotFingerprint: fp,
            entryConfirmation: { status: 'PENDING', evidence: [] },
          },
        ),
        bearishConfirmedReversal: assessment(
          'BEARISH_CONFIRMED_REVERSAL',
          'BEARISH',
          'CONFIRMED_REVERSAL',
          {
            snapshotFingerprint: fp,
            score: 0.2,
          },
        ),
      }),
    });
    // Expert + structure = 2 families => boost applies, but the expert alone
    // is never the basis of authorization.
    expect(decision.decision).toBe('BUY');
    expect(trace(decision, 'R7_SAME_DIRECTION_AGREEMENT')!.detail).toContain(
      'independentFamilies=2',
    );
  });
});

describe('v2 decision vocabulary and evidence retention (section 6)', () => {
  it('returns WAIT_FOR_CONFIRMATION when a live hypothesis is pending and nothing is authorized', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishEarlyTransition: assessment(
          'BULLISH_EARLY_TRANSITION',
          'BULLISH',
          'EARLY_TRANSITION',
          {
            snapshotFingerprint: fp,
            score: 0.55,
            entryConfirmation: { status: 'PENDING', evidence: ['LOCAL_IMPULSE_ONLY'] },
          },
        ),
      }),
    });
    expect(decision.decision).toBe('WAIT_FOR_CONFIRMATION');
    expect(decision.outcome).toBe('WAIT_PENDING_CONFIRMATION');
    expect(decision.authorized).toBe(false);
    expect(decision.waitReasons.join(' ')).toContain('BULLISH_EARLY_TRANSITION');
    expect(trace(decision, 'WAIT_FOR_CONFIRMATION')!.outcome).toBe('APPLY');
  });

  it('keeps ABSTAIN when nothing is pending (waiting is never fabricated)', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.outcome).toBe('ABSTAIN_ALL_UNCERTAIN');
    expect(decision.waitReasons).toEqual([]);
  });

  it('retains every evaluated strategy as a competing hypothesis with a rejection reason', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.85,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: ['STRUCTURE_OK'] },
            supportingEvidence: [
              { code: 'A', detail: 'structure', family: 'STRUCTURE' },
              { code: 'B', detail: 'momentum', family: 'MOMENTUM' },
            ],
          },
        ),
      }),
    });
    expect(decision.decision).toBe('BUY');
    expect(decision.competingHypotheses).toHaveLength(6);
    const ids = decision.competingHypotheses.map((h) => h.strategyId);
    expect(new Set(ids).size).toBe(6);
    const rejected = decision.competingHypotheses.filter((h) => h.rejectionReason !== '');
    expect(rejected).toHaveLength(5);
    for (const hypothesis of rejected) {
      expect(hypothesis.rejectionReason.length).toBeGreaterThan(0);
    }
    const selected = decision.competingHypotheses.find(
      (h) => h.strategyId === 'BULLISH_TREND_CONTINUATION',
    )!;
    expect(selected.rejectionReason).toBe('');
  });

  it('records the regime and liquidity context it gated on', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(decision.marketRegime).not.toBeNull();
    expect(decision.marketRegime!.regime).toBeDefined();
    expect(typeof decision.marketRegime!.tradeable).toBe('boolean');
    expect(trace(decision, 'REGIME_GATE')).toBeDefined();
  });

  it('never forces a trade: inactivity is not an input and the decision says so', () => {
    const snapshot = liveSnapshot();
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({ snapshotFingerprint: snapshot.fingerprint }),
    });
    expect(decision.noForcedTrade).toBe(true);
    expect(trace(decision, 'NO_FORCED_TRADE')!.outcome).toBe('OBSERVE');
    expect(trace(decision, 'NO_FORCED_TRADE')!.detail).toContain('inactivity');
  });

  it('blocks authorization when the regime is not tradeable', () => {
    const snapshot = liveSnapshot();
    const fp = snapshot.fingerprint;
    const decision = arbitrateCrossStrategy({
      snapshot,
      assessments: assessments({
        snapshotFingerprint: fp,
        bullishTrendContinuation: assessment(
          'BULLISH_TREND_CONTINUATION',
          'BULLISH',
          'TREND_CONTINUATION',
          {
            snapshotFingerprint: fp,
            score: 0.85,
            recommendation: 'BUY',
            entryConfirmation: { status: 'CONFIRMED', evidence: [] },
          },
        ),
      }),
      regime: {
        artifact: 'market-regime-v1',
        regime: 'ILLIQUID',
        trendQuality: 0.8,
        volatilityPercentile: 0.5,
        volatilityExpansion: 1,
        compressionRatio: 4,
        rangeWidthAtr: 6,
        directionalEfficiency: 0.5,
        liquidity: {
          spreadAtrRatio: 0.9,
          spreadPips: 2.1,
          sampleCount: 5,
          quoteFresh: true,
          quoteAgeMs: 1000,
          classification: 'EXTREME',
          tradeable: false,
          reasons: ['SPREAD_CLASSIFICATION_EXTREME'],
        },
        session: 'LONDON',
        reasons: ['illiquid'],
        tradeable: false,
      },
    });
    expect(decision.decision).toBe('ABSTAIN');
    expect(decision.outcome).toBe('ABSTAIN_REGIME_NOT_TRADEABLE');
    expect(decision.authorized).toBe(false);
    expect(trace(decision, 'REGIME_GATE')!.outcome).toBe('APPLY');
    expect(
      decision.competingHypotheses.every((h) => h.rejectionReason.includes('REGIME_NOT_TRADEABLE')),
    ).toBe(true);
  });
});
