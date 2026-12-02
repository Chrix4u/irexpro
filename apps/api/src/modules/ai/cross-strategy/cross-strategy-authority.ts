/**
 * Cross-strategy execution authority binding (independent review finding 4,
 * 2026-12-01; reworked per the SECOND independent review, 2026-12-02).
 *
 * The arbitration engine's `authorized: true` verdict alone is NOT execution
 * authority. Before any entry may ride the new cross-strategy authority, the
 * decision must be BOUND at decision time to:
 *
 *   - the EXACT approved DEMO owner+connection scope (config-pinned
 *     `IREXPRO_CROSS_STRATEGY_DEMO_USER_ID` +
 *     `IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID`) whose broker
 *     connection row is owned by this exact user, is an explicit DEMO
 *     account, is CURRENTLY CONNECTED, carries a credential generation, and
 *     has broker-native market data — PAPER (paper-provider simulation),
 *     LIVE, disconnected and unresolvable connections never bind, fail
 *     closed;
 *   - the exact instrument and direction of the candidate being authorized;
 *   - the exact immutable snapshot fingerprint all six evaluators consumed;
 *   - the strategy family the arbiter selected AND the family of the actual
 *     admission geometry (a continuation recommendation can never relabel a
 *     legacy reversal — exact family match required);
 *   - a decision time within one M1 slot of the authorization attempt
 *     measured against the REAL clock (a stale authorization can never be
 *     replayed later);
 *   - a signal that is NOT driven by any legacy alternate trial, timing
 *     bridge, professional fallback tier, M5 early-transition handoff or
 *     extension-exhaustion scout (those legacy concessions stay on their own
 *     authority paths — the new authority never relabels them);
 *   - the persisted authority path `CROSS_STRATEGY_ARBITRATION`.
 *
 * The binding is a pure value object: it grants nothing by itself. It is the
 * single authoritative strategy-to-order execution contract input consumed by
 * the scheduler persist/submit paths, the reversal-entry quarantine and — via
 * the persisted decision record — re-verified at the actual final broker
 * dispatch boundary (see execution/orchestration/strategy-execution-contract
 * .service.ts). A direction-only authorization can never revive the
 * quarantined legacy authority paths.
 */

import type { CrossStrategyArbitrationDecision } from './cross-strategy-arbiter';

export const CROSS_STRATEGY_AUTHORITY_ARTIFACT = 'cross-strategy-authority-v2';
/** The single new execution authority path created by this workstream. */
export const CROSS_STRATEGY_AUTHORITY_PATH = 'CROSS_STRATEGY_ARBITRATION';
/**
 * One M1 decision slot: an arbitration authorization older than this is
 * stale and can never authorize a later entry, submit or dispatch.
 */
export const MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS = 90_000;

export interface VerifiedBrokerScope {
  /** account_type from the owning broker_connections row. */
  accountType: 'DEMO' | 'LIVE' | 'UNKNOWN';
  /** True when the connection row was found and owned by the exact user. */
  ownerVerified: boolean;
  /** CURRENT broker_connections.status at scope resolution time. */
  connectionStatus: string | null;
  /** Monotonic credential rotation generation (rotation fences rebinds). */
  credentialGeneration: number | null;
  /** Market-data authority at decision time (paper simulation never binds). */
  marketDataAuthority: 'BROKER_NATIVE' | 'OTHER';
  /**
   * The connection's CURRENT broker-native account identity
   * (broker_connections.account_id) at scope resolution time — recorded in
   * the binding and re-verified EXACTLY at the final dispatch boundary
   * (third independent review, 2026-12-02): a repointed native account
   * fences the dispatch. Null = unproven (fails closed at dispatch).
   */
  nativeAccountId: string | null;
  /** Machine-readable reason the scope failed (null when verified). */
  reason: string | null;
}

/**
 * The EXACT approved cross-strategy DEMO scope: both config values must be
 * set and must match the candidate's user + broker connection. This is what
 * keeps the global feature flag from gating candidates outside the approved
 * DEMO owner+connection scope (LIVE/PAPER/unapproved connections keep their
 * legacy path behavior; the arbitration stays shadow evidence for them).
 */
export interface ApprovedCrossStrategyScope {
  userId: string;
  brokerConnectionId: string;
}

/** Strategy family of the ACTUAL admission geometry driving the signal. */
export type CrossStrategyAdmissionFamily =
  | 'TREND_CONTINUATION'
  | 'CONFIRMED_REVERSAL'
  | 'EARLY_TRANSITION'
  | 'UNKNOWN';

export interface CrossStrategyAuthorityBinding {
  artifact: typeof CROSS_STRATEGY_AUTHORITY_ARTIFACT;
  authorityPath: typeof CROSS_STRATEGY_AUTHORITY_PATH;
  decisionId: string;
  decision: 'BUY' | 'SELL';
  selectedFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL';
  /** The family of the actual admission geometry (must equal selectedFamily). */
  admissionFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL';
  instrument: string;
  snapshotFingerprint: string;
  decisionTime: string;
  authorizedAt: string;
  brokerConnectionId: string;
  userId: string;
  /** Credential generation observed at bind time (rotation fences rebinds). */
  credentialGeneration: number;
  /** Trading-session authority generation at bind time (null when unbound). */
  sessionAuthorityGeneration: number | null;
  /**
   * The broker-native account identity observed at bind time — re-verified
   * EXACTLY at the final dispatch boundary (a repointed native account
   * fences the dispatch; null never binds past the boundary).
   */
  nativeAccountId: string | null;
  /**
   * The ORIGINAL legacy execution authority path retained for quarantine
   * precedence — never overwritten by the resolved cross-strategy path.
   */
  originalExecutionAuthorityPath: string | null;
  scope: {
    accountType: 'DEMO';
    ownerVerified: true;
    marketDataAuthority: 'BROKER_NATIVE';
    connectionStatus: 'CONNECTED';
  };
  /** Always false: the binding itself still passes every downstream gate. */
  bypassesBrokerRisk: false;
  bypassesRiskAuthorization: false;
  modifiesOpenPositions: false;
  /** Always false: legacy concessions can never drive a bound signal. */
  legacyConcessionsActive: false;
}

export type CrossStrategyAuthorityRefusalReason =
  | 'SCOPE_NOT_VERIFIED_DEMO'
  | 'SCOPE_LIVE_CONNECTION'
  | 'SCOPE_PAPER_SIMULATION'
  | 'SCOPE_NOT_CONNECTED'
  | 'SCOPE_NOT_APPROVED_OWNER_CONNECTION'
  | 'CREDENTIAL_GENERATION_UNAVAILABLE'
  | 'ARBITRATION_NOT_AUTHORIZED'
  | 'ARBITRATION_ABSTAINED'
  | 'INSTRUMENT_MISMATCH'
  | 'DIRECTION_MISMATCH'
  | 'FAMILY_MISSING'
  | 'FAMILY_MISMATCH'
  | 'LEGACY_CONCESSIONS_ACTIVE'
  | 'FAIL_CLOSED_REASONS_PRESENT'
  | 'STALE_AUTHORIZATION'
  | 'INVALID_DECISION_TIME';

export interface CrossStrategyAuthorityBindingResult {
  binding: CrossStrategyAuthorityBinding | null;
  reason: CrossStrategyAuthorityRefusalReason | null;
}

/** True when ANY legacy concession flag drives the actual signal. */
export function isLegacyConcessionActive(concessions: {
  alternateTrialEligible: boolean;
  professionalM1Fallback: boolean;
  m5EarlyTransitionHandoff: boolean;
  extensionExhaustionScout: boolean;
  reversalTimingBridge: boolean;
}): boolean {
  return (
    concessions.alternateTrialEligible ||
    concessions.professionalM1Fallback ||
    concessions.m5EarlyTransitionHandoff ||
    concessions.extensionExhaustionScout ||
    concessions.reversalTimingBridge
  );
}

/**
 * Derive the strategy family of the ACTUAL admission geometry (the Plan-B
 * strategy route first, then the M1 tactical route). The arbitration's
 * selectedFamily must match this EXACTLY — a continuation recommendation can
 * never relabel a reversal admission (second independent review).
 */
export function deriveCrossStrategyAdmissionFamily(input: {
  strategyRoute: string | null;
  m1Route: string;
}): CrossStrategyAdmissionFamily {
  if (input.strategyRoute === 'TREND_CONTINUATION') return 'TREND_CONTINUATION';
  if (input.strategyRoute === 'CONFIRMED_REVERSAL') return 'CONFIRMED_REVERSAL';
  if (input.strategyRoute === 'EARLY_TRANSITION') return 'EARLY_TRANSITION';
  if (input.m1Route === 'M1_TREND_CONTINUATION') return 'TREND_CONTINUATION';
  if (input.m1Route === 'M1_CONFIRMED_REVERSAL') return 'CONFIRMED_REVERSAL';
  if (input.m1Route === 'M1_EARLY_TRANSITION') return 'EARLY_TRANSITION';
  return 'UNKNOWN';
}

/**
 * Bind an arbitration decision to the exact candidate/scope, or refuse with a
 * machine-readable reason. Pure function; no I/O, no order side effects.
 */
export function bindCrossStrategyAuthorization(input: {
  decision: CrossStrategyArbitrationDecision | null;
  candidate: { instrument: string; direction: 'BUY' | 'SELL' };
  scope: VerifiedBrokerScope;
  /** Config-approved exact DEMO owner+connection scope (null = not approved). */
  approvedScope: ApprovedCrossStrategyScope | null;
  /** The ORIGINAL legacy authority path retained for the quarantine record. */
  originalExecutionAuthorityPath: string | null;
  /** Family of the actual admission geometry driving the signal. */
  admissionFamily: CrossStrategyAdmissionFamily;
  /** Legacy concession flags — any active flag refuses the binding. */
  legacyConcessions: {
    alternateTrialEligible: boolean;
    professionalM1Fallback: boolean;
    m5EarlyTransitionHandoff: boolean;
    extensionExhaustionScout: boolean;
    reversalTimingBridge: boolean;
  };
  /** Trading-session authority generation at bind time (null when unbound). */
  sessionAuthorityGeneration: number | null;
  userId: string;
  brokerConnectionId: string;
  now: Date;
}): CrossStrategyAuthorityBindingResult {
  const { decision, scope } = input;

  // --- Exact approved DEMO owner+connection scope (fail closed). ----------
  if (!input.approvedScope) {
    return { binding: null, reason: 'SCOPE_NOT_APPROVED_OWNER_CONNECTION' };
  }
  if (
    input.approvedScope.userId !== input.userId ||
    input.approvedScope.brokerConnectionId !== input.brokerConnectionId
  ) {
    return { binding: null, reason: 'SCOPE_NOT_APPROVED_OWNER_CONNECTION' };
  }
  if (!scope.ownerVerified) {
    return { binding: null, reason: 'SCOPE_NOT_VERIFIED_DEMO' };
  }
  if (scope.accountType === 'LIVE') {
    return { binding: null, reason: 'SCOPE_LIVE_CONNECTION' };
  }
  if (scope.accountType !== 'DEMO') {
    return { binding: null, reason: 'SCOPE_NOT_VERIFIED_DEMO' };
  }
  if (scope.marketDataAuthority !== 'BROKER_NATIVE') {
    return { binding: null, reason: 'SCOPE_PAPER_SIMULATION' };
  }
  if (scope.connectionStatus !== 'CONNECTED') {
    return { binding: null, reason: 'SCOPE_NOT_CONNECTED' };
  }
  if (scope.credentialGeneration == null || !Number.isFinite(scope.credentialGeneration)) {
    return { binding: null, reason: 'CREDENTIAL_GENERATION_UNAVAILABLE' };
  }

  if (!decision) {
    return { binding: null, reason: 'ARBITRATION_NOT_AUTHORIZED' };
  }
  if (!decision.authorized || decision.decision === 'ABSTAIN') {
    return { binding: null, reason: 'ARBITRATION_NOT_AUTHORIZED' };
  }
  if (decision.failClosedReasons.length > 0) {
    return { binding: null, reason: 'FAIL_CLOSED_REASONS_PRESENT' };
  }
  if (
    decision.selectedFamily !== 'TREND_CONTINUATION' &&
    decision.selectedFamily !== 'CONFIRMED_REVERSAL'
  ) {
    return { binding: null, reason: 'FAMILY_MISSING' };
  }
  if (decision.instrument !== input.candidate.instrument) {
    return { binding: null, reason: 'INSTRUMENT_MISMATCH' };
  }
  if (decision.decision !== input.candidate.direction) {
    return { binding: null, reason: 'DIRECTION_MISMATCH' };
  }

  // --- Exact family/geometry match: a continuation recommendation can
  // never relabel a reversal admission (and vice versa), and an
  // early-transition admission never matches the confirmed-reversal
  // arbitration family.
  if (input.admissionFamily === 'UNKNOWN') {
    return { binding: null, reason: 'FAMILY_MISSING' };
  }
  if (decision.selectedFamily !== input.admissionFamily) {
    return { binding: null, reason: 'FAMILY_MISMATCH' };
  }

  // --- Legacy concessions can never be relabeled with the new authority:
  // if an alternate trial, timing bridge, fallback tier, M5 handoff or scout
  // drives the actual signal, that signal stays on its own (possibly
  // quarantined) legacy path.
  if (isLegacyConcessionActive(input.legacyConcessions)) {
    return { binding: null, reason: 'LEGACY_CONCESSIONS_ACTIVE' };
  }

  const decisionMs = Date.parse(decision.decisionTime);
  if (!Number.isFinite(decisionMs)) {
    return { binding: null, reason: 'INVALID_DECISION_TIME' };
  }
  const ageMs = input.now.getTime() - decisionMs;
  if (ageMs < 0 || ageMs > MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS) {
    return { binding: null, reason: 'STALE_AUTHORIZATION' };
  }

  return {
    binding: {
      artifact: CROSS_STRATEGY_AUTHORITY_ARTIFACT,
      authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      decisionId: decision.decisionId,
      decision: decision.decision,
      selectedFamily: decision.selectedFamily,
      admissionFamily: input.admissionFamily,
      instrument: decision.instrument,
      snapshotFingerprint: decision.snapshotFingerprint,
      decisionTime: decision.decisionTime,
      authorizedAt: input.now.toISOString(),
      brokerConnectionId: input.brokerConnectionId,
      userId: input.userId,
      credentialGeneration: scope.credentialGeneration,
      sessionAuthorityGeneration: input.sessionAuthorityGeneration,
      nativeAccountId: scope.nativeAccountId,
      originalExecutionAuthorityPath: input.originalExecutionAuthorityPath,
      scope: {
        accountType: 'DEMO',
        ownerVerified: true,
        marketDataAuthority: 'BROKER_NATIVE',
        connectionStatus: 'CONNECTED',
      },
      bypassesBrokerRisk: false,
      bypassesRiskAuthorization: false,
      modifiesOpenPositions: false,
      legacyConcessionsActive: false,
    },
    reason: null,
  };
}
