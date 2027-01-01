/**
 * IREX-APG-001 — Adaptive Profit Guardian: shared domain contracts.
 *
 * DESIGN INVARIANTS (verified against audit docs/research/apg/00-*.md):
 *  - Per-position state isolation: nothing in these types permits sharing
 *    peak/recovery/decision state across positions.
 *  - Decision-time information only: every input carries its observation time;
 *    stale inputs fail closed into explicit unavailability.
 *  - Money is account-currency scoped; R-normalization uses the immutable
 *    initial risk fixed at admission.
 *  - Fail-closed: unknown/unprovable ⇒ conservative action + reason code.
 */

/** Operating modes, in the only legal progression order. */
export const APG_MODES = ['DISABLED', 'SHADOW', 'DEMO_ACTIVE', 'LIVE_REVIEW_REQUIRED'] as const;
export type ApgOperatingMode = (typeof APG_MODES)[number];

/**
 * LIVE is never enterable from this subsystem: no env flag, no DEMO
 * authorization, no runtime promotion can set it. It exists only so the mode
 * space documents that LIVE requires a separate protected reviewed release.
 */
export const APG_UNREACHABLE_MODES: readonly ApgOperatingMode[] = ['LIVE_REVIEW_REQUIRED'];

export function parseApgMode(value: unknown): ApgOperatingMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase() as ApgOperatingMode;
    if ((APG_MODES as readonly string[]).includes(upper)) return upper;
  }
  // Fail-closed default: SHADOW observes and records evidence, never executes.
  return 'SHADOW';
}

/** A single completed M1 candle as stored in market_data.provider_quote_candles. */
export interface ApgM1Candle {
  bucketTime: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Bid/ask close spread in price units when available (spread_close column). */
  spreadClose?: number | null;
  /** Quote samples in the bucket; 0 means the bar is not live evidence. */
  sampleCount: number;
  positiveQuoteSampleCount?: number;
  lastQuoteSampleAt?: Date | null;
  source: string;
}

/** Verified broker position snapshot at decision time (identity-checked upstream). */
export interface ApgBrokerMark {
  observedAt: Date;
  /** Net unrealised P&L in account currency (ProtoOA netUnrealizedPnL). */
  netPnl: number;
  currentPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  /** Provider mark freshness; stale marks must never authorize execution. */
  markIsStale: boolean;
  markObservedAt: Date | null;
  /** Commission + swap booked so far, account currency. */
  commission: number;
  swap: number;
}

/** Immutable admission-time facts for one position. */
export interface ApgPositionFacts {
  positionId: string;
  tradeId: string;
  userId: string;
  brokerConnectionId: string;
  accountKey: string;
  accountType: 'DEMO' | 'LIVE';
  accountCurrency: string;
  brokerId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: number;
  entryPrice: number;
  originalStopLoss: number;
  originalTakeProfit: number;
  openedAt: Date;
  /** Initial risk in account currency, allocation-authoritative; > 0 or decision degrades. */
  initialRiskPnl: number | null;
  strategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION' | null;
  isM1Strategy: boolean;
  /**
   * Multi-engine runtime (§6.1, additive): durable owning-engine code when
   * the position belongs to a new engine (RAPID_SCALPING / EXTENDED_SCALPING).
   * NULL/absent = standard pipeline position (frozen C15 behaviour).
   * Consumed by resolveApgEnginePolicy for strategy-aware policy selection.
   */
  engineCode?: string | null;
}

/** Persisted path telemetry from the deployed 5s observer (trade row columns). */
export interface ApgPathTelemetry {
  maxFavorablePnl: number;
  maxAdversePnl: number;
  profitGiveback: number;
  observationCount: number;
  peakObservedAt: Date | null;
  lastObservedAt: Date | null;
}

/** Data availability of one decision input; absent ≠ zero. */
export interface ApgInputAvailability {
  m1Candles: boolean;
  m1Fresh: boolean;
  brokerMarkFresh: boolean;
  initialRiskProven: boolean;
  spreadObserved: boolean;
  higherTimeframeComposition: boolean;
}

/** Feature availability is explicit per group; models must respect it. */
export type ApgFeatureAvailability = ApgInputAvailability & {
  momentumWindowComplete: boolean;
  structureWindowComplete: boolean;
  volatilityWindowComplete: boolean;
};

/** The real-time feature vector. v2 (APG-002) adds deceleration, adverse
 * persistence, break-age and higher-TF alignment — the inputs the six-class
 * discriminator needs. All values decision-time causal. */
export interface ApgFeatureVector {
  schemaVersion: 'apg-features-v1' | 'apg-features-v2';
  availability: ApgFeatureAvailability;
  /** Direction-corrected (trade-direction-aligned) quantities. */
  pnlR: number | null;
  peakR: number | null;
  maeR: number | null;
  givebackR: number | null;
  peakAgeMinutes: number | null;
  positionAgeMinutes: number;
  recoveryAttempts: number;
  /** Profit velocity over the recent window, R/minute (direction-corrected). */
  profitVelocityR: number | null;
  /** Profit velocity of the PRIOR 5-minute window, R/minute (v2: deceleration). */
  profitVelocityPrevR: number | null;
  m1: {
    bodyPressure: number | null;
    momentum3: number | null;
    /** momentum3 as of the previous completed bar (v2: momentum deceleration). */
    momentum3Prev: number | null;
    adverseBars: number | null;
    completedBars: number;
    rangeExpansion: number | null;
    closeVsMid: number | null;
    /** Fraction of the last 8 completed bars with adverse pressure (v2). */
    adverseBarFraction8: number | null;
  };
  m5: { emaSlope: number | null; bodyPressure: number | null; completedBars: number };
  m15: { emaSlope: number | null; bodyPressure: number | null; completedBars: number };
  h1: { emaSlope: number | null; completedBars: number };
  h4: { emaSlope: number | null; completedBars: number };
  /** Higher-timeframe trend alignment (v2): +1 aligned with the trade, -1
   *  adverse, 0 mixed/unprovable. Blends M15/H1/H4 slopes. */
  htfAlignment: number | null;
  volatility: {
    /** ATR(14) on M1, in R units (risk-normalized). */
    atrR: number | null;
    /** Realized vol (stddev of 1-min direction-corrected returns) in R units. */
    realizedVolR: number | null;
    /** Current spread vs recent median spread; > 1 = expanded. */
    spreadExpansionRatio: number | null;
  };
  structure: {
    /** True when the latest completed M1/M5 sequence broke the last same-side
     *  higher-high/higher-low (BUY) or lower-low/lower-high (SELL) structure. */
    structureBreak: boolean | null;
    pullbackDepthAtr: number | null;
    consecutiveAdverseM1: number | null;
    /** Completed M5 bars since the structure break (v2); null = no/unknown break. */
    breakAgeBars: number | null;
    /** Adverse move is decelerating (v2): pullback speed shrinking vs prior window. */
    retraceDecelerating: boolean | null;
  };
  session: {
    /** Asia / London / London-NY overlap / NY / off-hours. */
    phase: string;
    utcHour: number;
  };
}

/** Situation taxonomy. Legacy APG-001 values retained for evidence-row
 * compatibility; APG-002 refines the adverse-excursion family into the six
 * discrimination classes required by IREX-APG-002 §1. */
export type ApgSituationClass =
  // ── APG-002 six-class discrimination (adverse excursion family) ──────────
  /** Noise-band fluctuation around the peak; no directional significance. */
  | 'NORMAL_VOLATILITY'
  /** Shallow ATR-normalized retrace with momentum intact — hold family. */
  | 'HEALTHY_PULLBACK'
  /** Deep in R/ATR terms but structure intact, higher-TF aligned or adverse
   *  move decelerating — hold family, never a close trigger by itself. */
  | 'DEEP_RECOVERABLE_RETRACE'
  /** Confirmed structural break with retest failure — EVIDENCE grade:
   *  feeds the EV evaluation, cannot force an exit on its own. */
  | 'ADVERSE_STRUCTURAL_CHANGE'
  /** Structural break + adverse persistence + multi-TF agreement — EVIDENCE
   *  grade (strongest). Still EV-arbitrated, never a heuristic force-close. */
  | 'PERSISTENT_REVERSAL'
  // ── APG-001 legacy values (kept: evidence rows, backward compat) ─────────
  | 'RECOVERABLE_PULLBACK'
  | 'MOMENTUM_EXHAUSTION'
  | 'GENUINE_REVERSAL'
  | 'THESIS_INVALIDATED'
  | 'CONTINUATION_LIKELY'
  | 'OPPORTUNITY_DETERIORATED'
  | 'INDETERMINATE';

/** How a situation class may influence the exit decision (APG-002 §2):
 *  only MANDATORY-grade verdicts may bypass expected-value arbitration. */
export type ApgEvidenceGrade = 'NOISE' | 'HOLD_FAMILY' | 'EVIDENCE' | 'MANDATORY';

export interface ApgDetectorVerdict {
  situationClass: ApgSituationClass;
  /** 0..1 evidence strength from rule/model agreement. */
  confidence: number;
  reasonCodes: string[];
  /** APG-002: evidence grade — governs arbitration authority. */
  grade?: ApgEvidenceGrade;
  /** APG-002: 0..1 classification uncertainty; high uncertainty defers to
   *  EV/hold and raises the action margin threshold. */
  uncertainty?: number;
}

export type ApgRecoveryHorizonMinutes = 1 | 3 | 5 | 10 | 15 | 30 | 60 | 120;
export const APG_RECOVERY_HORIZONS: readonly ApgRecoveryHorizonMinutes[] = [
  1, 3, 5, 10, 15, 30, 60, 120,
];

export type ApgRecoveryTarget = 'PEAK' | 'BREAKEVEN' | 'TP' | 'STOP';

export interface ApgRecoveryProbabilities {
  target: ApgRecoveryTarget;
  /** P(price returns to target level within horizon), keyed by horizon minutes.
   *  STOP = adverse continuation: P(the original stop level is reached). */
  byHorizon: Record<number, number>;
  method: 'PARAMETRIC_BASELINE' | 'MODEL_OVERRIDE';
  modelVersion: string | null;
  /** APG-002: per-horizon uncertainty (0..1) of the probability estimate —
   *  drives the EV action-margin inflation. Absent on legacy rows. */
  uncertainty?: Record<number, number> | null;
}

export type ApgExitAction = 'HOLD' | 'TIGHTEN_STOP' | 'CLOSE_HALF' | 'CLOSE_FULL';

export interface ApgActionEvaluation {
  action: ApgExitAction;
  /** Net expected value in R units (after costs), decision-time estimate. */
  expectedValueR: number | null;
  feasible: boolean;
  infeasibleReason: string | null;
}

export interface ApgExpectedExitValue {
  evaluations: ApgActionEvaluation[];
  bestAction: ApgExitAction;
  /** EV margin of the best action over HOLD; null when any input is unprovable. */
  marginOverHoldR: number | null;
  costModel: { estimatedCloseCostR: number; source: string };
  /** APG-002 §2: estimated standard error of the margin (R) from probability
   *  uncertainty; null when unprovable. Inflates the action threshold. */
  marginUncertaintyR?: number | null;
  /** APG-002 §2: minimum EV margin required before any optional exit acts
   *  (base margin + uncertainty inflation). */
  requiredMarginR?: number | null;
  /** APG-002 §2: opportunity cost of premature closure — the continuation
   *  value forfeited by closing now: max(0, EV_hold − net close value). */
  opportunityCostOfCloseR?: number | null;
  /** APG-002 §2: current executable net profit if closed now (R, after costs). */
  executableNetProfitR?: number | null;
  /** APG-002 §2: P(adverse continuation to the stop within 30 min). */
  adverseContinuationProbability?: number | null;
  /** APG-002 §2: P(return to peak within 15 min). */
  peakRecoveryProbability?: number | null;
}

export interface ApgDecision {
  decisionId: string;
  positionId: string;
  tradeId: string;
  tickObservedAt: string;
  featureSchemaVersion: string;
  mode: ApgOperatingMode;
  /**
   * Multi-engine runtime (§6.1, P0-6): the strategy-aware profile this
   * decision was resolved under, and whether that profile is qualified
   * for the guardian's current operating mode (MICRO/EXTENDED are
   * SHADOW-only until separately qualified — frozen C15 STANDARD behavior
   * is unchanged for standard positions).
   */
  enginePolicy?: {
    profile: 'STANDARD' | 'MICRO' | 'EXTENDED';
    featureSource: 'FINALIZED_CANDLES' | 'TICK_WINDOW' | 'FINALIZED_CANDLES_PLUS_TICKS';
    resolvedFrom: { engineCode: string | null; strategyRoute: ApgPositionFacts['strategyRoute'] };
    executionAllowed: boolean;
  };
  situationClass: ApgSituationClass;
  detectorConfidence: number;
  /** APG-002: evidence grade + uncertainty of the situation classification. */
  evidenceGrade?: ApgEvidenceGrade;
  classificationUncertainty?: number | null;
  recoveryProbabilities: ApgRecoveryProbabilities[];
  expectedExitValue: ApgExpectedExitValue | null;
  givebackFloorR: number | null;
  selectedAction: ApgExitAction;
  reasonCodes: string[];
  executionStatus:
    | 'NOT_DISPATCHED_SHADOW'
    | 'DISPATCHED'
    | 'CONFIRMED'
    | 'REFUSED_SAFETY'
    | 'REFUSED_AUTHORITY'
    | 'DEFERRED_RECONCILIATION';
  hysteresisState: {
    consecutiveSignalTicks: number;
    requiredSignalTicks: number;
    /** APG-002 bugfix: the CANDIDATE action this hysteresis run accumulated
     *  (may differ from selectedAction when vetoed). Comparing against this —
     *  not the vetoed selectedAction — is what lets a persisted candidate
     *  finally dispatch. Absent on APG-001 rows (legacy fallback). */
    candidateAction?: ApgExitAction;
  };
}

/** Reason codes are stable machine strings (never free text in evidence rows). */
export const APG_REASON_CODES = [
  'OK_HOLD_CONTINUATION',
  'OK_HOLD_RECOVERY_PROBABLE',
  'OK_HOLD_DEEP_RETRACE',
  'OK_HOLD_NOISE',
  'OK_TIGHTEN_FLOOR_ROSE',
  'ACTION_CLOSE_MOMENTUM_EXHAUSTION',
  'ACTION_CLOSE_GENUINE_REVERSAL',
  'ACTION_CLOSE_THESIS_INVALIDATED',
  'ACTION_CLOSE_EV_NEGATIVE',
  'ACTION_CLOSE_OPPORTUNITY_DETERIORATED',
  'ACTION_CLOSE_EMERGENCY_REVERSAL',
  'ACTION_CLOSE_EV_QUALIFIED',
  'ACTION_TIGHTEN_EXHAUSTION',
  'ACTION_PARTIAL_HIGH_PEAK_GIVEBACK',
  'VETO_HYSTERESIS_NOT_MET',
  'VETO_DATA_UNAVAILABLE',
  'VETO_RISK_UNPROVEN',
  'VETO_MARK_STALE',
  'VETO_MODE_SHADOW',
  'VETO_MODE_DISABLED',
  'VETO_SAFETY_MIN_LOT',
  'VETO_SAFETY_STOP_WOULD_WIDEN',
  'VETO_RECOVERY_PROBABLE',
  'VETO_EV_MARGIN_BELOW_UNCERTAINTY',
  'VETO_CLASSIFICATION_UNCERTAIN',
  'EXEC_IDEMPOTENT_DUPLICATE',
  'EXEC_LOCK_CONTENTION',
  'EXEC_BROKER_UNCONFIRMED',
] as const;
export type ApgReasonCode = (typeof APG_REASON_CODES)[number];
