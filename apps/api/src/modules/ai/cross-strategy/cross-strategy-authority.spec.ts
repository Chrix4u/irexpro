/**
 * Cross-strategy authority binding spec (independent review finding 4,
 * 2026-12-01): the arbitration decision alone is NEVER execution authority —
 * it must be bound to the exact verified DEMO scope, instrument, direction,
 * snapshot fingerprint and decision time. PAPER/LIVE/unverified scopes never
 * bind (fail closed).
 */
import type { CrossStrategyArbitrationDecision } from './cross-strategy-arbiter';
import {
  bindCrossStrategyAuthorization,
  CROSS_STRATEGY_AUTHORITY_PATH,
  MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS,
  type VerifiedBrokerScope,
} from './cross-strategy-authority';

const decisionTime = '2026-12-02T09:30:00.000Z';
const now = new Date('2026-12-02T09:30:30.000Z');

function authorizedDecision(): CrossStrategyArbitrationDecision {
  return {
    arbiterVersion: 'cross-strategy-arbiter-v1',
    decision: 'BUY',
    outcome: 'AUTHORIZE_CONTINUATION',
    selectedFamily: 'TREND_CONTINUATION',
    confidence: 0.8,
    afterCostExpectedR: 0.4,
    failClosedReasons: [],
    ruleTrace: [],
    invalidationConditions: [],
    snapshotFingerprint: 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
    decisionId: 'csa-1234abcd',
    instrument: 'EURUSD',
    decisionTime,
    authorized: true,
  };
}

const verifiedDemoScope: VerifiedBrokerScope = {
  accountType: 'DEMO',
  ownerVerified: true,
  marketDataAuthority: 'BROKER_NATIVE',
  reason: null,
};

const baseInput = {
  candidate: { instrument: 'EURUSD', direction: 'BUY' as const },
  userId: '11111111-1111-1111-1111-111111111111',
  brokerConnectionId: '22222222-2222-2222-2222-222222222222',
  now,
};

describe('bindCrossStrategyAuthorization — exact DEMO scope enforcement', () => {
  it('binds a valid authorized decision on a verified DEMO broker-native scope', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
    });
    expect(result.reason).toBeNull();
    expect(result.binding).not.toBeNull();
    expect(result.binding!.authorityPath).toBe(CROSS_STRATEGY_AUTHORITY_PATH);
    expect(result.binding!.decisionId).toBe('csa-1234abcd');
    expect(result.binding!.scope).toEqual({
      accountType: 'DEMO',
      ownerVerified: true,
      marketDataAuthority: 'BROKER_NATIVE',
    });
    expect(result.binding!.bypassesBrokerRisk).toBe(false);
    expect(result.binding!.bypassesRiskAuthorization).toBe(false);
  });

  it('NEVER binds on a LIVE connection (negative test, finding 4)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, accountType: 'LIVE' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_LIVE_CONNECTION');
  });

  it('NEVER binds on a PAPER provider simulation (negative test, finding 4)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, marketDataAuthority: 'OTHER' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_PAPER_SIMULATION');
  });

  it('NEVER binds when the connection cannot be verified for this user', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, ownerVerified: false, accountType: 'UNKNOWN', reason: 'X' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_NOT_VERIFIED_DEMO');
  });

  it('NEVER binds on an unknown account type', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: { ...verifiedDemoScope, accountType: 'UNKNOWN' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('SCOPE_NOT_VERIFIED_DEMO');
  });
});

describe('bindCrossStrategyAuthorization — exact candidate binding', () => {
  it('refuses when the arbitration abstained or is not authorized', () => {
    for (const override of [{ authorized: false }, { decision: 'ABSTAIN' as const }]) {
      const result = bindCrossStrategyAuthorization({
        ...baseInput,
        decision: { ...authorizedDecision(), ...override },
        scope: verifiedDemoScope,
      });
      expect(result.binding).toBeNull();
      expect(result.reason).toBe('ARBITRATION_NOT_AUTHORIZED');
    }
  });

  it('refuses on an instrument mismatch (the authorization is not transferable)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      candidate: { instrument: 'GBPUSD', direction: 'BUY' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('INSTRUMENT_MISMATCH');
  });

  it('refuses on a direction mismatch (a direction-only match authorizes nothing)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      candidate: { instrument: 'EURUSD', direction: 'SELL' },
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('DIRECTION_MISMATCH');
  });

  it('refuses when fail-closed reasons are present on the decision', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), failClosedReasons: ['M1_STALE'] },
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAIL_CLOSED_REASONS_PRESENT');
  });

  it('refuses when the family is missing', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), selectedFamily: null },
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('FAMILY_MISSING');
  });
});

describe('bindCrossStrategyAuthorization — decision-time freshness', () => {
  it('refuses a STALE authorization (it can never be replayed later)', () => {
    const staleBy = MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS + 1_000;
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      now: new Date(now.getTime() + staleBy),
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('STALE_AUTHORIZATION');
  });

  it('refuses a decision time from the future (clock skew fails closed)', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      now: new Date(new Date(decisionTime).getTime() - 5_000),
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('STALE_AUTHORIZATION');
  });

  it('refuses an unparsable decision time', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: { ...authorizedDecision(), decisionTime: 'not-a-time' },
      scope: verifiedDemoScope,
    });
    expect(result.binding).toBeNull();
    expect(result.reason).toBe('INVALID_DECISION_TIME');
  });

  it('binds within one M1 slot of the decision', () => {
    const result = bindCrossStrategyAuthorization({
      ...baseInput,
      decision: authorizedDecision(),
      scope: verifiedDemoScope,
      now: new Date(new Date(decisionTime).getTime() + 30_000),
    });
    expect(result.binding).not.toBeNull();
  });
});
