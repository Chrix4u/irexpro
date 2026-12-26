/**
 * IREX-ATI-001 §6 — Intelligent Counter-Position Engine (ICPE).
 *
 * Close-and-reverse workflow evaluation with hard churn/duplicate/exposure
 * guards. Decision classes (§6):
 *   EXIT_ONLY              close the position; no counter entry
 *   CONFIRMED_REVERSAL     credible reversal evidence: harvest + reverse
 *   TEMPORARY_PULLBACK     adverse move is a pullback: hold or re-enter same
 *                          direction after a harvest (see REENTRY below)
 *   SAME_DIRECTION_REENTRY close + re-enter the SAME direction at a better
 *                          level when a temporary pullback has passed
 *   NEUTRAL                no credible evidence either way
 *
 * SAFETY MODEL (non-negotiable):
 *  - This engine NEVER places orders. A qualified counter is emitted as a
 *    SIGNAL CANDIDATE with its evidence; actual entry must travel the
 *    mandatory Strategy Orchestrator → Risk Engine → Execution pipeline
 *    (Development Rules 1 & 2) with its own signal identity + duplicate
 *    recovery, exactly like the existing DEMO counter pilot.
 *  - Churn guards: per-instrument reversal cooldown, daily reversal cap,
 *    consecutive-flip breaker, minimum counter edge in ATR units — sideways
 *    markets can never ping-pong BUY/SELL (§6).
 *  - Sequence EV must clear the guard AFTER BOTH SETS of transaction costs
 *    (primary exit leg + counter entry leg + counter exit leg).
 */
import { ATI_REASON_CODES, AtiCounterEvaluation, AtiCounterEvaluationInput } from './ati-contracts';

/** Reversal evidence threshold on the forecast's mid horizons. */
const REVERSAL_EVIDENCE_PROB = 0.58;
/** Consecutive-flip breaker: at/above this many flips, counters are refused. */
const MAX_CONSECUTIVE_FLIPS = 2;

export function evaluateCounterPosition(input: AtiCounterEvaluationInput): AtiCounterEvaluation {
  const { facts, forecast, guards } = input;
  const sign = facts.direction === 'BUY' ? 1 : -1;
  const counterDirection = facts.direction === 'BUY' ? 'SELL' : 'BUY';
  const counterSign = -sign;

  // ── Churn guards FIRST (§6: prevent repeated switching) ──────────────────
  if (input.consecutiveFlips >= MAX_CONSECUTIVE_FLIPS) {
    return {
      kind: 'NEUTRAL',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR: null,
      reasons: [ATI_REASON_CODES.ICPE_NEUTRAL, 'CONSECUTIVE_FLIP_BREAKER'],
      explanation:
        `Consecutive direction flips (${input.consecutiveFlips}) at the breaker — ` +
        `sideways-market churn protection refuses any counter evaluation.`,
    };
  }
  if (
    input.lastReversalMinuteAgo !== null &&
    input.lastReversalMinuteAgo < guards.reversalCooldownMin
  ) {
    return {
      kind: 'NEUTRAL',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR: null,
      reasons: [ATI_REASON_CODES.ICPE_CHURN_COOLDOWN],
      explanation:
        `Reversal cooldown active: last reversal ${input.lastReversalMinuteAgo} minutes ago ` +
        `< ${guards.reversalCooldownMin}min guard.`,
    };
  }
  if (input.reversalsToday >= guards.maxReversalsPerDay) {
    return {
      kind: 'NEUTRAL',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR: null,
      reasons: [ATI_REASON_CODES.ICPE_DAILY_CAP],
      explanation: `Daily reversal cap reached (${input.reversalsToday}/${guards.maxReversalsPerDay}).`,
    };
  }

  // ── Evidence: does the forecast credibly support the counter direction? ──
  if (!forecast) {
    return {
      kind: 'NEUTRAL',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR: null,
      reasons: [ATI_REASON_CODES.ICPE_NEUTRAL, ATI_REASON_CODES.NO_FORECAST_FALLBACK],
      explanation: 'No forecast available — counter evaluation fails closed to NEUTRAL.',
    };
  }

  // Counter-direction probability across the decision horizons (5/10/15/30):
  // for a BUY position the counter is SELL ⇒ bearish probability is the
  // counter evidence.
  const counterProbs = [5, 10, 15, 30]
    .map((h) => {
      const fh = forecast.horizons[h as 5 | 10 | 15 | 30];
      if (!fh) return null;
      return counterSign === 1 ? fh.bullishProbability : fh.bearishProbability;
    })
    .filter((p): p is number => p !== null);
  const counterEvidence = counterProbs.length
    ? counterProbs.reduce((a, b) => a + b, 0) / counterProbs.length
    : 0;

  // Counter expected move (ATR) at the counter-appropriate horizon band.
  const counterMoveAtr = (() => {
    const fh = forecast.horizons[15] ?? forecast.horizons[10] ?? forecast.horizons[5];
    if (!fh) return 0;
    return counterSign * fh.expectedMoveAtr; // signed for the counter direction
  })();

  // Sequence EV after BOTH cost sets: primary realized + counter expected net.
  // Counter net in R (reference stop = 1.5×ATR parity with MHPE):
  const refStop = forecast.referenceStopDistance;
  const counterGrossR = (counterMoveAtr * forecast.atr15) / refStop;
  const counterCostR = input.exitCostR; // counter exit leg + entry half-spread ≈ one more full leg
  const counterNetR = counterGrossR - counterCostR;
  const sequenceEvR = input.primaryRealizedNetR + counterNetR;

  // ── Classification ───────────────────────────────────────────────────────
  if (
    counterEvidence >= REVERSAL_EVIDENCE_PROB &&
    Math.abs(counterMoveAtr) >= guards.minCounterEdgeAtr
  ) {
    if (sequenceEvR >= guards.minSequenceEvR) {
      return {
        kind: 'CONFIRMED_REVERSAL',
        counterQualified: true,
        counterDirection,
        sequenceEvR,
        reasons: [
          ATI_REASON_CODES.ICPE_REVERSAL_QUALIFIED,
          `counterEvidence=${counterEvidence.toFixed(2)}`,
        ],
        explanation:
          `Credible ${counterDirection} reversal evidence (mean counter probability ` +
          `${counterEvidence.toFixed(2)} >= ${REVERSAL_EVIDENCE_PROB}; edge ` +
          `${Math.abs(counterMoveAtr).toFixed(2)}×ATR >= ${guards.minCounterEdgeAtr}); sequence EV ` +
          `${sequenceEvR.toFixed(2)}R >= ${guards.minSequenceEvR}R after both cost sets — counter ` +
          `candidate qualified for the standard entry pipeline.`,
      };
    }
    return {
      kind: 'EXIT_ONLY',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR,
      reasons: [
        ATI_REASON_CODES.ICPE_SEQUENCE_EV_NEGATIVE,
        `counterEvidence=${counterEvidence.toFixed(2)}`,
      ],
      explanation:
        `Reversal evidence is credible (counter probability ${counterEvidence.toFixed(2)}) but the ` +
        `full sequence EV after both cost sets is ${sequenceEvR.toFixed(2)}R < ${guards.minSequenceEvR}R ` +
        `guard — harvest the primary, do NOT reverse (costs eat the edge).`,
    };
  }

  // Pullback vs re-entry: adverse primary move but counter evidence weak and
  // continuation plausible ⇒ TEMPORARY_PULLBACK (hold/re-enter logic).
  const continuationProb =
    forecast.horizons[10]?.continuationProbability ??
    forecast.horizons[15]?.continuationProbability ??
    0;
  if (counterEvidence < REVERSAL_EVIDENCE_PROB && continuationProb >= 0.5) {
    if (input.reentriesToday < guards.maxReentriesPerDay) {
      return {
        kind: 'TEMPORARY_PULLBACK',
        counterQualified: false,
        counterDirection: null,
        sequenceEvR,
        reasons: [
          ATI_REASON_CODES.ICPE_TEMPORARY_PULLBACK,
          `continuation=${continuationProb.toFixed(2)}`,
        ],
        explanation:
          `Adverse move classified as a temporary pullback (continuation ` +
          `${continuationProb.toFixed(2)}, counter evidence only ${counterEvidence.toFixed(2)}) — ` +
          `hold the position or, after a harvest, re-enter the ORIGINAL direction at the better level.`,
      };
    }
    return {
      kind: 'EXIT_ONLY',
      counterQualified: false,
      counterDirection: null,
      sequenceEvR,
      reasons: [ATI_REASON_CODES.ICPE_TEMPORARY_PULLBACK, 'REENTRY_DAILY_CAP'],
      explanation:
        `Pullback recognized but the daily re-entry cap is reached ` +
        `(${input.reentriesToday}/${guards.maxReentriesPerDay}) — exit-only management.`,
    };
  }

  // Same-direction re-entry qualification (a harvest already happened or the
  // family policy recommends close): re-entry in the ORIGINAL direction is a
  // candidate when continuation evidence is strong and the cooldown allows.
  if (
    continuationProb >= 0.6 &&
    Math.abs(counterMoveAtr) < guards.minCounterEdgeAtr &&
    input.reentriesToday < guards.maxReentriesPerDay
  ) {
    return {
      kind: 'SAME_DIRECTION_REENTRY',
      counterQualified: true,
      counterDirection: facts.direction,
      sequenceEvR,
      reasons: [
        ATI_REASON_CODES.ICPE_REENTRY_QUALIFIED,
        `continuation=${continuationProb.toFixed(2)}`,
      ],
      explanation:
        `Continuation ${continuationProb.toFixed(2)} with no counter edge — same-direction ` +
        `${facts.direction} re-entry candidate qualified for the standard entry pipeline.`,
    };
  }

  return {
    kind: 'NEUTRAL',
    counterQualified: false,
    counterDirection: null,
    sequenceEvR,
    reasons: [ATI_REASON_CODES.ICPE_NEUTRAL, `counterEvidence=${counterEvidence.toFixed(2)}`],
    explanation:
      `No credible edge either direction (counter ${counterEvidence.toFixed(2)}, continuation ` +
      `${continuationProb.toFixed(2)}) — neutral management; no reversal, no re-entry.`,
  };
}

/** Duplicate/overlap protection keys for the execution plane (§6):
 *  one closure request and one candidate signal per (position, minute). */
export function atiCounterIdempotencyKeys(
  positionId: string,
  decisionMinuteISO: string,
): {
  closeRequestId: string;
  counterSignalId: string;
} {
  return {
    closeRequestId: `ati-close-${positionId}-${decisionMinuteISO}`,
    counterSignalId: `ati-counter-${positionId}-${decisionMinuteISO}`,
  };
}
