/**
 * Reversal-entry quarantine spec: every quarantined authority path, the
 * strict-allowed path, cross-strategy authorization and fail-closed
 * semantics on unknown evidence.
 */
import {
  evaluateReversalEntryQuarantine,
  QUARANTINED_AUTHORITY_PATHS,
  REVERSAL_ENTRY_QUARANTINE_ARTIFACT,
} from './reversal-entry-quarantine';

const baseInput = {
  strategyRoute: null as string | null,
  m1Route: 'ABSTAIN',
  executionAuthorityPath: null as string | null,
  reversalTimingBridge: false,
  earlyTransitionFallbackTier: null as string | null,
  crossStrategyAuthorization: null as {
    authorized: boolean;
    decisionId: string;
    decision: 'BUY' | 'SELL';
  } | null,
};

describe('continuation-family entries are not quarantined', () => {
  it('allows TREND_CONTINUATION routes and continuation fallback tiers', () => {
    expect(
      evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'TREND_CONTINUATION',
        m1Route: 'M1_TREND_CONTINUATION',
        executionAuthorityPath: 'PRIMARY_PLAN_B',
      }),
    ).toMatchObject({ blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' });

    expect(
      evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'TREND_CONTINUATION',
        m1Route: 'M1_TREND_CONTINUATION',
        executionAuthorityPath: 'BOOTSTRAP_CONTINUATION',
      }),
    ).toMatchObject({ blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' });

    expect(
      evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'TREND_CONTINUATION',
        m1Route: 'M1_TREND_CONTINUATION',
        executionAuthorityPath: 'QUALIFIED_CONTINUATION',
      }),
    ).toMatchObject({ blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' });
  });
});

describe('every identified reversal-family pilot path is quarantined', () => {
  it.each(QUARANTINED_AUTHORITY_PATHS)('blocks authority path %s', (path) => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'ABSTAIN',
      executionAuthorityPath: path,
    });
    expect(decision.blocked).toBe(true);
    expect(decision.quarantinedPath).toBe(path);
    expect(decision.reason).toBe('QUARANTINED_AUTHORITY_PATH');
    expect(decision.researchEvidencePreserved).toBe(true);
    expect(decision.bypassesBrokerRisk).toBe(false);
    expect(decision.modifiesOpenPositions).toBe(false);
  });

  it('blocks the reversal timing bridge (CONFIRMED_REVERSAL label, M1 continuation timing)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_TREND_CONTINUATION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
      reversalTimingBridge: true,
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks the early-transition timing bridge (unanimous experts cannot substitute confirmation)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks HIGH_CONVICTION_RESCUE of the EARLY_TRANSITION sleeve without confirmed timing', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'EARLY_TRANSITION',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'HIGH_CONVICTION_RESCUE',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks a reversal-family strategy route with an ABSTAIN M1 label (the November lesson)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'ABSTAIN',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks unknown reversal-family fallback tiers (fail-closed default)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'EARLY_TRANSITION',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'QUALIFIED_EARLY_TRANSITION',
      earlyTransitionFallbackTier: 'QUALIFIED_EARLY_TRANSITION',
    });
    expect(decision.blocked).toBe(true);
  });
});

describe('the two allowed paths past the quarantine', () => {
  it('allows the strict path: PRIMARY_PLAN_B + M1_CONFIRMED_REVERSAL timing, no bridges', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(decision.blocked).toBe(false);
    expect(decision.reason).toBe('STRICT_M1_CONFIRMED_REVERSAL_ALLOWED');
  });

  it('allows HIGH_CONVICTION_RESCUE only with M1_CONFIRMED_REVERSAL timing', () => {
    const strict = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'EARLY_TRANSITION',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'HIGH_CONVICTION_RESCUE',
    });
    expect(strict.blocked).toBe(false);
    expect(strict.reason).toBe('STRICT_M1_CONFIRMED_REVERSAL_ALLOWED');
  });

  it('allows cross-strategy arbitration authorization (the rehabilitation path)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
      crossStrategyAuthorization: {
        authorized: true,
        decisionId: 'csa-abcdef12',
        decision: 'BUY',
      },
    });
    expect(decision.blocked).toBe(false);
    expect(decision.reason).toBe('CROSS_STRATEGY_AUTHORIZED');
    expect(decision.crossStrategyDecisionId).toBe('csa-abcdef12');
  });

  it('does NOT allow an un-authorized cross-strategy decision object', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
      crossStrategyAuthorization: {
        authorized: false,
        decisionId: 'csa-abcdef12',
        decision: 'SELL',
      },
    });
    expect(decision.blocked).toBe(true);
  });
});

describe('fail-closed on unknown evidence', () => {
  it('blocks when the M1 route is an unrecognized value', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'SOMETHING_NEW',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('INSUFFICIENT_EVIDENCE_FAIL_CLOSED');
  });

  it('carries the artifact id and preserves research evidence in every decision', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'TREND_CONTINUATION',
      m1Route: 'M1_TREND_CONTINUATION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(decision.artifact).toBe(REVERSAL_ENTRY_QUARANTINE_ARTIFACT);
    expect(decision.researchEvidencePreserved).toBe(true);
  });
});
