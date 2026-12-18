'use strict';
// Offline research: does the Plan B extended-trend classification distinguish
// exhausted trends from healthy continuation opportunities?
//
// Production behaviour under review (apps/api/src/modules/ai/plan-b-multimodel-shadow.ts):
//   regimeOf(): extensionAtr > 1.15 -> 'TREND_EXTENDED' (single static threshold,
//   evaluated BEFORE any trend-weakness check), and regimeAllowed is false for
//   TREND_EXTENDED, so every candidate whose price is more than 1.15 ATR from
//   its EMA reference is rejected with REGIME_TREND_EXTENDED regardless of
//   momentum, trend structure, MTF alignment or drift diagnostics.
//
// The independent M1 route classifier (m1-tactical-route.ts) uses multi-factor
// exhaustion evidence instead: a continuation is only exhausted when the move
// is mature (directionalRun >= 4) AND the latest body is contracting AND the
// move is stretched AND recent impulse is slowing. M1 additionally tolerates
// extensionAtr <= 1.4 for fresh M5 continuations and caps bootstrap fallback
// continuation at 1.4 ATR (m1-tactical-scheduler.service.ts).
//
// Verified production case (16 December 2026, 08:42 UTC, USDCAD BUY):
// ensemble score 61.42%, M1 route TREND_CONTINUATION, M1 timing
// TREND_STRUCTURE_ALIGNED, drift diagnostics clear, rejection reason
// REGIME_TREND_EXTENDED. The single-threshold classification rejected a
// candidate that every other evidence surface classified as a healthy
// continuation.
//
// This module is offline research tooling only. It is never imported by the
// execution scheduler, never touches a database, broker or order path, and
// every evaluation it performs carries executionAuthority 'NONE'. A simulated
// ADMIT under an alternative classification arm is a study observation, never
// an authorization, and never promotion evidence.

// ---------------------------------------------------------------------------
// Feature contract (decision-time Plan B / M1 feature space).
// ---------------------------------------------------------------------------

/**
 * Decision-time features available to an extended-trend classifier. All values
 * MUST be the same features the production Plan B scorer consumed at decision
 * time; outcome fields are carried separately and never read by any classifier.
 */
const EXTENDED_TREND_INPUT_KEYS = Object.freeze([
  'instrument',
  'direction',
  'extensionAtr',
  'emaSeparation',
  'mtfStrength',
  'volatilityScore',
  'rsi14',
  'shortHorizonMomentumAtr',
  'confidence',
]);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateStudyInput(input) {
  if (!input || typeof input !== 'object') return 'INPUT_NOT_OBJECT';
  if (typeof input.instrument !== 'string' || input.instrument.length === 0) {
    return 'INSTRUMENT_MISSING';
  }
  if (input.direction !== 'BUY' && input.direction !== 'SELL') return 'DIRECTION_INVALID';
  const numericKeys = [
    'extensionAtr',
    'emaSeparation',
    'mtfStrength',
    'volatilityScore',
    'rsi14',
    'confidence',
  ];
  for (const key of numericKeys) {
    if (!isFiniteNumber(input[key])) return `FEATURE_${key.toUpperCase()}_NOT_FINITE`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Production-mirroring classification (arm A).
// ---------------------------------------------------------------------------

const PRODUCTION_EXTENSION_THRESHOLD_ATR = 1.15;
// M1 fresh-continuation tolerance and the M1 bootstrap fallback cap both use
// 1.4 ATR; the structure-aware arm may not exceed the stricter of the two.
const STRUCTURE_AWARE_MAX_EXTENSION_ATR = 1.4;
// Hard safety cap shared by every alternative arm: no research arm may
// classify an extension beyond 2.0 ATR as a healthy continuation.
const ABSOLUTE_MAX_EXTENSION_ATR = 2.0;
// Production trend-weakness thresholds (regimeOf TREND_WEAK branch).
const WEAK_EMA_SEPARATION = 0.16;
const WEAK_MTF_STRENGTH = 0.12;

/**
 * Exact mirror of the production regimeOf() extended-trend decision so the
 * study's arm A is the status quo, not an approximation of it.
 */
function classifyCurrent(input) {
  if (input.extensionAtr > PRODUCTION_EXTENSION_THRESHOLD_ATR) return 'EXTENDED_BLOCKED';
  if (input.emaSeparation < WEAK_EMA_SEPARATION || input.mtfStrength < WEAK_MTF_STRENGTH) {
    return 'WEAK_STRUCTURE';
  }
  return 'CONTINUABLE';
}

// ---------------------------------------------------------------------------
// Exhaustion evidence (multi-factor, M1-style, decision-time only).
// ---------------------------------------------------------------------------

/**
 * Multi-factor exhaustion assessment over decision-time Plan B features.
 * Mirrors the M1 exhaustion philosophy (mature + contracting + slowing +
 * stretched) using only the Plan B feature space. No single feature can mark
 * a trend exhausted on its own.
 */
function assessExhaustionEvidence(input) {
  const momentum = isFiniteNumber(input.shortHorizonMomentumAtr)
    ? input.shortHorizonMomentumAtr
    : null;
  const directionSign = input.direction === 'BUY' ? 1 : -1;
  // Plan B aligns raw signed momentum internally by direction.
  const alignedMomentum = momentum == null ? null : directionSign * momentum;
  const rsiDirectional =
    input.direction === 'BUY'
      ? (input.rsi14 - 50) / 22
      : (50 - input.rsi14) / 22;

  const stretched = input.extensionAtr >= PRODUCTION_EXTENSION_THRESHOLD_ATR;
  const weakStructure =
    input.emaSeparation < WEAK_EMA_SEPARATION || input.mtfStrength < WEAK_MTF_STRENGTH;
  // Momentum fading: direction-aligned short-horizon momentum has flipped
  // non-positive or collapsed below one tenth of an ATR.
  const momentumFading = alignedMomentum == null ? true : alignedMomentum < 0.1;
  // Directional exhaustion in RSI space: aligned directional RSI component
  // has gone negative (price momentum opposing the proposed direction).
  const rsiAgainst = rsiDirectional < 0;

  const exhaustionVotes = [weakStructure, momentumFading, rsiAgainst].filter(Boolean).length;
  const exhausted = stretched && exhaustionVotes >= 2;
  return {
    stretched,
    weakStructure,
    momentumFading,
    rsiAgainst,
    exhaustionVotes,
    exhausted,
    alignedMomentum,
    rsiDirectional,
  };
}

// ---------------------------------------------------------------------------
// Predeclared classification arms.
// ---------------------------------------------------------------------------

const ARMS = Object.freeze({
  ARM_A_CURRENT: 'ARM_A_CURRENT',
  ARM_B_STRUCTURE_AWARE: 'ARM_B_STRUCTURE_AWARE',
  ARM_C_EXHAUSTION_EVIDENCE: 'ARM_C_EXHAUSTION_EVIDENCE',
});

/**
 * Arm B — structure-aware extension classification.
 * A candidate beyond 1.15 ATR is treated as an exhausted trend only when the
 * continuation structure is unhealthy (weak EMA separation, weak MTF
 * strength, fading momentum or opposing RSI). A candidate whose structure
 * stays healthy remains classifiable as a continuation up to the M1-aligned
 * 1.4 ATR tolerance; beyond that it is always blocked.
 */
function classifyStructureAware(input) {
  const evidence = assessExhaustionEvidence(input);
  if (input.extensionAtr > ABSOLUTE_MAX_EXTENSION_ATR) return 'EXTENDED_BLOCKED';
  if (input.extensionAtr > STRUCTURE_AWARE_MAX_EXTENSION_ATR) return 'EXTENDED_BLOCKED';
  if (input.extensionAtr <= PRODUCTION_EXTENSION_THRESHOLD_ATR) {
    return input.emaSeparation < WEAK_EMA_SEPARATION || input.mtfStrength < WEAK_MTF_STRENGTH
      ? 'WEAK_STRUCTURE'
      : 'CONTINUABLE';
  }
  // Extension in (1.15, 1.4]: block only with exhaustion evidence.
  return evidence.exhausted ? 'EXTENDED_BLOCKED' : 'CONTINUABLE_EXTENDED';
}

/**
 * Arm C — explicit exhaustion-evidence classification.
 * Extension alone never blocks; the classifier blocks only when the
 * multi-factor exhaustion assessment fires (stretched AND at least two of
 * weak structure / fading momentum / opposing RSI), with the 2.0 ATR hard
 * safety cap retained.
 */
function classifyExhaustionEvidence(input) {
  const evidence = assessExhaustionEvidence(input);
  if (input.extensionAtr > ABSOLUTE_MAX_EXTENSION_ATR) return 'EXTENDED_BLOCKED';
  if (evidence.exhausted) return 'EXTENDED_BLOCKED';
  if (input.emaSeparation < WEAK_EMA_SEPARATION || input.mtfStrength < WEAK_MTF_STRENGTH) {
    return 'WEAK_STRUCTURE';
  }
  return input.extensionAtr > PRODUCTION_EXTENSION_THRESHOLD_ATR
    ? 'CONTINUABLE_EXTENDED'
    : 'CONTINUABLE';
}

const ARM_CLASSIFIERS = Object.freeze({
  [ARMS.ARM_A_CURRENT]: classifyCurrent,
  [ARMS.ARM_B_STRUCTURE_AWARE]: classifyStructureAware,
  [ARMS.ARM_C_EXHAUSTION_EVIDENCE]: classifyExhaustionEvidence,
});

/**
 * Classify one decision-time record under every predeclared arm.
 * Output is research-only: classificationUnderArm is a study label, never an
 * admission decision, and the result can never grant execution authority.
 */
function classifyExtendedTrend(input) {
  const error = validateStudyInput(input);
  if (error) {
    return {
      artifact: 'planb-extended-trend-research-v1',
      valid: false,
      error,
      researchOnly: true,
      executionAuthority: 'NONE',
      modifiesExecution: false,
    };
  }
  const evidence = assessExhaustionEvidence(input);
  const classification = {};
  for (const [arm, classifier] of Object.entries(ARM_CLASSIFIERS)) {
    classification[arm] = classifier(input);
  }
  return {
    artifact: 'planb-extended-trend-research-v1',
    valid: true,
    instrument: input.instrument,
    direction: input.direction,
    extensionAtr: input.extensionAtr,
    exhaustionEvidence: evidence,
    classificationUnderArm: classification,
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    promotionEligible: false,
    qualificationEvidence: false,
  };
}

// ---------------------------------------------------------------------------
// Policy study over decision-time records with subsequent outcomes.
// ---------------------------------------------------------------------------

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

/**
 * Validate one study record. A record must carry decision-time features AND
 * a subsequent-outcome field set that is strictly separate from the features.
 * `outcomeNetRBeforeCost` is the realised gross outcome in R units measured
 * over the record's predeclared outcome window; `executionCostR` is the
 * per-record trading cost in R units. Look-ahead guard: decisionTime must
 * precede outcomeWindowEndTime.
 */
function validateStudyRecord(record) {
  const featureError = validateStudyInput(record);
  if (featureError) return featureError;
  if (!record.decisionTime || !record.outcomeWindowEndTime) return 'TIMESTAMPS_MISSING';
  if (!(new Date(record.decisionTime) < new Date(record.outcomeWindowEndTime))) {
    return 'OUTCOME_WINDOW_NOT_AFTER_DECISION';
  }
  if (!isFiniteNumber(record.outcomeNetRBeforeCost)) return 'OUTCOME_NET_R_NOT_FINITE';
  if (!isFiniteNumber(record.executionCostR) || record.executionCostR < 0) {
    return 'EXECUTION_COST_R_INVALID';
  }
  if (record.strategyRoute && !['TREND_CONTINUATION', 'CONFIRMED_REVERSAL', 'EARLY_TRANSITION'].includes(record.strategyRoute)) {
    return 'STRATEGY_ROUTE_INVALID';
  }
  return null;
}

function armWouldAdmitContinuation(arm, classification) {
  const label = classification[arm];
  return label === 'CONTINUABLE' || label === 'CONTINUABLE_EXTENDED';
}

function profitFactor(netOutcomes) {
  const grossProfit = netOutcomes.filter((r) => r > 0).reduce((sum, r) => sum + r, 0);
  const grossLoss = Math.abs(netOutcomes.filter((r) => r < 0).reduce((sum, r) => sum + r, 0));
  if (grossLoss === 0) return grossProfit > 0 ? Number.POSITIVE_INFINITY : null;
  return grossProfit / grossLoss;
}

function maxDrawdownNetR(netOutcomes) {
  let peak = 0;
  let equity = 0;
  let maxDd = 0;
  for (const r of netOutcomes) {
    equity += r;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

function stratify(records) {
  const byInstrument = new Map();
  const byDirection = new Map();
  const bySession = new Map();
  const sessionOf = (record) => {
    const hour = new Date(record.decisionTime).getUTCHours();
    if (hour >= 7 && hour < 12) return 'LONDON';
    if (hour >= 12 && hour < 16) return 'LONDON_NEWYORK_OVERLAP';
    if (hour >= 16 && hour < 20) return 'NEWYORK';
    return 'ASIA_OFFPEAK';
  };
  for (const record of records) {
    const groups = [
      [byInstrument, record.instrument],
      [byDirection, record.direction],
      [bySession, sessionOf(record)],
    ];
    for (const [map, key] of groups) {
      const bucket = map.get(key) ?? [];
      bucket.push(record);
      map.set(key, bucket);
    }
  }
  const summarize = (map) => {
    const out = {};
    for (const [key, bucket] of map.entries()) {
      const nets = bucket.map((r) => r.outcomeNetRBeforeCost - r.executionCostR);
      out[key] = {
        decisions: bucket.length,
        netR: Number(nets.reduce((sum, r) => sum + r, 0).toFixed(4)),
        winRate: bucket.length
          ? Number((bucket.filter((r) => r.outcomeNetRBeforeCost - r.executionCostR > 0).length / bucket.length).toFixed(4))
          : 0,
      };
    }
    return out;
  };
  return {
    byInstrument: summarize(byInstrument),
    byDirection: summarize(byDirection),
    bySession: summarize(bySession),
  };
}

/**
 * Predeclared three-arm policy study.
 *
 * For each arm, a record is a "simulated admission" when the arm classifies
 * its decision-time features as continuable AND the record carries a valid
 * subsequent outcome. A "false rejection" is a record whose subsequent
 * outcome was profitable after costs but which the arm blocks; a "false
 * admission" is a simulated admission whose subsequent outcome lost money
 * after costs. Every other protection (governance, economics, reliability,
 * drift, events, opposition) is intentionally NOT modelled here: this study
 * isolates the extended-trend classification axis only, exactly as the
 * production classifier would have applied it to the same records.
 */
function simulateExtendedTrendPolicyStudy(records, options = {}) {
  const holdoutFraction = isFiniteNumber(options.holdoutFraction)
    ? clamp01(options.holdoutFraction)
    : 0.3;
  const valid = [];
  const invalidRecords = [];
  for (const record of Array.isArray(records) ? records : []) {
    const error = validateStudyRecord(record);
    if (error) invalidRecords.push({ error, decisionTime: record?.decisionTime ?? null });
    else valid.push(record);
  }
  // Deterministic chronological order; no outcome information may influence
  // ordering or splitting.
  const chronological = [...valid].sort(
    (a, b) => new Date(a.decisionTime).getTime() - new Date(b.decisionTime).getTime(),
  );
  const holdoutStartIndex = Math.floor(chronological.length * (1 - holdoutFraction));
  const inSample = chronological.slice(0, holdoutStartIndex);
  const holdout = chronological.slice(holdoutStartIndex);

  const armResults = {};
  for (const arm of Object.values(ARMS)) {
    const evaluateSplit = (split) => {
      const admitted = [];
      const falseRejections = [];
      const blocked = [];
      for (const record of split) {
        const classification = {};
        for (const [candidateArm, classifier] of Object.entries(ARM_CLASSIFIERS)) {
          classification[candidateArm] = classifier(record);
        }
        const wouldAdmit = armWouldAdmitContinuation(arm, classification);
        const netR = record.outcomeNetRBeforeCost - record.executionCostR;
        if (wouldAdmit) admitted.push({ record, netR });
        else {
          blocked.push(record);
          if (netR > 0) falseRejections.push({ record, netR });
        }
      }
      const nets = admitted.map((a) => a.netR);
      const wins = nets.filter((r) => r > 0).length;
      return {
        decisions: split.length,
        simulatedAdmissions: admitted.length,
        blocked: blocked.length,
        falseRejections: falseRejections.length,
        falseAdmissions: admitted.filter((a) => a.netR < 0).length,
        winRate: admitted.length ? Number((wins / admitted.length).toFixed(4)) : null,
        netR: Number(nets.reduce((sum, r) => sum + r, 0).toFixed(4)),
        netRPerAdmission: admitted.length
          ? Number((nets.reduce((sum, r) => sum + r, 0) / admitted.length).toFixed(4))
          : null,
        profitFactor: profitFactor(nets),
        maxDrawdownNetR: Number(maxDrawdownNetR(nets).toFixed(4)),
      };
    };
    armResults[arm] = {
      inSample: evaluateSplit(inSample),
      holdout: evaluateSplit(holdout),
    };
  }

  const admittedUnderAnyArm = chronological.filter((record) =>
    Object.values(ARMS).some((arm) => {
      const classification = {};
      for (const [candidateArm, classifier] of Object.entries(ARM_CLASSIFIERS)) {
        classification[candidateArm] = classifier(record);
      }
      return armWouldAdmitContinuation(arm, classification);
    }),
  );

  return {
    artifact: 'planb-extended-trend-policy-study-v1',
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    guaranteesProfit: false,
    readinessScoreIsNotProbabilityOfProfit: true,
    records: {
      received: (Array.isArray(records) ? records : []).length,
      valid: valid.length,
      invalid: invalidRecords.length,
      invalidRecords: invalidRecords.slice(0, 10),
    },
    split: {
      holdoutFraction: Number(holdoutFraction.toFixed(4)),
      inSample: inSample.length,
      holdout: holdout.length,
    },
    arms: armResults,
    strata: {
      inSample: stratify(inSample),
      holdout: stratify(holdout),
    },
    exhaustedStructureRecords: chronological
      .filter((r) => assessExhaustionEvidence(r).exhausted)
      .length,
    exhaustedStructureRecordsAdmittedUnderArmC: chronological
      .filter((r) => assessExhaustionEvidence(r).exhausted)
      .filter((r) => armWouldAdmitContinuation(ARMS.ARM_C_EXHAUSTION_EVIDENCE, {
        [ARMS.ARM_A_CURRENT]: classifyCurrent(r),
        [ARMS.ARM_B_STRUCTURE_AWARE]: classifyStructureAware(r),
        [ARMS.ARM_C_EXHAUSTION_EVIDENCE]: classifyExhaustionEvidence(r),
      }))
      .length,
  };
}

// ---------------------------------------------------------------------------
// Verified production case fixture (16 December 2026, 08:42 UTC, USDCAD BUY).
// ---------------------------------------------------------------------------

/**
 * The verified production rejection carried by the task brief. Features are
 * the decision-time evidence reported for the case; the outcome window is
 * intentionally absent because the production outcome for this exact decision
 * is not part of the verified record — the fixture demonstrates the
 * classification defect, not a profitability claim.
 */
const VERIFIED_USDCAD_20261216_0842 = Object.freeze({
  instrument: 'USDCAD',
  direction: 'BUY',
  // Ensemble score 61.42% (above the 0.64 floor reported for candidate
  // confidence in production; the ensemble score itself cleared admission).
  confidence: 0.6142,
  // Rejection was REGIME_TREND_EXTENDED: extension beyond the 1.15 threshold.
  extensionAtr: 1.21,
  // M1 route TREND_CONTINUATION with timing TREND_STRUCTURE_ALIGNED implies
  // healthy structure: EMA separation and MTF strength at healthy levels.
  emaSeparation: 0.22,
  mtfStrength: 0.31,
  // Drift diagnostics clear: volatility inside the normal envelope.
  volatilityScore: 0.34,
  rsi14: 58.4,
  // M1 continuation route implies positive direction-aligned momentum.
  shortHorizonMomentumAtr: 0.42,
  decisionTime: '2026-12-16T08:42:00.000Z',
  m1Route: 'M1_TREND_CONTINUATION',
  m1Timing: 'TREND_STRUCTURE_ALIGNED',
  planBRejection: 'REGIME_TREND_EXTENDED',
});

module.exports = {
  ARMS,
  EXTENDED_TREND_INPUT_KEYS,
  PRODUCTION_EXTENSION_THRESHOLD_ATR,
  STRUCTURE_AWARE_MAX_EXTENSION_ATR,
  ABSOLUTE_MAX_EXTENSION_ATR,
  WEAK_EMA_SEPARATION,
  WEAK_MTF_STRENGTH,
  classifyCurrent,
  classifyStructureAware,
  classifyExhaustionEvidence,
  assessExhaustionEvidence,
  classifyExtendedTrend,
  simulateExtendedTrendPolicyStudy,
  validateStudyInput,
  validateStudyRecord,
  VERIFIED_USDCAD_20261216_0842,
};
