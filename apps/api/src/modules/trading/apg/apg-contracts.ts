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

/** The real-time feature vector (Phase 6). All values decision-time causal. */
export interface ApgFeatureVector {
  schemaVersion: 'apg-features-v1';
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
  m1: {
    bodyPressure: number | null;
    momentum3: number | null;
    adverseBars: number | null;
    completedBars: number;
    rangeExpansion: number | null;
    closeVsMid: number | null;
  };
  m5: { emaSlope: number | null; bodyPressure: number | null; completedBars: number };
  m15: { emaSlope: number | null; bodyPressure: number | null; completedBars: number };
  h1: { emaSlope: number | null; completedBars: number };
  h4: { emaSlope: number | null; completedBars: number };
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
  };
  session: {
    /** Asia / London / London-NY overlap / NY / off-hours. */
    phase: string;
    utcHour: number;
  };
}

/** Situation taxonomy — the six cases the guardian distinguishes. */
export type ApgSituationClass =
  | 'RECOVERABLE_PULLBACK'
  | 'MOMENTUM_EXHAUSTION'
  | 'GENUINE_REVERSAL'
  | 'THESIS_INVALIDATED'
  | 'CONTINUATION_LIKELY'
  | 'OPPORTUNITY_DETERIORATED'
  | 'INDETERMINATE';

export interface ApgDetectorVerdict {
  situationClass: ApgSituationClass;
  /** 0..1 deterministic confidence from rule agreement. */
  confidence: number;
  reasonCodes: string[];
}

export type ApgRecoveryHorizonMinutes = 1 | 3 | 5 | 10 | 15 | 30 | 60 | 120;
export const APG_RECOVERY_HORIZONS: readonly ApgRecoveryHorizonMinutes[] = [
  1, 3, 5, 10, 15, 30, 60, 120,
];

export type ApgRecoveryTarget = 'PEAK' | 'BREAKEVEN' | 'TP';

export interface ApgRecoveryProbabilities {
  target: ApgRecoveryTarget;
  /** P(price returns to target level within horizon), keyed by horizon minutes. */
  byHorizon: Record<number, number>;
  method: 'PARAMETRIC_BASELINE' | 'MODEL_OVERRIDE';
  modelVersion: string | null;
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
}

export interface ApgDecision {
  decisionId: string;
  positionId: string;
  tradeId: string;
  tickObservedAt: string;
  featureSchemaVersion: string;
  mode: ApgOperatingMode;
  situationClass: ApgSituationClass;
  detectorConfidence: number;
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
  };
}

/** Reason codes are stable machine strings (never free text in evidence rows). */
export const APG_REASON_CODES = [
  'OK_HOLD_CONTINUATION',
  'OK_HOLD_RECOVERY_PROBABLE',
  'OK_TIGHTEN_FLOOR_ROSE',
  'ACTION_CLOSE_MOMENTUM_EXHAUSTION',
  'ACTION_CLOSE_GENUINE_REVERSAL',
  'ACTION_CLOSE_THESIS_INVALIDATED',
  'ACTION_CLOSE_EV_NEGATIVE',
  'ACTION_CLOSE_OPPORTUNITY_DETERIORATED',
  'ACTION_CLOSE_EMERGENCY_REVERSAL',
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
  'EXEC_IDEMPOTENT_DUPLICATE',
  'EXEC_LOCK_CONTENTION',
  'EXEC_BROKER_UNCONFIRMED',
] as const;
export type ApgReasonCode = (typeof APG_REASON_CODES)[number];
