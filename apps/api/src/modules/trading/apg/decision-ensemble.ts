/**
 * IREX-APG-002 — Intelligent Exit Decision Ensemble v2 (remediation §2).
 *
 * ARBITRATION AUTHORITY (the APG-001 defect, fixed):
 * APG-001 listed heuristic reversal classes as EMERGENCY, letting a detector
 * verdict bypass EV arbitration (margin gate was merely > −0.15). v2:
 *
 *   MANDATORY (may bypass EV — preserved per §2):
 *     · fail-closed vetoes (mode, data, risk, mark freshness)
 *     · thesis HARD invalidation (confirmed MAE/structure failure)
 *     · execution-safety invariants (never-widen, min-lot, idempotency)
 *
 *   OPTIONAL (EV-arbitrated — everything else):
 *     · every heuristic-detector class (incl. PERSISTENT_REVERSAL and
 *       ADVERSE_STRUCTURAL_CHANGE) is EVIDENCE: it shapes the candidate and
 *       the giveback floor, but an exit acts ONLY when its EV clears the
 *       uncertainty-scaled required margin over HOLD;
 *     · the required margin accounts for: executable net profit, hold EV,
 *       peak recovery probability, adverse continuation probability,
 *       transaction costs, prediction uncertainty and the opportunity cost
 *       of premature closure (all explicit on the EV result).
 *
 * One decision per position per tick. Pure function of decision-time inputs
 * — fully replayable.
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

/** Signal persistence required before a non-emergency action dispatches. */
const HYSTERESIS_TICKS_NORMAL = 2;
/** Thesis HARD invalidation is the ONLY heuristic that may close without EV
 *  arbitration (it is the mandatory safety class; see thesis-invalidation v2
 *  for the confirmation requirements that gate it). */
const isMandatoryExit = (thesis: ApgThesisVerdict): boolean =>
  thesis.invalid && thesis.severity === 'HARD';

export function decideExit(input: ApgEnsembleInput): ApgDecision {
  const { features, detector, thesis, givebackFloor, recovery, expectedExitValue, mode } = input;

  const currentR = features.pnlR;
  const peakR = features.peakR;

  // ── Fail-closed vetoes (no action can pass while these hold) ────────────
  if (mode === 'DISABLED') {
    return decision(
      input,
      'HOLD',
      'INDETERMINATE',
      ['VETO_MODE_DISABLED'],
      'NOT_DISPATCHED_SHADOW',
      0,
      1,
    );
  }
  if (!features.availability.initialRiskProven || currentR === null || peakR === null) {
    return decision(
      input,
      'HOLD',
      'INDETERMINATE',
      ['VETO_RISK_UNPROVEN'],
      'NOT_DISPATCHED_SHADOW',
      0,
      1,
    );
  }
  if (!features.availability.m1Candles || !features.availability.m1Fresh) {
    return decision(
      input,
      'HOLD',
      'INDETERMINATE',
      ['VETO_DATA_UNAVAILABLE'],
      'NOT_DISPATCHED_SHADOW',
      0,
      1,
    );
  }
  if (!features.availability.brokerMarkFresh) {
    return decision(
      input,
      'HOLD',
      'INDETERMINATE',
      ['VETO_MARK_STALE'],
      'NOT_DISPATCHED_SHADOW',
      0,
      1,
    );
  }

  // ── Situation resolution (evidence grades; thesis outranks the detector) ─
  let situation: ApgSituationClass = detector.situationClass;
  if (thesis.invalid) situation = 'THESIS_INVALIDATED';

  // ── MANDATORY exit: thesis HARD invalidation (confirmed failure) ────────
  if (isMandatoryExit(thesis)) {
    const mandatory = ['ACTION_CLOSE_THESIS_INVALIDATED:' + thesis.reason];
    return withHysteresis(input, situation, 'CLOSE_FULL', mandatory, 1);
  }

  // ── OPTIONAL exits: everything below is EV-arbitrated ───────────────────
  const evMargin = expectedExitValue.marginOverHoldR;
  const requiredMargin = expectedExitValue.requiredMarginR ?? 0.15;
  const evQualifies = evMargin !== null && evMargin >= requiredMargin;
  const classificationUncertain = (detector.uncertainty ?? 0) >= 0.7;

  const recoveryToPeak15m = recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null;
  const holdSupported =
    situation === 'CONTINUATION_LIKELY' ||
    situation === 'HEALTHY_PULLBACK' ||
    situation === 'NORMAL_VOLATILITY' ||
    situation === 'DEEP_RECOVERABLE_RETRACE' ||
    (situation === 'RECOVERABLE_PULLBACK' && (recoveryToPeak15m ?? 0) >= 0.45);

  let candidate: ApgExitAction = 'HOLD';
  let candidateReasons: string[] = [];

  if (!evQualifies) {
    // The EV engine says holding is at least as good as any exit (after
    // costs, uncertainty and the opportunity cost of premature closure).
    candidate = 'HOLD';
    candidateReasons = holdSupported
      ? ['OK_HOLD_RECOVERY_PROBABLE']
      : ['OK_HOLD_RECOVERY_PROBABLE'];
    if (evMargin !== null && evMargin < requiredMargin) {
      candidateReasons.push(
        `VETO_EV_MARGIN_BELOW_UNCERTAINTY_${evMargin.toFixed(3)}_LT_${requiredMargin.toFixed(3)}`,
      );
    } else {
      candidateReasons.push('VETO_EV_MARGIN_BELOW_UNCERTAINTY');
    }
    if (classificationUncertain) candidateReasons.push('VETO_CLASSIFICATION_UNCERTAIN');
    if (situation === 'DEEP_RECOVERABLE_RETRACE') candidateReasons.unshift('OK_HOLD_DEEP_RETRACE');
    if (situation === 'NORMAL_VOLATILITY') candidateReasons.unshift('OK_HOLD_NOISE');
  } else if (givebackFloor.shouldProtectNow && !holdSupported) {
    // EV qualifies AND the floor is breached AND the situation is not in the
    // hold family: scale the exit by how much profit there is to protect.
    candidate =
      givebackFloor.floorR !== null && currentR > givebackFloor.floorR + 0.15 && peakR >= 0.8
        ? 'CLOSE_HALF'
        : 'CLOSE_FULL';
    candidateReasons = ['ACTION_CLOSE_EV_QUALIFIED', 'GIVEBACK_FLOOR_BREACHED'];
    if (situation === 'MOMENTUM_EXHAUSTION')
      candidateReasons.unshift('ACTION_CLOSE_MOMENTUM_EXHAUSTION');
    if (
      situation === 'ADVERSE_STRUCTURAL_CHANGE' ||
      situation === 'PERSISTENT_REVERSAL' ||
      situation === 'GENUINE_REVERSAL'
    ) {
      candidateReasons.unshift('ACTION_CLOSE_GENUINE_REVERSAL');
    }
  } else if (
    situation === 'MOMENTUM_EXHAUSTION' &&
    expectedExitValue.bestAction === 'TIGHTEN_STOP'
  ) {
    candidate = 'TIGHTEN_STOP';
    candidateReasons = ['ACTION_TIGHTEN_EXHAUSTION', 'ACTION_CLOSE_EV_QUALIFIED'];
  } else if (
    thesis.invalid &&
    thesis.severity === 'SOFT' &&
    expectedExitValue.bestAction === 'CLOSE_FULL'
  ) {
    candidate = 'CLOSE_FULL';
    candidateReasons = [
      'ACTION_CLOSE_EV_QUALIFIED',
      `ACTION_CLOSE_THESIS_INVALIDATED:${thesis.reason}`,
    ];
  } else if (
    givebackFloor.shouldProtectNow &&
    holdSupported &&
    givebackFloor.floorR !== null &&
    currentR <= givebackFloor.floorR
  ) {
    // Floor breached but recovery probable and EV still favors exit-scale
    // protection: tighten, don't close.
    candidate = 'TIGHTEN_STOP';
    candidateReasons = ['OK_TIGHTEN_FLOOR_ROSE', 'VETO_RECOVERY_PROBABLE'];
  } else if (expectedExitValue.bestAction !== 'HOLD') {
    // EV picked a non-hold action even without a floor breach (e.g. a deep
    // adverse continuation probability with poor recovery odds).
    candidate = expectedExitValue.bestAction;
    candidateReasons = ['ACTION_CLOSE_EV_QUALIFIED', `BEST_${expectedExitValue.bestAction}`];
    if (situation === 'CONTINUATION_LIKELY' || holdSupported) {
      // ... but the situation is hold-family: tighten rather than close.
      if (candidate !== 'TIGHTEN_STOP') {
        candidate = 'TIGHTEN_STOP';
        candidateReasons.push('VETO_RECOVERY_PROBABLE');
      }
    }
  } else {
    candidate = 'HOLD';
    candidateReasons = ['OK_HOLD_CONTINUATION'];
  }

  return withHysteresis(input, situation, candidate, candidateReasons, HYSTERESIS_TICKS_NORMAL);
}

/** Applies hysteresis + the SHADOW mode gate to a resolved candidate.
 *
 *  APG-002 bugfix (latent APG-001 defect): the consecutive-signal counter
 *  must compare the previous tick's CANDIDATE action — not its (possibly
 *  vetoed-to-HOLD) selectedAction — otherwise a persistent non-emergency
 *  candidate can never accumulate the required ticks and every non-emergency
 *  action is structurally unreachable. */
function withHysteresis(
  input: ApgEnsembleInput,
  situation: ApgSituationClass,
  candidate: ApgExitAction,
  candidateReasons: string[],
  required: number,
): ApgDecision {
  const { previousDecision, mode } = input;
  const previousCandidate =
    previousDecision?.hysteresisState.candidateAction ?? previousDecision?.selectedAction ?? null;
  const sameSignalAsPrevious =
    previousDecision !== null &&
    previousCandidate === candidate &&
    previousDecision.situationClass === situation;
  const consecutive = sameSignalAsPrevious
    ? (previousDecision?.hysteresisState.consecutiveSignalTicks ?? 0) + 1
    : 1;

  if (candidate !== 'HOLD' && consecutive < required) {
    return decision(
      input,
      'HOLD',
      situation,
      [...candidateReasons, 'VETO_HYSTERESIS_NOT_MET'],
      'NOT_DISPATCHED_SHADOW',
      consecutive,
      required,
      candidate,
    );
  }
  if (candidate !== 'HOLD' && mode === 'SHADOW') {
    return decision(
      input,
      candidate,
      situation,
      [...candidateReasons, 'VETO_MODE_SHADOW'],
      'NOT_DISPATCHED_SHADOW',
      consecutive,
      required,
      candidate,
    );
  }
  return decision(
    input,
    candidate,
    situation,
    candidateReasons,
    'NOT_DISPATCHED_SHADOW',
    consecutive,
    required,
    candidate,
  );
}

function decision(
  input: ApgEnsembleInput,
  selectedAction: ApgExitAction,
  situationClass: ApgSituationClass,
  reasonCodes: string[],
  executionStatus: ApgDecision['executionStatus'],
  consecutiveSignalTicks: number,
  requiredSignalTicks: number,
  candidateAction?: ApgExitAction,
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
    evidenceGrade: input.detector.grade ?? 'NOISE',
    classificationUncertainty: input.detector.uncertainty ?? null,
    recoveryProbabilities: input.recovery,
    expectedExitValue: input.expectedExitValue,
    givebackFloorR: input.givebackFloor.floorR,
    selectedAction,
    reasonCodes,
    executionStatus,
    hysteresisState: {
      consecutiveSignalTicks,
      requiredSignalTicks,
      ...(candidateAction !== undefined ? { candidateAction } : {}),
    },
  };
}
