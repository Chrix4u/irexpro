/**
 * IREX-APG-001 — Intelligent Exit Decision Ensemble (Phase 13).
 *
 * One decision per position per tick. Combines:
 *   1. deterministic detector verdict (exhaustion / reversal / pullback /
 *      continuation / deteriorated),
 *   2. thesis invalidation verdict,
 *   3. dynamic giveback floor,
 *   4. expected exit value arbitration,
 * into a single action with stable reason codes, hysteresis and fail-closed
 * vetoes. Pure function of decision-time inputs — fully replayable.
 */
import {
  ApgDecision,
  ApgExpectedExitValue,
  ApgExitAction,
  ApgFeatureVector,
  ApgOperatingMode,
  ApgPositionFacts,
  ApgRecoveryProbabilities,
  ApgSituationClass,
} from './apg-contracts';
import type { ApgGivebackFloor } from './giveback-controller';
import type { ApgDetectorVerdict } from './apg-contracts';
import type { ApgThesisVerdict } from './thesis-invalidation';

export interface ApgEnsembleInput {
  facts: ApgPositionFacts;
  features: ApgFeatureVector;
  detector: ApgDetectorVerdict;
  thesis: ApgThesisVerdict;
  givebackFloor: ApgGivebackFloor;
  recovery: ApgRecoveryProbabilities[];
  expectedExitValue: ApgExpectedExitValue;
  mode: ApgOperatingMode;
  observedAt: Date;
  tickIndex: number;
  /** Prior tick's decision (for hysteresis); null on the first tick. */
  previousDecision: ApgDecision | null;
  decisionId: string;
}

/** Signal persistence required before an action dispatches (2 ticks = 10 s). */
const HYSTERESIS_TICKS_NORMAL = 2;
/** Emergency classes dispatch on the first tick. */
const EMERGENCY_CLASSES: readonly ApgSituationClass[] = ['GENUINE_REVERSAL', 'THESIS_INVALIDATED'];

export function decideExit(input: ApgEnsembleInput): ApgDecision {
  const {
    facts,
    features,
    detector,
    thesis,
    givebackFloor,
    recovery,
    expectedExitValue,
    mode,
    observedAt,
    previousDecision,
    decisionId,
  } = input;

  const reasonCodes: string[] = [];
  const currentR = features.pnlR;
  const peakR = features.peakR;

  // ── Fail-closed vetoes (no action can pass while these hold) ────────────
  if (mode === 'DISABLED') {
    return decision(input, 'HOLD', 'INDETERMINATE', ['VETO_MODE_DISABLED'], 'NOT_DISPATCHED_SHADOW', 0, 1);
  }
  if (!features.availability.initialRiskProven || currentR === null || peakR === null) {
    return decision(input, 'HOLD', 'INDETERMINATE', ['VETO_RISK_UNPROVEN'], 'NOT_DISPATCHED_SHADOW', 0, 1);
  }
  if (!features.availability.m1Candles || !features.availability.m1Fresh) {
    return decision(input, 'HOLD', 'INDETERMINATE', ['VETO_DATA_UNAVAILABLE'], 'NOT_DISPATCHED_SHADOW', 0, 1);
  }
  if (!features.availability.brokerMarkFresh) {
    return decision(input, 'HOLD', 'INDETERMINATE', ['VETO_MARK_STALE'], 'NOT_DISPATCHED_SHADOW', 0, 1);
  }

  // ── Situation + thesis resolution ───────────────────────────────────────
  let situation: ApgSituationClass = detector.situationClass;
  if (thesis.invalid) situation = 'THESIS_INVALIDATED';
  if (detector.situationClass === 'GENUINE_REVERSAL') situation = 'GENUINE_REVERSAL';

  // ── Candidate action ────────────────────────────────────────────────────
  let candidate: ApgExitAction = 'HOLD';
  let candidateReasons: string[] = [];

  const recoveryToPeak15m = recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null;
  const holdSupported =
    situation === 'CONTINUATION_LIKELY' ||
    (situation === 'RECOVERABLE_PULLBACK' && (recoveryToPeak15m ?? 0) >= 0.45);

  if (thesis.invalid && thesis.severity === 'HARD') {
    candidate = 'CLOSE_FULL';
    candidateReasons = [`ACTION_CLOSE_THESIS_INVALIDATED:${thesis.reason}`];
  } else if (situation === 'GENUINE_REVERSAL' && (expectedExitValue.marginOverHoldR ?? 0) > -0.05) {
    candidate = 'CLOSE_FULL';
    candidateReasons = ['ACTION_CLOSE_GENUINE_REVERSAL'];
  } else if (givebackFloor.shouldProtectNow && !holdSupported) {
    candidate = givebackFloor.floorR !== null && currentR > givebackFloor.floorR + 0.15 && peakR >= 0.8
      ? 'CLOSE_HALF'
      : 'CLOSE_FULL';
    candidateReasons = ['ACTION_CLOSE_EV_NEGATIVE', 'GIVEBACK_FLOOR_BREACHED'];
    if (situation === 'MOMENTUM_EXHAUSTION') candidateReasons.unshift('ACTION_CLOSE_MOMENTUM_EXHAUSTION');
    if (situation === 'OPPORTUNITY_DETERIORATED') candidateReasons.unshift('ACTION_CLOSE_OPPORTUNITY_DETERIORATED');
  } else if (situation === 'MOMENTUM_EXHAUSTION' && (expectedExitValue.marginOverHoldR ?? 0) > 0.03) {
    candidate = 'TIGHTEN_STOP';
    candidateReasons = ['ACTION_TIGHTEN_EXHAUSTION'];
  } else if (
    thesis.invalid &&
    thesis.severity === 'SOFT' &&
    (expectedExitValue.marginOverHoldR ?? 0) > 0
  ) {
    candidate = 'CLOSE_FULL';
    candidateReasons = [`ACTION_CLOSE_THESIS_INVALIDATED:${thesis.reason}`];
  } else if (
    givebackFloor.shouldProtectNow &&
    holdSupported &&
    givebackFloor.floorR !== null &&
    currentR <= givebackFloor.floorR
  ) {
    // Floor breached but recovery probable: tighten, don't close.
    candidate = 'TIGHTEN_STOP';
    candidateReasons = ['OK_TIGHTEN_FLOOR_ROSE', 'VETO_RECOVERY_PROBABLE'];
  } else if (situation === 'CONTINUATION_LIKELY') {
    candidate = 'HOLD';
    candidateReasons = ['OK_HOLD_CONTINUATION'];
  } else {
    candidate = 'HOLD';
    candidateReasons = ['OK_HOLD_RECOVERY_PROBABLE'];
  }

  // EV arbitration: never take an action whose EV is materially worse than
  // HOLD's when the situation is not an emergency.
  const emergency = EMERGENCY_CLASSES.includes(situation);
  const evMargin = expectedExitValue.marginOverHoldR;
  if (!emergency && candidate !== 'HOLD' && evMargin !== null && evMargin < -0.08) {
    candidate = 'HOLD';
    candidateReasons = ['OK_HOLD_RECOVERY_PROBABLE', `EV_MARGIN_${evMargin.toFixed(3)}`];
  }

  // ── Hysteresis ──────────────────────────────────────────────────────────
  const sameSignalAsPrevious =
    previousDecision !== null && previousDecision.selectedAction === candidate && previousDecision.situationClass === situation;
  const required = emergency ? 1 : HYSTERESIS_TICKS_NORMAL;
  const consecutive = sameSignalAsPrevious ? (previousDecision?.hysteresisState.consecutiveSignalTicks ?? 0) + 1 : 1;

  if (candidate !== 'HOLD' && consecutive < required) {
    reasonCodes.push(...candidateReasons, 'VETO_HYSTERESIS_NOT_MET');
    return decision(input, 'HOLD', situation, reasonCodes, 'NOT_DISPATCHED_SHADOW', consecutive, required);
  }

  // ── Mode gate: SHADOW never dispatches ──────────────────────────────────
  if (candidate !== 'HOLD' && mode === 'SHADOW') {
    return decision(input, candidate, situation, [...candidateReasons, 'VETO_MODE_SHADOW'], 'NOT_DISPATCHED_SHADOW', consecutive, required);
  }

  reasonCodes.push(...candidateReasons);
  return decision(input, candidate, situation, reasonCodes, 'NOT_DISPATCHED_SHADOW', consecutive, required);
}

function decision(
  input: ApgEnsembleInput,
  selectedAction: ApgExitAction,
  situationClass: ApgSituationClass,
  reasonCodes: string[],
  executionStatus: ApgDecision['executionStatus'],
  consecutiveSignalTicks: number,
  requiredSignalTicks: number,
): ApgDecision {
  return {
    decisionId: input.decisionId,
    positionId: input.facts.positionId,
    tradeId: input.facts.tradeId,
    tickObservedAt: input.observedAt.toISOString(),
    featureSchemaVersion: input.features.schemaVersion,
    mode: input.mode,
    situationClass,
    detectorConfidence: input.detector.confidence,
    recoveryProbabilities: input.recovery,
    expectedExitValue: input.expectedExitValue,
    givebackFloorR: input.givebackFloor.floorR,
    selectedAction,
    reasonCodes,
    executionStatus,
    hysteresisState: { consecutiveSignalTicks, requiredSignalTicks },
  };
}
