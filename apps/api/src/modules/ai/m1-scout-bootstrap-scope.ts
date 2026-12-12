/**
 * Scout-reliability bootstrap scoping.
 *
 * The DEMO_EARLY_TRANSITION_PROFESSIONAL phase bootstraps the Early
 * Transition pair/side scout reliability with outcomes recorded under the
 * configured scanner connection when the evaluated connection itself has
 * fewer than M1_PROVISIONAL_SCOUT_MIN_SAMPLES outcomes. That bootstrap is a
 * cold-start convenience INSIDE the verified DEMO environment. It must never
 * carry DEMO-recorded evidence into a LIVE connection's admission decision
 * (and never the reverse): account environments are independent evidence
 * domains. Both the evaluated connection and the bootstrap source must be
 * verified DEMO rows; anything else refuses the bootstrap and the evaluation
 * proceeds on connection-local evidence only.
 */
import type { DemoProfitabilityAccountScope } from './demo-profitability-reliability-gate';

export function demoScoutBootstrapAllowed(input: {
  targetAccountScope: DemoProfitabilityAccountScope | null;
  fallbackAccountScope: DemoProfitabilityAccountScope | null;
}): boolean {
  return input.targetAccountScope === 'DEMO' && input.fallbackAccountScope === 'DEMO';
}
