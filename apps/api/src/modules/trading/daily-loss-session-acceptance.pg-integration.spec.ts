import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { CreateDailyLossProtectionDecisions1796280000000 } from '../../database/migrations/1796280000000-CreateDailyLossProtectionDecisions';
import { CreateLiveDailyLossRecovery1796280001000 } from '../../database/migrations/1796280001000-CreateLiveDailyLossRecovery';
import { BrokerMode } from '../broker/interfaces/broker-adapter.interface';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';
import type { DailyLossMode } from '../risk/account-daily-loss-policy';
import { DailyLossProtectionService } from './daily-loss-protection.service';
import { TradingService } from './trading.service';

describe('Owner daily-loss settings and session admission — disposable PostgreSQL', () => {
  let db: DataSource;
  let schema: string;
  const map = (sql: string) => sql.replace(/\b(trading|broker|audit)\./g, schema + '.');
  const query = (sql: string, params?: unknown[]) => db.query(map(sql), params);
  const modes: DailyLossMode[] = ['AUTOMATIC_PROTECTION', 'OWNER_DECISION', 'DISABLED'];

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'irexpro_risk_concurrency') {
      throw new Error('Acceptance requires the disposable CI database');
    }
    db = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
    }).initialize();
  });
  beforeEach(async () => {
    schema = 'loss_accept_' + randomUUID().replace(/-/g, '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await query(`
      CREATE TABLE trading.trades(user_id uuid, broker_connection_id uuid, logical_account_key text,
        account_currency text, status text, realised_pnl numeric, commission numeric,
        swap numeric, closed_at timestamptz);
      CREATE TABLE trading.capital_allocations(user_id uuid, logical_account_key text, status text);
      CREATE TABLE trading.orders(broker_connection_id uuid, status text);
      CREATE TABLE trading.trade_intents(user_id uuid, broker_connection_id uuid, status text, expires_at timestamptz);
      CREATE TABLE broker.broker_accounts(broker_connection_id uuid, equity numeric, synced_at timestamptz, currency text);
      CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid, broker_connection_id uuid,
        logical_account_key text, status text, execution_mode text, authority_generation int,
        risk_profile_snapshot jsonb, peak_equity numeric, updated_at timestamptz);
      CREATE TABLE audit.audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_user_id uuid,
        resource_type text, resource_id uuid, action text, metadata jsonb,created_at timestamptz DEFAULT clock_timestamp());
    `);
    const runner = { query } as unknown as QueryRunner;
    await new CreateDailyLossProtectionDecisions1796280000000().up(runner);
    await new CreateLiveDailyLossRecovery1796280001000().up(runner);
  });
  afterEach(async () => {
    if (db?.isInitialized && /^loss_accept_[a-f0-9]{32}$/.test(schema)) {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  function fixture(type: BrokerMode) {
    const owner = randomUUID();
    const connection = {
      id: randomUUID(),
      userId: owner,
      logicalAccountKey: 'synthetic-scope',
      accountType: type,
      accountCurrency: 'USD',
      credentialGeneration: 1,
      brokerId: type === BrokerMode.LIVE ? 'pepperstone-ctrader' : 'paper-broker',
      providerBrokerIdentity: type === BrokerMode.LIVE ? 'pepperstone' : null,
      accountId: 'test-no-provider',
      status: 'CONNECTED',
      deletedAt: null,
      liveTradingEnabled: true,
    };
    const profile = {
      userId: owner,
      revision: 1,
      maxDailyLossPercent: '5',
      approvedLiveRiskPolicy: null,
    };
    const findConnection = async (id: string, userId: string) => {
      if (id !== connection.id || userId !== owner) throw new NotFoundException();
      return connection;
    };
    const native = jest.fn(async () => ({ connection, positionCount: 0, pendingOrderCount: 0 }));
    const wrapper = {
      query,
      createQueryRunner: () => db.createQueryRunner(),
      transaction: (run: (em: EntityManager) => unknown) =>
        db.transaction(async (em) =>
          run({
            query: (sql: string, params: unknown[]) => em.query(map(sql), params),
            getRepository: (entity: { name: string }) => ({
              findOne: ({ where }: { where: { id?: string; userId: string } }) =>
                entity.name === 'BrokerConnection'
                  ? findConnection(where.id!, where.userId)
                  : Promise.resolve(profile),
            }),
          } as unknown as EntityManager),
        ),
    } as unknown as DataSource;
    const audit = async (
      event: {
        actorUserId: string;
        resourceType: string;
        resourceId: string;
        action: string;
        metadata: unknown;
      },
      manager?: EntityManager,
    ) =>
      (manager ?? wrapper).query(
        'INSERT INTO audit.audit_logs(actor_user_id,resource_type,resource_id,action,metadata) VALUES ($1,$2,$3,$4,$5)',
        [event.actorUserId, event.resourceType, event.resourceId, event.action, event.metadata],
      );
    const service = new DailyLossProtectionService(
      wrapper,
      {
        findConnectionById: findConnection,
        readLivePolicyNativeExposure: native,
        isConnectionExecutable: () => true,
      } as never,
      { getOpenSessionForConnection: async () => ({ openingBalance: '100' }) } as never,
      new DailyRiskPeriodService(undefined as never, wrapper),
      undefined as never,
      { log: audit, logInTransaction: audit } as never,
      { findOne: async () => profile } as never,
      undefined as never,
    );
    const start = Object.create(TradingService.prototype) as {
      assertDailyRiskCooldownAllowsStart(
        owner: string,
        id: string,
        key: string,
        currency: string,
        type: BrokerMode,
      ): Promise<void>;
    };
    const getViolations = jest.fn();
    Object.assign(start, {
      riskService: { getViolations },
      aiRuntimePreferenceRepo: { manager: { query } },
    });
    const admit = () =>
      start.assertDailyRiskCooldownAllowsStart(
        owner,
        connection.id,
        connection.logicalAccountKey,
        'USD',
        type,
      );
    return { owner, connection, service, native, getViolations, admit };
  }

  it.each(
    [BrokerMode.DEMO, BrokerMode.LIVE].flatMap((type) => modes.map((mode) => ({ type, mode }))),
  )(
    '$type $mode persists and enforces status, authenticated reset, and session admission',
    async ({ type, mode }) => {
      const { owner, connection, service, native, getViolations, admit } = fixture(type);
      const sessionId = randomUUID();
      const key = [owner, connection.id, connection.logicalAccountKey];
      const [{ closed_at }] = await query(
        `INSERT INTO trading.trades VALUES
        ($1,$2,$3,'USD','CLOSED',-5,0,0,clock_timestamp()) RETURNING closed_at`,
        key,
      );
      if (type === BrokerMode.LIVE) {
        await query(`INSERT INTO broker.broker_accounts VALUES ($1,100,clock_timestamp(),'USD')`, [
          connection.id,
        ]);
      }
      await query(
        `INSERT INTO trading.trading_sessions VALUES
        ($4,$1,$2,$3,'SUSPENDED_RISK_LIMIT','FULL_AUTO',7,'{}',150,clock_timestamp())`,
        [...key, sessionId],
      );
      const suspension = (reason: string) =>
        query(
          `INSERT INTO audit.audit_logs(actor_user_id,resource_type,resource_id,action,metadata)
        VALUES ($1,'TradingSession',$2,'RISK_SESSION_SUSPENDED',$3)`,
          [owner, sessionId, { reason, newGeneration: 7 }],
        );
      const decide = (
        requestId: string,
        action = 'RESET_AND_RESUME' as 'RESET_AND_RESUME' | 'KEEP_PROTECTION',
        verificationMethod: string | undefined = 'OWNER_PASSWORD',
      ) =>
        service.recordDecision(owner, {
          brokerConnectionId: connection.id,
          action,
          requestId,
          acknowledged: true,
          verificationMethod,
        });
      await service.updateProtectionSettings(owner, {
        brokerConnectionId: connection.id,
        mode,
        configuredDailyLossUsd: '5',
        acknowledged: true,
        verificationMethod: 'OWNER_PASSWORD',
      });
      getViolations.mockResolvedValue([
        {
          rejectionCode: 'DAILY_LOSS_LIMIT_REACHED',
          evaluatedAt: closed_at,
          riskContext: {
            brokerConnectionId: connection.id,
            logicalAccountKey: connection.logicalAccountKey,
            accountCurrency: 'USD',
          },
        },
      ]);
      const status = await service.getStatus(owner, connection.id);
      expect(status.protection).toMatchObject({
        mode,
        state: mode === 'DISABLED' ? 'NOT_TRIGGERED' : 'ACTIVE',
      });
      expect(status.ownerDecisions.resetAndResumeAvailable).toBe(mode === 'OWNER_DECISION');
      await expect(service.getStatus(randomUUID(), connection.id)).rejects.toThrow(
        NotFoundException,
      );
      if (mode === 'DISABLED') {
        await expect(admit()).resolves.toBeUndefined();
        await expect(decide('wrong-mode')).rejects.toThrow();
      } else {
        await expect(admit()).rejects.toMatchObject({
          response: expect.objectContaining({ code: 'DAILY_RISK_COOLDOWN_ACTIVE' }),
        });
        if (mode === 'AUTOMATIC_PROTECTION') {
          await expect(decide('wrong-mode')).rejects.toThrow();
        } else {
          await expect(decide('keep', 'KEEP_PROTECTION')).resolves.toMatchObject({
            resetApplied: false,
          });
          await expect(decide('missing-auth', 'RESET_AND_RESUME', '')).rejects.toThrow(
            /authentication/i,
          );
          await suspension('MAX_DRAWDOWN_REACHED');
          await expect(decide('not-daily')).rejects.toThrow(/different risk reason/);
          await suspension('DAILY_LOSS_LIMIT_REACHED');
          await expect(decide('owner-reset')).resolves.toMatchObject({
            resetApplied: true,
            status: { protection: { state: 'NOT_TRIGGERED' } },
          });
          await expect(decide('owner-reset')).resolves.toMatchObject({ duplicate: true });
          await expect(admit()).resolves.toBeUndefined();
        }
      }
      const [state] = await query(
        'SELECT status,authority_generation,peak_equity::text FROM trading.trading_sessions WHERE id=$1',
        [sessionId],
      );
      expect(state).toEqual({
        status: mode === 'OWNER_DECISION' ? 'ACTIVE' : 'SUSPENDED_RISK_LIMIT',
        authority_generation: mode === 'OWNER_DECISION' ? 8 : 7,
        peak_equity: '150',
      });
      expect(await query('SELECT realised_pnl::text FROM trading.trades')).toEqual([
        { realised_pnl: '-5' },
      ]);
      expect(
        await query('SELECT new_mode FROM trading.daily_loss_protection_settings_audit'),
      ).toEqual([{ new_mode: mode }]);
      expect(await query('SELECT 1 FROM trading.orders')).toEqual([]);
      expect(native.mock.calls.length).toBe(
        type === BrokerMode.LIVE && mode === 'OWNER_DECISION' ? 2 : 0,
      );
    },
  );
});
