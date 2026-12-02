/**
 * Cross-strategy authority binding spec (independent review finding 4,
 * 2026-12-01; reworked for the v2 contract per the SECOND independent
 * review, 2026-12-02): the arbitration decision alone is NEVER execution
 * authority — it must be bound to the EXACT approved DEMO owner+connection
 * scope (CONNECTED, credential generation), the exact instrument, direction,
 * snapshot fingerprint, decision time AND the exact admission family, with
 * NO active legacy concessions. PAPER/LIVE/unverified/disconnected scopes,
 * family mismatches and legacy-concession signals never bind (fail closed).
 */
import type { CrossStrategyArbitrationDecision } from './cross-strategy-arbiter';
import {
  bindCrossStrategyAuthorization,
  CROSS_STRATEGY_AUTHORITY_ARTIFACT,
  CROSS_STRATEGY_AUTHORITY_PATH,
  deriveCrossStrategyAdmissionFamily,
  isLegacyConcessionActive,
  MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS,
  type VerifiedBrokerScope,
} from './cross-strategy-authority';

const decisionTime = '2026-12-02T09:30:00.000Z';
const now = new Date('2026-12-02T09:30:30.000Z');

function authorizedDecision(): CrossStrategyArbitrationDecision {
  return {
    arbiterVersion: 'cross-strategy-arbiter-v2',
    decision: 'BUY',
    outcome: 'AUTHORIZE_CONTINUATION',
    selectedFamily: 'TREND_CONTINUATION',
    confidence: 0.8,
    afterCostExpectedR: 0.4,
    failClosedReasons: [],
    waitReasons: [],
    ruleTrace: [],
    competingHypotheses: [],
    invalidationConditions: [],
    snapshotFingerprint: 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    decisionId: 'csa-1234abcd',
    instrument: 'EURUSD',
    decisionTime,
    marketRegime: null,
    noForcedTrade: true,
    authorized: true,
  };
}

const verifiedDemoScope: VerifiedBrokerScope = {
  accountType: 'DEMO',
  ownerVerified: true,
  connectionStatus: 'CONNECTED',
  credentialGeneration: 3,
  marketDataAuthority: 'BROKER_NATIVE',
  nativeAccountId: 'demo-native-account-1',
  reason: null,
};

const approvedScope = {
  userId: '11111111-1111-1111-1111-111111111111',
  brokerConnectionId: '22222222-2222-2222-2222-222222222222',
};

const noConcessions = {
  alternateTrialEligible: false,
  professionalM1Fallback: false,
  m5EarlyTransitionHandoff: false,
  extensionExhaustionScout: false,
  reversalTimingBridge: false,
};

const baseInput = {
  candidate: { instrument: 'EURUSD', direction: 'BUY' as const },
  approvedScope,
  originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
  admissionFamily: 'TREND_CONTINUATION' as const,
  legacyConcessions: noConcessions,
  sessionAuthorityGeneration: 1,
  userId: '11111111-1111-1111-1111-111111111111',
  brokerConnectionId: '22222222-2222-2222-2222-222222222222',
  now,
};

describe('bindCrossStrategyAuthorization — exact approved DEMO scope enforcement', () => {
  it('binds a valid authorized decision on the exact approved verified DEMO broker-native connected scope', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
    });
    expect(result.reason).toBeNull();
    expect(result.binding).not.toBeNull();
    expect(result.binding!.artifact).toBe(CROSS_STRATEGY_AUTHORITY_ARTIFACT);
    expect(result.binding!.authorityPath).toBe(CROSS_STRATEGY_AUTHORITY_PATH);
    expect(result.binding!.admissionFamily).toBe('TREND_CONTINUATION');
    expect(result.binding!.originalExecutionAuthorityPath).toBe('PRIMARY_PLAN_B');
    expect(result.binding!.credentialGeneration).toBe(3);
    expect(result.binding!.sessionAuthorityGeneration).toBe(1);
    expect(result.binding!.legacyConcessionsActive).toBe(false);
    expect(result.binding!.bypassesBrokerRisk).toBe(false);
    expect(result.binding!.scope).toEqual({
      accountType: 'DEMO',
      ownerVerified: true,
      marketDataAuthority: 'BROKER_NATIVE',
      connectionStatus: 'CONNECTED',
    });
  });

  it('refuses without the config-approved exact owner+connection scope (the flag never gates foreign candidates)', () => {
    for (const approvedScopeOverride of [
      null,
      { userId: 'other-user', brokerConnectionId: approvedScope.brokerConnectionId },
      { userId: approvedScope.userId, brokerConnectionId: 'other-connection' },
    ]) {
      const result = bindCrossStrategyAuthorization({
        ...baseInput,
        decision: authorizedDecision(),
        scope: verifiedDemoScope,
        approvedScope: approvedScopeOverride,
      });
      expect(result.binding).toBeNull();
      expect(result.reason).toBe('SCOPE_NOT_APPROVED_OWNER_CONNECTION');
    }
  });

  it('a LIVE connection scope never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, accountType: 'LIVE' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_LIVE_CONNECTION');
  });

  it('a paper simulation scope never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, marketDataAuthority: 'OTHER' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_PAPER_SIMULATION');
  });

  it('an unverified connection scope never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: {
        accountType: 'UNKNOWN',
        ownerVerified: false,
        connectionStatus: null,
        credentialGeneration: null,
        nativeAccountId: null,
        marketDataAuthority: 'BROKER_NATIVE',
        reason: 'CONNECTION_NOT_FOUND_FOR_USER',
      },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_NOT_VERIFIED_DEMO');
  });

  it('a DISCONNECTED connection scope never binds (revocation fails closed)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, connectionStatus: 'DISCONNECTED' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_NOT_CONNECTED');
  });

  it('a scope without a credential generation never binds (rebind evidence required)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, credentialGeneration: null },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('CREDENTIAL_GENERATION_UNAVAILABLE');
  });
});

describe('bindCrossStrategyAuthorization — arbitration verdict enforcement', () => {
  it('a null / abstaining / fail-closed decision never binds', () => {
    for (const decision of [
      null,
      { ...authorizedDecision(), authorized: false, decision: 'ABSTAIN' as const },
      { ...authorizedDecision(), failClosedReasons: ['INSUFFICIENT_M1_HISTORY'] },
    ]) {
      const result = bindCrossStrategyAuthorization({
        ...baseInput,
        decision,
        scope: verifiedDemoScope,
      });
      expect(result.binding).toBeNull();
      expect(result.reason).toBe(
        decision === null || !decision.authorized
          ? 'ARBITRATION_NOT_AUTHORIZED'
          : 'FAIL_CLOSED_REASONS_PRESENT',
      );
    }
  });

  it('a decision without a selected family never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), selectedFamily: null },
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAMILY_MISSING');
  });

  it('instrument and direction mismatches never bind', () => {
    const instrumentMismatch = bindCrossStrategyAuthorization({
      ...baseInput,
      candidate: { instrument: 'GBPUSD', direction: 'BUY' },
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
    });
    expect(instrumentMismatch.reason).toBe('INSTRUMENT_MISMATCH');

    const directionMismatch = bindCrossStrategyAuthorization({
      ...baseInput,
      candidate: { instrument: 'EURUSD', direction: 'SELL' },
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
    });
    expect(directionMismatch.reason).toBe('DIRECTION_MISMATCH');
  });
});

describe('bindCrossStrategyAuthorization — exact family/geometry matching (second review)', () => {
  it('a continuation recommendation can never relabel a reversal admission (family mismatch)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(), // selectedFamily: TREND_CONTINUATION
      admissionFamily: 'CONFIRMED_REVERSAL',
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAMILY_MISMATCH');
  });

  it('an early-transition admission never matches the confirmed-reversal arbitration family', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), selectedFamily: 'CONFIRMED_REVERSAL' },
      admissionFamily: 'EARLY_TRANSITION',
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAMILY_MISMATCH');
  });

  it('an unknown admission family fails closed', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      admissionFamily: 'UNKNOWN',
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAMILY_MISSING');
  });
});

describe('bindCrossStrategyAuthorization — legacy concessions never relabel (second review)', () => {
  it('any active legacy concession refuses the binding (the signal stays on its own legacy path)', () => {
    const concessions = [
      { alternateTrialEligible: true },
      { professionalM1Fallback: true },
      { m5EarlyTransitionHandoff: true },
      { extensionExhaustionScout: true },
      { reversalTimingBridge: true },
    ];
    for (const concession of concessions) {
      const result = bindCrossStrategyAuthorization({
        ...baseInput,
        decision: authorizedDecision(),
        scope: verifiedDemoScope,
        legacyConcessions: { ...noConcessions, ...concession },
      });
      expect(result.binding).toBeNull();
      expect(result.reason).toBe('LEGACY_CONCESSIONS_ACTIVE');
    }
  });

  it('isLegacyConcessionActive is exactly the disjunction of the five flags', () => {
    expect(isLegacyConcessionActive(noConcessions)).toBe(false);
    expect(isLegacyConcessionActive({ ...noConcessions, reversalTimingBridge: true })).toBe(true);
  });
});

describe('bindCrossStrategyAuthorization — decision-time freshness against the provided clock', () => {
  it('a stale authorization (older than one M1 slot) never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      now: new Date(Date.parse(decisionTime) + MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS + 1),
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('STALE_AUTHORIZATION');
  });

  it('a future decision time never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      now: new Date(Date.parse(decisionTime) - 1),
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('STALE_AUTHORIZATION');
  });

  it('an invalid decision time never binds', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), decisionTime: 'not-a-time' },
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('INVALID_DECISION_TIME');
  });
});

describe('deriveCrossStrategyAdmissionFamily — the actual signal geometry', () => {
  it('prefers the Plan-B strategy route and falls back to the M1 route', () => {
    expect(
      deriveCrossStrategyAdmissionFamily({
        strategyRoute: 'CONFIRMED_REVERSAL',
        m1Route: 'ABSTAIN',
      }),
    ).toBe('CONFIRMED_REVERSAL');
    expect(
      deriveCrossStrategyAdmissionFamily({ strategyRoute: null, m1Route: 'M1_TREND_CONTINUATION' }),
    ).toBe('TREND_CONTINUATION');
    expect(
      deriveCrossStrategyAdmissionFamily({ strategyRoute: null, m1Route: 'M1_EARLY_TRANSITION' }),
    ).toBe('EARLY_TRANSITION');
    expect(deriveCrossStrategyAdmissionFamily({ strategyRoute: null, m1Route: 'ABSTAIN' })).toBe(
      'UNKNOWN',
    );
    // The strategy route wins over a contradicting M1 label.
    expect(
      deriveCrossStrategyAdmissionFamily({
        strategyRoute: 'TREND_CONTINUATION',
        m1Route: 'M1_EARLY_TRANSITION',
      }),
    ).toBe('TREND_CONTINUATION');
  });
});
