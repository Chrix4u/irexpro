/**
 * IREX-ATI-001 (APG-005) — Adaptive Trading Intelligence shared contracts.
 *
 * ATI-001 turns the APG exit-protection research lineage into a multi-horizon
 * predictive trading layer: a shared Multi-Horizon Prediction Engine (MHPE),
 * three complementary strategy families (MPH / ATH / PST), an Intelligent
 * Strategy Selector (ISS), an Intelligent Counter-Position Engine (ICPE) and
 * a unified 15-state trading decision lifecycle.
 *
 * Design invariants (inherited from the APG lineage — docs/research/apg/02):
 *  - SHADOW-first, fail-closed everything: unknown inputs ⇒ conservative
 *    action + machine reason code; nothing executes by default.
 *  - DEMO and LIVE settings are INDEPENDENT axes; LIVE execution is
 *    structurally unreachable from this subsystem (no executing LIVE mode
 *    value exists; activation requires the owner-reviewed release process).
 *  - DECISION-TIME DATA ONLY: every decision input is derived from closed M1
 *    buckets (bucket_time + 60s <= observedAt); the replay harness imports
 *    these exact modules (zero drift discipline, APG-004 §"455/455 exact").
 *  - Pure modules: everything in this directory except the *.service.ts /
 *    *.controller.ts wiring is dependency-free TypeScript importable by the
 *    replay harness and the unit suite.
 *  - Entries are NOT produced here: Plan B / M1 tactical entry pipelines are
 *    unchanged. ATI manages open positions and evaluates counter-entries as
 *    SIGNAL CANDIDATES that must still travel the mandatory
 *    Strategy Orchestrator → Risk Engine → Execution pipeline (Rule 1/2).
 */
import { ApgBrokerMark, ApgM1Candle, ApgPositionFacts } from '../apg/apg-contracts';

// ─── §4 Multi-Horizon Prediction Engine ─────────────────────────────────────

export const ATI_HORIZONS = [1, 2, 3, 5, 10, 15, 20, 30, 60, 120] as const;
export type AtiHorizonMinutes = (typeof ATI_HORIZONS)[number];

export const ATI_MHPE_FEATURE_SCHEMA_VERSION = 'ati-mhpe-features-v1';

/** The shared market-feature snapshot: ONE computation per (instrument,
 * minute) reused by every horizon head, every strategy family and the
 * counter engine — never one pipeline per position (§11 engineering). */
export interface AtiMarketFeatureSnapshot {
  instrument: string;
  /** ISO time of the decision minute t (only buckets with bucket+60s <= t). */
  observedAtISO: string;
  schemaVersion: string;
  /** Flat canonical feature row (names shared 1:1 with the Python trainer). */
  features: Record<string, number>;
  /** ATR(15) in price units at decision time (C15-parity reference). */
  atr15: number;
  /** Current mid/close used for move normalization. */
  price: number;
  /** Session bucket (UTC): ASIA | LONDON | LONDON_NY_OVERLAP | PACIFIC. */
  session: AtiSession;
}

export type AtiSession = 'ASIA' | 'LONDON' | 'LONDON_NY_OVERLAP' | 'PACIFIC';

/** One horizon's forecast — §4 required fields. */
export interface AtiHorizonForecast {
  horizonMinutes: AtiHorizonMinutes;
  /** Calibrated P(net-positive move beyond the neutral band). */
  bullishProbability: number;
  bearishProbability: number;
  neutralProbability: number;
  /** Expected signed move over the horizon. */
  expectedMovePips: number;
  /** Expected move normalized by current ATR15 (instrument-comparable). */
  expectedMoveAtr: number;
  /** Expected NET return in R for the reference stop distance 1.5×ATR15
   *  after full round-trip research costs (spread/2 + slip + commission). */
  expectedNetReturnR: number;
  /** Forecast uncertainty: sigma of the horizon move (pips). */
  moveSigmaPips: number;
  /** P(adverse excursion >= 1×ATR15 within the horizon | now). */
  reversalProbability: number;
  /** P(favourable excursion >= 1×ATR15 within the horizon | now). */
  continuationProbability: number;
  /** Expected favourable / adverse excursion within the horizon (ATR units). */
  expectedMfeAtr: number;
  expectedMaeAtr: number;
  /** Which model produced this horizon (mandatory simple benchmark or GBT). */
  source: 'BASELINE' | 'GBT' | 'ENSEMBLE';
  modelVersion: string;
}

export interface AtiMultiHorizonForecast {
  instrument: string;
  observedAtISO: string;
  atr15: number;
  /** Reference stop distance in price units (1.5×ATR15) used for R fields. */
  referenceStopDistance: number;
  horizons: Record<AtiHorizonMinutes, AtiHorizonForecast>;
  /** Dominant direction across the decision-relevant horizons (5..30 min). */
  dominantDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  dominantConfidence: number;
  engineVersion: string;
  /** Wall-clock inference budget marker (ms) — filled by the engine. */
  computedInMs?: number;
}

// ─── §3 Strategy families ───────────────────────────────────────────────────

export type AtiStrategyFamily = 'MPH' | 'ATH' | 'PST';

/** User-facing strategy options (§9) — mapped onto families by the ISS. */
export type AtiUserStrategyMode =
  | 'INTELLIGENT_AUTOMATIC'
  | 'QUICK_PROFIT'
  | 'TREND_TRADING'
  | 'EXTENDED_TRADING';

/** Micro-Profit Harvesting (1–5 min targets; §3A). All ranges are
 *  pre-qualified clamps — runtime/user values outside them fail closed to
 *  the defaults below. */
export interface AtiMphConfig {
  /** Minimum NET profit (R) that makes an immediate harvest rational. */
  minNetHarvestR: number;        // default 0.05, clamp [0.02, 0.30]
  /** Volatility-scaled target multiplier on round-trip cost. */
  targetCostMultiple: number;    // default 1.6, clamp [1.0, 4.0]
  /** Cap on the dynamic target (R). */
  maxTargetR: number;            // default 0.35, clamp [0.10, 1.00]
  /** Early unsuccessful-entry cut: adverse R within `earlyWindowMin`. */
  earlyCutAdverseR: number;      // default 0.55, clamp [0.25, 1.00]
  earlyWindowMin: number;        // default 5, clamp [2, 15]
  /** Small-profit trailing once netR >= trailActivationR (×ATR15 fraction). */
  trailActivationR: number;      // default 0.08, clamp [0.02, 0.50]
  trailAtrFraction: number;      // default 0.9, clamp [0.3, 2.0]
}

/** Adaptive Trend Harvesting (5–30 min; §3B). C15 is the base; F6B the
 *  pre-registered APG-005 challenger (3-bar confirmation). */
export interface AtiAthConfig {
  /** Base ATR trailing multiple (C15-qualified 1.5). */
  baseTrailK: number;            // default 1.5, clamp [0.5, 3.0]
  /** Bars of confirmation before a trail exit fires (F6B: 3; C15: 1). */
  confirmationBars: number;      // default 3, clamp [1, 5]
  /** Momentum continuation widens the trail up to momentumTrailK. */
  momentumTrailK: number;        // default 2.5, clamp [1.5, 4.0]
  /** Continuation probability above which the wider trail applies. */
  continuationWidenThreshold: number; // default 0.55, clamp [0.35, 0.90]
  /** Pullback shallower than this ATR fraction counts as NORMAL_PULLBACK. */
  pullbackAtrFraction: number;   // default 1.0, clamp [0.3, 2.5]
  /** Peak-retention floor fraction once netR >= 1R (APG F3 semantics). */
  peakRetentionFloor: number;    // default 0.60, clamp [0.30, 0.95]
  /** Partial harvest fraction when reversal risk rises with peak >= 1R. */
  partialHarvestFraction: number; // default 0.5, clamp [0.25, 0.75]
  /** Reversal probability above which partial harvest is considered. */
  partialHarvestReversalThreshold: number; // default 0.45, clamp [0.25, 0.90]
}

/** Predictive Swing Trading (30–120+ min; §3C). */
export interface AtiPstConfig {
  /** Higher-timeframe trend alignment window (M15 bars, composed from M1). */
  htfWindowBars: number;         // default 8 (=2h of M15), clamp [4, 16]
  /** HTF trend strength (ATR-normalized net move) for full alignment. */
  htfTrendThreshold: number;     // default 0.5, clamp [0.1, 3.0]
  /** Reversal probability (60/120min) above which a swing exit is proposed. */
  reversalExitThreshold: number; // default 0.60, clamp [0.30, 0.95]
  /** Minimum peak netR before predictive exits may fire (protects early). */
  protectionActivationR: number; // default 0.30, clamp [0.05, 2.00]
  /** Trail multiple while HTF-aligned (wide — trend following). */
  alignedTrailK: number;         // default 3.0, clamp [1.5, 5.0]
}

export interface AtiFamilyConfigs {
  mph: AtiMphConfig;
  ath: AtiAthConfig;
  pst: AtiPstConfig;
}

/** A management action proposed by a family policy for one open position. */
export type AtiManagementActionKind =
  | 'HOLD'
  | 'TIGHTEN_STOP'
  | 'HARVEST_HALF'
  | 'HARVEST_FULL'
  | 'CLOSE_FULL'
  | 'EVALUATE_COUNTER';

export interface AtiManagementAction {
  kind: AtiManagementActionKind;
  /** Proposed absolute protective stop (TIGHTEN_STOP only; never-widen is
   *  enforced by the caller against the broker stop authority). */
  proposedStopPrice?: number;
  /** Machine-stable reason code (evidence ledger). */
  reason: string;
  /** Human-readable decision explanation (§9 dashboard requirement). */
  explanation: string;
}

/** Everything a family policy sees. Decision-time data ONLY. */
export interface AtiManagementInput {
  facts: ApgPositionFacts;
  /** Closed post-entry M1 buckets (bucket+60s <= observedAt). */
  candles: ApgM1Candle[];
  mark: ApgBrokerMark;
  /** The MHPE forecast grid computed from the SAME candle view. */
  forecast: AtiMultiHorizonForecast | null;
  config: AtiFamilyConfigs;
  /** Current net position in R (close-based, engine convention). */
  currentR: number;
  /** Post-entry peak net R (intrabar, engine path convention). */
  peakR: number;
  /** Round-trip exit-leg cost in R (engine cost model). */
  exitCostR: number;
  /** Reference stop distance |entry − original SL| in price units. */
  stopDistance: number;
}

// ─── §5 Intelligent Strategy Selector ───────────────────────────────────────

export interface AtiStrategySelectionInput {
  facts: ApgPositionFacts;
  forecast: AtiMultiHorizonForecast | null;
  regime: 'STRESSED' | 'TRENDING' | 'RANGE' | 'INCOMPLETE';
  /** Round-trip cost in R for this instrument's typical stop distance. */
  exitCostR: number;
  /** Expected slippage multiplier (1 = research default 0.2 pips). */
  slippageMultiplier: number;
  /** Rolling family performance (mean R per trade, shrunk; may be null). */
  familyPerformance: Partial<Record<AtiStrategyFamily, { meanR: number; n: number }>>;
  /** Owner-imposed guardrails (risk plane owns these; ATI only consults). */
  availableMarginUsable: boolean;
  currentExposureWithinLimits: boolean;
  /** User-facing strategy preference for this account type. */
  userStrategyMode: AtiUserStrategyMode;
}

export interface AtiStrategySelection {
  family: AtiStrategyFamily;
  /** Indicative expected holding horizon (minutes) — never a forced exit. */
  expectedHorizonMinutes: number;
  /** Entry direction vs MHPE dominant direction agreement (§5: no
   *  unnecessary disagreements — disagreements are surfaced, not acted on). */
  directionAgreement: 'ALIGNED' | 'AGAINST' | 'NEUTRAL';
  /** True only when the selection is a TRANSITION from another family. */
  isTransition: boolean;
  transitionFrom?: AtiStrategyFamily;
  reasons: string[];
  explanation: string;
}

// ─── §6 Intelligent Counter-Position Engine ────────────────────────────────

export type AtiCounterDecisionKind =
  | 'EXIT_ONLY'
  | 'CONFIRMED_REVERSAL'
  | 'TEMPORARY_PULLBACK'
  | 'SAME_DIRECTION_REENTRY'
  | 'NEUTRAL';

export interface AtiCounterGuards {
  /** Minimum minutes between opposite-direction entries per instrument. */
  reversalCooldownMin: number;   // default 20, clamp [5, 120]
  /** Max opposite-direction sequences per instrument per UTC day. */
  maxReversalsPerDay: number;    // default 4, clamp [1, 12]
  /** Max same-direction re-entries per position per UTC day. */
  maxReentriesPerDay: number;    // default 3, clamp [1, 8]
  /** Minimum sequence EV (R, after BOTH cost sets) to qualify a reversal. */
  minSequenceEvR: number;        // default 0.05, clamp [0.0, 0.50]
  /** Minimum |expectedMove| of the counter (ATR) — guards sideways churn. */
  minCounterEdgeAtr: number;    // default 0.25, clamp [0.05, 1.00]
}

export interface AtiCounterEvaluationInput {
  facts: ApgPositionFacts;
  forecast: AtiMultiHorizonForecast | null;
  /** Realized net R of the primary position at its close (for sequence EV). */
  primaryRealizedNetR: number;
  guards: AtiCounterGuards;
  exitCostR: number;
  /** Churn state: last reversal minute + counts (owned by the lifecycle). */
  lastReversalMinuteAgo: number | null;
  reversalsToday: number;
  reentriesToday: number;
  /** Consecutive direction flips observed on this instrument (churn guard). */
  consecutiveFlips: number;
}

export interface AtiCounterEvaluation {
  kind: AtiCounterDecisionKind;
  /** Independently qualified (must still pass the mandatory entry pipeline). */
  counterQualified: boolean;
  counterDirection: 'BUY' | 'SELL' | null;
  /** EV of the full close+reverse sequence after BOTH cost sets (R). */
  sequenceEvR: number | null;
  reasons: string[];
  explanation: string;
}

// ─── §8 Unified trading decision lifecycle (15 states) ─────────────────────

export const ATI_LIFECYCLE_STATES = [
  'OPPORTUNITY_DETECTED',
  'STRATEGY_SELECTED',
  'POSITION_OPEN',
  'PROFIT_ACCUMULATING',
  'TREND_CONTINUATION',
  'NORMAL_PULLBACK',
  'MOMENTUM_WEAKENING',
  'PROFIT_HARVEST_RECOMMENDED',
  'REVERSAL_RISK',
  'CLOSE_RECOMMENDED',
  'CLOSE_EXECUTING',
  'POSITION_RECONCILED',
  'COUNTER_ENTRY_EVALUATION',
  'REENTRY_EVALUATION',
  'POSITION_CLOSED',
] as const;

export type AtiLifecycleState = (typeof ATI_LIFECYCLE_STATES)[number];

export interface AtiLifecycleTransition {
  from: AtiLifecycleState;
  to: AtiLifecycleState;
  atISO: string;
  reason: string;
  /** Idempotency key of the tick that produced the transition. */
  stateId: string;
}

export interface AtiLifecycleSnapshot {
  positionId: string;
  state: AtiLifecycleState;
  enteredAtISO: string;
  /** Deterministic idempotency key per (position, decision minute). */
  stateId: string;
  transitions: AtiLifecycleTransition[];
  /** Family currently managing the position (set at STRATEGY_SELECTED). */
  activeFamily: AtiStrategyFamily | null;
  /** Restart-recovery seed: everything rebuildable from broker + candles. */
  restartRecoverable: boolean;
}

// ─── Settings (DEMO / LIVE independent; fail-closed) ───────────────────────

export type AtiOperatingMode = 'DISABLED' | 'SHADOW' | 'DEMO_ACTIVE';
/** LIVE has NO executing value — structurally, like the APG trail. */
export type AtiLiveOperatingMode = 'DISABLED' | 'SHADOW';

export interface AtiComponentModes {
  orchestrator: AtiOperatingMode;      // DEMO default SHADOW
  orchestratorLive: AtiLiveOperatingMode; // LIVE default DISABLED
  mhpe: AtiOperatingMode;              // forecast engine; SHADOW = compute + evidence only
  counterEngine: AtiOperatingMode;     // ICPE; even DEMO_ACTIVE only emits
                                       // signal CANDIDATES into the standard
                                       // entry pipeline (never direct orders)
  counterEngineLive: AtiLiveOperatingMode;
}

export interface AtiRuntimeSettings extends AtiComponentModes {
  families: AtiFamilyConfigs;
  counterGuards: AtiCounterGuards;
  /** MHPE artifact directory (absolute) — absent ⇒ BASELINE-only engine. */
  mhpeArtifactDir: string | null;
}

// ─── Runtime decision record (what the orchestrator emits per tick) ─────────

export interface AtiDecisionRecord {
  positionId: string;
  decisionId: string;
  observedAtISO: string;
  accountType: 'DEMO' | 'LIVE';
  family: AtiStrategyFamily | null;
  lifecycleBefore: AtiLifecycleState;
  lifecycleAfter: AtiLifecycleState;
  action: AtiManagementAction;
  selection?: AtiStrategySelection | null;
  counter?: AtiCounterEvaluation | null;
  forecastSummary?: {
    dominantDirection: string;
    dominantConfidence: number;
    h5NetR: number | null;
    h15NetR: number | null;
    h30NetR: number | null;
    reversal30: number | null;
    continuation30: number | null;
  } | null;
  mode: AtiOperatingMode | AtiLiveOperatingMode;
  executed: boolean;
  executionRefusalReason?: string;
}

export const ATI_REASON_CODES = {
  // Family/management reasons
  MPH_TARGET_REACHED: 'MPH_TARGET_REACHED',
  MPH_EARLY_CUT: 'MPH_EARLY_CUT',
  MPH_TRAIL: 'MPH_TRAIL',
  ATH_TRAIL_C15: 'ATH_TRAIL_C15',
  ATH_TRAIL_CONFIRMED: 'ATH_TRAIL_CONFIRMED',
  ATH_MOMENTUM_WIDENED: 'ATH_MOMENTUM_WIDENED',
  ATH_PEAK_RETENTION: 'ATH_PEAK_RETENTION',
  ATH_PARTIAL_HARVEST: 'ATH_PARTIAL_HARVEST',
  ATH_PULLBACK_HOLD: 'ATH_PULLBACK_HOLD',
  PST_HTF_ALIGNED_HOLD: 'PST_HTF_ALIGNED_HOLD',
  PST_REVERSAL_EXIT: 'PST_REVERSAL_EXIT',
  PST_STRUCTURE_BREAK: 'PST_STRUCTURE_BREAK',
  HOLD_NO_ACTION: 'HOLD_NO_ACTION',
  // Selector reasons
  ISS_FORECAST_HORIZON: 'ISS_FORECAST_HORIZON',
  ISS_USER_MODE: 'ISS_USER_MODE',
  ISS_REGIME: 'ISS_REGIME',
  ISS_COST_GATE: 'ISS_COST_GATE',
  ISS_PERFORMANCE: 'ISS_PERFORMANCE',
  ISS_TRANSITION_CONTINUATION: 'ISS_TRANSITION_CONTINUATION',
  ISS_TRANSITION_HARVEST: 'ISS_TRANSITION_HARVEST',
  // Counter reasons
  ICPE_REVERSAL_QUALIFIED: 'ICPE_REVERSAL_QUALIFIED',
  ICPE_CHURN_COOLDOWN: 'ICPE_CHURN_COOLDOWN',
  ICPE_DAILY_CAP: 'ICPE_DAILY_CAP',
  ICPE_NO_EDGE: 'ICPE_NO_EDGE',
  ICPE_SEQUENCE_EV_NEGATIVE: 'ICPE_SEQUENCE_EV_NEGATIVE',
  ICPE_EXIT_ONLY: 'ICPE_EXIT_ONLY',
  ICPE_NEUTRAL: 'ICPE_NEUTRAL',
  ICPE_TEMPORARY_PULLBACK: 'ICPE_TEMPORARY_PULLBACK',
  ICPE_REENTRY_QUALIFIED: 'ICPE_REENTRY_QUALIFIED',
  // Safety/containment reasons
  MODE_DISABLED: 'MODE_DISABLED',
  MODE_SHADOW_EVIDENCE_ONLY: 'MODE_SHADOW_EVIDENCE_ONLY',
  LIVE_STRUCTURAL_REFUSAL: 'LIVE_STRUCTURAL_REFUSAL',
  INSUFFICIENT_CANDLES: 'INSUFFICIENT_CANDLES',
  NO_FORECAST_FALLBACK: 'NO_FORECAST_FALLBACK',
  NEVER_WIDEN_HELD: 'NEVER_WIDEN_HELD',
} as const;

export type AtiReasonCode = keyof typeof ATI_REASON_CODES;
