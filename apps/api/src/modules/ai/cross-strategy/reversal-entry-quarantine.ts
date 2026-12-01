/**
 * Fail-closed quarantine of unsuccessful reversal-family entry authorities
 * (2026-12-02 directive, section 2).
 *
 * The November 2026 evidence (independently reproduced corpus: net-basis PF
 * 0.6348; owner-supplied private audit: reversal cohort net-basis PF ~0.537)
 * showed that reversal entries executed WITHOUT sufficient market
 * confirmation — above all the standing, unmetered
 * `DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE` path — destroyed account value.
 *
 * This module is the single quarantine boundary applied by the scheduler to
 * EVERY path that could authorize a reversal-family entry
 * (CONFIRMED_REVERSAL or EARLY_TRANSITION strategy routes). Fail-closed
 * semantics:
 *
 *   - Continuation-family entries are NOT blocked (different thesis, and the
 *     November continuation cohorts were the least-negative sleeves).
 *   - Reversal-family entries are blocked unless ONE of:
 *       a) the cross-strategy arbiter explicitly authorized the decision
 *          (requires the feature flag, structural confirmation and all
 *          arbitration rules), or
 *       b) the entry rides the strict path: PRIMARY_PLAN_B /
 *          HIGH_CONVICTION_RESCUE authority WITH M1 route
 *          M1_CONFIRMED_REVERSAL at decision time and NO relaxed
 *          confirmation mechanism (no timing bridge, no pilot artifact).
 *   - Unknown or missing evidence is treated as insufficient confirmation:
 *     the entry is blocked, never waved through.
 *   - The ORIGINAL pilot algorithms stay available for research evidence
 *     (their assessments continue to be recorded); only their EXECUTION
 *     authority is revoked. Historical evidence and protective management of
 *     existing positions (exit services) are untouched.
 *
 * The quarantine is ON BY DEFAULT in code — it is the intended production
 * posture, not an opt-in experiment. There is no env flag to disable it; the
 * only path past it is the cross-strategy authority above.
 */

export const REVERSAL_ENTRY_QUARANTINE_ARTIFACT = 'reversal-entry-quarantine-v1';

/**
 * Every authority artifact/path that historically permitted reversal-family
 * execution without a decision-time M1 confirmed-reversal route. Kept as an
 * explicit registry so new pilots must deliberately register (and justify)
 * rather than inherit authority implicitly. The extension-exhaustion scout
 * is NOT listed: it requires M1 continuation timing, so it is a continuation
 * thesis outside this quarantine's scope.
 */
export const QUARANTINED_AUTHORITY_PATHS: readonly string[] = Object.freeze([
  'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
  'DEMO_ADVISORY_REVERSAL_EARLY_ENTRY_PILOT',
  'DEMO_EXPERT_COUNTER_ENTRY_PILOT',
  'DEMO_ALTERNATIVE_TIMING_TRIAL',
  'CONFIRMED_REVERSAL_CROSS_SLEEVE_CANARY',
  'M5_EARLY_TRANSITION_HANDOFF',
]);

const QUARANTINED_SET: ReadonlySet<string> = new Set(QUARANTINED_AUTHORITY_PATHS);

export type ReversalEntryQuarantineReason =
  | 'NOT_APPLICABLE_CONTINUATION'
  | 'QUARANTINED_AUTHORITY_PATH'
  | 'REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL'
  | 'RELAXED_CONFIRMATION_PATH'
  | 'INSUFFICIENT_EVIDENCE_FAIL_CLOSED'
  | 'CROSS_STRATEGY_AUTHORIZED'
  | 'STRICT_M1_CONFIRMED_REVERSAL_ALLOWED';

export interface ReversalEntryQuarantineDecision {
  artifact: typeof REVERSAL_ENTRY_QUARANTINE_ARTIFACT;
  /** True when the reversal-family entry must NOT execute. */
  blocked: boolean;
  reason: ReversalEntryQuarantineReason;
  strategyRoute: string | null;
  m1Route: string;
  executionAuthorityPath: string | null;
  quarantinedPath: string | null;
  crossStrategyDecisionId: string | null;
  /** Research evidence of the original evaluators is preserved either way. */
  researchEvidencePreserved: true;
  bypassesBrokerRisk: false;
  bypassesModelAdmission: false;
  modifiesOpenPositions: false;
}

export interface ReversalEntryQuarantineInput {
  /** Plan-B strategy route at decision time (CONFIRMED_REVERSAL / EARLY_TRANSITION / TREND_CONTINUATION / null). */
  strategyRoute: string | null;
  /** M1 tactical route at decision time (the strict confirmation standard). */
  m1Route: string;
  /** Resolved execution authority path (scheduler metadata expression). */
  executionAuthorityPath: string | null;
  /** PRIMARY reversal-timing bridge used (reversal label with M1 continuation timing). */
  reversalTimingBridge: boolean;
  /** EARLY_TRANSITION fallback tier selected (e.g. QUALIFIED/RECOVERY_PROBE). */
  earlyTransitionFallbackTier: string | null;
  /** Cross-strategy arbitration authorization, when the feature is enabled. */
  crossStrategyAuthorization: {
    authorized: boolean;
    decisionId: string;
    decision: 'BUY' | 'SELL';
  } | null;
}

function isReversalFamilyStrategyRoute(route: string | null): boolean {
  return route === 'CONFIRMED_REVERSAL' || route === 'EARLY_TRANSITION';
}

function isContinuationFallbackTier(path: string | null): boolean {
  return path === 'BOOTSTRAP_CONTINUATION' || path === 'QUALIFIED_CONTINUATION';
}

export function evaluateReversalEntryQuarantine(
  input: ReversalEntryQuarantineInput,
): ReversalEntryQuarantineDecision {
  const base: Pick<
    ReversalEntryQuarantineDecision,
    | 'artifact'
    | 'strategyRoute'
    | 'm1Route'
    | 'executionAuthorityPath'
    | 'crossStrategyDecisionId'
    | 'researchEvidencePreserved'
    | 'bypassesBrokerRisk'
    | 'bypassesModelAdmission'
    | 'modifiesOpenPositions'
  > = {
    artifact: REVERSAL_ENTRY_QUARANTINE_ARTIFACT,
    strategyRoute: input.strategyRoute,
    m1Route: input.m1Route,
    executionAuthorityPath: input.executionAuthorityPath,
    crossStrategyDecisionId: input.crossStrategyAuthorization?.decisionId ?? null,
    researchEvidencePreserved: true as const,
    bypassesBrokerRisk: false as const,
    bypassesModelAdmission: false as const,
    modifiesOpenPositions: false as const,
  };

  const path = input.executionAuthorityPath;
  const quarantinedPath = path != null && QUARANTINED_SET.has(path) ? path : null;
  const reversalFamily =
    isReversalFamilyStrategyRoute(input.strategyRoute) ||
    quarantinedPath != null ||
    (input.earlyTransitionFallbackTier != null &&
      !isContinuationFallbackTier(input.earlyTransitionFallbackTier) &&
      /EARLY_TRANSITION|RECOVERY|TRANSITION|SCOUT/i.test(input.earlyTransitionFallbackTier));

  // Continuation thesis: not this quarantine's scope.
  if (!reversalFamily) {
    return {
      ...base,
      blocked: false,
      reason: 'NOT_APPLICABLE_CONTINUATION',
      quarantinedPath: null,
    };
  }

  // The new cross-strategy authority is the intended rehabilitation path.
  if (input.crossStrategyAuthorization?.authorized === true) {
    return {
      ...base,
      blocked: false,
      reason: 'CROSS_STRATEGY_AUTHORIZED',
      quarantinedPath,
    };
  }

  // Fail closed on unknown/missing evidence.
  if (input.m1Route !== 'M1_CONFIRMED_REVERSAL' && input.m1Route !== 'M1_TREND_CONTINUATION' && input.m1Route !== 'M1_EARLY_TRANSITION' && input.m1Route !== 'ABSTAIN') {
    return {
      ...base,
      blocked: true,
      reason: 'INSUFFICIENT_EVIDENCE_FAIL_CLOSED',
      quarantinedPath,
    };
  }

  // Explicitly quarantined authority paths never execute reversal entries.
  if (quarantinedPath != null) {
    return {
      ...base,
      blocked: true,
      reason: 'QUARANTINED_AUTHORITY_PATH',
      quarantinedPath,
    };
  }

  // The core November lesson: reversal execution without decision-time M1
  // confirmed-reversal timing (ABSTAIN / continuation / early-transition
  // labels, including the reversal timing bridge and the early-transition
  // bridge) is blocked.
  if (input.m1Route !== 'M1_CONFIRMED_REVERSAL') {
    return {
      ...base,
      blocked: true,
      reason: 'REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL',
      quarantinedPath,
    };
  }

  // Defense in depth: relaxed confirmation mechanisms are blocked even when
  // the M1 label happens to be confirmed.
  if (input.reversalTimingBridge) {
    return {
      ...base,
      blocked: true,
      reason: 'RELAXED_CONFIRMATION_PATH',
      quarantinedPath,
    };
  }

  return {
    ...base,
    blocked: false,
    reason: 'STRICT_M1_CONFIRMED_REVERSAL_ALLOWED',
    quarantinedPath: null,
  };
}
