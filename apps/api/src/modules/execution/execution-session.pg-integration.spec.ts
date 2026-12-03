import { DataSource, Repository } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import { RiskGrantService, RiskGrantIssuanceInput } from '../risk/risk-grant.service';
import { ScopeConcurrentSessionGrants1796270001000 } from '../../database/migrations/1796270001000-ScopeConcurrentSessionGrants';
import { ExecutionService } from './execution.service';
import type { EmergencyFlattenProducer } from './jobs/emergency-flatten.producer';
import { TradingSession, TradingSessionStatus } from './entities/trading-session.entity';
import { RiskGrant } from './entities/risk-grant.entity';
import { ExecutionConfirmation } from './entities/execution-confirmation.entity';
import {
  ExecutionMode,
  ExecutionConfirmationStatus,
  RiskGrantStatus,
} from './interfaces/execution-authority';
import {
  ActiveSessionConflictException,
  ExecutionSessionResolutionService,
} from './execution-session.resolution';
import { BrokerService } from '../broker/broker.service';
import { ExecutionOrchestrator } from './orchestration/execution-orchestrator.service';
import { FinalDispatchBoundary } from './orchestration/final-dispatch-boundary';
import { TradeLifecycleCasService } from './orders/trade-lifecycle-cas.service';
import type { TradeIntentService } from './services/trade-intent.service';
import { AuditService } from '../audit/audit.service';
import { DomainEventBus } from '../events/event-bus.service';
import { Trade } from './entities/trade.entity';

/**
 * Sprint 56 correction round 5 — real-PostgreSQL session-authority proofs
 * (architect issues #295/#298):
 *
 *   1. 20 concurrent startSession calls race the partial unique index
 *      uq_trading_sessions_one_active_per_user (migration 1754000000000):
 *      exactly ONE ACTIVE row survives, every caller resolves the SAME
 *      session (unique-violation catch → re-read the winner).
 *   2. The audited execution-mode change CAS-bumps authority_generation and
 *      INVALIDATES the outstanding ACTIVE RiskGrant (reason
 *      SESSION_AUTHORITY_GENERATION_CHANGED) + REVOKES the PENDING
 *      confirmation on real PostgreSQL.
 *
 * Gated exactly like execution.pg-integration.spec.ts: honored via the jest
 * testPathIgnorePatterns 'pg-integration' entry — typechecks locally, runs on
 * PostgreSQL in CI (DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME).
 */
describe('ExecutionService — session authority on real PostgreSQL (#295/#298)', () => {
  let dataSource: DataSource;
  let service: ExecutionService;
  let sessionRepo: Repository<TradingSession>;
  let riskGrantRepo: Repository<RiskGrant>;
  let confirmationRepo: Repository<ExecutionConfirmation>;
  let brokerService: {
    findConnectionsByIds: jest.Mock;
    isConnectionExecutable: jest.Mock;
  };
  /** Logical account key per connection; tests may collapse two rows onto one account. */
  let logicalKeys: Record<string, string | null>;
  let auditService: { log: jest.Mock };

  const USER = '11111111-1111-4111-8111-111111111111';
  const CONN_A = '33333333-3333-4333-8333-333333333333';
  const CONN_B = '44444444-4444-4444-8444-444444444444';
  const DIGEST = (char: string) => char.repeat(64);

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'irexpro',
      password: process.env.DB_PASSWORD ?? 'test_password',
      database: process.env.DB_NAME ?? 'irexpro_test',
      entities: [TradingSession, RiskGrant, ExecutionConfirmation],
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS trading');

    // trading.trading_sessions — baseline columns + the execution-authority
    // columns from migration 1754000000000 (execution_mode,
    // authority_generation) + the partial unique one-ACTIVE-per-user.
    await dataSource.query('DROP TABLE IF EXISTS trading.execution_confirmations');
    await dataSource.query('DROP TABLE IF EXISTS trading.risk_grants');
    await dataSource.query('DROP TABLE IF EXISTS trading.trading_sessions');
    await dataSource.query(`CREATE TABLE trading.trading_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      broker_connection_id uuid NOT NULL,
      logical_account_key varchar(255),
      execution_mode varchar(20) NOT NULL DEFAULT 'PAPER_ONLY',
      authority_generation integer NOT NULL DEFAULT 1,
      status varchar(30) NOT NULL DEFAULT 'ACTIVE',
      opening_balance numeric(15,2),
      account_currency varchar(3),
      opening_snapshot_id uuid,
      opening_snapshot_generation integer,
      peak_equity numeric(15,2),
      risk_profile_snapshot jsonb,
      started_at timestamptz NOT NULL DEFAULT NOW(),
      ended_at timestamptz,
      close_ai_positions_on_stop boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_trading_sessions_execution_mode
        CHECK (execution_mode IN ('PAPER_ONLY', 'SEMI_AUTO', 'FULL_AUTO')),
      CONSTRAINT ck_trading_sessions_authority_generation
        CHECK (authority_generation >= 1)
    )`);
    // Concurrent account authority (2026-12-03): one NON-ENDED session per
    // logical broker account and per connection. PAUSED/SUSPENDED still own
    // the account, so Stop/Start cannot reset risk limits.
    await dataSource.query(`
      CREATE UNIQUE INDEX uq_trading_sessions_one_open_per_logical_account
      ON trading.trading_sessions (user_id, logical_account_key)
      WHERE status <> 'ENDED' AND logical_account_key IS NOT NULL`);
    await dataSource.query(`
      CREATE UNIQUE INDEX uq_trading_sessions_one_open_per_connection
      ON trading.trading_sessions (user_id, broker_connection_id)
      WHERE status <> 'ENDED'`);

    // trading.risk_grants / trading.execution_confirmations — mirrors
    // migration 1754000000000 (subset exercised by this spec's authority rows).
    await dataSource.query(`CREATE TABLE trading.risk_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      signal_id varchar(100) NOT NULL,
      signal_payload_digest varchar(64) NOT NULL,
      session_id uuid NOT NULL,
      session_generation integer NOT NULL,
      execution_mode varchar(20) NOT NULL,
      broker_connection_id uuid NOT NULL,
      credential_generation integer,
      provider_broker_identity varchar(100),
      provider_verification_fingerprint varchar(128),
      risk_profile_id uuid,
      risk_profile_version integer,
      risk_profile_hash varchar(64),
      account_snapshot_id uuid,
      account_snapshot_generation integer,
      account_snapshot_observed_at timestamptz,
      authority_generation integer NOT NULL,
      kill_switch_generation integer,
      execution_control_revision integer,
      authority_binding_digest varchar(64),
      trading_policy_revision integer,
      provider_verification_revision integer,
      order_payload_digest varchar(64) NOT NULL,
      order_payload jsonb NOT NULL,
      quote_ref jsonb,
      issued_at timestamptz NOT NULL DEFAULT NOW(),
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      invalidated_at timestamptz,
      invalidation_reason varchar(200),
      status varchar(30) NOT NULL DEFAULT 'ACTIVE',
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    )`);
    await dataSource.query(`CREATE TABLE trading.execution_confirmations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      session_id uuid NOT NULL,
      session_generation integer NOT NULL,
      signal_id varchar(100) NOT NULL,
      broker_connection_id uuid NOT NULL,
      risk_grant_id uuid,
      order_payload_digest varchar(64) NOT NULL,
      instrument varchar(50) NOT NULL,
      direction varchar(10) NOT NULL,
      quantity numeric(18,8) NOT NULL,
      stop_loss numeric(18,8),
      take_profit numeric(18,8),
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      revoked_at timestamptz,
      status varchar(30) NOT NULL DEFAULT 'PENDING',
      created_at timestamptz NOT NULL DEFAULT NOW(),
      updated_at timestamptz NOT NULL DEFAULT NOW()
    )`);

    // Exercise the actual upgrade from the predecessor's user/signal indexes.
    await dataSource.query(`
      CREATE UNIQUE INDEX uq_risk_grants_one_active_per_user_signal
      ON trading.risk_grants (user_id, signal_id) WHERE status = 'ACTIVE'`);
    await dataSource.query(`
      CREATE UNIQUE INDEX uq_execution_confirmations_one_pending_per_user_signal
      ON trading.execution_confirmations (user_id, signal_id) WHERE status = 'PENDING'`);
    const grantMigration = dataSource.createQueryRunner();
    try {
      await grantMigration.connect();
      await new ScopeConcurrentSessionGrants1796270001000().up(grantMigration);
    } finally {
      await grantMigration.release();
    }

    sessionRepo = dataSource.getRepository(TradingSession);
    riskGrantRepo = dataSource.getRepository(RiskGrant);
    confirmationRepo = dataSource.getRepository(ExecutionConfirmation);

    const resolution = new ExecutionSessionResolutionService(sessionRepo);
    auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const eventBus = { publish: jest.fn() } as unknown as DomainEventBus;
    logicalKeys = {
      [CONN_A]: 'paper-broker|demo|account-A',
      [CONN_B]: 'paper-broker|live|account-B',
    };
    brokerService = {
      findConnectionsByIds: jest.fn().mockImplementation(async (ids: string[]) =>
        ids.map((id) => ({
          id,
          userId: USER,
          brokerId: 'paper-broker',
          status: 'CONNECTED',
          authorizationStatus: 'ACTIVE',
          logicalAccountKey: logicalKeys[id] ?? null,
        })),
      ),
      isConnectionExecutable: jest.fn().mockReturnValue(true),
    };

    service = new ExecutionService(
      {} as Repository<Trade>, // trade repo — not exercised by this matrix
      sessionRepo,
      brokerService as unknown as BrokerService,
      {} as ExecutionOrchestrator,
      auditService as unknown as AuditService,
      dataSource,
      // Round 7 (P1): the durable-flatten producer is a stub seam here.
      {} as EmergencyFlattenProducer,
      eventBus,
      riskGrantRepo,
      confirmationRepo,
      resolution,
      // Round 5 (task 50-c): boundary + trade-lifecycle CAS are stub seams in
      // this session-authority matrix (their real-store proofs live in the
      // dedicated final-dispatch-boundary / trade-cas specs).
      {} as FinalDispatchBoundary,
      {} as TradeLifecycleCasService,
      // Round 6 §2: the durable TradeIntent guard is a stub seam in this
      // session-authority matrix (executeTrade is not exercised here).
      {
        resolveIntentForExecutionBySignal: jest.fn(),
        markExecuted: jest.fn(),
        markRejected: jest.fn(),
      } as unknown as TradeIntentService,
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  beforeEach(async () => {
    logicalKeys = {
      [CONN_A]: 'paper-broker|demo|account-A',
      [CONN_B]: 'paper-broker|live|account-B',
    };
    await dataSource.query('DELETE FROM trading.execution_confirmations');
    await dataSource.query('DELETE FROM trading.risk_grants');
    await dataSource.query('DELETE FROM trading.trading_sessions');
    auditService.log.mockClear();
  });

  it('20 concurrent startSession calls: exactly ONE ACTIVE row survives and every caller resolves it', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        service.startSession(USER, CONN_A, '10000.00', null, ExecutionMode.PAPER_ONLY),
      ),
    );

    // The partial unique index arbitrates the race: every loser catches the
    // unique violation, re-reads the winner, and resolves the SAME session.
    const fulfilled = results.filter(
      (r) => r.status === 'fulfilled',
    ) as PromiseFulfilledResult<TradingSession>[];
    expect(fulfilled).toHaveLength(20);
    expect(new Set(fulfilled.map((r) => r.value.id)).size).toBe(1);

    const activeRows = await dataSource.query(
      `SELECT COUNT(*) AS n FROM trading.trading_sessions WHERE user_id = $1 AND status = 'ACTIVE'`,
      [USER],
    );
    expect(Number(activeRows[0].n)).toBe(1);

    const row = await dataSource.query(
      `SELECT execution_mode, authority_generation FROM trading.trading_sessions WHERE user_id = $1`,
      [USER],
    );
    expect(row[0].execution_mode).toBe('PAPER_ONLY');
    expect(Number(row[0].authority_generation)).toBe(1);
  });

  it('mode change invalidates the outstanding RiskGrant and revokes the PENDING confirmation (generation CAS)', async () => {
    const session = await service.startSession(
      USER,
      CONN_A,
      '10000.00',
      null,
      ExecutionMode.PAPER_ONLY,
    );
    const grant = riskGrantRepo.create({
      userId: USER,
      signalId: 'sig-pg-1',
      signalPayloadDigest: DIGEST('a'),
      sessionId: session.id,
      sessionGeneration: 1,
      executionMode: ExecutionMode.PAPER_ONLY,
      brokerConnectionId: CONN_A,
      authorityGeneration: 1,
      orderPayloadDigest: DIGEST('b'),
      orderPayload: {
        instrument: 'EURUSD',
        direction: 'BUY',
        quantity: '0.1',
        orderType: 'MARKET',
      },
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: RiskGrantStatus.ACTIVE,
    });
    const savedGrant = await riskGrantRepo.save(grant);
    const confirmation = confirmationRepo.create({
      userId: USER,
      sessionId: session.id,
      sessionGeneration: 1,
      signalId: 'sig-pg-1',
      brokerConnectionId: CONN_A,
      orderPayloadDigest: DIGEST('b'),
      instrument: 'EURUSD',
      direction: 'BUY',
      quantity: '0.1',
      expiresAt: new Date(Date.now() + 60_000),
      status: ExecutionConfirmationStatus.PENDING,
    });
    const savedConfirmation = await confirmationRepo.save(confirmation);

    const updated = await service.changeExecutionMode(USER, session.id, ExecutionMode.SEMI_AUTO);

    expect(updated.executionMode).toBe(ExecutionMode.SEMI_AUTO);
    expect(updated.authorityGeneration).toBe(2);

    const grantAfter = await riskGrantRepo.findOne({ where: { id: savedGrant.id } });
    expect(grantAfter?.status).toBe(RiskGrantStatus.INVALIDATED);
    expect(grantAfter?.invalidationReason).toBe('SESSION_AUTHORITY_GENERATION_CHANGED');
    expect(grantAfter?.invalidatedAt).toBeInstanceOf(Date);

    const confirmationAfter = await confirmationRepo.findOne({
      where: { id: savedConfirmation.id },
    });
    expect(confirmationAfter?.status).toBe(ExecutionConfirmationStatus.REVOKED);
    expect(confirmationAfter?.revokedAt).toBeInstanceOf(Date);

    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRADING_SESSION_MODE_CHANGED',
        resourceId: session.id,
        metadata: expect.objectContaining({
          invalidatedRiskGrants: 1,
          revokedExecutionConfirmations: 1,
        }),
      }),
    );
  });

  it('DEMO and LIVE start concurrently on DIFFERENT accounts — both survive independently', async () => {
    const [demo, live] = await Promise.all([
      service.startSession(USER, CONN_A, '10000.00', null, ExecutionMode.PAPER_ONLY),
      service.startSession(USER, CONN_B, '50000.00', null, ExecutionMode.FULL_AUTO),
    ]);

    expect(demo.brokerConnectionId).toBe(CONN_A);
    expect(live.brokerConnectionId).toBe(CONN_B);
    expect(demo.id).not.toBe(live.id);
    expect(demo.logicalAccountKey).toBe(logicalKeys[CONN_A]);
    expect(live.logicalAccountKey).toBe(logicalKeys[CONN_B]);

    const rows = await dataSource.query(
      `SELECT broker_connection_id, logical_account_key, execution_mode
         FROM trading.trading_sessions WHERE user_id = $1 AND status <> 'ENDED'
         ORDER BY broker_connection_id`,
      [USER],
    );
    expect(rows).toHaveLength(2);
    expect(
      rows.map((r: { broker_connection_id: string }) => r.broker_connection_id).sort(),
    ).toEqual([CONN_A, CONN_B].sort());
  });

  it('keeps same-signal grants and confirmation rebinds isolated across concurrent accounts', async () => {
    const [demo, live] = await Promise.all([
      service.startSession(USER, CONN_A, '10000.00', null, ExecutionMode.SEMI_AUTO),
      service.startSession(USER, CONN_B, '10000.00', null, ExecutionMode.SEMI_AUTO),
    ]);
    const resolver = new ExecutionSessionResolutionService(sessionRepo);
    const grants = new RiskGrantService(
      riskGrantRepo,
      confirmationRepo,
      auditService as unknown as AuditService,
      { get: jest.fn().mockReturnValue(null) } as unknown as ModuleRef,
    );
    const input = (session: TradingSession): RiskGrantIssuanceInput => ({
      userId: USER,
      signalId: 'same-market-opportunity',
      signalPayloadDigest: DIGEST('a'),
      sessionId: session.id,
      sessionGeneration: session.authorityGeneration,
      executionMode: ExecutionMode.SEMI_AUTO,
      brokerConnectionId: session.brokerConnectionId,
      providerBrokerIdentity: null,
      providerVerificationFingerprint: null,
      riskProfileId: null,
      riskProfileVersion: null,
      riskProfileHash: null,
      accountSnapshotId: null,
      accountSnapshotGeneration: null,
      accountSnapshotObservedAt: null,
      authorityGeneration: 1,
      killSwitchGeneration: null,
      executionControlRevision: null,
      tradingPolicyRevision: null,
      providerVerificationRevision: null,
      credentialGeneration: null,
      orderPayloadDigest: DIGEST('b'),
      orderPayload: {
        instrument: 'EURUSD',
        direction: 'BUY',
        quantity: '0.1',
        orderType: 'MARKET',
      },
      quoteRef: null,
      issuedAt: new Date(),
    });
    const [a, b] = await Promise.all([
      grants.issueGrant(input(demo)),
      grants.issueGrant(input(live)),
    ]);
    expect(a.grant.id).not.toBe(b.grant.id);
    expect(await riskGrantRepo.count({ where: { status: RiskGrantStatus.ACTIVE } })).toBe(2);
    expect(
      await confirmationRepo.count({ where: { status: ExecutionConfirmationStatus.PENDING } }),
    ).toBe(2);
    await expect(resolver.resolveActiveSessionAuthority(USER)).rejects.toThrow();
    await expect(
      resolver.resolveActiveSessionAuthority(USER, {
        sessionId: live.id,
        brokerConnectionId: CONN_B,
      }),
    ).resolves.toMatchObject({ sessionId: live.id, brokerConnectionId: CONN_B });
    const confirmation = await confirmationRepo.findOneByOrFail({ riskGrantId: a.grant.id });
    await expect(
      grants.issueGrant({ ...input(live), rebindConfirmationId: confirmation.id }),
    ).rejects.toThrow('no longer PENDING');
    expect((await confirmationRepo.findOneByOrFail({ id: confirmation.id })).riskGrantId).toBe(
      a.grant.id,
    );
    await service.endSession(USER, TradingSessionStatus.ENDED, { expectedSessionId: demo.id });
    expect((await riskGrantRepo.findOneByOrFail({ id: a.grant.id })).status).toBe(
      RiskGrantStatus.INVALIDATED,
    );
    expect((await riskGrantRepo.findOneByOrFail({ id: b.grant.id })).status).toBe(
      RiskGrantStatus.ACTIVE,
    );
    expect((await confirmationRepo.findOneByOrFail({ riskGrantId: b.grant.id })).status).toBe(
      ExecutionConfirmationStatus.PENDING,
    );
  });

  it('one logical account reached through TWO connection rows admits only ONE open session', async () => {
    logicalKeys = { [CONN_A]: 'paper-broker|demo|shared', [CONN_B]: 'paper-broker|demo|shared' };
    const first = await service.startSession(
      USER,
      CONN_A,
      '10000.00',
      null,
      ExecutionMode.PAPER_ONLY,
    );

    await expect(
      service.startSession(USER, CONN_B, '10000.00', null, ExecutionMode.PAPER_ONLY),
    ).rejects.toBeInstanceOf(ActiveSessionConflictException);

    const rows = await dataSource.query(
      `SELECT broker_connection_id FROM trading.trading_sessions WHERE user_id = $1 AND status <> 'ENDED'`,
      [USER],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].broker_connection_id).toBe(CONN_A);
    expect(first.status).toBe('ACTIVE');
  });

  it('a SUSPENDED account cannot be restarted to reset its risk limits while the other account keeps running', async () => {
    const demo = await service.startSession(
      USER,
      CONN_A,
      '10000.00',
      null,
      ExecutionMode.PAPER_ONLY,
    );
    const live = await service.startSession(
      USER,
      CONN_B,
      '50000.00',
      null,
      ExecutionMode.FULL_AUTO,
    );

    await dataSource.query(
      `UPDATE trading.trading_sessions SET status = 'SUSPENDED_RISK_LIMIT'
         WHERE id = $1`,
      [demo.id],
    );

    await expect(
      service.startSession(USER, CONN_A, '10000.00', null, ExecutionMode.PAPER_ONLY),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ sessionStatus: 'SUSPENDED_RISK_LIMIT' }),
    });

    const demoRow = await dataSource.query(
      `SELECT status, authority_generation FROM trading.trading_sessions WHERE id = $1`,
      [demo.id],
    );
    expect(demoRow[0].status).toBe('SUSPENDED_RISK_LIMIT');

    // The other account is untouched and may still start/continue.
    const liveRow = await dataSource.query(
      `SELECT status FROM trading.trading_sessions WHERE id = $1`,
      [live.id],
    );
    expect(liveRow[0].status).toBe('ACTIVE');
  });

  it('ending one account leaves the other account session and its authority untouched', async () => {
    const demo = await service.startSession(
      USER,
      CONN_A,
      '10000.00',
      null,
      ExecutionMode.PAPER_ONLY,
    );
    const live = await service.startSession(
      USER,
      CONN_B,
      '50000.00',
      null,
      ExecutionMode.FULL_AUTO,
    );

    const liveGrant = riskGrantRepo.create({
      userId: USER,
      signalId: 'sig-live-1',
      signalPayloadDigest: DIGEST('c'),
      sessionId: live.id,
      sessionGeneration: 1,
      executionMode: ExecutionMode.FULL_AUTO,
      brokerConnectionId: CONN_B,
      authorityGeneration: 1,
      orderPayloadDigest: DIGEST('d'),
      orderPayload: {
        instrument: 'EURUSD',
        direction: 'BUY',
        quantity: '0.1',
        orderType: 'MARKET',
      },
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: RiskGrantStatus.ACTIVE,
    });
    const savedLiveGrant = await riskGrantRepo.save(liveGrant);

    await service.endSession(USER, TradingSessionStatus.ENDED, {
      closeAiPositionsOnStop: true,
      expectedSessionId: demo.id,
    });

    const demoRow = await dataSource.query(
      `SELECT status, close_ai_positions_on_stop FROM trading.trading_sessions WHERE id = $1`,
      [demo.id],
    );
    expect(demoRow[0].status).toBe('ENDED');
    expect(demoRow[0].close_ai_positions_on_stop).toBe(true);

    const liveRow = await dataSource.query(
      `SELECT status, close_ai_positions_on_stop FROM trading.trading_sessions WHERE id = $1`,
      [live.id],
    );
    expect(liveRow[0].status).toBe('ACTIVE');
    expect(liveRow[0].close_ai_positions_on_stop).toBe(false);

    const grantAfter = await riskGrantRepo.findOne({ where: { id: savedLiveGrant.id } });
    expect(grantAfter?.status).toBe(RiskGrantStatus.ACTIVE);
  });

  it('a mode change on one account invalidates only that account’s grant', async () => {
    const demo = await service.startSession(
      USER,
      CONN_A,
      '10000.00',
      null,
      ExecutionMode.PAPER_ONLY,
    );
    const live = await service.startSession(
      USER,
      CONN_B,
      '50000.00',
      null,
      ExecutionMode.FULL_AUTO,
    );

    const demoGrant = await riskGrantRepo.save(
      riskGrantRepo.create({
        userId: USER,
        signalId: 'sig-demo-1',
        signalPayloadDigest: DIGEST('e'),
        sessionId: demo.id,
        sessionGeneration: 1,
        executionMode: ExecutionMode.PAPER_ONLY,
        brokerConnectionId: CONN_A,
        authorityGeneration: 1,
        orderPayloadDigest: DIGEST('f'),
        orderPayload: {
          instrument: 'EURUSD',
          direction: 'BUY',
          quantity: '0.1',
          orderType: 'MARKET',
        },
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status: RiskGrantStatus.ACTIVE,
      }),
    );
    const liveGrant = await riskGrantRepo.save(
      riskGrantRepo.create({
        userId: USER,
        signalId: 'sig-live-2',
        signalPayloadDigest: DIGEST('1'),
        sessionId: live.id,
        sessionGeneration: 1,
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: CONN_B,
        authorityGeneration: 1,
        orderPayloadDigest: DIGEST('2'),
        orderPayload: {
          instrument: 'EURUSD',
          direction: 'SELL',
          quantity: '0.1',
          orderType: 'MARKET',
        },
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status: RiskGrantStatus.ACTIVE,
      }),
    );

    await service.changeExecutionMode(USER, demo.id, ExecutionMode.SEMI_AUTO);

    const demoAfter = await riskGrantRepo.findOne({ where: { id: demoGrant.id } });
    const liveAfter = await riskGrantRepo.findOne({ where: { id: liveGrant.id } });
    expect(demoAfter?.status).toBe(RiskGrantStatus.INVALIDATED);
    expect(liveAfter?.status).toBe(RiskGrantStatus.ACTIVE);
  });
});
