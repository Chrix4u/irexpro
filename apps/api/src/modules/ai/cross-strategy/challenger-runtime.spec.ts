/**
 * Independent V2 Challenger runtime isolation spec (directive section 8).
 * Pins: LIVE refusal, independent identity, independent risk accounting,
 * duplicate-order prevention and the comparison projection.
 */
import {
  assertChallengerIsolation,
  buildChallengerComparison,
  CHALLENGER_ENGINE_ID,
  CHALLENGER_RUNTIME_VERSION,
  ChallengerPaperLedger,
  type ChallengerDecisionAttribution,
  type ChallengerRiskAccount,
} from './challenger-runtime';

const attribution: ChallengerDecisionAttribution = {
  challenger: {
    engineId: CHALLENGER_ENGINE_ID,
    runtimeVersion: CHALLENGER_RUNTIME_VERSION,
    modelVersion: 'v2-challenger-model-uncalibrated-heuristic-v1',
    strategyVersion: 'strategy-evaluators-v1',
  },
  decisionId: 'csa-abc123',
  instrument: 'EURUSD',
  decisionTime: '2026-12-02T09:30:00.000Z',
  snapshotFingerprint: 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
  mode: 'SHADOW',
  attribution: 'CHALLENGER',
};

const paperAccount: ChallengerRiskAccount = {
  accountId: 'challenger-paper-eur',
  kind: 'CHALLENGER_PAPER',
  currency: 'USD',
  startingBalanceUsd: 50_000,
  allocationPoolId: null,
};

const shadowAccount: ChallengerRiskAccount = {
  accountId: 'challenger-shadow-eur',
  kind: 'CHALLENGER_SHADOW',
  currency: 'USD',
  startingBalanceUsd: 50_000,
  allocationPoolId: null,
};

describe('assertChallengerIsolation', () => {
  it('allows a shadow decision on the challenger shadow account', () => {
    const result = assertChallainerIsolationFor('SHADOW', shadowAccount);
    expect(result.allowed).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('allows a paper decision on the challenger paper account', () => {
    const result = assertChallainerIsolationFor('PAPER', paperAccount);
    expect(result.allowed).toBe(true);
  });

  it('REFUSES live mode at the contract boundary', () => {
    const result = assertChallengerIsolation({
      mode: 'LIVE',
      attribution,
      riskAccount: paperAccount,
    });
    expect(result.allowed).toBe(false);
    expect(result.violations).toContain('LIVE_MODE_REFUSED');
    expect(result.detail.join(' ')).toContain('never holds LIVE authority');
  });

  it('REFUSES a V1 live risk account', () => {
    const result = assertChallengerIsolation({
      mode: 'SHADOW',
      attribution,
      riskAccount: { ...shadowAccount, kind: 'V1_LIVE' },
    });
    expect(result.allowed).toBe(false);
    expect(result.violations).toContain('V1_RISK_ACCOUNT_REFUSED');
  });

  it('REFUSES any reference to a V1 allocation pool', () => {
    const result = assertChallengerIsolation({
      mode: 'PAPER',
      attribution,
      riskAccount: { ...paperAccount, allocationPoolId: 'v1-pool-1' },
    });
    expect(result.allowed).toBe(false);
    expect(result.violations).toContain('V1_ALLOCATION_REFERENCE_REFUSED');
  });

  it('REFUSES duplicate ownership of the same decision', () => {
    const result = assertChallengerIsolation({
      mode: 'PAPER',
      attribution,
      riskAccount: paperAccount,
      existingOrderForDecision: {
        orderId: 'challenger-paper-csa-abc123',
        decisionId: 'csa-abc123',
        instrument: 'EURUSD',
        direction: 'BUY',
        lots: 1,
        openedAt: attribution.decisionTime,
        closedAt: null,
        netPnlUsd: null,
      },
    });
    expect(result.allowed).toBe(false);
    expect(result.violations).toContain('DUPLICATE_DECISION_OWNERSHIP');
  });

  it('REFUSES a non-challenger attribution (V1 authority path)', () => {
    const result = assertChallengerIsolation({
      mode: 'SHADOW',
      attribution: { ...attribution, attribution: 'CHALLENGER' as const },
      riskAccount: shadowAccount,
    });
    expect(result.allowed).toBe(true);
    const forged = assertChallengerIsolation({
      mode: 'SHADOW',
      attribution: {
        ...attribution,
        attribution: 'CHALLENGER' as const,
        challenger: { ...attribution.challenger, engineId: 'V1_PRODUCTION_ROUTE' as never },
      },
      riskAccount: shadowAccount,
    });
    expect(forged.allowed).toBe(false);
    expect(forged.violations).toContain('IDENTITY_MISMATCH');
  });

  it('REFUSES a paper decision on the shadow account (mode/account mismatch)', () => {
    const result = assertChallengerIsolation({
      mode: 'PAPER',
      attribution: { ...attribution, mode: 'PAPER' },
      riskAccount: shadowAccount,
    });
    expect(result.allowed).toBe(false);
    expect(result.violations).toContain('V1_RISK_ACCOUNT_REFUSED');
  });
});

function assertChallainerIsolationFor(
  mode: 'SHADOW' | 'PAPER',
  riskAccount: ChallengerRiskAccount,
) {
  return assertChallengerIsolation({
    mode,
    attribution: { ...attribution, mode },
    riskAccount,
  });
}

describe('ChallengerPaperLedger', () => {
  it('books independently and never touches V1 allocations', () => {
    const ledger = new ChallengerPaperLedger(paperAccount);
    const opened = ledger.open({
      attribution: { ...attribution, mode: 'PAPER' },
      mode: 'PAPER',
      direction: 'BUY',
      lots: 1,
    });
    expect('order' in opened).toBe(true);
    expect(ledger.openOrders()).toHaveLength(1);
    expect(ledger.balance()).toBe(50_000);
    ledger.close('challenger-paper-csa-abc123', 120);
    expect(ledger.balance()).toBe(50_120);
    expect(ledger.closedOrders()).toHaveLength(1);
    expect(ledger.account.allocationPoolId).toBeNull();
  });

  it('refuses a second order for the same decision', () => {
    const ledger = new ChallengerPaperLedger(paperAccount);
    ledger.open({
      attribution: { ...attribution, mode: 'PAPER' },
      mode: 'PAPER',
      direction: 'BUY',
      lots: 1,
    });
    const second = ledger.open({
      attribution: { ...attribution, mode: 'PAPER' },
      mode: 'PAPER',
      direction: 'SELL',
      lots: 1,
    });
    expect('order' in second).toBe(false);
    expect(second.isolation.violations).toContain('DUPLICATE_DECISION_OWNERSHIP');
  });

  it('refuses to construct on a V1 live account', () => {
    expect(() => new ChallengerPaperLedger({ ...paperAccount, kind: 'V1_LIVE' })).toThrow(
      'V1_RISK_ACCOUNT_REFUSED',
    );
  });

  it('refuses a live order inside an otherwise valid ledger', () => {
    const ledger = new ChallengerPaperLedger(paperAccount);
    const refused = ledger.open({
      attribution: { ...attribution, mode: 'PAPER' },
      mode: 'LIVE',
      direction: 'BUY',
      lots: 1,
    });
    expect('order' in refused).toBe(false);
    expect(refused.isolation.violations).toContain('LIVE_MODE_REFUSED');
  });
});

describe('buildChallengerComparison', () => {
  it('projects a flat, label-explicit comparison table', () => {
    const rows = buildChallengerComparison({
      metrics: {
        V1_PRODUCTION_ROUTE: {
          WALK_FORWARD_FOLD: {
            simulatedTrades: 10,
            netPnlUsd: -100,
            profitFactor: 0.5,
            expectancyR: -0.1,
            sharpeAnnualized: -2,
            maxDrawdownUsd: 150,
            balancedAccuracy: 0.48,
          },
        },
        V2_CROSS_STRATEGY_ARBITER: {
          WALK_FORWARD_FOLD: {
            simulatedTrades: 2,
            netPnlUsd: -10,
            profitFactor: null,
            expectancyR: -0.05,
            sharpeAnnualized: null,
            maxDrawdownUsd: 20,
            balancedAccuracy: 0.5,
          },
        },
      },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.engine).toBe('V1_PRODUCTION_ROUTE');
    expect(rows[0]!.trades).toBe(10);
    expect(rows[1]!.profitFactor).toBeNull();
    expect(rows[1]!.balancedAccuracy).toBe(0.5);
  });
});
