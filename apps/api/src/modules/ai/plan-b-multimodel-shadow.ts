import { scorePlanBShadowMeta, V8ShadowMetaInput } from './v8-shadow-meta-scorer';

export const PLAN_B_ENSEMBLE_ARTIFACT = 'plan-b-multimodel-shadow-v4';
export const PLAN_B_PRE_THROUGHPUT_SHADOW_POLICY_VERSION = `${PLAN_B_ENSEMBLE_ARTIFACT}-bidirectional-v2-early-transition-v2-neutral-meta-v2-hard-portfolio-v3-directional-momentum-wiring-v1`;
export const PLAN_B_PRE_ROUTE_RELIABILITY_POLICY_VERSION = `${PLAN_B_PRE_THROUGHPUT_SHADOW_POLICY_VERSION}-throughput-shadow-only-v1`;
export const PLAN_B_PRE_PAIR_SIDE_RELIABILITY_POLICY_VERSION = `${PLAN_B_PRE_ROUTE_RELIABILITY_POLICY_VERSION}-trend-route-reliability-v1`;
export const PLAN_B_PRE_COMPACT_POLICY_VERSION = `${PLAN_B_PRE_PAIR_SIDE_RELIABILITY_POLICY_VERSION}-pair-side-route-reliability-v1`;
// Persisted decision-policy keys are bounded by trading.ensemble_shadow_decisions.model_version
// (varchar(160)). Keep the full verbose lineage above for provenance/evidence queries,
// while using a compact active identifier for durable persistence and cohort isolation.
export const PLAN_B_PRE_RAW_MOMENTUM_POLICY_VERSION =
  'planb-v4-bi2-et2-nm2-hp3-dmw1-ts1-trr1-psrr1';
export const PLAN_B_PRE_CALIBRATION_POLICY_VERSION = 'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1';
export const PLAN_B_PRE_M5_TIMING_POLICY_VERSION =
  'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal1';
export const PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION =
  'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1';
export const PLAN_B_ACTIVE_MODEL_POLICY_VERSION =
  'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1-etx1';
// Separately versioned admission policy for the structure-aware extended-trend
// classification (docs/proposals/20261216-planb-extended-trend-admission-policy.md).
// Persisted alongside every ensemble score so the (1.15, 1.4] continuation sleeve
// keeps an isolated, independently auditable cohort identity.
export const PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION =
  'planb-extended-trend-structure-aware-v1';
// Entry authority changed materially when completed-M5 reversal confirmation and
// fresh/exhausted continuation timing became authoritative, and again when the
// structure-aware extended-trend admission opened the paper-only (1.15, 1.4]
// continuation sleeve. Prediction calibration must therefore learn prospectively
// from this epoch instead of vetoing it with outcomes generated under earlier
// execution semantics.
export const PLAN_B_PREDICTION_CALIBRATION_EVIDENCE_POLICY_VERSIONS = Object.freeze([
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
]);
// Research-route payoff reliability remains deliberately conservative across the
// timing-policy bump and the extended-trend admission bump. This lineage is
// separate from prediction calibration so resetting stale probability authority
// does not erase realised loss brakes.
export const PLAN_B_RESEARCH_RELIABILITY_EVIDENCE_POLICY_VERSIONS = Object.freeze([
  PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
  PLAN_B_PRE_M5_TIMING_POLICY_VERSION,
  PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
]);
// Reversal and early-transition admission outcomes are unchanged by the
// structure-aware extended-trend policy (their own extension caps still bind),
// so their realised reliability evidence carries across the version bump.
export const PLAN_B_REVERSAL_RELIABILITY_EVIDENCE_POLICY_VERSIONS = Object.freeze([
  PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
  PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
]);
export const PLAN_B_ROUTE_RELIABILITY_EVIDENCE_POLICY_VERSIONS = Object.freeze([
  PLAN_B_PRE_THROUGHPUT_SHADOW_POLICY_VERSION,
  PLAN_B_PRE_ROUTE_RELIABILITY_POLICY_VERSION,
  PLAN_B_PRE_PAIR_SIDE_RELIABILITY_POLICY_VERSION,
  PLAN_B_PRE_COMPACT_POLICY_VERSION,
  // Reliability queries restrict this lineage to TREND_CONTINUATION, whose
  // scoring is unchanged by the raw reversal/transition momentum correction.
  PLAN_B_PRE_RAW_MOMENTUM_POLICY_VERSION,
  PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
  PLAN_B_PRE_M5_TIMING_POLICY_VERSION,
  PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
]);
export const PLAN_B_ENSEMBLE_MODE = 'PROSPECTIVE_SHADOW_ONLY';
export const PLAN_B_CANDIDATE_CONFIDENCE_FLOOR = 0.64;
export const PLAN_B_GROSS_EXPECTED_R_FLOOR = 0.08;
export const PLAN_B_REVERSAL_GROSS_EXPECTED_R_FLOOR = 0.18;
export const PLAN_B_REVERSAL_MIN_MOMENTUM_ATR = 0.5;
export const PLAN_B_REVERSAL_MAX_MOMENTUM_ATR = 1.5;
export const PLAN_B_EARLY_TRANSITION_GROSS_EXPECTED_R_FLOOR = 0.3;
export const PLAN_B_EARLY_TRANSITION_MAX_EXTENSION_ATR = 0.9;
export const PLAN_B_EARLY_TRANSITION_MIN_EMA_SEPARATION = 0.12;
export const PLAN_B_EARLY_TRANSITION_MAX_MTF_STRENGTH = 0.12;
export const PLAN_B_EARLY_TRANSITION_MIN_MOMENTUM_ATR = -0.5;
export const PLAN_B_EARLY_TRANSITION_MAX_MOMENTUM_ATR = 1.5;
export const PLAN_B_PORTFOLIO_QUALITY_FLOOR = 0.35;
// ---------------------------------------------------------------------------
// Structure-aware extended-trend admission policy (separately versioned above).
//
// Extension <= 1.15 ATR keeps the historical classification and admission
// behaviour exactly. Extension beyond 1.15 ATR is no longer a blanket
// continuation block: the (1.15, 1.4] research band is admitted as a PAPER-only
// continuation sleeve unless multi-factor exhaustion evidence is present, while
// extension beyond the M1-aligned continuation cap (1.4 ATR) or the absolute
// safety cap (2.0 ATR) always blocks continuation. A single feature can never
// mark a trend exhausted.
// ---------------------------------------------------------------------------
/** Historical single-threshold extended-trend boundary (unchanged). */
export const PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR = 1.15;
/** M1-aligned fresh-continuation tolerance; continuation beyond it is blocked. */
export const PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR = 1.4;
/** Hard absolute safety cap binding every admission path. */
export const PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR = 2.0;
/** Direction-aligned short-horizon momentum below this many ATR is fading. */
export const PLAN_B_EXTENDED_TREND_FADING_MOMENTUM_ATR = 0.1;
/** Multi-factor exhaustion requires at least this many independent votes. */
export const PLAN_B_EXTENDED_TREND_EXHAUSTION_MIN_VOTES = 2;
/** Production trend-weakness thresholds, promoted to named policy constants. */
export const PLAN_B_TREND_WEAK_EMA_SEPARATION = 0.16;
export const PLAN_B_TREND_WEAK_MTF_STRENGTH = 0.12;

const NEW_YORK_HOUR = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  hourCycle: 'h23',
});

export type PlanBRegime =
  | 'TREND_HEALTHY'
  | 'TREND_EXTENDED'
  | 'TREND_WEAK'
  | 'REVERSAL_CONFIRMED'
  | 'TRANSITION_EARLY'
  | 'VOLATILE'
  | 'ROLLOVER_RISK';

export interface PlanBPortfolioPosition {
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: string | number;
}

export interface PlanBEnsembleScore {
  artifact: typeof PLAN_B_ENSEMBLE_ARTIFACT;
  mode: typeof PLAN_B_ENSEMBLE_MODE;
  modifiesExecution: false;
  regime: PlanBRegime;
  regimeAllowed: boolean;
  strategyRoute: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL' | 'EARLY_TRANSITION';
  directionQuality: number;
  expectedR: number;
  tradeQuality: number;
  exitQuality: number;
  pairSideQuality: number;
  pairSideRoute: 'GOVERNANCE';
  sessionQuality: number;
  consensusPassed: number;
  consensusRequired: number;
  portfolioQuality: number;
  portfolioRiskScore: number;
  openPositionCount: number;
  sameInstrumentCount: number;
  sameInstrumentDirectionalLots: number;
  metaProbability: number;
  ensembleScore: number;
  paperAdmitted: boolean;
  admitted: boolean;
  /** True when every non-regime admission gate passed (consensus, confidence,
   *  meta expected value, portfolio quality). Exposed so offline research can
   *  compare regime policies without re-deriving the vote logic. */
  coreAdmissionPassed: boolean;
  reasons: string[];
  /** Separately versioned structure-aware extended-trend admission policy. */
  admissionPolicyVersion?: typeof PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION;
  /**
   * EXTENDED_CONTINUATION_BAND marks a paper-admitted (1.15, 1.4] continuation
   * sleeve record. Such records are deliberately NOT promotable (`admitted` is
   * false) until the sleeve earns positive realised reliability and passes the
   * independent review chain. Absent on legacy stored decisions.
   */
  admissionSleeve?: 'CORE' | 'EXTENDED_CONTINUATION_BAND';
  /** Decision-time exhaustion evidence snapshot for extension > 1.15 records. */
  extendedTrendExhaustion?: PlanBExtendedTrendExhaustionEvidence | null;
}

export interface PlanBExtendedTrendExhaustionEvidence {
  /** Extension beyond the historical regime threshold (>= 1.15 ATR). */
  stretched: boolean;
  /** Weak EMA separation or weak MTF strength (structure vote). */
  weakStructure: boolean;
  /** Direction-aligned short-horizon momentum fading (< 0.1 ATR) or missing. */
  momentumFading: boolean;
  /** Directional RSI component opposing the proposed direction. */
  rsiAgainst: boolean;
  /** Number of independent exhaustion votes among the three features. */
  exhaustionVotes: number;
  /** stretched AND at least PLAN_B_EXTENDED_TREND_EXHAUSTION_MIN_VOTES votes. */
  exhausted: boolean;
  /** Direction-aligned short-horizon momentum in ATR, or null when missing. */
  alignedMomentumAtr: number | null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Multi-factor exhaustion assessment over decision-time Plan B features,
 * mirroring the M1 exhaustion philosophy (mature + contracting + slowing +
 * stretched) using only the Plan B feature space. No single feature can mark
 * a trend exhausted on its own: exhaustion requires the stretched condition
 * AND at least two independent votes (weak structure, fading direction-aligned
 * momentum, RSI opposing the proposed direction). Missing momentum evidence
 * counts as a fading vote so the assessment fails closed.
 */
export function assessExtendedTrendExhaustion(
  input: Pick<V8ShadowMetaInput, 'direction' | 'rsi14' | 'emaSeparation' | 'mtfStrength'> & {
    extensionAtr: number;
    shortHorizonMomentumAtr?: number;
  },
): PlanBExtendedTrendExhaustionEvidence {
  const momentum =
    typeof input.shortHorizonMomentumAtr === 'number' &&
    Number.isFinite(input.shortHorizonMomentumAtr)
      ? input.shortHorizonMomentumAtr
      : null;
  const directionSign = input.direction === 'BUY' ? 1 : -1;
  const alignedMomentumAtr = momentum == null ? null : directionSign * momentum;
  const rsiDirectional =
    input.direction === 'BUY' ? (input.rsi14 - 50) / 22 : (50 - input.rsi14) / 22;

  const stretched = input.extensionAtr >= PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR;
  const weakStructure =
    input.emaSeparation < PLAN_B_TREND_WEAK_EMA_SEPARATION ||
    input.mtfStrength < PLAN_B_TREND_WEAK_MTF_STRENGTH;
  const momentumFading =
    alignedMomentumAtr == null || alignedMomentumAtr < PLAN_B_EXTENDED_TREND_FADING_MOMENTUM_ATR;
  const rsiAgainst = rsiDirectional < 0;

  const exhaustionVotes = [weakStructure, momentumFading, rsiAgainst].filter(Boolean).length;
  return {
    stretched,
    weakStructure,
    momentumFading,
    rsiAgainst,
    exhaustionVotes,
    exhausted: stretched && exhaustionVotes >= PLAN_B_EXTENDED_TREND_EXHAUSTION_MIN_VOTES,
    alignedMomentumAtr,
  };
}

function regimeOf(input: V8ShadowMetaInput): PlanBRegime {
  const newYorkHour = Number(NEW_YORK_HOUR.format(input.scanTime));
  if (newYorkHour === 17) return 'ROLLOVER_RISK';
  if (input.volatilityScore >= 0.65) return 'VOLATILE';
  // Trend weakness is now evaluated on its own structural evidence BEFORE the
  // extension check, so a weak-structure candidate at high extension is no
  // longer blanket-classified as extended and remains routable to the
  // reversal/early-transition classifiers (which apply their own, stricter
  // extension caps). Continuation admission for such candidates stays blocked.
  if (
    input.emaSeparation < PLAN_B_TREND_WEAK_EMA_SEPARATION ||
    input.mtfStrength < PLAN_B_TREND_WEAK_MTF_STRENGTH
  ) {
    return 'TREND_WEAK';
  }
  // Non-finite extension evidence can never authorize the extended band.
  if (!Number.isFinite(input.extensionAtr)) return 'TREND_EXTENDED';
  // Hard absolute safety cap: no admission path may treat an extension beyond
  // 2.0 ATR as a healthy continuation, independent of any other evidence.
  if (input.extensionAtr > PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR) {
    return 'TREND_EXTENDED';
  }
  // M1-aligned continuation cap: extension beyond 1.4 ATR always blocks.
  if (input.extensionAtr > PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR) {
    return 'TREND_EXTENDED';
  }
  // Extension in (1.15, 1.4] keeps the factual TREND_EXTENDED regime label;
  // whether it may be admitted as a continuation is decided by the
  // structure-aware sleeve in scorePlanBMultimodelShadow (multi-factor
  // exhaustion evidence, never the extension level alone).
  if (input.extensionAtr > PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR) {
    return 'TREND_EXTENDED';
  }
  return 'TREND_HEALTHY';
}

function directionQuality(input: V8ShadowMetaInput): number {
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  return clamp01(
    0.42 * clamp01((input.confidence - 0.6) / 0.2) +
      0.25 * clamp01(input.emaSeparation) +
      0.23 * clamp01(input.mtfStrength) +
      0.1 * rsiDirectional,
  );
}
function shortHorizonMomentum(input: V8ShadowMetaInput): number {
  const rawMomentum = Number.isFinite(input.shortHorizonMomentumAtr)
    ? input.shortHorizonMomentumAtr!
    : 0;
  return input.direction === 'SELL' ? -rawMomentum : rawMomentum;
}

function reversalConfirmed(
  input: V8ShadowMetaInput,
  expectedR: number,
  baseRegime: PlanBRegime,
): boolean {
  const momentum = shortHorizonMomentum(input);
  return (
    baseRegime === 'TREND_WEAK' &&
    input.confidence >= PLAN_B_CANDIDATE_CONFIDENCE_FLOOR &&
    input.extensionAtr <= 1.15 &&
    input.volatilityScore <= 0.55 &&
    momentum >= PLAN_B_REVERSAL_MIN_MOMENTUM_ATR &&
    momentum <= PLAN_B_REVERSAL_MAX_MOMENTUM_ATR &&
    expectedR >= PLAN_B_REVERSAL_GROSS_EXPECTED_R_FLOOR
  );
}

function earlyTransitionCandidate(
  input: V8ShadowMetaInput,
  expectedR: number,
  baseRegime: PlanBRegime,
): boolean {
  const momentum = shortHorizonMomentum(input);
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  return (
    baseRegime === 'TREND_WEAK' &&
    input.confidence >= PLAN_B_CANDIDATE_CONFIDENCE_FLOOR &&
    input.extensionAtr <= PLAN_B_EARLY_TRANSITION_MAX_EXTENSION_ATR &&
    input.volatilityScore <= 0.55 &&
    input.emaSeparation >= PLAN_B_EARLY_TRANSITION_MIN_EMA_SEPARATION &&
    input.emaSeparation <= 0.5 &&
    input.mtfStrength >= 0 &&
    input.mtfStrength < PLAN_B_EARLY_TRANSITION_MAX_MTF_STRENGTH &&
    momentum >= PLAN_B_EARLY_TRANSITION_MIN_MOMENTUM_ATR &&
    momentum <= PLAN_B_EARLY_TRANSITION_MAX_MOMENTUM_ATR &&
    (rsiDirectional >= 0.12 || momentum >= 0.15) &&
    expectedR >= PLAN_B_EARLY_TRANSITION_GROSS_EXPECTED_R_FLOOR
  );
}

function earlyTransitionDirectionQuality(input: V8ShadowMetaInput): number {
  const structureQuality = clamp01(input.emaSeparation / 0.2);
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  const confidenceQuality = clamp01((input.confidence - 0.6) / 0.2);
  const momentumQuality = clamp01((shortHorizonMomentum(input) + 0.5) / 1.25);
  return clamp01(
    0.6 * structureQuality +
      0.25 * rsiDirectional +
      0.1 * confidenceQuality +
      0.05 * momentumQuality,
  );
}

function earlyTransitionTradeQuality(input: V8ShadowMetaInput): number {
  const extensionQuality = 1 - clamp01(input.extensionAtr / 1.15);
  const volatilityQuality = 1 - clamp01(input.volatilityScore / 0.55);
  const structureQuality = clamp01(input.emaSeparation / 0.2);
  const momentumQuality = clamp01((shortHorizonMomentum(input) + 0.5) / 1.25);
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  return clamp01(
    0.25 * extensionQuality +
      0.25 * volatilityQuality +
      0.35 * structureQuality +
      0.15 * Math.max(momentumQuality, rsiDirectional),
  );
}

function earlyTransitionExitQuality(input: V8ShadowMetaInput): number {
  const extensionQuality = 1 - clamp01(input.extensionAtr / 1.15);
  const volatilityQuality = 1 - clamp01(input.volatilityScore / 0.55);
  const structureQuality = clamp01(input.emaSeparation / 0.2);
  const momentumQuality = clamp01((shortHorizonMomentum(input) + 0.5) / 1.25);
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  return clamp01(
    0.3 * extensionQuality +
      0.25 * volatilityQuality +
      0.3 * structureQuality +
      0.15 * Math.max(momentumQuality, rsiDirectional),
  );
}

function reversalDirectionQuality(input: V8ShadowMetaInput): number {
  const momentumQuality = clamp01(shortHorizonMomentum(input) / 0.75);
  const confidenceQuality = clamp01((input.confidence - 0.6) / 0.2);
  const rsiDirectional =
    input.direction === 'BUY' ? clamp01((input.rsi14 - 50) / 22) : clamp01((50 - input.rsi14) / 22);
  const transitionQuality = 1 - clamp01(input.emaSeparation / 0.25);
  return clamp01(
    0.45 * momentumQuality +
      0.2 * confidenceQuality +
      0.2 * rsiDirectional +
      0.15 * transitionQuality,
  );
}

function reversalTradeQuality(input: V8ShadowMetaInput): number {
  const extensionQuality = 1 - clamp01(input.extensionAtr / 1.5);
  const volatilityQuality = 1 - clamp01(input.volatilityScore / 0.75);
  const momentumQuality = clamp01(shortHorizonMomentum(input) / 0.75);
  const transitionQuality = 1 - clamp01(input.emaSeparation / 0.25);
  return clamp01(
    0.25 * extensionQuality +
      0.25 * volatilityQuality +
      0.35 * momentumQuality +
      0.15 * transitionQuality,
  );
}

function reversalExitQuality(input: V8ShadowMetaInput): number {
  const extensionQuality = 1 - clamp01(input.extensionAtr / 1.5);
  const volatilityQuality = 1 - clamp01(input.volatilityScore / 0.75);
  const momentumQuality = clamp01(shortHorizonMomentum(input) / 0.75);
  const transitionQuality = 1 - clamp01(input.emaSeparation / 0.25);
  return clamp01(
    0.2 * extensionQuality +
      0.25 * volatilityQuality +
      0.35 * momentumQuality +
      0.2 * transitionQuality,
  );
}

function tradeQuality(input: V8ShadowMetaInput): number {
  const extensionQuality = 1 - clamp01(input.extensionAtr / 1.5);
  const volatilityQuality = 1 - clamp01(input.volatilityScore / 0.75);
  const structureQuality = clamp01(0.55 * input.emaSeparation + 0.45 * input.mtfStrength);
  return clamp01(0.38 * extensionQuality + 0.27 * volatilityQuality + 0.35 * structureQuality);
}

function pairSideRoute(): 'GOVERNANCE' {
  // Pair/side eligibility is deliberately not hard-coded from development
  // results. The authoritative route is assigned by the prospective sleeve
  // health ledger in ensemble-governance.ts after enough resolved outcomes.
  return 'GOVERNANCE';
}

function pairSideQuality(): number {
  // Neutral diagnostic weight only. This value is not a vote and cannot
  // authorize PAPER; governance requires the prospective sleeve to be CORE.
  return 0.5;
}

function sessionQuality(input: V8ShadowMetaInput): number {
  const newYorkHour = Number(NEW_YORK_HOUR.format(input.scanTime));
  if (newYorkHour === 17) return 0.1;
  const hour = input.scanTime.getUTCHours();
  if (hour >= 7 && hour < 16) return 0.9;
  if (hour >= 16 && hour < 20) return 0.72;
  return 0.52;
}

function exitQuality(input: V8ShadowMetaInput): number {
  const extensionRoom = 1 - clamp01(input.extensionAtr / 1.5);
  const volatilityControl = 1 - clamp01(input.volatilityScore / 0.75);
  const continuation = clamp01(0.52 * input.mtfStrength + 0.48 * input.emaSeparation);
  return clamp01(0.4 * extensionRoom + 0.25 * volatilityControl + 0.35 * continuation);
}

function portfolioQualityOf(
  input: V8ShadowMetaInput,
  positions: PlanBPortfolioPosition[],
): {
  quality: number;
  risk: number;
  sameInstrumentCount: number;
  sameInstrumentDirectionalLots: number;
} {
  const exposure = new Map<string, number>();
  const add = (currency: string, value: number) =>
    exposure.set(currency, (exposure.get(currency) ?? 0) + value);
  for (const position of positions) {
    const instrument = position.instrument.trim().toUpperCase();
    if (instrument.length !== 6) continue;
    const lots = Number(position.lotSize);
    if (!Number.isFinite(lots) || lots <= 0) continue;
    const sign = position.direction === 'BUY' ? 1 : -1;
    add(instrument.slice(0, 3), sign * lots);
    add(instrument.slice(3, 6), -sign * lots);
  }
  const instrument = input.instrument.trim().toUpperCase();
  const sign = input.direction === 'BUY' ? 1 : -1;
  const candidateLot = 0.1;
  const candidate = [
    [instrument.slice(0, 3), sign * candidateLot] as const,
    [instrument.slice(3, 6), -sign * candidateLot] as const,
  ];
  const sameSignOverlap =
    candidate.reduce((sum, [currency, delta]) => {
      const current = exposure.get(currency) ?? 0;
      return sum + (current * delta > 0 ? Math.min(1, Math.abs(current) / candidateLot) : 0);
    }, 0) / 2;
  const sameInstrumentCount = positions.filter(
    (position) =>
      position.instrument.trim().toUpperCase() === instrument &&
      position.direction === input.direction,
  ).length;
  const netInstrumentLots = positions.reduce((sum, position) => {
    if (position.instrument.trim().toUpperCase() !== instrument) return sum;
    const lots = Number(position.lotSize);
    if (!Number.isFinite(lots) || lots <= 0) return sum;
    return sum + (position.direction === 'BUY' ? lots : -lots);
  }, 0);
  // Ticket count is diagnostic only. Concentration is based on net aligned
  // lots so splitting one exposure into multiple orders cannot change the
  // portfolio risk score, while opposite-direction exposure offsets it.
  const sameInstrumentDirectionalLots = Math.max(0, sign * netInstrumentLots);
  const directionalLoad = clamp01(sameInstrumentDirectionalLots / (candidateLot * 3));
  const risk = clamp01(0.72 * sameSignOverlap + 0.28 * directionalLoad);
  return {
    quality: 1 - risk,
    risk,
    sameInstrumentCount,
    sameInstrumentDirectionalLots,
  };
}

export function scorePlanBMultimodelShadow(
  input: V8ShadowMetaInput,
  positions: PlanBPortfolioPosition[] = [],
): PlanBEnsembleScore {
  const meta = scorePlanBShadowMeta(input);
  const baseRegime = regimeOf(input);
  const confirmedReversal = reversalConfirmed(input, meta.expectedR, baseRegime);
  const earlyTransition =
    !confirmedReversal && earlyTransitionCandidate(input, meta.expectedR, baseRegime);
  const regime: PlanBRegime = confirmedReversal
    ? 'REVERSAL_CONFIRMED'
    : earlyTransition
      ? 'TRANSITION_EARLY'
      : baseRegime;
  const strategyRoute: PlanBEnsembleScore['strategyRoute'] = confirmedReversal
    ? 'CONFIRMED_REVERSAL'
    : earlyTransition
      ? 'EARLY_TRANSITION'
      : 'TREND_CONTINUATION';
  // Structure-aware extended-trend sleeve: a candidate in the (1.15, 1.4]
  // research band with healthy structure may be admitted as a continuation
  // ONLY when multi-factor exhaustion evidence is absent. The sleeve is
  // computed from decision-time features exclusively and fails closed on
  // missing or non-finite evidence. Extension <= 1.15 and extension > 1.4
  // never enter the sleeve, so their behaviour is unchanged.
  const extendedTrendExhaustion =
    Number.isFinite(input.extensionAtr) && input.extensionAtr > PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR
      ? assessExtendedTrendExhaustion(input)
      : null;
  const extendedContinuationBand =
    !confirmedReversal &&
    !earlyTransition &&
    regime === 'TREND_EXTENDED' &&
    Number.isFinite(input.extensionAtr) &&
    input.extensionAtr > PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR &&
    input.extensionAtr <= PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR &&
    extendedTrendExhaustion != null &&
    // Fail closed: the band additionally requires present, finite momentum
    // evidence. Production feature builders always supply it; a direct call
    // with missing momentum can never open the extended band.
    extendedTrendExhaustion.alignedMomentumAtr != null &&
    !extendedTrendExhaustion.exhausted;
  const regimeAllowed =
    regime === 'TREND_HEALTHY' ||
    regime === 'REVERSAL_CONFIRMED' ||
    regime === 'TRANSITION_EARLY' ||
    (regime === 'TREND_EXTENDED' && extendedContinuationBand);
  const direction = confirmedReversal
    ? reversalDirectionQuality(input)
    : earlyTransition
      ? earlyTransitionDirectionQuality(input)
      : directionQuality(input);
  const quality = confirmedReversal
    ? reversalTradeQuality(input)
    : earlyTransition
      ? earlyTransitionTradeQuality(input)
      : tradeQuality(input);
  const exit = confirmedReversal
    ? reversalExitQuality(input)
    : earlyTransition
      ? earlyTransitionExitQuality(input)
      : exitQuality(input);
  const pairSideRouteValue = pairSideRoute();
  const pairSide = pairSideQuality();
  const session = sessionQuality(input);
  const portfolio = portfolioQualityOf(input, positions);
  const economicQuality = clamp01((meta.expectedR + 0.25) / 0.75);
  const ensembleScore = clamp01(
    0.22 * meta.probability +
      0.15 * direction +
      0.12 * quality +
      0.11 * exit +
      0.1 * pairSide +
      0.08 * session +
      0.1 * economicQuality +
      0.12 * portfolio.quality,
  );

  const reasons: string[] = [];
  if (!regimeAllowed) reasons.push(`REGIME_${regime}`);
  if (input.confidence < PLAN_B_CANDIDATE_CONFIDENCE_FLOOR) reasons.push('CONFIDENCE_FLOOR');
  if (!meta.admitted) reasons.push('META_EXPECTED_VALUE');
  if (direction < 0.55) reasons.push('DIRECTION_QUALITY');
  if (quality < 0.48) reasons.push('TRADE_QUALITY');
  if (exit < 0.48) reasons.push('EXIT_FEASIBILITY');
  if (session < 0.5) reasons.push('SESSION_QUALITY');
  const requiredGrossExpectedR = confirmedReversal
    ? PLAN_B_REVERSAL_GROSS_EXPECTED_R_FLOOR
    : earlyTransition
      ? PLAN_B_EARLY_TRANSITION_GROSS_EXPECTED_R_FLOOR
      : PLAN_B_GROSS_EXPECTED_R_FLOOR;
  if (meta.expectedR < requiredGrossExpectedR) reasons.push('EXPECTED_R');
  if (portfolio.quality < PLAN_B_PORTFOLIO_QUALITY_FLOOR) reasons.push('PORTFOLIO_CONCENTRATION');

  const votes = [
    meta.admitted,
    direction >= 0.55,
    quality >= 0.48,
    exit >= 0.48,
    session >= 0.5,
    meta.expectedR >= requiredGrossExpectedR,
    portfolio.quality >= PLAN_B_PORTFOLIO_QUALITY_FLOOR,
  ];
  const consensusPassed = votes.filter(Boolean).length;
  // Equivalent strictness to the previous 7-of-8 rule after removing the
  // always-development-derived pair/side vote: at most one non-pair gate may
  // fail, while meta admission and expected-R remain mandatory below.
  const consensusRequired = 6;

  const coreAdmissionPassed =
    consensusPassed >= consensusRequired &&
    input.confidence >= PLAN_B_CANDIDATE_CONFIDENCE_FLOOR &&
    meta.admitted &&
    meta.expectedR >= requiredGrossExpectedR &&
    portfolio.quality >= PLAN_B_PORTFOLIO_QUALITY_FLOOR;
  const paperAdmitted = regimeAllowed && coreAdmissionPassed;
  // Early transitions are deliberately PAPER-only until their independent
  // episode ledger qualifies them. The structure-aware extended-continuation
  // band is likewise PAPER-only: it must earn positive realised reliability
  // and pass the independent review chain before any promotion beyond PAPER.
  // Continuation and confirmed-reversal routes outside the band retain the
  // existing promotable admission semantics.
  const admitted =
    paperAdmitted &&
    strategyRoute !== 'EARLY_TRANSITION' &&
    !extendedContinuationBand;

  return {
    artifact: PLAN_B_ENSEMBLE_ARTIFACT,
    mode: PLAN_B_ENSEMBLE_MODE,
    modifiesExecution: false,
    regime,
    regimeAllowed,
    strategyRoute,
    directionQuality: direction,
    expectedR: meta.expectedR,
    tradeQuality: quality,
    exitQuality: exit,
    pairSideQuality: pairSide,
    pairSideRoute: pairSideRouteValue,
    sessionQuality: session,
    consensusPassed,
    consensusRequired,
    portfolioQuality: portfolio.quality,
    portfolioRiskScore: portfolio.risk,
    openPositionCount: positions.length,
    sameInstrumentCount: portfolio.sameInstrumentCount,
    sameInstrumentDirectionalLots: portfolio.sameInstrumentDirectionalLots,
    metaProbability: meta.probability,
    ensembleScore,
    paperAdmitted,
    admitted,
    coreAdmissionPassed,
    admissionPolicyVersion: PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION,
    admissionSleeve: extendedContinuationBand ? 'EXTENDED_CONTINUATION_BAND' : 'CORE',
    extendedTrendExhaustion,
    reasons: admitted
      ? ['ADMIT']
      : paperAdmitted && strategyRoute === 'EARLY_TRANSITION'
        ? ['PAPER_ADMIT_EARLY_TRANSITION']
        : paperAdmitted && extendedContinuationBand
          ? ['PAPER_ADMIT_EXTENDED_CONTINUATION_BAND']
          : reasons,
  };
}
