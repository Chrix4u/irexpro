/**
 * Strategy execution contract spec (second + third independent reviews of
 * PR #917, 2026-12-02): the single authoritative strategy-to-order execution
 * contract verified at the ACTUAL final broker dispatch boundary.
 *
 *   - a POSITIVE case: a truthful authorized DEMO record with a complete
 *     binding, exact durable identities (decision id, snapshot fingerprint,
 *     strategy code, grant payload, native account identity), fresh
 *     decision, CONNECTED DEMO scope, usable credentials, enabled config and
 *     unchanged credential generation verifies and returns the contract;
 *   - FORGED claims (no persisted decision, shadow decision, quarantined
 *     original route, active legacy concessions, binding mismatch, decision
 *     identity mismatch, claim/binding drift, order geometry mismatch,
 *     wrong strategy code, grant payload mismatch) fail closed;
 *   - applicability is DERIVED FROM DURABLE STATE (third review finding 1):
 *     a missing durable intent with supplied scheduler identity, conflicting
 *     identifiers and a STRIPPED claim on an authorized decision all fail
 *     closed — never downgraded to legacy;
 *   - CONFIG REVOCATION and non-approved owner/connection scopes fail closed
 *     (third review finding 3);
 *   - STALE authorization (beyond the one-slot freshness) fails closed —
 *     restart/retry/queued intents never dispatch stale; assertFinalFreshness
 *     re-checks the same clock after the awaited market-safety/commitment
 *     operations;
 *   - REVOKED scopes (connection gone, not DEMO, not CONNECTED, credential
 *     not usable, automation authorization revoked, native account identity
 *     mismatch/unproven) and a CHANGED credential generation fail closed;
 *   - non-claiming intents PROVEN legacy from durable state are out of
 *     scope — unchanged behavior.
 */
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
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
const nativeAccountId = 'demo-native-account-1';
const grantId = '55555555-5555-4555-8555-555555555555';
/** Fixed decision/authorization times so the claim↔binding copy comparison is exact. */
const fixedDecisionTime = '2026-12-02T09:30:00.000Z';
const fixedAuthorizedAt = '2026-12-02T09:30:05.000Z';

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
      decisionTime: fixedDecisionTime,
      authorizedAt: fixedAuthorizedAt,
      brokerConnectionId: connectionId,
      userId,
      credentialGeneration: 3,
      sessionAuthorityGeneration: 1,
      nativeAccountId,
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
    decisionTime: fixedDecisionTime,
    authorizedAt: fixedAuthorizedAt,
    brokerConnectionId: connectionId,
    userId,
    credentialGeneration: 3,
    sessionAuthorityGeneration: 1,
    nativeAccountId,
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
      snapshotFingerprint: 'css-abc',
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
      arbitration: {
        decisionId: 'csa-1234abcd',
        selectedFamily: 'TREND_CONTINUATION',
        decision: 'BUY',
        instrument: 'EURUSD',
        decisionTime: fixedDecisionTime,
        snapshotFingerprint: 'css-abc',
      },
      ...overrides,
    },
    reversalQuarantine: { blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' },
  };
}

/**
 * FOURTH REVIEW (finding 1) — the config dependency is the REAL NestJS
 * ConfigService (class token), never a hand-rolled structural double: the
 * provider-resolution test below proves Nest resolves it; revocation tests
 * flip real config values.
 */
function approvedConfig(overrides: Record<string, string> = {}): ConfigService {
  const values: Record<string, string> = {
    IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
    IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: userId,
    IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: connectionId,
    ...overrides,
  };
  return new ConfigService(values);
}

/** A DataSource double routing by table name in the SQL. */
function dataSourceWith(tables: {
  intents?: any[];
  decisions?: any[];
  grants?: any[];
  connections?: any[];
  error?: Error;
}): DataSource {
  const query = jest.fn(async (sql: string) => {
    if (tables.error) throw tables.error;
    if (sql.includes('FROM trading.trade_intents')) return tables.intents ?? [];
    if (sql.includes('FROM trading.m1_tactical_decisions')) return tables.decisions ?? [];
    if (sql.includes('FROM trading.risk_grants')) return tables.grants ?? [];
    if (sql.includes('FROM broker.broker_connections')) return tables.connections ?? [];
    throw new Error(`unexpected SQL in fixture: ${sql.slice(0, 60)}`);
  });
  return { query } as unknown as DataSource;
}

function intentRow(
  metadata: Record<string, unknown> | null,
  overrides: Record<string, unknown> = {},
) {
  return [
    {
      id: intentId,
      user_id: userId,
      signal_id: signalId,
      broker_connection_id: connectionId,
      instrument: 'EURUSD',
      direction: 'BUY',
      strategy_code: 'external-irexpro-multimodel-ensemble',
      metadata,
      ...overrides,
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

function grantRow(overrides: Record<string, unknown> = {}) {
  return [
    {
      user_id: userId,
      signal_id: signalId,
      broker_connection_id: connectionId,
      order_payload: { instrument: 'EURUSD', direction: 'BUY', quantity: '0.05' },
      status: 'ACTIVE',
      invalidated_at: null,
      ...overrides,
    },
  ];
}

function connectionRow(overrides: Record<string, unknown> = {}) {
  return [
    {
      account_type: 'DEMO',
      status: 'CONNECTED',
      credential_generation: 3,
      account_id: nativeAccountId,
      credential_status: 'VERIFIED',
      authorization_status: 'ACTIVE',
      authorization_revoked_at: null,
      ...overrides,
    },
  ];
}

/** The full truthful stack (positive path). */
function truthfulStack(
  overrides: {
    intents?: any[];
    decisions?: any[];
    grants?: any[];
    connections?: any[];
  } = {},
) {
  return {
    intents: overrides.intents ?? intentRow(contractClaim()),
    decisions: overrides.decisions ?? decisionRow(authorizedGovernance()),
    grants: overrides.grants ?? grantRow(),
    connections: overrides.connections ?? connectionRow(),
  };
}

const baseInput = {
  userId,
  brokerConnectionId: connectionId,
  signalId,
  tradeIntentId: intentId,
  instrument: 'EURUSD',
  direction: 'BUY' as const,
  grantId,
  // The caller's in-memory hint. Most tests drive a claiming intent (the
  // hint mirrors the seeded durable claim); legacy-scope tests override it
  // to false explicitly.
  claimHint: true,
};

function makeService(
  tables: Parameters<typeof dataSourceWith>[0],
  config: ConfigService = approvedConfig(),
) {
  return new StrategyExecutionContractService(dataSourceWith(tables), config);
}

describe('StrategyExecutionContractService.verifyAtFinalDispatch', () => {
  it('verifies a truthful authorized DEMO record end-to-end and returns the contract', async () => {
    const service = makeService(truthfulStack());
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
        nativeAccountId,
      },
    });
  });

  it('intents proven legacy from durable state (no claim anywhere AND no authorized decision) are out of scope — unchanged behavior', async () => {
    const service = makeService({
      intents: intentRow({ confidenceScore: 0.7 }),
      decisions: decisionRow(authorizedGovernance({ mode: 'shadow', authorityBinding: null })),
    });
    const result = await service.verifyAtFinalDispatch({ ...baseInput, claimHint: false });
    expect(result).toEqual({ applies: false, ok: true });
  });

  it('THIRD REVIEW (Bug B): a CLAIMING hint over a durable LEGACY intent (no durable claim, no authorized decision) fails closed — a claimed dispatch is never downgraded by stripping durable metadata', async () => {
    const service = makeService({
      intents: intentRow({ confidenceScore: 0.7 }),
      decisions: decisionRow(authorizedGovernance({ mode: 'shadow', authorityBinding: null })),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_HINT_UNPROVEN_BY_DURABLE_INTENT',
    });
  });

  it('intents with NO scheduler identity at all (manual orders) are out of scope — but ONLY when unclaimed (fourth review finding 3)', async () => {
    const service = makeService({});
    const result = await service.verifyAtFinalDispatch({
      ...baseInput,
      signalId: null,
      tradeIntentId: null,
      claimHint: false,
    });
    expect(result).toEqual({ applies: false, ok: true });
    // The previously-pinned defect: the same dispatch WITH a claim hint used
    // to slip through the early return — now it fails closed.
    const claimed = await service.verifyAtFinalDispatch({
      ...baseInput,
      signalId: null,
      tradeIntentId: null,
      claimHint: true,
    });
    expect(claimed).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_UNRESOLVED',
    });
  });

  it('rejects a claiming dispatch with both scheduler identifiers stripped', async () => {
    const service = makeService({});
    const result = await service.verifyAtFinalDispatch({
      ...baseInput,
      signalId: null,
      tradeIntentId: null,
    });
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_UNRESOLVED',
    });
  });

  // ── THIRD REVIEW FINDING 1: applicability from durable state. ───────────

  it('a MISSING durable intent with supplied scheduler identity fails closed (never downgraded to legacy)', async () => {
    const service = makeService({});
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_UNRESOLVED',
    });
  });

  it('a durable intent on a DIFFERENT connection than the dispatch fails closed (exact owner+connection)', async () => {
    // In the real database the exact owner+connection query returns no row
    // (INTENT_IDENTITY_UNRESOLVED); the row-level fence below catches the
    // same condition when a row is resolved (INTENT_IDENTITY_CONFLICT) —
    // both fences fail closed.
    const service = makeService({
      intents: intentRow(contractClaim(), {
        broker_connection_id: '99999999-9999-9999-9999-999999999999',
      }),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_CONFLICT',
    });
  });

  it('CONFLICTING identifiers (a signal id that does not match the resolved intent row) fail closed', async () => {
    const service = makeService({
      intents: intentRow(contractClaim(), { signal_id: 'sig-a-different-signal' }),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_CONFLICT',
    });
  });

  it('a STRIPPED claim on an authorized decision fails closed (tampering never downgrades to legacy)', async () => {
    const service = makeService({
      intents: intentRow({ confidenceScore: 0.7 }),
      decisions: decisionRow(authorizedGovernance()),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_STRIPPED_FROM_DURABLE_INTENT',
    });
  });

  it('a MALFORMED claim (missing required fields) fails closed', async () => {
    const service = makeService({
      intents: intentRow({
        cross_strategy_execution_contract: {
          authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
          decisionId: 'csa-1234abcd',
          // every other required field absent
        },
      }),
      decisions: decisionRow(authorizedGovernance()),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'CLAIM_MALFORMED' });
  });

  // ── FORGED decision records. ─────────────────────────────────────────────

  it('a claim without a persisted decision is FORGED (fail closed)', async () => {
    const service = makeService({
      intents: intentRow(contractClaim()),
      decisions: [],
    });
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
    const service = makeService({
      intents: intentRow(contractClaim()),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED',
    });
  });

  // ── THIRD REVIEW FINDING 2: exact durable decision identity. ─────────────

  it('a binding whose decisionId DISAGREES with the durable arbitration verdict fails closed (identity anchor)', async () => {
    const governance = authorizedGovernance({
      arbitration: {
        decisionId: 'csa-some-other-decision',
        selectedFamily: 'TREND_CONTINUATION',
        decision: 'BUY',
        instrument: 'EURUSD',
        decisionTime: fixedDecisionTime,
        snapshotFingerprint: 'css-abc',
      },
    });
    const service = makeService({
      intents: intentRow(contractClaim()),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'DECISION_IDENTITY_MISMATCH',
    });
  });

  it('a snapshot fingerprint disagreement between the governance record and the binding fails closed', async () => {
    const governance = authorizedGovernance({
      snapshotFingerprint: 'css-a-different-fingerprint',
    });
    const service = makeService({
      intents: intentRow(contractClaim()),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'DECISION_IDENTITY_MISMATCH',
    });
  });

  it('a claim that DISAGREES with the persisted binding on any field fails closed (durable copy drift)', async () => {
    const service = makeService({
      intents: intentRow(contractClaim({ snapshotFingerprint: 'css-tampered' })),
      decisions: decisionRow(authorizedGovernance()),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_BINDING_MISMATCH',
    });
  });

  it('ORDER GEOMETRY from the durable decision row must match the intent (instrument/direction)', async () => {
    // decision row geometry differs: direction SELL on the row
    const decisionRows = decisionRow(authorizedGovernance());
    decisionRows[0].direction = 'SELL';
    const svc = makeService({
      intents: intentRow(contractClaim()),
      decisions: decisionRows,
    });
    const result = await svc.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'ORDER_GEOMETRY_MISMATCH',
    });
  });

  it('the ACTUAL strategy code must be the multimodel ensemble — an M1-tactical intent never claims the authority', async () => {
    const service = makeService({
      intents: intentRow(contractClaim(), {
        strategy_code: 'external-irexpro-m1-tactical',
      }),
      decisions: decisionRow(authorizedGovernance()),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'STRATEGY_CODE_UNPROVEN',
    });
  });

  it('the GRANT PAYLOAD must bind this exact user + connection + signal + geometry (third review finding 2)', async () => {
    const service = makeService(
      truthfulStack({
        grants: grantRow({
          order_payload: { instrument: 'GBPUSD', direction: 'BUY', quantity: '0.05' },
        }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'GRANT_PAYLOAD_MISMATCH',
    });
  });

  it('a claiming dispatch with NO grant commitment fails closed (grant identity unproven)', async () => {
    const service = makeService(truthfulStack());
    const result = await service.verifyAtFinalDispatch({ ...baseInput, grantId: null });
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'GRANT_IDENTITY_UNPROVEN',
    });
  });

  it('a grant for a DIFFERENT signal fails closed', async () => {
    const service = makeService(
      truthfulStack({ grants: grantRow({ signal_id: 'sig-not-this-one' }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'GRANT_PAYLOAD_MISMATCH',
    });
  });

  it('an INVALIDATED grant fails closed', async () => {
    const service = makeService(
      truthfulStack({
        grants: grantRow({
          status: 'INVALIDATED',
          invalidated_at: new Date(),
        }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'GRANT_PAYLOAD_MISMATCH',
    });
  });

  // ── Quarantine + concessions + binding match (second review, retained). ──

  it('a QUARANTINED original route can never be relabeled with the new authority', async () => {
    const governance = authorizedGovernance({
      originalExecutionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
      authorityBinding: authorizedBinding({
        originalExecutionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
      }),
    });
    const service = makeService({
      intents: intentRow(
        contractClaim({
          originalExecutionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
        }),
      ),
      decisions: decisionRow(governance),
    });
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
    const service = makeService({
      intents: intentRow(contractClaim()),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_LEGACY_CONCESSIONS_ACTIVE',
    });
  });

  it('a binding that does not match the intent (direction) is FORGED', async () => {
    // The claim is tampered consistently with the binding (SELL) — the
    // durable INTENT row still says BUY, so the binding↔intent match fails.
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({ decision: 'SELL' }),
    });
    const service = makeService({
      intents: intentRow(contractClaim({ direction: 'SELL' })),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_BINDING_MISMATCH',
    });
  });

  it('a binding from a DIFFERENT connection is FORGED', async () => {
    // Claim + binding consistently point at another connection — the
    // durable intent row (and the dispatch) still use the bound connection.
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({
        brokerConnectionId: '99999999-9999-9999-9999-999999999999',
      }),
    });
    const service = makeService({
      intents: intentRow(
        contractClaim({ brokerConnectionId: '99999999-9999-9999-9999-999999999999' }),
      ),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CLAIM_FORGED_BINDING_MISMATCH',
    });
  });

  it('a family mismatch between the arbitration family and the admission family fails closed', async () => {
    // Claim + binding consistently tampered (continuation family, reversal
    // admission) — the family↔admission exact match still fails closed.
    const governance = authorizedGovernance({
      authorityBinding: authorizedBinding({
        selectedFamily: 'TREND_CONTINUATION',
        admissionFamily: 'CONFIRMED_REVERSAL',
      }),
    });
    const service = makeService({
      intents: intentRow(contractClaim({ admissionFamily: 'CONFIRMED_REVERSAL' })),
      decisions: decisionRow(governance),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'FAMILY_MISMATCH' });
  });

  // ── THIRD REVIEW FINDING 3: config revalidation at final dispatch. ───────

  it('CONFIG REVOCATION (feature flag off at dispatch time) fails closed', async () => {
    const service = makeService(
      truthfulStack(),
      approvedConfig({ IREXPRO_CROSS_STRATEGY_ARBITRATION: 'disabled' }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'CONFIG_REVOKED' });
  });

  it('a MISSING config reader is impossible by construction — the dependency is mandatory (fourth review finding 1)', async () => {
    // FOURTH REVIEW (finding 1): the config reader can no longer be absent:
    // ConfigService is injected by its class token as a MANDATORY
    // constructor dependency (TypeScript enforces the argument at compile
    // time; the Nest TestingModule without a ConfigService provider fails to
    // instantiate — proven in the provider-resolution describe below). A
    // config revocation therefore always surfaces as a REAL disabled flag,
    // never as a silently-missing reader.
    const service = makeService(
      truthfulStack(),
      approvedConfig({ IREXPRO_CROSS_STRATEGY_ARBITRATION: '' }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'CONFIG_REVOKED' });
  });

  it('a dispatch OUTSIDE the configured approved owner+connection scope fails closed', async () => {
    const service = makeService(
      truthfulStack(),
      approvedConfig({
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: '99999999-9999-9999-9999-999999999999',
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_NOT_APPROVED_OWNER_CONNECTION',
    });
  });

  it('UNSET approved-scope configuration fails closed', async () => {
    const service = makeService(
      truthfulStack(),
      approvedConfig({ IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: '' }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_NOT_APPROVED_OWNER_CONNECTION',
    });
  });

  // ── Freshness. ────────────────────────────────────────────────────────────

  it('a STALE authorization (queued/retried/restarted beyond one M1 slot) never dispatches', async () => {
    const service = makeService(
      truthfulStack({ decisions: decisionRow(authorizedGovernance(), 120_000) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_EXPIRED' });
  });

  it('a future-dated decision never dispatches', async () => {
    const service = makeService(
      truthfulStack({ decisions: decisionRow(authorizedGovernance(), -60_000) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_EXPIRED' });
  });

  // ── Connection scope (rebind/revocation fencing). ─────────────────────────

  it('a REVOKED scope (connection deleted / not found) fails closed', async () => {
    const service = makeService(truthfulStack({ connections: [] }));
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_FOUND',
    });
  });

  it('a LIVE connection at dispatch time fails closed (DEMO-only authority)', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ account_type: 'LIVE' }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_DEMO',
    });
  });

  it('a DISCONNECTED connection at dispatch time fails closed (revocation)', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ status: 'DISCONNECTED' }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'SCOPE_REVOKED_CONNECTION_NOT_CONNECTED',
    });
  });

  it('a NON-USABLE credential lifecycle state (REVOKED/EXPIRED/INVALID) fails closed', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ credential_status: 'REVOKED' }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'CREDENTIAL_NOT_USABLE' });
  });

  it('a REVOKED automation authorization state fails closed', async () => {
    const service = makeService(
      truthfulStack({
        connections: connectionRow({
          authorization_status: 'REVOKED',
          authorization_revoked_at: new Date(),
        }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_REVOKED' });
  });

  // ── FOURTH REVIEW (finding 3): exact ALLOWLIST of the automation
  // authorization state — every non-ACTIVE state fails closed, not only the
  // previously-denied REVOKED/SUSPENDED pair. ────────────────────────────────

  it.each([
    'SUSPENDED',
    'ERROR',
    'DISCONNECTED',
    'NOT_CONNECTED',
    'CONNECTING',
    'VERIFYING',
    'AUTHORIZED',
    'READY',
    'SOMETHING_NEW',
    null,
  ])(
    'a NON-ACTIVE automation authorization state (%s) fails closed — exact allowlist',
    async (authorization_status) => {
      const service = makeService(
        truthfulStack({
          connections: connectionRow({ authorization_status }),
        }),
      );
      const result = await service.verifyAtFinalDispatch(baseInput);
      expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_REVOKED' });
    },
  );

  it('an ACTIVE state WITH a revocation timestamp still fails closed', async () => {
    const service = makeService(
      truthfulStack({
        connections: connectionRow({
          authorization_status: 'ACTIVE',
          authorization_revoked_at: new Date(),
        }),
      }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'AUTHORIZATION_REVOKED' });
  });

  it('a CHANGED credential generation (rotation between submit and dispatch) fences the rebind', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ credential_generation: 4 }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'CREDENTIAL_GENERATION_CHANGED',
    });
  });

  // ── Native account identity (third review finding 3). ─────────────────────

  it('a REPOINTED native account identity (current row differs from the binding) fails closed', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ account_id: 'demo-native-account-OTHER' }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'NATIVE_ACCOUNT_IDENTITY_MISMATCH',
    });
  });

  it('an UNPROVEN native account identity (null account id) fails closed', async () => {
    const service = makeService(
      truthfulStack({ connections: connectionRow({ account_id: null }) }),
    );
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'NATIVE_ACCOUNT_IDENTITY_UNPROVEN',
    });
  });

  it('an unreadable store fails closed (never silently verified)', async () => {
    const service = makeService({
      intents: intentRow(contractClaim()),
      error: new Error('db down'),
    });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_READ_FAILED',
    });
  });
});

describe('StrategyExecutionContractService.assertFinalFreshness', () => {
  const contract = {
    decisionId,
    signalId,
    tradeIntentId: intentId,
    authorityPath: CROSS_STRATEGY_AUTHORITY_PATH as typeof CROSS_STRATEGY_AUTHORITY_PATH,
    family: 'TREND_CONTINUATION',
    admissionFamily: 'TREND_CONTINUATION' as const,
    instrument: 'EURUSD',
    direction: 'BUY' as const,
    decisionTime: new Date(Date.now() - 5_000).toISOString(),
    verifiedAt: new Date().toISOString(),
    originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
    credentialGeneration: 3,
    nativeAccountId,
  };

  it('a fresh contract passes the final freshness fence', async () => {
    const service = makeService({});
    expect(service.assertFinalFreshness(contract)).toEqual({ ok: true });
  });

  it('a contract that EXPIRED during the awaited market-safety/commitment operations is blocked (third review finding 3)', async () => {
    const service = makeService({});
    const stale = {
      ...contract,
      decisionTime: new Date(Date.now() - 120_000).toISOString(),
    };
    const result = service.assertFinalFreshness(stale);
    expect(result).toMatchObject({ ok: false, reason: 'AUTHORIZATION_EXPIRED' });
  });

  it('an unparseable decision time never passes the fence', async () => {
    const service = makeService({});
    const corrupt = { ...contract, decisionTime: 'not-a-timestamp' };
    expect(service.assertFinalFreshness(corrupt)).toMatchObject({
      ok: false,
      reason: 'AUTHORIZATION_EXPIRED',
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

// ─── FOURTH REVIEW (finding 1): Nest provider resolution + revocation ───────

describe('StrategyExecutionContractService — Nest provider resolution (fourth review finding 1)', () => {
  it('resolves through a REAL Nest TestingModule with the ConfigService class token (not manual new)', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        StrategyExecutionContractService,
        { provide: ConfigService, useValue: approvedConfig() },
        { provide: DataSource, useValue: dataSourceWith(truthfulStack()) },
      ],
    }).compile();
    const service = moduleRef.get(StrategyExecutionContractService);
    expect(service).toBeInstanceOf(StrategyExecutionContractService);
    // The resolved instance actually verifies a truthful stack end-to-end —
    // the injected ConfigService is read at the dispatch boundary.
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: true });
  });

  it('the ConfigService dependency is MANDATORY — a module without it fails to instantiate (never silently optional)', async () => {
    await expect(
      Test.createTestingModule({
        providers: [
          StrategyExecutionContractService,
          { provide: DataSource, useValue: dataSourceWith(truthfulStack()) },
        ],
      }).compile(),
    ).rejects.toThrow();
  });

  it('proves CONFIG REVOCATION with the real ConfigService: a disabled flag fails closed at dispatch', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        StrategyExecutionContractService,
        {
          provide: ConfigService,
          useValue: approvedConfig({ IREXPRO_CROSS_STRATEGY_ARBITRATION: 'disabled' }),
        },
        { provide: DataSource, useValue: dataSourceWith(truthfulStack()) },
      ],
    }).compile();
    const service = moduleRef.get(StrategyExecutionContractService);
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'CONFIG_REVOKED' });
  });
});

// ─── FOURTH REVIEW (finding 3): claimHint before the early return, and
// uniqueness of the durable linkage (no LIMIT-1 choice presented as proof). ──

describe('StrategyExecutionContractService — exact identifiers and durable-linkage uniqueness (fourth review finding 3)', () => {
  it('a CLAIMING dispatch WITHOUT exact identifiers fails closed — never downgraded to legacy by the early return', async () => {
    const service = makeService(truthfulStack());
    const result = await service.verifyAtFinalDispatch({
      ...baseInput,
      signalId: null,
      tradeIntentId: null,
      claimHint: true,
    });
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'INTENT_IDENTITY_UNRESOLVED',
    });
  });

  it('an UNCLAIMED manual dispatch without identifiers stays out of scope (legacy behavior retained)', async () => {
    const service = makeService(truthfulStack());
    const result = await service.verifyAtFinalDispatch({
      ...baseInput,
      signalId: null,
      tradeIntentId: null,
      claimHint: false,
    });
    expect(result).toEqual({ applies: false, ok: true });
  });

  it('an AMBIGUOUS durable intent linkage (multiple matching rows) fails closed — LIMIT 1 is not a uniqueness proof', async () => {
    const stack = truthfulStack();
    const intents = stack.intents ?? [];
    const service = makeService({ ...stack, intents: [...intents, { ...intents[0] }] });
    const result = await service.verifyAtFinalDispatch({
      ...baseInput,
      tradeIntentId: null,
    });
    expect(result).toMatchObject({ applies: true, ok: false, reason: 'INTENT_IDENTITY_AMBIGUOUS' });
  });

  it('an AMBIGUOUS persisted-decision linkage (multiple linked decision rows) fails closed', async () => {
    const stack = truthfulStack();
    const decisions = stack.decisions ?? [];
    const service = makeService({ ...stack, decisions: [...decisions, { ...decisions[0] }] });
    const result = await service.verifyAtFinalDispatch(baseInput);
    expect(result).toMatchObject({
      applies: true,
      ok: false,
      reason: 'DECISION_IDENTITY_AMBIGUOUS',
    });
  });
});
