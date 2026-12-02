/**
 * Strategy execution contract spec (second independent review of PR #917,
 * 2026-12-02): the persisted cross-strategy intent binding verification at
 * the ACTUAL final broker dispatch boundary.
 *
 *   - a POSITIVE case: a truthful authorized DEMO record with a complete
 *     binding, fresh decision, CONNECTED DEMO scope and unchanged credential
 *     generation verifies and returns the contract;
 *   - FORGED claims (no persisted decision, shadow decision, quarantined
 *     original route, active legacy concessions, binding mismatch) fail
 *     closed;
 *   - STALE authorization (beyond the one-slot freshness) fails closed —
 *     restart/retry/queued intents never dispatch stale;
 *   - REVOKED scopes (connection gone, not DEMO, not CONNECTED) and a
 *     CHANGED credential generation fail closed;
 *   - non-claiming intents (legacy paths) are out of scope — unchanged.
 */
import type { DataSource } from 'typeorm';
import {
  extractContractClaim,
  StrategyExecutionContractService,
} from './strategy-execution-contract.service';
import { CROSS_STRATEGY_AUTHORITY_PATH } from '../../ai/cross-strategy/cross-strategy-authority';

/* eslint-disable @typescript-eslint/no-explicit-any */

const userId = '11111111-1111-1111-1111-111111111111';
const connectionId = '22222222-2222-2222-2222-222222222222';
const intentId = '33333333-3333-4333-8333-333333333333';
const signalId = 'sig-cross-strategy-1';
const decisionId = '44444444-4444-4444-8444-444444444444';

function contractClaim(overrides: Record<string, unknown> = {}) {
  return {
    cross_strategy_execution_contract: {
      artifact: 'cross-strategy-execution-contract-v1',
      authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      decisionId: 'csa-1234abcd',
      instrument: 'EURUSD',
      direction: 'BUY',
      family: 'TREND_CONTINUATION',
      admissionFamily: 'TREND_CONTINUATION',
      snapshotFingerprint: 'css-abc',
      decisionTime: new Date().toISOString(),
      authorizedAt: new Date().toISOString(),
      brokerConnectionId: connectionId,
      userId,
      credentialGeneration: 3,
      sessionAuthorityGeneration: 1,
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      legacyConcessionsActive: false,
      bypassesBrokerRisk: false,
      bypassesRiskAuthorization: false,
      modifiesOpenPositions: false,
      ...overrides,
    },
  };
}

function authorizedBinding(overrides: Record<string, unknown> = {}) {
  return {
    artifact: 'cross-strategy-authority-v2',
    authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
    decisionId: 'csa-1234abcd',
    decision: 'BUY',
    selectedFamily: 'TREND_CONTINUATION',
    admissionFamily: 'TREND_CONTINUATION',
    instrument: 'EURUSD',
    snapshotFingerprint: 'css-abc',
    decisionTime: new Date().toISOString(),
    authorizedAt: new Date().toISOString(),
    brokerConnectionId: connectionId,
    userId,
    credentialGeneration: 3,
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
    ...overrides,
  };
}

function authorizedGovernance(overrides: Record<string, unknown> = {}) {
  return {
    crossStrategy: {
      mode: 'authorized',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      strategyRoute: 'TREND_CONTINUATION',
      admissionFamily: 'TREND_CONTINUATION',
      legacyConcessions: {
        alternateTrialEligible: false,
        professionalM1Fallback: false,
        m5EarlyTransitionHandoff: false,
        extensionExhaustionScout: false,
        reversalTimingBridge: false,
      },
      authorityBinding: authorizedBinding(),
      authorityBindingRefusalReason: null,
      arbitration: { selectedFamily: 'TREND_CONTINUATION' },
      ...overrides,
    },
    reversalQuarantine: { blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' },
  };
}

/** A DataSource double routing by table name in the SQL. */
function dataSourceWith(tables: {
  intents?: any[];
  decisions?: any[];
  connections?: any[];
  error?: Error;
}): DataSource {
  const query = jest.fn(async (sql: string) => {
    if (tables.error) throw tables.error;
    if (sql.includes('FROM trading.trade_intents')) return tables.intents ?? [];
    if (sql.includes('FROM trading.m1_tactical_decisions')) return tables.decisions ?? [];
    if (sql.includes('FROM broker.broker_connections')) return tables.connections ?? [];
    throw new Error(`unexpected SQL in fixture: ${sql.slice(0, 60)}`);
  });
  return { query } as unknown as DataSource;
}

function intentRow(metadata: Record<string, unknown> | null) {
  return [
    {
      id: intentId,
      user_id: userId,
      signal_id: signalId,
      broker_connection_id: connectionId,
      instrument: 'EURUSD',
      direction: 'BUY',
      metadata,
    },
  ];
}

function decisionRow(governance: Record<string, unknown>, evaluatedAtAgoMs = 5_000) {
  return [
    {
      id: decisionId,
      instrument: 'EURUSD',
      direction: 'BUY',
      route: 'M1_TREND_CONTINUATION',
      evaluated_at: new Date(Date.now() - evaluatedAtAgoMs),
      governance,
      execution_authority: 'BROKER_NATIVE',
      outcome_state: null,
    },
  ];
}

function connectionRow(overrides: Record<string, unknown> = {}) {
  return [
    {
      account_type: 'DEMO',
      status: 'CONNECTED',
      credential_generation: 3,
      ...overrides,
    },
  ];
}

const baseInput = {
  userId,
  brokerConnectionId: connectionId,
  signalId,
  tradeIntentId: intentId,
  instrument: 'EURUSD',
  direction: 'BUY' as const,
};

describe('StrategyExecutionContractService.verifyAtFinalDispatch', () => {
  it('verifies a truthful authorized DEMO record end-to-end and returns the contract', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance()),
        connections: connectionRow(),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: true,
      contract: {
        decisionId,
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        family: 'TREND_CONTINUATION',
        admissionFamily: 'TREND_CONTINUATION',
        instrument: 'EURUSD',
        direction: 'BUY',
        originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
        credentialGeneration: 3,
      },
    });
  });

  it('non-claiming intents (legacy paths) are out of scope — unchanged behavior', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({ intents: intentRow({ confidenceScore: 0.7 }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toEqual({ applies: false, ok: true });
  });

  it('a missing durable intent is out of scope (the intent guard upstream rejects off-pipeline exposure)', async () => {
    const service = new StrategyExecutionContractService(dataSourceWith({}));
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toEqual({ applies: false, ok: true });
  });

  it('a claim without a persisted decision is FORGED (fail closed)', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: [],
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_NO_PERSISTED_DECISION',
    });
  });

  it('a SHADOW decision record never grants authority (the raw verdict is not execution authority)', async () => {
    const governance = authorizedGovernance({
      mode: 'shadow',
      authorityBinding: null,
      authorityBindingRefusalReason: 'ARBITRATION_DISABLED_SHADOW_ONLY',
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED',
    });
  });

  it('a QUARANTINED original route can never be relabeled with the new authority', async () => {
    const governance = authorizedGovernance({
      originalExecutionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_QUARANTINED_ORIGINAL_PATH',
    });
  });

  it('active legacy concessions in the persisted record fail closed (no relabeling)', async () => {
    const governance = authorizedGovernance({
      legacyConcessions: {
        alternateTrialEligible: true,
        professionalM1Fallback: false,
        m5EarlyTransitionHandoff: false,
        extensionExhaustionScout: false,
        reversalTimingBridge: false,
      },
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_LEGACY_CONCESSIONS_ACTIVE',
    });
  });

  it('a binding that does not match the intent (direction) is FORGED', async () => {
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({ decision: 'SELL', direction: 'SELL' }),
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_BINDING_MISMATCH',
    });
  });

  it('a binding from a DIFFERENT connection is FORGED', async () => {
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({
        brokerConnectionId: '99999999-9999-9999-9999-999999999999',
      }),
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_BINDING_MISMATCH',
    });
  });

  it('a family mismatch between the arbitration family and the admission family fails closed', async () => {
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({
        selectedFamily: 'TREND_CONTINUATION',
        admissionFamily: 'CONFIRMED_REVERSAL',
      }),
    });
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(governance),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'FAMILY_MISMATCH' });
  });

  it('a STALE authorization (queued/retried/restarted beyond one M1 slot) never dispatches', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance(), 120_000),
        connections: connectionRow(),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_EXPIRED' });
  });

  it('a future-dated decision never dispatches', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance(), -60_000),
        connections: connectionRow(),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_EXPIRED' });
  });

  it('a REVOKED scope (connection deleted / not found) fails closed', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance()),
        connections: [],
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_FOUND',
    });
  });

  it('a LIVE connection at dispatch time fails closed (DEMO-only authority)', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance()),
        connections: connectionRow({ account_type: 'LIVE' }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_DEMO',
    });
  });

  it('a DISCONNECTED connection at dispatch time fails closed (revocation)', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance()),
        connections: connectionRow({ status: 'DISCONNECTED' }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_CONNECTED',
    });
  });

  it('a CHANGED credential generation (rotation between submit and dispatch) fences the rebind', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({
        intents: intentRow(contractClaim()),
        decisions: decisionRow(authorizedGovernance()),
        connections: connectionRow({ credential_generation: 4 }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CREDENTIAL_GENERATION_CHANGED',
    });
  });

  it('an unreadable store fails closed (never silently verified)', async () => {
    const service = new StrategyExecutionContractService(
      dataSourceWith({ intents: intentRow(contractClaim()), error: new Error('db down') }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_READ_FAILED',
    });
  });
});

describe('extractContractClaim', () => {
  it('only a claim explicitly requesting the cross-strategy authority path triggers verification', () => {
    expect(extractContractClaim(null)).toBeNull();
    expect(extractContractClaim({})).toBeNull();
    expect(extractContractClaim({ cross_strategy_execution_contract: null })).toBeNull();
    expect(
      extractContractClaim({
        cross_strategy_execution_contract: { authorityPath: 'PRIMARY_PLAN_B' },
      }),
    ).toBeNull();
    const claim = extractContractClaim(contractClaim());
    expect(claim).not.toBeNull();
    expect(claim!['authorityPath']).toBe(CROSS_STRATEGY_AUTHORITY_PATH);
  });
});
