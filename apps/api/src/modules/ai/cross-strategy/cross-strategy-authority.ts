/**
 * Cross-strategy execution authority binding (independent review finding 4,
 * 2026-12-01).
 *
 * The arbitration engine's `authorized: true` verdict alone is NOT execution
 * authority. Before any entry may ride the new cross-strategy authority, the
 * decision must be BOUND at decision time to:
 *
 *   - a verified, explicit DEMO account (the broker connection row owned by
 *     this exact user with account_type = DEMO and broker-native market
 *     data) — PAPER (paper-provider simulation) and LIVE connections never
 *     bind, fail closed;
 *   - the exact instrument and direction of the candidate being authorized;
 *   - the exact immutable snapshot fingerprint all six evaluators consumed;
 *   - the strategy family the arbiter selected;
 *   - a decision time within one M1 slot of the authorization attempt
 *     (a stale authorization can never be replayed later);
 *   - the persisted authority path `CROSS_STRATEGY_ARBITRATION`.
 *
 * The binding is a pure value object: it grants nothing by itself. The
 * scheduler and the submit path use it as the ONLY way the new authority may
 * flow into execution, and the reversal-entry quarantine accepts the new
 * authority path exclusively through a binding produced here. A direction-only
 * authorization can never revive the quarantined legacy authority paths.
 */

import type { CrossStrategyArbitrationDecision } from './cross-strategy-arbiter';

export const CROSS_STRATEGY_AUTHORITY_ARTIFACT = 'cross-strategy-authority-v1';
/** The single new execution authority path created by this workstream. */
export const CROSS_STRATEGY_AUTHORITY_PATH = 'CROSS_STRATEGY_ARBITRATION';
/**
 * One M1 decision slot: an arbitration authorization older than this is
 * stale and can never authorize a later entry.
 */
export const MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS = 90_000;

export interface VerifiedBrokerScope {
  /** account_type from the owning broker_connections row. */
  accountType: 'DEMO' | 'LIVE' | 'UNKNOWN';
  /** True when the connection row was found and owned by the exact user. */
  ownerVerified: boolean;
  /** Market-data authority at decision time (paper simulation never binds). */
  marketDataAuthority: 'BROKER_NATIVE' | 'OTHER';
  /** Machine-readable reason the scope failed (null when verified). */
  reason: string | null;
}

export interface CrossStrategyAuthorityBinding {
  artifact: typeof CROSS_STRATEGY_AUTHORITY_ARTIFACT;
  authorityPath: typeof CROSS_STRATEGY_AUTHORITY_PATH;
  decisionId: string;
  decision: 'BUY' | 'SELL';
  selectedFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL';
  instrument: string;
  snapshotFingerprint: string;
  decisionTime: string;
  authorizedAt: string;
  brokerConnectionId: string;
  userId: string;
  scope: {
    accountType: 'DEMO';
    ownerVerified: true;
    marketDataAuthority: 'BROKER_NATIVE';
  };
  /** Always false: the binding itself still passes every downstream gate. */
  bypassesBrokerRisk: false;
  bypassesRiskAuthorization: false;
  modifiesOpenPositions: false;
}

export type CrossStrategyAuthorityRefusalReason =
  | 'SCOPE_NOT_VERIFIED_DEMO'
  | 'SCOPE_LIVE_CONNECTION'
  | 'SCOPE_PAPER_SIMULATION'
  | 'ARBITRATION_NOT_AUTHORIZED'
  | 'ARBITRATION_ABSTAINED'
  | 'INSTRUMENT_MISMATCH'
  | 'DIRECTION_MISMATCH'
  | 'FAMILY_MISSING'
  | 'FAIL_CLOSED_REASONS_PRESENT'
  | 'STALE_AUTHORIZATION'
  | 'INVALID_DECISION_TIME';

export interface CrossStrategyAuthorityBindingResult {
  binding: CrossStrategyAuthorityBinding | null;
  reason: CrossStrategyAuthorityRefusalReason | null;
}

/**
 * Bind an arbitration decision to the exact candidate/scope, or refuse with a
 * machine-readable reason. Pure function; no I/O, no order side effects.
 */
export function bindCrossStrategyAuthorization(input: {
  decision: CrossStrategyArbitrationDecision | null;
  candidate: { instrument: string; direction: 'BUY' | 'SELL' };
  scope: VerifiedBrokerScope;
  userId: string;
  brokerConnectionId: string;
  now: Date;
}): CrossStrategyAuthorityBindingResult {
  const { decision, scope } = input;

  // --- Exact DEMO scope (PAPER/LIVE/unknown never bind). --------------------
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
      instrument: decision.instrument,
      snapshotFingerprint: decision.snapshotFingerprint,
      decisionTime: decision.decisionTime,
      authorizedAt: input.now.toISOString(),
      brokerConnectionId: input.brokerConnectionId,
      userId: input.userId,
      scope: {
        accountType: 'DEMO',
        ownerVerified: true,
        marketDataAuthority: 'BROKER_NATIVE',
      },
      bypassesBrokerRisk: false,
      bypassesRiskAuthorization: false,
      modifiesOpenPositions: false,
    },
    reason: null,
  };
}
