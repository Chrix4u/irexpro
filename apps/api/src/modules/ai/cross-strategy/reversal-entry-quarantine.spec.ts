/**
 * Reversal-entry quarantine spec (corrected per independent review finding 4,
 * 2026-12-01, and the SECOND independent review, 2026-12-02): every
 * quarantined authority path is blocked against BOTH the ORIGINAL legacy
 * route (retained by the canonical admission/dispatch plan — the caller
 * cannot hide the banned route) and the resolved route;
 * quarantine-BEFORE-authorization ordering; the positive strict-path
 * whitelist; binding-gated cross-strategy authorization that can never
 * relabel a banned route or an active timing bridge; and fail-closed
 * semantics on unknown evidence.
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
  originalExecutionAuthorityPath: null as string | null,
  executionAuthorityPath: null as string | null,
  reversalTimingBridge: false,
  earlyTransitionFallbackTier: null as string | null,
  crossStrategyAuthorization: null as CrossStrategyAuthorityBinding | null,
};

function boundAuthorization(): CrossStrategyAuthorityBinding {
  return {
    artifact: 'cross-strategy-authority-v2',
    authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
    decisionId: 'csa-abcdef12',
    decision: 'BUY',
    selectedFamily: 'CONFIRMED_REVERSAL',
    admissionFamily: 'CONFIRMED_REVERSAL',
    instrument: 'EURUSD',
    snapshotFingerprint: 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    decisionTime: new Date('2026-12-02T09:30:00Z').toISOString(),
    authorizedAt: new Date('2026-12-02T09:30:00Z').toISOString(),
    brokerConnectionId: '22222222-2222-2222-2222-222222222222',
    userId: '11111111-1111-1111-1111-111111111111',
    credentialGeneration: 3,
    nativeAccountId: 'demo-native-account-1',
    sessionAuthorityGeneration: 1,
    originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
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
  };
}

describe('continuation-family entries are not quarantined', () => {
  it('allows TREND_CONTINUATION routes and continuation fallback tiers', () => {
    const continuation = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'TREND_CONTINUATION',
      m1Route: 'M1_TREND_CONTINUATION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(continuation.blocked).toBe(false);
    expect(continuation.reason).toBe('NOT_APPLICABLE_CONTINUATION');
  });

  it('continuation fallback tiers are not reversal-family even under quarantine-relevant paths', () => {
    const continuation = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: null,
      m1Route: 'M1_TREND_CONTINUATION',
      earlyTransitionFallbackTier: 'QUALIFIED_CONTINUATION',
      executionAuthorityPath: 'QUALIFIED_CONTINUATION',
    });
    expect(continuation.blocked).toBe(false);
  });
});

describe('quarantined authority paths are ALWAYS blocked — including via the ORIGINAL route', () => {
  it('blocks every registered quarantined path even without any cross-strategy claim', () => {
    for (const path of QUARANTINED_AUTHORITY_PATHS) {
      const blocked = evaluateReversalEntryQuarantine({
        ...baseInput,
        m1Route: 'M1_CONFIRMED_REVERSAL',
        originalExecutionAuthorityPath: path,
        executionAuthorityPath: path,
      });
      expect(blocked.blocked).toBe(true);
      expect(blocked.reason).toBe('QUARANTINED_AUTHORITY_PATH');
      expect(blocked.quarantinedPath).toBe(path);
      expect(blocked.researchEvidencePreserved).toBe(true);
    }
  });

  it('a complete cross-strategy binding can NEVER revive a banned ORIGINAL route (the caller cannot hide it)', () => {
    for (const path of QUARANTINED_AUTHORITY_PATHS) {
      const blocked = evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'CONFIRMED_REVERSAL',
        m1Route: 'M1_CONFIRMED_REVERSAL',
        // The resolved path claims the new authority...
        originalExecutionAuthorityPath: path,
        executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        crossStrategyAuthorization: boundAuthorization(),
      });
      expect(blocked.blocked).toBe(true);
      expect(blocked.reason).toBe('QUARANTINED_AUTHORITY_PATH');
      expect(blocked.quarantinedPath).toBe(path);
    }
  });

  it('a quarantined RESOLVED path is blocked even when the original path is clean', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: 'M5_EARLY_TRANSITION_HANDOFF',
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('QUARANTINED_AUTHORITY_PATH');
  });

  it('the decision record retains BOTH paths for forensics', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(decision.blocked).toBe(false);
    expect(decision.reason).toBe('CROSS_STRATEGY_AUTHORIZED');
    expect(decision.originalExecutionAuthorityPath).toBe('PRIMARY_PLAN_B');
    expect(decision.executionAuthorityPath).toBe(CROSS_STRATEGY_AUTHORITY_PATH);
    expect(decision.crossStrategyDecisionId).toBe('csa-abcdef12');
    expect(decision.artifact).toBe(REVERSAL_ENTRY_QUARANTINE_ARTIFACT);
  });
});

describe('reversal-family entries fail closed without decision-time confirmation', () => {
  it('blocks a reversal route without the M1 confirmed-reversal label', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_TREND_CONTINUATION',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('REVERSAL_WITHOUT_CONFIRMED_M1_REVERSAL');
  });

  it('blocks unknown M1 route evidence (fail closed)', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'GARBAGE',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('INSUFFICIENT_EVIDENCE_FAIL_CLOSED');
  });

  it('blocks the relaxed confirmation bridge even with a confirmed M1 label', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      executionAuthorityPath: 'PRIMARY_PLAN_B',
      reversalTimingBridge: true,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('RELAXED_CONFIRMATION_PATH');
  });

  it('blocks an active timing bridge even under a complete cross-strategy binding (defense in depth)', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: boundAuthorization(),
      reversalTimingBridge: true,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('RELAXED_CONFIRMATION_PATH');
  });

  it('reversal-family early-transition fallback tiers are blocked without the strict path', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'EARLY_TRANSITION',
      m1Route: 'M1_EARLY_TRANSITION',
      earlyTransitionFallbackTier: 'RECOVERY_PROBE',
      executionAuthorityPath: 'RECOVERY_PROBE',
    });
    expect(blocked.blocked).toBe(true);
  });
});

describe('the strict path requires a POSITIVE whitelisted authority', () => {
  it('allows PRIMARY_PLAN_B and HIGH_CONVICTION_RESCUE with the confirmed M1 reversal label', () => {
    for (const path of STRICT_REVERSAL_AUTHORITY_PATHS) {
      const allowed = evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'CONFIRMED_REVERSAL',
        m1Route: 'M1_CONFIRMED_REVERSAL',
        originalExecutionAuthorityPath: path,
        executionAuthorityPath: path,
      });
      expect(allowed.blocked).toBe(false);
      expect(allowed.reason).toBe('STRICT_M1_CONFIRMED_REVERSAL_ALLOWED');
    }
  });

  it('unknown, unlisted or missing authority paths fail closed (never "not on the list")', () => {
    for (const path of [null, 'SOME_NEW_PILOT', '']) {
      const blocked = evaluateReversalEntryQuarantine({
        ...baseInput,
        strategyRoute: 'CONFIRMED_REVERSAL',
        m1Route: 'M1_CONFIRMED_REVERSAL',
        originalExecutionAuthorityPath: path,
        executionAuthorityPath: path,
      });
      expect(blocked.blocked).toBe(true);
      expect(blocked.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
    }
  });
});

describe('the new cross-strategy authority path', () => {
  it('passes ONLY with a complete binding, a clean original route and no bridge', () => {
    const allowed = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(allowed.blocked).toBe(false);
    expect(allowed.reason).toBe('CROSS_STRATEGY_AUTHORIZED');
  });

  it('the path alone (without a binding) is NOT authority — it is untrusted for reversal-family entries', () => {
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: null,
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: null,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
  });

  it('a binding from another authority path can never ride the CROSS_STRATEGY_ARBITRATION label', () => {
    const forged = boundAuthorization();
    const blocked = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: {
        ...forged,
        authorityPath: 'DEMO_ALTERNATIVE_TIMING_TRIAL' as never,
      },
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('UNTRUSTED_AUTHORITY_PATH');
  });
});

describe('guarantee flags are structurally false (no bypass surface)', () => {
  it('never bypasses broker risk, model admission or open positions', () => {
    const decision = evaluateReversalEntryQuarantine({
      ...baseInput,
      strategyRoute: 'CONFIRMED_REVERSAL',
      m1Route: 'M1_CONFIRMED_REVERSAL',
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      crossStrategyAuthorization: boundAuthorization(),
    });
    expect(decision.bypassesBrokerRisk).toBe(false);
    expect(decision.bypassesModelAdmission).toBe(false);
    expect(decision.modifiesOpenPositions).toBe(false);
  });
});
