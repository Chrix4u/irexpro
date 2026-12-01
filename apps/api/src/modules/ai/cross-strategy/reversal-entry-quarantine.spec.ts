/**
 * Reversal-entry quarantine spec (corrected per independent review finding 4,
 * 2026-12-01): every quarantined authority path, quarantine-BEFORE-authorization
 * ordering, the positive strict-path whitelist, binding-gated cross-strategy
 * authorization and fail-closed semantics on unknown evidence.
 */
import type { CrossStrategyAuthorityBinding } from './cross-strategy-authority';
import { CROSS_STRATEGY_AUTHORITY_PATH } from './cross-strategy-authority';
import {
  evaluateReversalEntryQuarantine,
  QUARANTINED_AUTHORITY_PATHS,
  REVERSAL_ENTRY_QUARANTINE_ARTIFACT,
  STRICT_REVERSAL_AUTHORITY_PATHS,
} from './reversal-entry-quarantine';

const baseInput = {
  strategyRoute: null as string | null,
  m1Route: 'ABSTAIN',
  executionAuthorityPath: null as string | null,
  reversalTimingBridge: false,
  earlyTransitionFallbackTier: null as string | null,
  crossStrategyAuthorization: null as CrossStrategyAuthorityBinding | null,
};

function boundAuthorization(): CrossStrategyAuthorityBinding {
  return {
    artifact: 'cross-strategy-authority-v1',
    authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
    decisionId: 'csa-abcdef12',
    decision: 'BUY',
    selectedFamily: 'CONFIRMED_REVERSAL',
    instrument: 'EURUSD',
    snapshotFingerprint: 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    decisionTime: new Date('2026-12-02T09:30:00Z').toISOString(),
    authorizedAt: new Date('2026-12-02T09:30:00Z').toISOString(),
    brokerConnectionId: '22222222-2222-2222-2222-222222222222',
    userId: '11111111-1111-1111-1111-111111111111',
    scope: {
      accountType: 'DEMO',
      ownerVerified: true,
      marketDataAuthority: 'BROKER_NATIVE',
    },
    bypassesBrokerRisk: false,
    bypassesRiskAuthorization: false,
    modifiesOpenPositions: false,
  };
}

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

describe('every identified reversal-family pilot path is quarantined — and checked BEFORE any authorization', () => {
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

  it.each(QUARANTINED_AUTHORITY_PATHS)(
    'a direction-only cross-strategy authorization can NEVER revive quarantined path %s (finding 4)',
    (path) => {
      const decision = evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'CONFIRMED_REVERSAL',
        m1Route: 'M1_EARLY_TRANSITION',
        executionAuthorityPath: path,
        crossStrategyAuthorization: boundAuthorization(),
      });
      expect(decision.blocked).toBe(true);
      expect(decision.reason).toBe('QUARANTINED_AUTHORITY_PATH');
      expect(decision.quarantinedPath).toBe(path);
    },
  );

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

describe('the strict path requires a POSITIVE whitelist of trusted authority paths (finding 4)', () => {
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

  it('blocks an UNKNOWN authority path even with M1_CONFIRMED_REVERSAL timing (positive whitelist)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'SOME_BRAND_NEW_PILOT',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
  });

  it('blocks a NULL authority path even with M1_CONFIRMED_REVERSAL timing', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: null,
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
  });

  it('blocks the observational reversal fallback tiers even with confirmed timing (positive whitelist)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'QUALIFIED',
      earlyTransitionFallbackTier: 'QUALIFIED',
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
  });

  it('keeps the strict whitelist frozen and explicit', () => {
    expect([...STRICT_REVERSAL_AUTHORITY_PATHS].sort()).toEqual([
      'HIGH_CONVICTION_RESCUE',
      'PRIMARY_PLAN_B',
    ]);
  });
});

describe('the cross-strategy rehabilitation path requires the DEDICATED authority path AND a binding', () => {
  it('allows a bound authorization riding the CROSS_STRATEGY_ARBITRATION authority path', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(decision.blocked).toBe(false);
    expect(decision.reason).toBe('CROSS_STRATEGY_AUTHORIZED');
    expect(decision.crossStrategyDecisionId).toBe('csa-abcdef12');
  });

  it('blocks the CROSS_STRATEGY_ARBITRATION path WITHOUT a binding (no authority by path alone)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: null,
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks a legacy (non-dedicated) path even WITH a binding — the binding never relabels a legacy route', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_EARLY_TRANSITION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('a binding on a quarantined path is still blocked (quarantine ordering, finding 4)', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('QUARANTINED_AUTHORITY_PATH');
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
