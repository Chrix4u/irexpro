/**
 * Cross-Strategy Decision Engine (2026-12-02 directive, section 6).
 *
 * A central arbitration authority that receives ALL six strategy assessments
 * (plus optional advisory expert evidence) and resolves directional
 * conflicts BEFORE any execution authority is granted. Exactly ONE final
 * execution authority per instrument decision is produced.
 *
 * Mandated behaviour (each rule is traced in every decision):
 *   R1 Strong continuation vs weak reversal  -> evaluate the continuation.
 *   R2 Strong continuation vs strong opposing reversal -> ABSTAIN until the
 *      conflict resolves (never pick a winner on a coin flip).
 *   R3 Exhausted continuation + independently confirmed reversal -> evaluate
 *      the reversal candidate.
 *   R4 Temporary pullback without reversal confirmation -> NEVER authorize a
 *      reversal.
 *   R5 All strategies uncertain -> ABSTAIN, or WAIT FOR CONFIRMATION when a
 *      live hypothesis is still pending (never a forced trade).
 *   R6 Missing, stale or contradictory evidence -> FAIL CLOSED.
 *   R7 Same-direction agreement -> strengthen the candidate only where
 *      independently validated (distinct evidence families), never above the
 *      policy cap.
 *   R8 The rejection of one direction is NEVER automatic approval of the
 *      opposite direction.
 *
 * Section 6 additions:
 *   - The decision vocabulary is BUY / SELL / ABSTAIN / WAIT_FOR_CONFIRMATION.
 *   - Every decision retains the evaluated strategies as COMPETING
 *     HYPOTHESES with an explicit rejection reason per strategy.
 *   - Market regime and liquidity are hard gates: an untradeable spread or a
 *     regime that cannot support the selected family blocks authorization.
 *   - Application inactivity is NEVER a reason to trade: the engine has no
 *     inactivity input at all, and the decision records `noForcedTrade: true`.
 *
 * The arbiter is a pure function: it cannot submit, size or modify orders.
 * Downstream broker, account, portfolio, margin, stop-loss and risk controls
 * are untouched and remain authoritative after the arbiter approves.
 */

import type {
  CrossStrategyAssessments,
  StrategyAssessment,
  StrategyId,
} from './strategy-evaluators';
import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import { primaryStructure } from './cross-strategy-snapshot';
import {
  assessMarketRegime,
  regimeDirectionalPermission,
  type RegimeAssessment,
} from './market-regime';

export const CROSS_STRATEGY_ARBITER_VERSION = 'cross-strategy-arbiter-v2';

export type ArbitrationOutcome =
  | 'AUTHORIZE_CONTINUATION'
  | 'AUTHORIZE_REVERSAL'
  | 'ABSTAIN_CONFLICT_UNRESOLVED'
  | 'ABSTAIN_ALL_UNCERTAIN'
  | 'ABSTAIN_PULLBACK_NOT_REVERSAL'
  | 'ABSTAIN_COST_FLOOR_NOT_MET'
  | 'ABSTAIN_REGIME_NOT_TRADEABLE'
  | 'ABSTAIN_REGIME_NOT_SUPPORTIVE'
  | 'ABSTAIN_FAIL_CLOSED'
  | 'ABSTAIN_EDGE_BELOW_COST_HURDLE'
  | 'WAIT_PENDING_CONFIRMATION';

export type ArbitrationDecision = 'BUY' | 'SELL' | 'ABSTAIN' | 'WAIT_FOR_CONFIRMATION';

export interface ArbitrationRuleTrace {
  rule:
    | 'R1_CONTINUATION_VS_WEAK_REVERSAL'
    | 'R2_CONTINUATION_VS_STRONG_REVERSAL'
    | 'R3_EXHAUSTED_CONTINUATION_CONFIRMED_REVERSAL'
    | 'R4_PULLBACK_WITHOUT_REVERSAL_CONFIRMATION'
    | 'R5_ALL_UNCERTAIN'
    | 'R6_MISSING_STALE_OR_CONTRADICTORY'
    | 'R7_SAME_DIRECTION_AGREEMENT'
    | 'R8_OPPOSITE_REJECTION_NOT_APPROVAL'
    | 'COST_FLOOR'
    | 'MODEL_EDGE_VS_HURDLE'
    | 'REGIME_GATE'
    | 'WAIT_FOR_CONFIRMATION'
    | 'NO_FORCED_TRADE';
  detail: string;
  outcome: 'APPLY' | 'SKIP' | 'OBSERVE';
}

/**
 * One evaluated strategy retained as a competing hypothesis. Every strategy
 * the arbiter considered appears here with an explicit rejection reason, so a
 * rejection can never be silent.
 */
export interface CompetingHypothesis {
  strategyId: StrategyId;
  family: StrategyAssessment['family'];
  side: StrategyAssessment['side'];
  direction: 'LONG' | 'SHORT';
  recommendation: StrategyAssessment['recommendation'];
  entryStatus: StrategyAssessment['entryConfirmation']['status'];
  score: number;
  /** Empty only when the hypothesis is the selected one. */
  rejectionReason: string;
}

export interface CrossStrategyArbitrationDecision {
  arbiterVersion: typeof CROSS_STRATEGY_ARBITER_VERSION;
  decision: ArbitrationDecision;
  outcome: ArbitrationOutcome;
  selectedFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | null;
  /** Confidence in [0,1]; boosted ONLY by independently validated agreement. */
  confidence: number;
  afterCostExpectedR: number | null;
  failClosedReasons: string[];
  /** Reasons the decision is WAIT instead of ABSTAIN (live pending evidence). */
  waitReasons: string[];
  ruleTrace: ArbitrationRuleTrace[];
  /** Every evaluated strategy, with its explicit rejection reason. */
  competingHypotheses: CompetingHypothesis[];
  invalidationConditions: string[];
  snapshotFingerprint: string;
  decisionId: string;
  instrument: string;
  decisionTime: string;
  /** Regime and liquidity summary the arbiter gated on (null without candles). */
  marketRegime: {
    regime: RegimeAssessment['regime'];
    tradeable: boolean;
    liquidityClass: RegimeAssessment['liquidity']['classification'];
    session: string | null;
    reasons: string[];
  } | null;
  /** Inactivity is never an input: no trade is forced by an idle application. */
  noForcedTrade: true;
  /** True only when the arbiter authorizes this instrument decision. */
  authorized: boolean;
}

export interface ArbitrationPolicy {
  strongContinuationScore: number;
  strongReversalScore: number;
  weakReversalScore: number;
  exhaustionFloorForReversalCandidate: number;
  minAfterCostExpectedR: number;
  /** Maximum confidence added by R7 agreement (never the sole basis). */
  maxAgreementConfidenceBoost: number;
  /** Distinct evidence families required for an R7 boost. */
  minIndependentFamiliesForBoost: number;
  /** Minimum score for a PENDING hypothesis to justify WAIT instead of ABSTAIN. */
  minPendingScoreToWait: number;
  /**
   * COST-HURDLE GATE (2026-12-03): require a MEASURED, independently
   * verified positive after-cost edge before any model-informed
   * authorization. The 2024-validation evidence (see
   * docs/IREXPRO_V2_CHALLENGER_INTELLIGENCE_20261202.md) measured the
   * trained model's after-cost edge as NEGATIVE at every conviction decile
   * and every trade geometry — the information edge (~0.2-0.3 pips/trade)
   * is structurally below the round-turn cost hurdle (~1.5-2 pips). Until
   * new independent evidence (materially lower costs or a stronger alpha
   * source) is recorded here, model-informed candidates are refused.
   */
  requireVerifiedEdgeOverCostHurdle: boolean;
  /** Round-turn commission in USD per standard lot for the hurdle estimate. */
  costCommissionPerLotRoundTurnUsd: number;
  /** One-way slippage in pips for the hurdle estimate. */
  costSlippagePips: number;
}

export const ARBITRATION_POLICY_V1: Readonly<ArbitrationPolicy> = Object.freeze({
  strongContinuationScore: 0.62,
  strongReversalScore: 0.6,
  weakReversalScore: 0.4,
  exhaustionFloorForReversalCandidate: 0.5,
  minAfterCostExpectedR: 0.08,
  maxAgreementConfidenceBoost: 0.08,
  minIndependentFamiliesForBoost: 2,
  minPendingScoreToWait: 0.45,
  requireVerifiedEdgeOverCostHurdle: true,
  costCommissionPerLotRoundTurnUsd: 6,
  costSlippagePips: 0.3,
});

export interface ExpertAdvisoryInput {
  direction: 'BUY' | 'SELL' | null;
  allBrokerNative: boolean;
  votes: number;
  alignedVotes: number;
  ensembleConfidence: number | null;
}

function isConfirmed(assessment: StrategyAssessment): boolean {
  return assessment.entryConfirmation.status === 'CONFIRMED';
}

function abstainDecision(
  snapshot: CrossStrategySnapshot,
  outcome: ArbitrationOutcome,
  failClosedReasons: string[],
  ruleTrace: ArbitrationRuleTrace[],
  competingHypotheses: CompetingHypothesis[],
  waitReasons: string[] = [],
  marketRegime: CrossStrategyArbitrationDecision['marketRegime'] = null,
): CrossStrategyArbitrationDecision {
  return {
    arbiterVersion: CROSS_STRATEGY_ARBITER_VERSION,
    decision: waitReasons.length > 0 ? 'WAIT_FOR_CONFIRMATION' : 'ABSTAIN',
    outcome,
    selectedFamily: null,
    confidence: 0,
    afterCostExpectedR: null,
    failClosedReasons,
    waitReasons,
    ruleTrace,
    competingHypotheses,
    invalidationConditions: [],
    snapshotFingerprint: snapshot.fingerprint,
    decisionId: decisionIdOf(snapshot),
    instrument: snapshot.instrument,
    decisionTime: snapshot.decisionTime.toISOString(),
    marketRegime,
    noForcedTrade: true,
    authorized: false,
  };
}

function decisionIdOf(snapshot: CrossStrategySnapshot): string {
  let hash = 0x811c9dc5;
  const key = `${CROSS_STRATEGY_ARBITER_VERSION}|${snapshot.instrument}|${snapshot.decisionTime.toISOString()}|${snapshot.fingerprint}`;
  for (const ch of key) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `csa-${hash.toString(16).padStart(8, '0')}`;
}

function familiesOf(assessment: StrategyAssessment): Set<string> {
  return new Set(assessment.supportingEvidence.map((item) => item.family));
}

function rejectionReasonOf(assessment: StrategyAssessment, regimeBlock: string | null): string {
  if (regimeBlock) return regimeBlock;
  if (assessment.recommendation !== 'ABSTAIN') {
    return assessment.entryConfirmation.status === 'CONFIRMED'
      ? 'SELECTED_OR_OUTRANKED_BY_RULE'
      : `PENDING_${assessment.entryConfirmation.evidence.join(',') || 'EVIDENCE'}`;
  }
  const evidence = assessment.entryConfirmation.evidence.filter(Boolean);
  return evidence.length > 0 ? evidence.join(',') : 'NO_SUPPORTING_EVIDENCE';
}

function buildHypotheses(
  assessments: CrossStrategyAssessments,
  selectedId: StrategyId | null,
  regimeBlocks: Partial<Record<StrategyId, string>>,
): CompetingHypothesis[] {
  const all: StrategyAssessment[] = [
    assessments.bullishTrendContinuation,
    assessments.bearishTrendContinuation,
    assessments.bullishConfirmedReversal,
    assessments.bearishConfirmedReversal,
    assessments.bullishEarlyTransition,
    assessments.bearishEarlyTransition,
  ];
  return all.map((assessment) => ({
    strategyId: assessment.strategyId,
    family: assessment.family,
    side: assessment.side,
    direction: assessment.direction,
    recommendation: assessment.recommendation,
    entryStatus: assessment.entryConfirmation.status,
    score: assessment.score,
    rejectionReason:
      assessment.strategyId === selectedId
        ? ''
        : rejectionReasonOf(assessment, regimeBlocks[assessment.strategyId] ?? null),
  }));
}

function regimeSummary(
  regime: RegimeAssessment | null,
): CrossStrategyArbitrationDecision['marketRegime'] {
  if (!regime) return null;
  return {
    regime: regime.regime,
    tradeable: regime.tradeable,
    liquidityClass: regime.liquidity.classification,
    session: regime.session,
    reasons: regime.reasons,
  };
}

/**
 * Central arbitration. All inputs must come from the SAME immutable snapshot
 * (asserted by fingerprint equality — mismatch is a fail-closed condition).
 */
export function arbitrateCrossStrategy(input: {
  snapshot: CrossStrategySnapshot;
  assessments: CrossStrategyAssessments;
  policy?: ArbitrationPolicy;
  expertAdvisory?: ExpertAdvisoryInput | null;
  /** Optional pre-computed regime; recomputed from the snapshot when omitted. */
  regime?: RegimeAssessment | null;
}): CrossStrategyArbitrationDecision {
  const { snapshot, assessments } = input;
  const policy = input.policy ?? ARBITRATION_POLICY_V1;
  const trace: ArbitrationRuleTrace[] = [];
  const failClosed: string[] = [];

  const regime =
    input.regime === undefined
      ? snapshot.m1.candles.length > 0
        ? assessMarketRegime(snapshot)
        : null
      : input.regime;
  const regimeView = regimeSummary(regime);

  // --- R6: missing, stale or contradictory evidence -> fail closed. --------
  if (assessments.snapshotFingerprint !== snapshot.fingerprint) {
    failClosed.push('ASSESSMENT_SNAPSHOT_MISMATCH');
  }
  if (!snapshot.complete) {
    failClosed.push(...snapshot.stalenessReasons);
  }
  const allAssessments: StrategyAssessment[] = [
    assessments.bullishTrendContinuation,
    assessments.bearishTrendContinuation,
    assessments.bullishConfirmedReversal,
    assessments.bearishConfirmedReversal,
    assessments.bullishEarlyTransition,
    assessments.bearishEarlyTransition,
  ];
  if (allAssessments.some((a) => a.snapshotFingerprint !== snapshot.fingerprint)) {
    failClosed.push('ASSESSMENT_SNAPSHOT_MISMATCH');
  }
  const structure = primaryStructure(snapshot);
  const bullishContinuationConfirmed = isConfirmed(assessments.bullishTrendContinuation);
  const bearishContinuationConfirmed = isConfirmed(assessments.bearishTrendContinuation);
  const bullishReversalConfirmed = isConfirmed(assessments.bullishConfirmedReversal);
  const bearishReversalConfirmed = isConfirmed(assessments.bearishConfirmedReversal);
  const contradictory =
    (bullishContinuationConfirmed && bearishContinuationConfirmed) ||
    (bullishReversalConfirmed && bearishReversalConfirmed);
  if (contradictory) {
    failClosed.push('CONTRADICTORY_CONFIRMED_EVIDENCE_BOTH_DIRECTIONS');
  }
  trace.push({
    rule: 'R6_MISSING_STALE_OR_CONTRADICTORY',
    detail: failClosed.length
      ? failClosed.join(',')
      : 'Snapshot complete, aligned and non-contradictory.',
    outcome: failClosed.length ? 'APPLY' : 'OBSERVE',
  });
  if (failClosed.length > 0) {
    return abstainDecision(
      snapshot,
      'ABSTAIN_FAIL_CLOSED',
      failClosed,
      trace,
      buildHypotheses(assessments, null, {}),
      [],
      regimeView,
    );
  }

  // --- NO_FORCED_TRADE: inactivity is not an input and never a reason. -----
  trace.push({
    rule: 'NO_FORCED_TRADE',
    detail:
      'Application inactivity is not an input to this decision; no trade is forced by an idle period.',
    outcome: 'OBSERVE',
  });

  const longContinuation = assessments.bullishTrendContinuation;
  const shortContinuation = assessments.bearishTrendContinuation;
  const longReversal = assessments.bullishConfirmedReversal;
  const shortReversal = assessments.bearishConfirmedReversal;

  const strongLongContinuation =
    longContinuation.score >= policy.strongContinuationScore || bullishContinuationConfirmed;
  const strongShortContinuation =
    shortContinuation.score >= policy.strongContinuationScore || bearishContinuationConfirmed;
  const strongLongReversal =
    longReversal.score >= policy.strongReversalScore || bullishReversalConfirmed;
  const strongShortReversal =
    shortReversal.score >= policy.strongReversalScore || bearishReversalConfirmed;

  // --- REGIME_GATE: a hard liquidity/regime gate before any authorization. -
  const regimeBlocks: Partial<Record<StrategyId, string>> = {};
  if (regime && !regime.tradeable) {
    for (const assessment of allAssessments) {
      regimeBlocks[assessment.strategyId] = 'REGIME_NOT_TRADEABLE';
    }
  } else if (regime) {
    for (const assessment of allAssessments) {
      const permission = regimeDirectionalPermission(regime, assessment.family);
      if (!permission.allowed) {
        regimeBlocks[assessment.strategyId] = permission.reasons.join(',');
      }
    }
  }
  const regimeBlockedCount = Object.keys(regimeBlocks).length;
  trace.push({
    rule: 'REGIME_GATE',
    detail: regime
      ? `regime=${regime.regime} liquidity=${regime.liquidity.classification} tradeable=${regime.tradeable} blocked=${regimeBlockedCount}`
      : 'No candle evidence for a regime assessment.',
    outcome: regimeBlockedCount > 0 ? 'APPLY' : 'OBSERVE',
  });

  const hypotheses = (selected: StrategyId | null) =>
    buildHypotheses(assessments, selected, regimeBlocks);

  // --- R2: strong continuation vs strong opposing reversal -> abstain. -----
  const longConflict = strongLongContinuation && strongShortReversal;
  const shortConflict = strongShortContinuation && strongLongReversal;
  trace.push({
    rule: 'R2_CONTINUATION_VS_STRONG_REVERSAL',
    detail: `longContinuation=${longContinuation.score.toFixed(2)} shortReversal=${shortReversal.score.toFixed(2)} | shortContinuation=${shortContinuation.score.toFixed(2)} longReversal=${longReversal.score.toFixed(2)}`,
    outcome: longConflict || shortConflict ? 'APPLY' : 'OBSERVE',
  });
  if (longConflict || shortConflict) {
    return abstainDecision(
      snapshot,
      'ABSTAIN_CONFLICT_UNRESOLVED',
      [],
      trace,
      hypotheses(null),
      [],
      regimeView,
    );
  }

  // --- R3: exhausted continuation + independently confirmed reversal. ------
  const longContinuationExhausted =
    longContinuation.trendExhaustion >= policy.exhaustionFloorForReversalCandidate &&
    !bullishContinuationConfirmed;
  const shortContinuationExhausted =
    shortContinuation.trendExhaustion >= policy.exhaustionFloorForReversalCandidate &&
    !bearishContinuationConfirmed;
  const r3ReversalReady = bullishReversalConfirmed
    ? {
        direction: 'BUY' as const,
        assessment: longReversal,
        precondition: shortContinuationExhausted,
      }
    : bearishReversalConfirmed
      ? {
          direction: 'SELL' as const,
          assessment: shortReversal,
          precondition: longContinuationExhausted,
        }
      : null;
  trace.push({
    rule: 'R3_EXHAUSTED_CONTINUATION_CONFIRMED_REVERSAL',
    detail: r3ReversalReady
      ? `Reversal ${r3ReversalReady.direction} confirmed; opposing continuation exhausted=${r3ReversalReady.precondition}`
      : 'No independently confirmed reversal.',
    outcome: r3ReversalReady?.precondition ? 'APPLY' : 'OBSERVE',
  });
  if (r3ReversalReady && r3ReversalReady.precondition) {
    const selectedId = r3ReversalReady.assessment.strategyId;
    const block = regimeBlocks[selectedId];
    if (block) {
      return abstainDecision(
        snapshot,
        regime && !regime.tradeable
          ? 'ABSTAIN_REGIME_NOT_TRADEABLE'
          : 'ABSTAIN_REGIME_NOT_SUPPORTIVE',
        [block],
        trace,
        hypotheses(null),
        [],
        regimeView,
      );
    }
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      r3ReversalReady.direction,
      'CONFIRMED_REVERSAL',
      r3ReversalReady.assessment,
      assessments,
      input.expertAdvisory ?? null,
      regimeView,
      hypotheses,
    );
  }

  // --- R4: pullback without reversal confirmation never authorizes reversal.
  const pullback = structure?.classification === 'PULLBACK_IN_TREND';
  const unconfirmedReversalPending =
    longReversal.entryConfirmation.status !== 'REJECTED' ||
    shortReversal.entryConfirmation.status !== 'REJECTED';
  trace.push({
    rule: 'R4_PULLBACK_WITHOUT_REVERSAL_CONFIRMATION',
    detail: pullback
      ? `Structure is PULLBACK_IN_TREND; reversal authorization suppressed (pending-evidence present=${unconfirmedReversalPending}).`
      : 'Not a pullback-dominant structure.',
    outcome: pullback ? 'APPLY' : 'OBSERVE',
  });

  // --- R1: strong continuation vs weak reversal -> continuation candidate. -
  const longR1 = strongLongContinuation && shortReversal.score < policy.weakReversalScore;
  const shortR1 = strongShortContinuation && longReversal.score < policy.weakReversalScore;
  trace.push({
    rule: 'R1_CONTINUATION_VS_WEAK_REVERSAL',
    detail: `longR1=${longR1} shortR1=${shortR1} (weakReversalScore<${policy.weakReversalScore})`,
    outcome: longR1 || shortR1 ? 'APPLY' : 'OBSERVE',
  });
  if (longR1 && !shortR1) {
    const selectedId = longContinuation.strategyId;
    const block = regimeBlocks[selectedId];
    if (block) {
      return abstainDecision(
        snapshot,
        regime && !regime.tradeable
          ? 'ABSTAIN_REGIME_NOT_TRADEABLE'
          : 'ABSTAIN_REGIME_NOT_SUPPORTIVE',
        [block],
        trace,
        hypotheses(null),
        [],
        regimeView,
      );
    }
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      'BUY',
      'TREND_CONTINUATION',
      longContinuation,
      assessments,
      input.expertAdvisory ?? null,
      regimeView,
      hypotheses,
    );
  }
  if (shortR1 && !longR1) {
    const selectedId = shortContinuation.strategyId;
    const block = regimeBlocks[selectedId];
    if (block) {
      return abstainDecision(
        snapshot,
        regime && !regime.tradeable
          ? 'ABSTAIN_REGIME_NOT_TRADEABLE'
          : 'ABSTAIN_REGIME_NOT_SUPPORTIVE',
        [block],
        trace,
        hypotheses(null),
        [],
        regimeView,
      );
    }
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      'SELL',
      'TREND_CONTINUATION',
      shortContinuation,
      assessments,
      input.expertAdvisory ?? null,
      regimeView,
      hypotheses,
    );
  }
  if (longR1 && shortR1) {
    // Both directions qualify R1 -> contradictory momentum evidence.
    return abstainDecision(
      snapshot,
      'ABSTAIN_FAIL_CLOSED',
      ['R1_BOTH_DIRECTIONS'],
      trace,
      hypotheses(null),
      [],
      regimeView,
    );
  }

  // --- R5: all strategies uncertain -> abstain or wait for confirmation. ---
  const anyPositive = allAssessments.some((a) => a.recommendation !== 'ABSTAIN');
  const pendingHypotheses = allAssessments.filter(
    (a) =>
      a.entryConfirmation.status === 'PENDING' &&
      a.score >= policy.minPendingScoreToWait &&
      !regimeBlocks[a.strategyId],
  );
  const waitReasons = pendingHypotheses.map(
    (a) => `${a.strategyId}:PENDING(${a.entryConfirmation.evidence.join(',') || 'EVIDENCE'})`,
  );
  trace.push({
    rule: 'R5_ALL_UNCERTAIN',
    detail: `anyPositive=${anyPositive} pendingLive=${pendingHypotheses.length}`,
    outcome: !anyPositive ? 'APPLY' : 'OBSERVE',
  });
  trace.push({
    rule: 'WAIT_FOR_CONFIRMATION',
    detail:
      waitReasons.length > 0
        ? `Live hypotheses awaiting confirmation: ${waitReasons.join(' | ')}`
        : 'No live hypothesis justifies waiting.',
    outcome: waitReasons.length > 0 ? 'APPLY' : 'OBSERVE',
  });
  if (!anyPositive) {
    return abstainDecision(
      snapshot,
      waitReasons.length > 0 ? 'WAIT_PENDING_CONFIRMATION' : 'ABSTAIN_ALL_UNCERTAIN',
      [],
      trace,
      hypotheses(null),
      waitReasons,
      regimeView,
    );
  }

  // Positive recommendations exist but no rule authorized them. A pending live
  // hypothesis still justifies WAIT; otherwise the decision is an abstain.
  return abstainDecision(
    snapshot,
    waitReasons.length > 0 ? 'WAIT_PENDING_CONFIRMATION' : 'ABSTAIN_ALL_UNCERTAIN',
    ['NO_RULE_MATCHED'],
    trace,
    hypotheses(null),
    waitReasons,
    regimeView,
  );
}

function finalizeAuthorization(
  snapshot: CrossStrategySnapshot,
  trace: ArbitrationRuleTrace[],
  policy: ArbitrationPolicy,
  direction: 'BUY' | 'SELL',
  family: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL',
  selected: StrategyAssessment,
  assessments: CrossStrategyAssessments,
  expert: ExpertAdvisoryInput | null,
  regimeView: CrossStrategyArbitrationDecision['marketRegime'],
  hypotheses: (selected: StrategyId | null) => CompetingHypothesis[],
): CrossStrategyArbitrationDecision {
  // --- COST_FLOOR: after-cost expected return must clear the floor. ---------
  const afterCostR = selected.expectedReturns.afterCostExpectedR;
  trace.push({
    rule: 'COST_FLOOR',
    detail: `afterCostExpectedR=${afterCostR == null ? 'na' : afterCostR.toFixed(3)} floor=${policy.minAfterCostExpectedR}`,
    outcome: afterCostR != null && afterCostR > policy.minAfterCostExpectedR ? 'APPLY' : 'SKIP',
  });
  if (afterCostR == null || afterCostR <= policy.minAfterCostExpectedR) {
    return {
      ...abstainDecision(
        snapshot,
        'ABSTAIN_COST_FLOOR_NOT_MET',
        [],
        trace,
        hypotheses(null),
        [],
        regimeView,
      ),
    };
  }

  // --- MODEL_EDGE_VS_HURDLE: no authorization without a MEASURED edge that
  // clears the transaction cost. The 2024-validation study measured the
  // trained model's after-cost directed edge as negative at EVERY conviction
  // decile and trade geometry, so the default policy refuses model-informed
  // candidates until independent evidence is recorded. This is the rule that
  // makes the challenger REFUSE to trade when the edge cannot pay for the
  // transaction — the measured-profitable behaviour at this cost structure.
  const modelEvidence = selected.directionalModel ?? null;
  // The selected assessment's own cost model already prices commission +
  // spread + slippage in R against its stop geometry (totalCostR).
  const totalCostR = selected.expectedReturns.cost?.totalCostR ?? null;
  const modelGateApplies =
    policy.requireVerifiedEdgeOverCostHurdle &&
    selected.calibrationBasis === 'HISTORICAL_COHORT' &&
    modelEvidence != null;
  trace.push({
    rule: 'MODEL_EDGE_VS_HURDLE',
    detail:
      `modelP=${modelEvidence ? modelEvidence.pDirection.toFixed(4) : 'na'} ` +
      `costHurdleR=${totalCostR != null ? totalCostR.toFixed(3) : 'na'} ` +
      `verifiedPositiveEdge=${!policy.requireVerifiedEdgeOverCostHurdle}`,
    outcome: modelGateApplies ? 'APPLY' : 'OBSERVE',
  });
  if (modelGateApplies) {
    return abstainDecision(
      snapshot,
      'ABSTAIN_EDGE_BELOW_COST_HURDLE',
      ['MODEL_EDGE_NOT_VERIFIED_OVER_COST_HURDLE'],
      trace,
      hypotheses(null),
      [],
      regimeView,
    );
  }

  let confidence = Math.max(selected.score, 0.5);

  // --- R7: same-direction agreement, only where independently validated. ---
  const sameDirection: StrategyAssessment[] =
    direction === 'BUY'
      ? [
          assessments.bullishTrendContinuation,
          assessments.bullishConfirmedReversal,
          assessments.bullishEarlyTransition,
        ]
      : [
          assessments.bearishTrendContinuation,
          assessments.bearishConfirmedReversal,
          assessments.bearishEarlyTransition,
        ];
  const supporters = sameDirection.filter(
    (a) =>
      a.strategyId !== selected.strategyId &&
      (a.recommendation === direction || a.entryConfirmation.status === 'PENDING'),
  );
  const families = new Set<string>([...familiesOf(selected)]);
  for (const supporter of supporters) {
    for (const family of familiesOf(supporter)) families.add(family);
  }
  if (expert && expert.direction === direction && expert.allBrokerNative && expert.votes >= 3) {
    families.add('EXPERT');
  }
  const boost =
    families.size >= policy.minIndependentFamiliesForBoost && supporters.length > 0
      ? policy.maxAgreementConfidenceBoost
      : 0;
  trace.push({
    rule: 'R7_SAME_DIRECTION_AGREEMENT',
    detail: `supporters=${supporters.length} independentFamilies=${families.size} boost=${boost.toFixed(2)}`,
    outcome: boost > 0 ? 'APPLY' : 'OBSERVE',
  });
  confidence = Math.min(0.95, confidence + boost);

  // --- R8: opposite rejection is never approval (explicit trace). ----------
  const opposite = direction === 'BUY' ? 'SELL' : 'BUY';
  const oppositeRejections = (
    direction === 'BUY'
      ? [
          assessments.bearishTrendContinuation,
          assessments.bearishConfirmedReversal,
          assessments.bearishEarlyTransition,
        ]
      : [
          assessments.bullishTrendContinuation,
          assessments.bullishConfirmedReversal,
          assessments.bullishEarlyTransition,
        ]
  ).filter((a) => a.recommendation === 'ABSTAIN');
  trace.push({
    rule: 'R8_OPPOSITE_REJECTION_NOT_APPROVAL',
    detail: `${oppositeRejections.length} ${opposite} evaluators abstained; zero confidence attributed from their rejection.`,
    outcome: 'OBSERVE',
  });

  return {
    arbiterVersion: CROSS_STRATEGY_ARBITER_VERSION,
    decision: direction,
    outcome: family === 'TREND_CONTINUATION' ? 'AUTHORIZE_CONTINUATION' : 'AUTHORIZE_REVERSAL',
    selectedFamily: family,
    confidence,
    afterCostExpectedR: afterCostR,
    failClosedReasons: [],
    waitReasons: [],
    ruleTrace: trace,
    competingHypotheses: hypotheses(selected.strategyId),
    invalidationConditions: selected.invalidationConditions,
    snapshotFingerprint: snapshot.fingerprint,
    decisionId: decisionIdOf(snapshot),
    instrument: snapshot.instrument,
    decisionTime: snapshot.decisionTime.toISOString(),
    marketRegime: regimeView,
    noForcedTrade: true,
    authorized: true,
  };
}
