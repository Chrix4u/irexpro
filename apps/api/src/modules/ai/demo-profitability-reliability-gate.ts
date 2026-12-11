import type { M1TacticalRoute } from './m1-tactical-route';
import type { M1RoutePairSideReliabilityReason } from './m1-tactical-reliability';

export interface DemoProfitabilityPairSideReliability {
  eligible: boolean;
  reason: string;
}

/**
 * Verified broker account environment of the connection being evaluated.
 * - 'DEMO': broker row confirms account_type='DEMO' (the phase's own scope).
 * - 'LIVE': broker row confirms account_type='LIVE'; admission evidence must
 *   come from LIVE-only provenance and every veto must be LIVE-labelled.
 * - 'UNVERIFIED': lookup failed or the row is missing. The gate then keeps
 *   the more restrictive DEMO-phase veto semantics (fail-closed), and the
 *   scout bootstrap never runs for unverified connections.
 */
export type DemoProfitabilityAccountScope = 'DEMO' | 'LIVE' | 'UNVERIFIED';

export interface DemoProfitabilityReliabilityGateInput {
  m1Route: M1TacticalRoute;
  m1ReliabilityReason: M1RoutePairSideReliabilityReason | null;
  pairSideReliability: DemoProfitabilityPairSideReliability | null;
  accountScope?: DemoProfitabilityAccountScope;
}

export interface DemoProfitabilityReliabilityGateDecision {
  executable: boolean;
  blockers: string[];
  lossStreakVeto: boolean;
  degradedEarlyTransitionVeto: boolean;
  /** LIVE-only fail-closed cold-start veto (no connection-local scout evidence). */
  insufficientScoutEvidenceVeto: boolean;
}

const DEGRADED_EARLY_TRANSITION_REASONS = new Set([
  'WEAK_MEANINGFUL_EXPECTANCY',
  'RECENT_MEANINGFUL_DEGRADATION',
  'WEAK_PROVISIONAL_EXPECTANCY',
  'RECENT_PROVISIONAL_DEGRADATION',
]);

const INSUFFICIENT_SCOUT_EVIDENCE_REASON_PREFIX = 'INSUFFICIENT_';

export function evaluateDemoProfitabilityReliabilityGate(
  input: DemoProfitabilityReliabilityGateInput,
): DemoProfitabilityReliabilityGateDecision {
  // Account-environment labels: DEMO-phase blockers are only emitted for
  // verified DEMO connections (or when the scope could not be verified, in
  // which case the historical fail-closed DEMO veto semantics are kept so a
  // lookup failure can never weaken a veto). A verified LIVE connection
  // never carries DEMO-labelled restrictions and never inherits DEMO-phase
  // admission semantics.
  const liveScoped = input.accountScope === 'LIVE';
  const reliabilityBlockerPrefix = liveScoped ? 'M1_LIVE_' : 'M1_DEMO_';
  const lossStreakVeto = input.m1ReliabilityReason === 'EARLY_LOSS_STREAK';
  const degradedEarlyTransitionVeto =
    input.m1Route === 'M1_EARLY_TRANSITION' &&
    input.pairSideReliability?.eligible === false &&
    DEGRADED_EARLY_TRANSITION_REASONS.has(input.pairSideReliability.reason);
  // LIVE cold start: with cross-environment evidence excluded, a LIVE
  // connection may legitimately have no connection-local scout outcomes yet.
  // That must fail closed with an explicit LIVE-labelled veto instead of
  // silently passing the reliability gate (or inheriting DEMO evidence).
  const insufficientScoutEvidenceVeto =
    liveScoped &&
    input.m1Route === 'M1_EARLY_TRANSITION' &&
    input.pairSideReliability?.eligible === false &&
    input.pairSideReliability.reason.startsWith(INSUFFICIENT_SCOUT_EVIDENCE_REASON_PREFIX);

  const blockers: string[] = [];
  if (lossStreakVeto) {
    blockers.push(`${reliabilityBlockerPrefix}RELIABILITY_EARLY_LOSS_STREAK`);
  }
  if (degradedEarlyTransitionVeto) {
    blockers.push(`${reliabilityBlockerPrefix}EARLY_TRANSITION_PAIR_SIDE_DEGRADED`);
  }
  if (insufficientScoutEvidenceVeto) {
    blockers.push('M1_LIVE_SCOUT_EVIDENCE_INSUFFICIENT');
  }

  return {
    executable: blockers.length === 0,
    blockers,
    lossStreakVeto,
    degradedEarlyTransitionVeto,
    insufficientScoutEvidenceVeto,
  };
}
