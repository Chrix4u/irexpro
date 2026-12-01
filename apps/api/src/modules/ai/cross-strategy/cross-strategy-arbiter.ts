/**
 * Cross-Strategy Decision Engine (2026-12-02 directive, section 4).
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
 *   R5 All strategies uncertain -> ABSTAIN.
 *   R6 Missing, stale or contradictory evidence -> FAIL CLOSED.
 *   R7 Same-direction agreement -> strengthen the candidate only where
 *      independently validated (distinct evidence families), never above the
 *      policy cap.
 *   R8 The rejection of one direction is NEVER automatic approval of the
 *      opposite direction.
 *
 * The arbiter is a pure function: it cannot submit, size or modify orders.
 * Downstream broker, account, portfolio, margin, stop-loss and risk controls
 * are untouched and remain authoritative after the arbiter approves.
 */

import type { CrossStrategyAssessments, StrategyAssessment } from './strategy-evaluators';
import type { CrossStrategySnapshot } from './cross-strategy-snapshot';
import { primaryStructure } from './cross-strategy-snapshot';

export const CROSS_STRATEGY_ARBITER_VERSION = 'cross-strategy-arbiter-v1';

export type ArbitrationOutcome =
  | 'AUTHORIZE_CONTINUATION'
  | 'AUTHORIZE_REVERSAL'
  | 'ABSTAIN_CONFLICT_UNRESOLVED'
  | 'ABSTAIN_ALL_UNCERTAIN'
  | 'ABSTAIN_PULLBACK_NOT_REVERSAL'
  | 'ABSTAIN_COST_FLOOR_NOT_MET'
  | 'ABSTAIN_FAIL_CLOSED';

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
    | 'COST_FLOOR';
  detail: string;
  outcome: 'APPLY' | 'SKIP' | 'OBSERVE';
}

export interface CrossStrategyArbitrationDecision {
  arbiterVersion: typeof CROSS_STRATEGY_ARBITER_VERSION;
  decision: 'BUY' | 'SELL' | 'ABSTAIN';
  outcome: ArbitrationOutcome;
  selectedFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | null;
  /** Confidence in [0,1]; boosted ONLY by independently validated agreement. */
  confidence: number;
  afterCostExpectedR: number | null;
  failClosedReasons: string[];
  ruleTrace: ArbitrationRuleTrace[];
  invalidationConditions: string[];
  snapshotFingerprint: string;
  decisionId: string;
  instrument: string;
  decisionTime: string;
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
}

export const ARBITRATION_POLICY_V1: Readonly<ArbitrationPolicy> = Object.freeze({
  strongContinuationScore: 0.62,
  strongReversalScore: 0.6,
  weakReversalScore: 0.4,
  exhaustionFloorForReversalCandidate: 0.5,
  minAfterCostExpectedR: 0.08,
  maxAgreementConfidenceBoost: 0.08,
  minIndependentFamiliesForBoost: 2,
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
): CrossStrategyArbitrationDecision {
  return {
    arbiterVersion: CROSS_STRATEGY_ARBITER_VERSION,
    decision: 'ABSTAIN',
    outcome,
    selectedFamily: null,
    confidence: 0,
    afterCostExpectedR: null,
    failClosedReasons,
    ruleTrace,
    invalidationConditions: [],
    snapshotFingerprint: snapshot.fingerprint,
    decisionId: decisionIdOf(snapshot),
    instrument: snapshot.instrument,
    decisionTime: snapshot.decisionTime.toISOString(),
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

/**
 * Central arbitration. All inputs must come from the SAME immutable snapshot
 * (asserted by fingerprint equality — mismatch is a fail-closed condition).
 */
export function arbitrateCrossStrategy(input: {
  snapshot: CrossStrategySnapshot;
  assessments: CrossStrategyAssessments;
  policy?: ArbitrationPolicy;
  expertAdvisory?: ExpertAdvisoryInput | null;
}): CrossStrategyArbitrationDecision {
  const { snapshot, assessments } = input;
  const policy = input.policy ?? ARBITRATION_POLICY_V1;
  const trace: ArbitrationRuleTrace[] = [];
  const failClosed: string[] = [];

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
    return abstainDecision(snapshot, 'ABSTAIN_FAIL_CLOSED', failClosed, trace);
  }

  const longContinuation = assessments.bullishTrendContinuation;
  const shortContinuation = assessments.bearishTrendContinuation;
  const longReversal = assessments.bullishConfirmedReversal;
  const shortReversal = assessments.bearishConfirmedReversal;
  const longTransition = assessments.bullishEarlyTransition;
  const shortTransition = assessments.bearishEarlyTransition;

  const strongLongContinuation =
    longContinuation.score >= policy.strongContinuationScore || bullishContinuationConfirmed;
  const strongShortContinuation =
    shortContinuation.score >= policy.strongContinuationScore || bearishContinuationConfirmed;
  const strongLongReversal =
    longReversal.score >= policy.strongReversalScore || bullishReversalConfirmed;
  const strongShortReversal =
    shortReversal.score >= policy.strongReversalScore || bearishReversalConfirmed;

  // --- R2: strong continuation vs strong opposing reversal -> abstain. -----
  const longConflict = strongLongContinuation && strongShortReversal;
  const shortConflict = strongShortContinuation && strongLongReversal;
  trace.push({
    rule: 'R2_CONTINUATION_VS_STRONG_REVERSAL',
    detail: `longContinuation=${longContinuation.score.toFixed(2)} shortReversal=${shortReversal.score.toFixed(2)} | shortContinuation=${shortContinuation.score.toFixed(2)} longReversal=${longReversal.score.toFixed(2)}`,
    outcome: longConflict || shortConflict ? 'APPLY' : 'OBSERVE',
  });
  if (longConflict || shortConflict) {
    return abstainDecision(snapshot, 'ABSTAIN_CONFLICT_UNRESOLVED', [], trace);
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
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      r3ReversalReady.direction,
      'CONFIRMED_REVERSAL',
      r3ReversalReady.assessment,
      assessments,
      input.expertAdvisory ?? null,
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
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      'BUY',
      'TREND_CONTINUATION',
      longContinuation,
      assessments,
      input.expertAdvisory ?? null,
    );
  }
  if (shortR1 && !longR1) {
    return finalizeAuthorization(
      snapshot,
      trace,
      policy,
      'SELL',
      'TREND_CONTINUATION',
      shortContinuation,
      assessments,
      input.expertAdvisory ?? null,
    );
  }
  if (longR1 && shortR1) {
    // Both directions qualify R1 -> contradictory momentum evidence.
    return abstainDecision(snapshot, 'ABSTAIN_FAIL_CLOSED', ['R1_BOTH_DIRECTIONS'], trace);
  }

  // --- R5: all strategies uncertain -> abstain. -----------------------------
  const anyPositive = allAssessments.some((a) => a.recommendation !== 'ABSTAIN');
  const anyPending =
    longTransition.entryConfirmation.status === 'PENDING' ||
    shortTransition.entryConfirmation.status === 'PENDING' ||
    longReversal.entryConfirmation.status === 'PENDING' ||
    shortReversal.entryConfirmation.status === 'PENDING';
  trace.push({
    rule: 'R5_ALL_UNCERTAIN',
    detail: `anyPositive=${anyPositive} anyPending=${anyPending}`,
    outcome: !anyPositive ? 'APPLY' : 'OBSERVE',
  });
  if (!anyPositive) {
    return abstainDecision(
      snapshot,
      'ABSTAIN_ALL_UNCERTAIN',
      anyPending ? ['PENDING_EVIDENCE_NOT_DECISIVE'] : [],
      trace,
    );
  }

  // Positive recommendations exist but no rule authorized them (e.g. a
  // confirmed continuation whose opposing reversal is neither strong nor
  // weak, or a confirmed reversal without opposing exhaustion). Uncertain.
  return abstainDecision(snapshot, 'ABSTAIN_ALL_UNCERTAIN', ['NO_RULE_MATCHED'], trace);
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
): CrossStrategyArbitrationDecision {
  // --- COST_FLOOR: after-cost expected return must clear the floor. ---------
  const afterCostR = selected.expectedReturns.afterCostExpectedR;
  trace.push({
    rule: 'COST_FLOOR',
    detail: `afterCostExpectedR=${afterCostR == null ? 'na' : afterCostR.toFixed(3)} floor=${policy.minAfterCostExpectedR}`,
    outcome: afterCostR != null && afterCostR > policy.minAfterCostExpectedR ? 'APPLY' : 'SKIP',
  });
  if (afterCostR == null || afterCostR <= policy.minAfterCostExpectedR) {
    return abstainDecision(snapshot, 'ABSTAIN_COST_FLOOR_NOT_MET', [], trace);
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
    ruleTrace: trace,
    invalidationConditions: selected.invalidationConditions,
    snapshotFingerprint: snapshot.fingerprint,
    decisionId: decisionIdOf(snapshot),
    instrument: snapshot.instrument,
    decisionTime: snapshot.decisionTime.toISOString(),
    authorized: true,
  };
}
