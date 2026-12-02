/**
 * Fail-closed quarantine of unsuccessful reversal-family entry authorities
 * (2026-12-02 directive, section 2), corrected per independent review
 * finding 4 (2026-12-01).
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
 * semantics, in evaluation order:
 *
 *   1. QUARANTINED AUTHORITY PATHS ARE CHECKED FIRST and are ALWAYS blocked.
 *      The check runs against BOTH the ORIGINAL legacy authority path (the
 *      route that actually drives the signal — retained by the canonical
 *      admission/dispatch plan, never overwritten) AND the resolved path.
 *      A cross-strategy authorization can never revive or relabel a banned
 *      legacy route: the caller cannot hide the original route, and the only
 *      escape for a reversal-family entry is that the ORIGINAL route is not
 *      quarantined and the candidate executes under the new
 *      `CROSS_STRATEGY_ARBITRATION` authority path with a complete
 *      decision-time binding (see cross-strategy-authority.ts).
 *   2. Continuation-family entries are NOT blocked (different thesis, and
 *      the November continuation cohorts were the least-negative sleeves).
 *   3. Unknown/missing route evidence fails closed.
 *   4. The STRICT path requires an M1 M1_CONFIRMED_REVERSAL route label at
 *      decision time, no relaxed confirmation mechanism, AND a POSITIVE
 *      whitelist of trusted authority paths (PRIMARY_PLAN_B /
 *      HIGH_CONVICTION_RESCUE). Unknown or unlisted authority paths never
 *      pass just because they are not on the quarantine list.
 *   5. The new cross-strategy authority passes only when the execution
 *      authority path is exactly CROSS_STRATEGY_ARBITRATION with the bound
 *      authorization present AND the ORIGINAL legacy route is neither a
 *      quarantined path nor carrying active legacy concessions
 *      (instrument/direction/family/account/snapshot-fingerprint/
 *      decision-time binding validated upstream).
 *
 * The ORIGINAL pilot algorithms stay available for research evidence (their
 * assessments continue to be recorded); only their EXECUTION authority is
 * revoked. Historical evidence and protective management of existing
 * positions (exit services) are untouched.
 *
 * The quarantine is ON BY DEFAULT in code — it is the intended production
 * posture, not an opt-in experiment. There is no env flag to disable it.
 */

import type { CrossStrategyAuthorityBinding } from './cross-strategy-authority';
import { CROSS_STRATEGY_AUTHORITY_PATH } from './cross-strategy-authority';

export const REVERSAL_ENTRY_QUARANTINE_ARTIFACT = 'reversal-entry-quarantine-v2';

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

/**
 * POSITIVE whitelist of authority paths trusted to execute a reversal-family
 * entry on the strict path (decision-time M1_CONFIRMED_REVERSAL timing, no
 * relaxed confirmation). A path NOT on this list and NOT the new
 * cross-strategy authority path is untrusted for reversal-family execution,
 * even though it is not explicitly quarantined — unknown authority fails
 * closed (independent review finding 4).
 */
export const STRICT_REVERSAL_AUTHORITY_PATHS: ReadonlySet<string> = new Set([
  'PRIMARY_PLAN_B',
  'HIGH_CONVICTION_RESCUE',
]);

const QUARANTINED_SET: ReadonlySet<string> = new Set(QUARANTINED_AUTHORITY_PATHS);

export type ReversalEntryQuarantineReason =
  | 'NOT_APPLICABLE_CONTINUATION'
  | 'QUARANTINED_AUTHORITY_PATH'
  | 'REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL'
  | 'RELAXED_CONFIRMATION_PATH'
  | 'UNTRUSTED_AUTHORITY_PATH'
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
  /** The RESOLVED execution authority path (cross-strategy when bound). */
  executionAuthorityPath: string | null;
  /** The ORIGINAL legacy authority path retained for precedence checks. */
  originalExecutionAuthorityPath: string | null;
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
  /** The ORIGINAL legacy execution authority path actually driving the signal. */
  originalExecutionAuthorityPath: string | null;
  /** Resolved execution authority path (CROSS_STRATEGY_ARBITRATION when bound). */
  executionAuthorityPath: string | null;
  /** PRIMARY reversal-timing bridge used (reversal label with M1 continuation timing). */
  reversalTimingBridge: boolean;
  /** EARLY_TRANSITION fallback tier selected (e.g. QUALIFIED/RECOVERY_PROBE). */
  earlyTransitionFallbackTier: string | null;
  /**
   * Cross-strategy authority binding. This is the ONLY way the new
   * arbitration authority may pass the quarantine, and it is only valid for
   * the dedicated CROSS_STRATEGY_ARBITRATION authority path — never for a
   * quarantined legacy path and never as a relabel of one.
   */
  crossStrategyAuthorization: CrossStrategyAuthorityBinding | null;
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
    | 'originalExecutionAuthorityPath'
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
    originalExecutionAuthorityPath: input.originalExecutionAuthorityPath,
    crossStrategyDecisionId: input.crossStrategyAuthorization?.decisionId ?? null,
    researchEvidencePreserved: true as const,
    bypassesBrokerRisk: false as const,
    bypassesModelAdmission: false as const,
    modifiesOpenPositions: false as const,
  };

  const path = input.executionAuthorityPath;
  // The ORIGINAL legacy route cannot be hidden by a cross-strategy relabel:
  // quarantine precedence evaluates it independently of the resolved path.
  const originalPath = input.originalExecutionAuthorityPath;
  const quarantinedPath =
    originalPath != null && QUARANTINED_SET.has(originalPath)
      ? originalPath
      : path != null && QUARANTINED_SET.has(path)
        ? path
        : null;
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

  // --- Rule 1 (finding 4; second review): quarantined authority paths are
  // ALWAYS blocked, evaluated BEFORE any cross-strategy authorization and
  // against BOTH the original and the resolved path. A direction-only
  // authorization must never revive or relabel a banned legacy authority
  // path, and the caller cannot hide the banned route.
  if (quarantinedPath != null) {
    return {
      ...base,
      blocked: true,
      reason: 'QUARANTINED_AUTHORITY_PATH',
      quarantinedPath,
    };
  }

  // --- The new cross-strategy authority path with a COMPLETE binding is the
  // intended rehabilitation route (never reachable with a quarantined
  // ORIGINAL or resolved path, which was already blocked above, and never
  // reachable while legacy concessions drive the signal — the binder
  // refuses those before a binding can exist). Defense in depth: an active
  // reversal timing bridge still fails closed here.
  if (
    path === CROSS_STRATEGY_AUTHORITY_PATH &&
    originalPath !== CROSS_STRATEGY_AUTHORITY_PATH &&
    input.crossStrategyAuthorization != null &&
    input.crossStrategyAuthorization.authorityPath === CROSS_STRATEGY_AUTHORITY_PATH &&
    !input.reversalTimingBridge
  ) {
    return {
      ...base,
      blocked: false,
      reason: 'CROSS_STRATEGY_AUTHORIZED',
      quarantinedPath: null,
    };
  }

  // Fail closed on unknown/missing route evidence.
  if (
    input.m1Route !== 'M1_CONFIRMED_REVERSAL' &&
    input.m1Route !== 'M1_TREND_CONTINUATION' &&
    input.m1Route !== 'M1_EARLY_TRANSITION' &&
    input.m1Route !== 'ABSTAIN'
  ) {
    return {
      ...base,
      blocked: true,
      reason: 'INSUFFICIENT_EVIDENCE_FAIL_CLOSED',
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

  // --- Rule 4 (finding 4): POSITIVE whitelist. The strict path only passes
  // on a trusted, explicitly reviewed authority path; unknown or unlisted
  // paths (including null) fail closed.
  if (path == null || !STRICT_REVERSAL_AUTHORITY_PATHS.has(path)) {
    return {
      ...base,
      blocked: true,
      reason: 'UNTRUSTED_AUTHORITY_PATH',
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
