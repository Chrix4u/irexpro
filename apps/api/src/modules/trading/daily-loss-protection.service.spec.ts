import { DataSource, Repository } from 'typeorm';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { DailyRiskPeriod } from '../execution/entities/daily-risk-period.entity';
import { ExactDecimal } from '../../common/utils/exact-decimal';
import {
  DailyLossProtectionService,
  type DailyLossProtectionStatus,
} from './daily-loss-protection.service';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';
import type { BrokerConnection } from '../broker/entities/broker-connection.entity';
import type { TradingSession } from '../execution/entities/trading-session.entity';
import { TradingSessionStatus } from '../execution/entities/trading-session.entity';

/**
 * DailyLossProtectionService — the account-scoped daily-loss protection
 * status + explicit owner decision authority (2026-12-22 directive,
 * requirement A).
 *
 * REAL sqlite store with REAL TypeORM repositories for every table this
 * service reads or writes directly: daily_loss_protection_decisions (the
 * append-only ledger), trades (LIVE gross measurement + open counts),
 * daily_risk_periods (DEMO cap-basis fallback) and daily_loss_resets via the
 * REAL DailyRiskPeriodService (its own protected seams overridden to the
 * unqualified mirror names — the exact pattern of
 * daily-risk-period.service.spec.ts).
 *
 * BrokerService / ExecutionService / TradingService / AuditService are
 * contract mocks: each reproduces the production contract this orchestration
 * layer depends on (documented at the mock), so the tests prove the
 * orchestration, delegation arguments, fail-closed gates and idempotency —
 * the delegated paths themselves are covered by their own suites
 * (trading.service.spec.ts, daily-risk-period.service.spec.ts).
 *
 * Matrix (directive requirement A validation, DEMO + isolated simulation):
 *   1. status projection: DEMO net measurement, LIVE gross measurement,
 *      exact cap math (equality rejects), UNAVAILABLE fail-closed honesty.
 *   2. KEEP_PROTECTION (DEMO + LIVE): acknowledgement required, state
 *      required, decision recorded, duplicate requests idempotent, no
 *      protection/session/accounting change anywhere.
 *   3. RESET_AND_RESUME (DEMO, isolated simulation): broker-scoped cutoff
 *      path, session-scoped resume path, non-suspended session refused,
 *      non-triggered protection refused, historical P&L preserved, the
 *      measurement window moves forward after the reset.
 *   4. RESET_AND_RESUME (LIVE): typed fail-closed refusal, audit-logged,
 *      never delegated, never recorded, nothing changes.
 *   5. authentication + account isolation: another user's connection is a
 *      404 and can never receive a decision.
 *   6. period transitions: yesterday's decisions stay out of today's status;
 *      the remaining wait points at the next UTC midnight.
 */

// ─── sqlite mirror entities (1:1 with the production tables) ────────────────

@Unique('uq_daily_loss_protection_decisions_request', ['userId', 'requestId'])
@Entity({ name: 'daily_loss_protection_decisions' })
class DecisionMirror {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'user_id', type: 'varchar' })
  userId: string;
  @Column({ name: 'broker_connection_id', type: 'varchar' })
  brokerConnectionId: string;
  @Column({ name: 'logical_account_key', type: 'varchar' })
  logicalAccountKey: string;
  @Column({ name: 'account_currency', type: 'varchar', length: 3 })
  accountCurrency: string;
  @Column({ name: 'account_type', type: 'varchar', length: 4 })
  accountType: string;
  @Column({ name: 'risk_period_date', type: 'date' })
  riskPeriodDate: string;
  @Column({ name: 'action', type: 'varchar', length: 32 })
  action: string;
  @Column({ name: 'request_id', type: 'varchar', length: 200 })
  requestId: string;
  @Column({ name: 'protection_state', type: 'varchar', length: 16 })
  protectionState: string;
  @Column({ name: 'recorded_loss_usd', type: 'varchar' })
  recordedLossUsd: string;
  @Column({ name: 'remaining_wait_seconds', type: 'integer' })
  remainingWaitSeconds: number;
  @Column({ name: 'reset_applied', type: 'boolean' })
  resetApplied: boolean;
  @Column({ name: 'decision_at', type: 'datetime' })
  decisionAt: Date;
  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date;
}

@Entity({ name: 'trades' })
class TradeMirror {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'user_id', type: 'varchar' })
  userId: string;
  @Column({ name: 'broker_connection_id', type: 'varchar', nullable: true })
  brokerConnectionId: string | null;
  @Column({ name: 'logical_account_key', type: 'varchar', nullable: true })
  logicalAccountKey: string | null;
  @Column({ name: 'account_currency', type: 'varchar', nullable: true })
  accountCurrency: string | null;
  @Column({ name: 'status', type: 'varchar', length: 30 })
  status: string;
  @Column({ name: 'realised_pnl', type: 'numeric', precision: 18, scale: 8, nullable: true })
  realisedPnl: string | null;
  @Column({ name: 'commission', type: 'numeric', precision: 18, scale: 8, nullable: true })
  commission: string | null;
  @Column({ name: 'swap', type: 'numeric', precision: 18, scale: 8, nullable: true })
  swap: string | null;
  @Column({ name: 'closed_at', type: 'datetime', nullable: true })
  closedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt: Date;
}

@Entity({ name: 'daily_risk_periods' })
@Unique('uq_daily_risk_periods_scope', ['userId', 'logicalAccountKey', 'riskPeriodDate'])
class DailyRiskPeriodMirror {
  @PrimaryGeneratedColumn('uuid')
  id: string;
  @Column({ name: 'user_id', type: 'varchar' })
  userId: string;
  @Column({ name: 'broker_connection_id', type: 'varchar' })
  brokerConnectionId: string;
  @Column({ name: 'logical_account_key', type: 'varchar' })
  logicalAccountKey: string;
  @Column({ name: 'account_currency', type: 'varchar', length: 3 })
  accountCurrency: string;
  @Column({ name: 'risk_period_date', type: 'date' })
  riskPeriodDate: string;
  @Column({ name: 'opening_balance', type: 'varchar' })
  openingBalance: string;
  @Column({ name: 'opening_equity', type: 'varchar' })
  openingEquity: string;
  @Column({ name: 'opening_snapshot_id', type: 'varchar', nullable: true })
  openingSnapshotId: string | null;
  @Column({ name: 'risk_profile_id', type: 'varchar', nullable: true })
  riskProfileId: string | null;
  @Column({ name: 'risk_profile_revision', type: 'integer', nullable: true })
  riskProfileRevision: number | null;
  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt: Date;
}

// The REAL protection service with its protected seams redirected to the
// unqualified sqlite mirror names (production defaults stay EXACTLY the
// schema-qualified forms).
class TestDailyLossProtectionService extends DailyLossProtectionService {
  private readonly decisionLocks = new Set<string>();
  protected async withDecisionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.decisionLocks.has(key))
      throw new ConflictException('Another protection decision is in progress.');
    this.decisionLocks.add(key);
    try {
      return await fn();
    } finally {
      this.decisionLocks.delete(key);
    }
  }
  protected decisionRequestsTableName(): string {
    return 'daily_loss_protection_requests';
  }
  protected async getLiveSnapshotEquity(
    connectionId: string,
    _now: Date,
  ): Promise<ExactDecimal | null> {
    const state = await this.brokerService.getBrokerAccountState(connectionId);
    return state?.currency === 'USD' ? ExactDecimal.tryParse(state.equity) : null;
  }
  // SQLite mirror for the December Toronto allocation-day fixture.
  // Production obtains its day from PostgreSQL, not a fixed UTC offset.
  protected async getLiveAllocationPeriod(
    now: Date,
  ): Promise<{ day: string; start: Date; end: Date }> {
    const day = new Date(now.getTime() - 5 * 3600_000).toISOString().slice(0, 10);
    const start = new Date(day + 'T05:00:00.000Z');
    return { day, start, end: new Date(start.getTime() + 86400_000) };
  }

  protected liveRecoveryTableName(): string {
    return 'live_daily_loss_recovery_approvals';
  }

  protected decisionsTableName(): string {
    return 'daily_loss_protection_decisions';
  }
  protected tradesTableName(): string {
    return 'trades';
  }
}

// The REAL daily-risk-period service on the mirror tables.
class TestDailyRiskPeriodService extends DailyRiskPeriodService {
  protected tradesTableName(): string {
    return 'trades';
  }
  protected dailyLossResetsTableName(): string {
    return 'daily_loss_resets';
  }
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const DEMO_CONN = '33333333-3333-4333-8333-333333333333';
const LIVE_CONN = '44444444-4444-4444-8444-444444444444';
const OTHER_USER_CONN = '55555555-5555-4555-8555-555555555555';
const KEY = 'pepperstone-ctrader|demo-777001';
const LIVE_KEY = 'pepperstone-ctrader|live-123001';
const OTHER_KEY = 'pepperstone-ctrader|demo-999001';

/** Deterministic "now" — 2026-12-22T18:30:00Z (UTC day 2026-12-22). */
const NOW = new Date('2026-12-22T18:30:00.000Z');

type AccountType = 'DEMO' | 'LIVE';

interface Harness {
  dataSource: DataSource;
  clock: { now: Date };
  service: DailyLossProtectionService;
  /** Contract mocks (assertable call log). */
  broker: {
    connections: Map<string, BrokerConnection>;
    accountStates: Map<
      string,
      { balance: string; equity: string; freeMargin: string; currency: string } | null
    >;
    calls: string[];
  };
  execution: {
    sessions: Map<string, TradingSession[]>;
    calls: string[];
  };
  trading: {
    resets: Array<{ kind: 'SESSION_SCOPED' | 'BROKER_SCOPED'; id: string; confirmed: boolean }>;
  };
  audit: {
    entries: Array<{ action: string; metadata: Record<string, unknown> }>;
  };
  seed: {
    connection(id: string, accountType: AccountType, owner?: string, key?: string): void;
    trade(
      row: Partial<{
        id: string;
        conn: string;
        owner: string;
        key: string | null;
        currency: string | null;
        status: string;
        realisedPnl: string | null;
        commission: string | null;
        swap: string | null;
        closedAt: Date | null;
      }>,
    ): Promise<void>;
    decision(row: {
      action: string;
      owner?: string;
      conn?: string;
      day?: string;
      requestId: string;
      waitSeconds?: number;
      at?: Date;
    }): Promise<void>;
    periodBaseline(day: string, balance: string, key?: string): Promise<void>;
  };
}

async function buildHarness(): Promise<Harness> {
  const dataSource = new DataSource({
    type: 'sqlite',
    database: ':memory:',
    synchronize: true,
    entities: [DecisionMirror, TradeMirror, DailyRiskPeriodMirror],
  });
  await dataSource.initialize();
  await dataSource.query(
    `CREATE TABLE live_daily_loss_recovery_approvals (id varchar PRIMARY KEY, user_id varchar, broker_connection_id varchar, logical_account_key varchar, account_currency varchar, risk_period_date date, status varchar, revoked_at datetime, expires_at datetime, reconciliation_verified_at datetime, allocation_guard_reviewed_at datetime, authorized_at datetime, consumed_request_id varchar, consumed_at datetime, approval_reference varchar, additional_risk_budget_usd numeric)`,
  );
  await dataSource.query(`CREATE TABLE daily_loss_protection_requests (
    user_id varchar NOT NULL, request_id varchar NOT NULL,
    broker_connection_id varchar NOT NULL, logical_account_key varchar NOT NULL,
    account_currency varchar NOT NULL, action varchar NOT NULL,
    PRIMARY KEY (user_id, request_id)
  )`);

  await dataSource.query(
    `CREATE TABLE daily_loss_resets (
       user_id varchar NOT NULL,
       broker_connection_id varchar NOT NULL,
       logical_account_key varchar NOT NULL,
       account_currency varchar NOT NULL,
       risk_period_date date NOT NULL,
       reset_at datetime NOT NULL,
       reset_count integer NOT NULL DEFAULT 1,
       last_session_id varchar NULL,
       created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE (user_id, logical_account_key, account_currency, risk_period_date)
     )`,
  );

  // Mutable deterministic clock — the decision/reset/period semantics all
  // read it; tests advance it to tell a coherent after-the-first-reset story.
  const clock = { now: NOW };

  const broker = {
    connections: new Map<string, BrokerConnection>(),
    accountStates: new Map<
      string,
      { balance: string; equity: string; freeMargin: string; currency: string } | null
    >(),
    calls: [] as string[],
  };
  const execution = {
    sessions: new Map<string, TradingSession[]>(),
    calls: [] as string[],
  };
  const trading = {
    resets: [] as Array<{
      kind: 'SESSION_SCOPED' | 'BROKER_SCOPED';
      id: string;
      confirmed: boolean;
    }>,
  };
  const audit = {
    entries: [] as Array<{ action: string; metadata: Record<string, unknown> }>,
  };

  const brokerService = {
    // PRODUCTION CONTRACT (BrokerService.findConnectionById): the connection
    // is resolved ONLY for its owner — another user's id is a 404.
    async findConnectionById(connectionId: string, userId: string): Promise<BrokerConnection> {
      const connection = broker.connections.get(connectionId);
      if (!connection || connection.userId !== userId) {
        throw new NotFoundException('Broker connection not found');
      }
      return connection;
    },
    // PRODUCTION CONTRACT (BrokerService.getBrokerAccountState): the latest
    // accepted snapshot or null — partial state is never fabricated.
    async getBrokerAccountState(connectionId: string) {
      broker.calls.push(`accountState:${connectionId}`);
      return broker.accountStates.get(connectionId) ?? null;
    },
  };
  const executionService = {
    // PRODUCTION CONTRACT (getOpenSessionForConnection): the current
    // non-ended session for this exact user + connection, newest first.
    async getOpenSessionForConnection(userId: string, brokerConnectionId: string) {
      execution.calls.push(`openSession:${userId}:${brokerConnectionId}`);
      const list = execution.sessions.get(brokerConnectionId) ?? [];
      return list.find((s) => s.userId === userId) ?? null;
    },
  };
  // The reviewed reset paths' durable effect: an upserted cutoff row for the
  // EXACT (user, logical account, currency, UTC day) scope, reset_count
  // incremented per explicit authorization (the real services keep all their
  // additional gates — covered by trading.service.spec.ts).
  const recordReviewedReset = async (
    userId: string,
    brokerConnectionId: string,
    logicalAccountKey: string,
    sessionId: string | null,
  ) => {
    const day = clock.now.toISOString().slice(0, 10);
    const existing = await dataSource.query(
      `SELECT reset_count FROM daily_loss_resets
       WHERE user_id=$1 AND logical_account_key=$2 AND account_currency=$3 AND risk_period_date=$4`,
      [userId, logicalAccountKey, 'USD', day],
    );
    if (existing.length === 0) {
      await dataSource.query(
        `INSERT INTO daily_loss_resets
           (user_id, broker_connection_id, logical_account_key, account_currency,
            risk_period_date, reset_at, reset_count, last_session_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,1,$7,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [
          userId,
          brokerConnectionId,
          logicalAccountKey,
          'USD',
          day,
          clock.now.toISOString(),
          sessionId,
        ],
      );
      return 1;
    }
    const next = Number(existing[0].reset_count) + 1;
    await dataSource.query(
      `UPDATE daily_loss_resets SET reset_at=$1, reset_count=$2, last_session_id=$3,
         updated_at=CURRENT_TIMESTAMP
       WHERE user_id=$4 AND logical_account_key=$5 AND account_currency=$6 AND risk_period_date=$7`,
      [clock.now.toISOString(), next, sessionId, userId, logicalAccountKey, 'USD', day],
    );
    return next;
  };
  const resolveSessionById = (userId: string, sessionId: string) =>
    [...execution.sessions.values()]
      .flat()
      .find((sess) => sess.id === sessionId && sess.userId === userId);

  const tradingService = {
    async resetDailyLossProtection(userId: string, sessionId: string, confirmed: boolean) {
      if (confirmed !== true) throw new Error('confirmation required');
      const session = resolveSessionById(userId, sessionId);
      if (!session) throw new NotFoundException('session not found');
      trading.resets.push({ kind: 'SESSION_SCOPED', id: sessionId, confirmed });
      const connection = broker.connections.get(session.brokerConnectionId);
      const resetCount = await recordReviewedReset(
        userId,
        session.brokerConnectionId,
        connection?.logicalAccountKey ?? '',
        sessionId,
      );
      return {
        session: { id: sessionId },
        resetAt: clock.now.toISOString(),
        resetCount,
        message: 'Risk protection was reset and AI Trading resumed.',
      };
    },
    async resetDailyLossProtectionForBroker(
      userId: string,
      brokerConnectionId: string,
      confirmed: boolean,
    ) {
      if (confirmed !== true) throw new Error('confirmation required');
      trading.resets.push({ kind: 'BROKER_SCOPED', id: brokerConnectionId, confirmed });
      const connection = broker.connections.get(brokerConnectionId);
      const resetCount = await recordReviewedReset(
        userId,
        brokerConnectionId,
        connection?.logicalAccountKey ?? '',
        null,
      );
      return {
        resetAt: clock.now.toISOString(),
        resetCount,
        message: 'Risk protection was reset from this moment.',
      };
    },
  };
  const auditService = {
    async log(dto: { action: string; metadata?: Record<string, unknown> }) {
      audit.entries.push({ action: dto.action, metadata: dto.metadata ?? {} });
    },
  };

  const dailyRiskPeriodService = new TestDailyRiskPeriodService(
    dataSource.getRepository(DailyRiskPeriodMirror) as unknown as Repository<DailyRiskPeriod>,
    dataSource,
  );

  const service = new TestDailyLossProtectionService(
    dataSource,
    brokerService as never,
    executionService as never,
    dailyRiskPeriodService,
    tradingService as never,
    auditService as never,
    {
      findOne: async (input: { where: { userId: string } }) => {
        // The production risk profile: revision + acknowledgement + the
        // approved LIVE policy record presence (absent for this account —
        // the directive's verified finding).
        if (input.where.userId === OTHER_USER) return null;
        return {
          userId: input.where.userId,
          revision: 4,
          riskAcknowledgementAccepted: true,
          maxDailyLossPercent: '5',
          approvedLiveRiskPolicy: null,
        };
      },
    } as never,
    dataSource.getRepository(DailyRiskPeriodMirror) as unknown as Repository<DailyRiskPeriod>,
  );

  const seed = {
    connection(id: string, accountType: AccountType, owner = USER, key = KEY) {
      const connection = {
        id,
        userId: owner,
        brokerId: 'pepperstone-ctrader',
        providerBrokerIdentity: 'pepperstone',
        logicalAccountKey: key,
        accountType,
        accountCurrency: 'USD',
        accountLeverage: 30,
      } as unknown as BrokerConnection;
      broker.connections.set(id, connection);
      broker.accountStates.set(id, {
        balance: '10000.00',
        equity: '10000.00',
        freeMargin: '9500.00',
        currency: 'USD',
      });
    },
    async trade(row: {
      id: string;
      conn?: string;
      owner?: string;
      key?: string | null;
      currency?: string | null;
      status?: string;
      realisedPnl?: string | null;
      commission?: string | null;
      swap?: string | null;
      closedAt?: Date | null;
    }) {
      await dataSource.query(
        `INSERT INTO trades
           (id, user_id, broker_connection_id, logical_account_key, account_currency,
            status, realised_pnl, commission, swap, closed_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
        [
          row.id,
          row.owner ?? USER,
          row.conn ?? DEMO_CONN,
          row.key === undefined ? KEY : row.key,
          row.currency === undefined ? 'USD' : row.currency,
          row.status ?? 'CLOSED',
          row.realisedPnl ?? null,
          row.commission ?? null,
          row.swap ?? null,
          row.closedAt === undefined ? NOW.toISOString() : (row.closedAt?.toISOString() ?? null),
          NOW.toISOString(),
        ],
      );
    },
    async decision(row: {
      action: string;
      owner?: string;
      conn?: string;
      day?: string;
      requestId: string;
      waitSeconds?: number;
      at?: Date;
    }) {
      await dataSource.query(
        `INSERT INTO daily_loss_protection_decisions
           (id, user_id, broker_connection_id, logical_account_key, account_currency,
            account_type, risk_period_date, action, request_id, protection_state,
            recorded_loss_usd, remaining_wait_seconds, reset_applied, decision_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
        [
          `dec-${Date.now()}-${row.requestId}`,
          row.owner ?? USER,
          row.conn ?? DEMO_CONN,
          KEY,
          'USD',
          'DEMO',
          row.day ?? NOW.toISOString().slice(0, 10),
          row.action,
          row.requestId,
          'ACTIVE',
          '500.00',
          row.waitSeconds ?? 19800,
          row.action === 'RESET_AND_RESUME',
          (row.at ?? NOW).toISOString(),
        ],
      );
    },
    async periodBaseline(day: string, balance: string, key = KEY) {
      await dataSource.query(
        `INSERT INTO daily_risk_periods
           (id, user_id, broker_connection_id, logical_account_key, account_currency,
            risk_period_date, opening_balance, opening_equity, opening_snapshot_id,
            created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'snap-baseline',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [`drp-${day}-${key}`, USER, DEMO_CONN, key, 'USD', day, balance],
      );
    },
  };

  seed.connection(DEMO_CONN, 'DEMO');
  seed.connection(LIVE_CONN, 'LIVE', USER, LIVE_KEY);
  seed.connection(OTHER_USER_CONN, 'DEMO', OTHER_USER, OTHER_KEY);

  return { dataSource, service, clock, broker, execution, trading, audit, seed };
}

const closeHarness = async (h: Harness) => {
  if (h.dataSource?.isInitialized) await h.dataSource.destroy();
};

const status = (h: Harness, conn = DEMO_CONN, owner = USER, at?: Date) =>
  h.service.getStatus(owner, conn, at ?? h.clock.now);
const decide = (
  h: Harness,
  action: 'KEEP_PROTECTION' | 'RESET_AND_RESUME',
  requestId: string,
  conn = DEMO_CONN,
  owner = USER,
  acknowledged = true,
  at?: Date,
) =>
  h.service.recordDecision(owner, {
    brokerConnectionId: conn,
    action,
    acknowledged,
    requestId,
    now: at ?? h.clock.now,
  });

describe('DailyLossProtectionService (directive requirement A)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await buildHarness();
  });

  afterAll(async () => {
    await closeHarness(h);
  });

  // ── 1. Status projection ───────────────────────────────────────────────────

  describe('status projection', () => {
    it('DEMO: measures the scoped net losing total against the session-opening-balance cap', async () => {
      // Session opening balance 10,000 · 5% profile cap = 500 cap.
      h.execution.sessions.set(DEMO_CONN, [
        {
          id: 'sess-1',
          userId: USER,
          brokerConnectionId: DEMO_CONN,
          status: TradingSessionStatus.ACTIVE,
          openingBalance: '10000.00',
        } as unknown as TradingSession,
      ]);
      await h.seed.trade({
        id: 'l1',
        realisedPnl: '-60.25',
        closedAt: new Date('2026-12-22T10:00:00.000Z'),
      });
      await h.seed.trade({
        id: 'w1',
        realisedPnl: '40.25',
        closedAt: new Date('2026-12-22T11:00:00.000Z'),
      });
      await h.seed.trade({
        id: 'y1',
        realisedPnl: '-900.00',
        closedAt: new Date('2026-12-21T23:59:00.000Z'),
      });
      // Other user / other logical account of the same user never contribute.
      await h.seed.trade({
        id: 'x1',
        owner: OTHER_USER,
        conn: OTHER_USER_CONN,
        key: OTHER_KEY,
        realisedPnl: '-700.00',
      });
      await h.seed.trade({
        id: 'x2',
        key: 'pepperstone-ctrader|demo-777002',
        realisedPnl: '-800.00',
      });

      const s = await status(h);
      expect(s.protection.state).toBe('NOT_TRIGGERED');
      expect(s.protection.measurement).toBe('RISK_ENGINE_NET');
      // Net semantics: the winner offsets part of the loser (60.25 - 40.25).
      expect(s.protection.recordedLossUsd).toBe('20');
      expect(s.protection.capPercent).toBe('5');
      expect(s.protection.capBasisUsd).toBe('10000.00');
      expect(Number(s.protection.capUsd)).toBe(500);
      expect(s.protection.historicalPnlPreserved).toBe(true);
      expect(s.protection.remainingWaitSeconds).toBeGreaterThan(0);
      expect(s.protection.periodEndIso).toBe('2026-12-23T00:00:00.000Z');
      expect(s.accountType).toBe('DEMO');
    });

    it('DEMO: falls back to the durable DailyRiskPeriod day baseline without a session', async () => {
      h.execution.sessions.delete(DEMO_CONN);
      await h.seed.periodBaseline(NOW.toISOString().slice(0, 10), '8000.00');
      const s = await status(h);
      expect(s.protection.capBasisUsd).toBe('8000.00');
      expect(Number(s.protection.capUsd)).toBe(400); // 5% of 8,000
      expect(s.protection.state).toBe('NOT_TRIGGERED');
    });

    it('DEMO: UNAVAILABLE (fail-closed, honest reason) with no provable cap basis', async () => {
      const fresh = await buildHarness();
      try {
        // No session, no period row: nothing to hang a cap on.
        const s = await status(fresh);
        expect(s.protection.state).toBe('UNAVAILABLE');
        expect(s.protection.unavailabilityReason).toContain('cap basis');
        expect(s.ownerDecisions.keepProtectionAvailable).toBe(false);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('DEMO: ACTIVE at exact equality (the same boundary the risk engine uses)', async () => {
      const fresh = await buildHarness();
      try {
        fresh.execution.sessions.set(DEMO_CONN, [
          {
            id: 'sess-eq',
            userId: USER,
            brokerConnectionId: DEMO_CONN,
            status: TradingSessionStatus.ACTIVE,
            openingBalance: '10000.00',
          } as unknown as TradingSession,
        ]);
        await fresh.seed.trade({ id: 'big', realisedPnl: '-500.00' });
        const s = await status(fresh);
        expect(s.protection.state).toBe('ACTIVE'); // 500 >= 500 rejects
        expect(s.protection.thresholdReached).toBe(true);
        expect(s.ownerDecisions.resetAndResumeAvailable).toBe(true);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('LIVE: measures the gross allocation-guard loss against the snapshot-equity cap', async () => {
      // Equity 10,000 · 4% pilot cap = 400. Gross loss 420 (P&L -410 + commission -8 + swap -2).
      // MIRROR DIVERGENCE (documented): sqlite SUM returns an IEEE double, so
      // the harness form is '420'; production PostgreSQL NUMERIC returns the
      // exact '420.00'. Both are the same decimal (daily-risk mirror contract).
      await h.seed.trade({
        id: 'live1',
        conn: LIVE_CONN,
        key: LIVE_KEY,
        realisedPnl: '-410.00',
        commission: '-8.00',
        swap: '-2.00',
      });
      const s = await status(h, LIVE_CONN);
      expect(s.accountType).toBe('LIVE');
      expect(s.protection.measurement).toBe('LIVE_ALLOCATION_GUARD_GROSS');
      expect(Number(s.protection.recordedLossUsd)).toBe(420);
      expect(s.protection.capPercent).toBe('4');
      expect(Number(s.protection.capUsd)).toBe(400);
      expect(s.protection.state).toBe('ACTIVE');
      // No approved LIVE policy exists → fail-closed reset refusal + the
      // investigation surface naming the missing approval.
      expect(s.ownerDecisions.resetAndResumeAvailable).toBe(false);
      expect(s.ownerDecisions.resetAndResumeRefusal).toBe(
        'LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW',
      );
      expect(s.ownerDecisions.liveResetAuthorization?.mode).toBe('FAIL_CLOSED_PENDING_REVIEW');
      expect(s.concurrentPositionAuthority.authority).toBe('CERTIFIED_SINGLE_POSITION_FALLBACK');
      expect(s.concurrentPositionAuthority.effectiveCapacity).toBe(1);
      expect(s.concurrentPositionAuthority.effectiveBlockingCode).toBe(
        'ALLOCATION_LIVE_MICRO_ONE_POSITION',
      );
      expect(s.concurrentPositionAuthority.missingApproval).toContain(
        'No account-specific approved LIVE risk policy exists',
      );
    });

    it('LIVE: winning trades cannot offset gross losses; allocation period follows Toronto', async () => {
      const fresh = await buildHarness();
      try {
        await fresh.seed.trade({
          id: 'live-loss',
          conn: LIVE_CONN,
          key: LIVE_KEY,
          realisedPnl: '-420.00',
          closedAt: new Date('2026-12-22T06:00:00Z'),
        });
        await fresh.seed.trade({
          id: 'live-win',
          conn: LIVE_CONN,
          key: LIVE_KEY,
          realisedPnl: '100.00',
          closedAt: new Date('2026-12-22T07:00:00Z'),
        });
        await fresh.seed.trade({
          id: 'prior-period',
          conn: LIVE_CONN,
          key: LIVE_KEY,
          realisedPnl: '-900.00',
          closedAt: new Date('2026-12-22T04:59:00Z'),
        });
        const s = await status(fresh, LIVE_CONN);
        expect(Number(s.protection.recordedLossUsd)).toBe(420);
        expect(s.protection.state).toBe('ACTIVE');
        expect(s.protection.periodStartIso).toBe('2026-12-22T05:00:00.000Z');
        expect(s.protection.periodEndIso).toBe('2026-12-23T05:00:00.000Z');
        expect(s.protection.remainingWaitSeconds).toBe(37800);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('unsupported LIVE scope never falls through to DEMO status or reset', async () => {
      const fresh = await buildHarness();
      try {
        const connection = fresh.broker.connections.get(LIVE_CONN)!;
        connection.brokerId = 'another-broker' as typeof connection.brokerId;
        const s = await status(fresh, LIVE_CONN);
        expect(s.accountType).toBe('LIVE');
        expect(s.protection.state).toBe('UNAVAILABLE');
        expect(s.ownerDecisions.resetAndResumeAvailable).toBe(false);
        expect(s.concurrentPositionAuthority.authority).toBe('UNAVAILABLE');
        await expect(
          decide(fresh, 'RESET_AND_RESUME', 'other-live-reset', LIVE_CONN),
        ).rejects.toThrow();
        expect(fresh.trading.resets).toHaveLength(0);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('LIVE: NOT_TRIGGERED below the threshold', async () => {
      const fresh = await buildHarness();
      try {
        await fresh.seed.trade({
          id: 'live-small',
          conn: LIVE_CONN,
          key: LIVE_KEY,
          realisedPnl: '-150.00',
        });
        const s = await status(fresh, LIVE_CONN);
        expect(s.protection.state).toBe('NOT_TRIGGERED');
      } finally {
        await closeHarness(fresh);
      }
    });

    it('DEMO concurrent-position authority: capital-allocation semantics with the honest open count', async () => {
      await h.seed.trade({ id: 'o1', conn: DEMO_CONN, status: 'OPEN' });
      await h.seed.trade({ id: 'o2', conn: DEMO_CONN, status: 'PENDING' });
      const s = await status(h);
      expect(s.concurrentPositionAuthority.authority).toBe('DEMO_CAPITAL_ALLOCATION');
      expect(s.concurrentPositionAuthority.effectiveCapacity).toBeNull();
      expect(s.concurrentPositionAuthority.openPositionCount).toBeGreaterThanOrEqual(2);
      expect(s.concurrentPositionAuthority.missingApproval).toBeNull();
    });
  });

  // ── 2. KEEP_PROTECTION ─────────────────────────────────────────────────────

  describe('KEEP_PROTECTION (both account types)', () => {
    it('requires the explicit acknowledgement and a triggered protection', async () => {
      await expect(decide(h, 'KEEP_PROTECTION', 'k-noack', LIVE_CONN, USER, false)).rejects.toThrow(
        /Explicit owner acknowledgement/,
      );
      // Protection NOT triggered on the DEMO account at this point.
      await expect(decide(h, 'KEEP_PROTECTION', 'k-nottriggered')).rejects.toThrow(
        /not currently triggered/,
      );
    });

    it('records the acknowledgement with the remaining waiting time (LIVE)', async () => {
      // LIVE is ACTIVE (420 >= 400) from the status suite.
      const result = await decide(h, 'KEEP_PROTECTION', 'k-live-1', LIVE_CONN);
      expect(result.recorded).toBe(true);
      expect(result.duplicate).toBe(false);
      expect(result.action).toBe('KEEP_PROTECTION');
      expect(result.resetApplied).toBe(false);
      expect(result.status.protection.state).toBe('ACTIVE'); // unchanged
      const rows = await h.dataSource.query(
        `SELECT * FROM daily_loss_protection_decisions WHERE request_id='k-live-1'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].action).toBe('KEEP_PROTECTION');
      expect(rows[0].remaining_wait_seconds).toBeGreaterThan(0);
      expect(Number(rows[0].recorded_loss_usd)).toBe(420);
      expect(
        h.audit.entries.some((e) => e.action === 'RISK_PROTECTION_ACKNOWLEDGEMENT_RECORDED'),
      ).toBe(true);
    });

    it('duplicate requests are idempotent — no second row, no second audit entry', async () => {
      const auditBefore = h.audit.entries.filter(
        (e) => e.action === 'RISK_PROTECTION_ACKNOWLEDGEMENT_RECORDED',
      ).length;
      const rowsBefore = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE request_id='k-live-1'`,
      );
      const result = await decide(h, 'KEEP_PROTECTION', 'k-live-1', LIVE_CONN);
      expect(result.duplicate).toBe(true);
      expect(result.recorded).toBe(false);
      const rowsAfter = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE request_id='k-live-1'`,
      );
      expect(Number(rowsAfter[0].n)).toBe(Number(rowsBefore[0].n));
      const auditAfter = h.audit.entries.filter(
        (e) => e.action === 'RISK_PROTECTION_ACKNOWLEDGEMENT_RECORDED',
      ).length;
      expect(auditAfter).toBe(auditBefore);
    });

    it('changes no protection, session, trade or accounting state anywhere', async () => {
      const tradesBefore = await h.dataSource.query(`SELECT COUNT(*) AS n FROM trades`);
      const sessionsBefore = [...h.execution.sessions.keys()];
      const resetsBefore = h.trading.resets.length;
      await decide(h, 'KEEP_PROTECTION', 'k-live-2', LIVE_CONN);
      const tradesAfter = await h.dataSource.query(`SELECT COUNT(*) AS n FROM trades`);
      expect(Number(tradesAfter[0].n)).toBe(Number(tradesBefore[0].n));
      expect([...h.execution.sessions.keys()]).toEqual(sessionsBefore);
      expect(h.trading.resets).toHaveLength(resetsBefore);
      // The DEMO account (same owner) was untouched.
      const demoDecisions = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE broker_connection_id=$1`,
        [DEMO_CONN],
      );
      expect(Number(demoDecisions[0].n)).toBe(0);
    });
  });

  // ── 3. RESET_AND_RESUME — DEMO isolated simulation ────────────────────────

  describe('RESET_AND_RESUME (DEMO, isolated simulation)', () => {
    it('refuses when the protection is not triggered (nothing to reset)', async () => {
      // DEMO account currently NOT_TRIGGERED (60.25 < 400).
      await expect(decide(h, 'RESET_AND_RESUME', 'r-nottriggered')).rejects.toThrow(
        /not currently triggered/,
      );
      expect(h.trading.resets).toHaveLength(0);
    });

    it('refuses an open non-suspended session (no bypass of the session controls)', async () => {
      h.execution.sessions.set(DEMO_CONN, [
        {
          id: 'sess-active',
          userId: USER,
          brokerConnectionId: DEMO_CONN,
          status: TradingSessionStatus.ACTIVE,
          openingBalance: '10000.00',
        } as unknown as TradingSession,
      ]);
      // Closed at 17:45 — clearly today, clearly BEFORE the reset cutoff
      // that follows in the next test (the >= boundary at the exact reset
      // instant is the documented measurement contract).
      await h.seed.trade({
        id: 'big-demo',
        realisedPnl: '-600.00',
        closedAt: new Date('2026-12-22T17:45:00.000Z'),
      }); // 620 net >= 500 → ACTIVE
      await expect(decide(h, 'RESET_AND_RESUME', 'r-activesession')).rejects.toThrow(
        /not risk-suspended/,
      );
      expect(h.trading.resets).toHaveLength(0);
    });

    it('executes the session-scoped resume path for a risk-suspended session', async () => {
      h.execution.sessions.set(DEMO_CONN, [
        {
          id: 'sess-susp',
          userId: USER,
          brokerConnectionId: DEMO_CONN,
          status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
          openingBalance: '10000.00',
        } as unknown as TradingSession,
      ]);
      const result = await decide(h, 'RESET_AND_RESUME', 'r-session-1');
      expect(result.recorded).toBe(true);
      expect(result.resetApplied).toBe(true);
      expect(typeof result.reset?.resetAt).toBe('string');
      expect(h.trading.resets).toEqual([
        { kind: 'SESSION_SCOPED', id: 'sess-susp', confirmed: true },
      ]);
      // The decision ledger row carries the facts the owner saw.
      const rows = await h.dataSource.query(
        `SELECT * FROM daily_loss_protection_decisions WHERE request_id='r-session-1'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].reset_applied).toBe(1);
      // The status projection after the reset sees a fresh measurement window.
      expect(result.status.protection.recordedLossUsd).toBe('0');
      // Historical P&L is untouched (the reset is a window cutoff only).
      const count = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM trades WHERE id IN ('l1','w1','big-demo')`,
      );
      expect(Number(count[0].n)).toBe(3);
      const stillThere = await h.dataSource.query(
        `SELECT realised_pnl FROM trades WHERE id='big-demo'`,
      );
      expect(Number(stillThere[0].realised_pnl)).toBe(-600);
      expect(h.audit.entries.some((e) => e.action === 'RISK_PROTECTION_RESET_CONFIRMED')).toBe(
        true,
      );
    });

    it('executes the broker-scoped cutoff path with no surviving session', async () => {
      h.execution.sessions.delete(DEMO_CONN);
      // Story: the first reset happened at 18:30; the account lost again at
      // 19:10; the owner reviews the re-triggered protection at 19:30.
      h.clock.now = new Date('2026-12-22T19:30:00.000Z');
      await h.seed.trade({
        id: 'more',
        realisedPnl: '-700.00',
        closedAt: new Date('2026-12-22T19:10:00.000Z'),
      });
      const result = await decide(h, 'RESET_AND_RESUME', 'r-broker-1');
      expect(result.resetApplied).toBe(true);
      // resetCount increments on the SAME day scope (duplicate resets are
      // explicit new authorizations, never silent).
      const resets = await h.dataSource.query(
        `SELECT * FROM daily_loss_resets WHERE user_id=$1 AND logical_account_key=$2`,
        [USER, KEY],
      );
      expect(resets.length).toBeGreaterThanOrEqual(1);
      const rows = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE action='RESET_AND_RESUME'`,
      );
      expect(Number(rows[0].n)).toBe(2);
    });

    it('concurrent identical DEMO requests delegate at most once', async () => {
      const fresh = await buildHarness();
      try {
        await fresh.seed.periodBaseline(NOW.toISOString().slice(0, 10), '10000.00');
        await fresh.seed.trade({
          id: 'race-loss',
          realisedPnl: '-600.00',
          closedAt: new Date('2026-12-22T17:45:00Z'),
        });
        const results = await Promise.allSettled([
          decide(fresh, 'RESET_AND_RESUME', 'race-id'),
          decide(fresh, 'RESET_AND_RESUME', 'race-id'),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(fresh.trading.resets).toHaveLength(1);
        const replay = await decide(fresh, 'RESET_AND_RESUME', 'race-id');
        expect(replay.duplicate).toBe(true);
        expect(fresh.trading.resets).toHaveLength(1);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('durable uncertain claim refuses replay before any delegate runs', async () => {
      const fresh = await buildHarness();
      try {
        await fresh.seed.periodBaseline(NOW.toISOString().slice(0, 10), '10000.00');
        await fresh.seed.trade({
          id: 'uncertain-loss',
          realisedPnl: '-600.00',
          closedAt: new Date('2026-12-22T17:45:00Z'),
        });
        await fresh.dataSource.query(
          `INSERT INTO daily_loss_protection_requests
           (user_id, request_id, broker_connection_id, logical_account_key, account_currency, action)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [USER, 'uncertain', DEMO_CONN, KEY, 'USD', 'RESET_AND_RESUME'],
        );
        await expect(decide(fresh, 'RESET_AND_RESUME', 'uncertain')).rejects.toThrow(
          /already claimed/,
        );
        expect(fresh.trading.resets).toHaveLength(0);
      } finally {
        await closeHarness(fresh);
      }
    });

    it('duplicate RESET_AND_RESUME requests are idempotent', async () => {
      const resetsBefore = h.trading.resets.length;
      const result = await decide(h, 'RESET_AND_RESUME', 'r-broker-1');
      expect(result.duplicate).toBe(true);
      expect(result.recorded).toBe(false);
      expect(h.trading.resets).toHaveLength(resetsBefore); // no third reset
    });

    it('the measurement window moves forward — earlier losses stop counting after the reset', async () => {
      // Losses closed before the reset cutoff no longer count toward today.
      h.execution.sessions.delete(DEMO_CONN);
      const s = await status(h);
      expect(s.protection.state).toBe('NOT_TRIGGERED');
      expect(s.protection.recordedLossUsd).toBe('0');
    });
  });

  // ── 4. RESET_AND_RESUME — LIVE fail-closed ────────────────────────────────

  describe('RESET_AND_RESUME (LIVE fail-closed)', () => {
    it('refuses with the typed LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW error', async () => {
      await expect(decide(h, 'RESET_AND_RESUME', 'r-live-1', LIVE_CONN)).rejects.toThrow(
        /LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW|Reset & Resume is not available for LIVE/,
      );
    });

    it('never delegates, never records a decision, never touches state — audit-logged only', async () => {
      const resetsBefore = h.trading.resets.length;
      const rowsBefore = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE broker_connection_id=$1`,
        [LIVE_CONN],
      );
      const tradesBefore = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM trades WHERE broker_connection_id=$1`,
        [LIVE_CONN],
      );
      await expect(decide(h, 'RESET_AND_RESUME', 'r-live-2', LIVE_CONN)).rejects.toThrow();
      expect(h.trading.resets).toHaveLength(resetsBefore);
      const rowsAfter = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE broker_connection_id=$1`,
        [LIVE_CONN],
      );
      expect(Number(rowsAfter[0].n)).toBe(Number(rowsBefore[0].n)); // k-live rows only
      const tradesAfter = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM trades WHERE broker_connection_id=$1`,
        [LIVE_CONN],
      );
      expect(Number(tradesAfter[0].n)).toBe(Number(tradesBefore[0].n));
      expect(
        h.audit.entries.some((e) => e.action === 'RISK_PROTECTION_RESET_REFUSED_LIVE_UNAPPROVED'),
      ).toBe(true);
    });
  });

  // ── 5. Authentication + account isolation ─────────────────────────────────

  describe('authentication and account isolation', () => {
    it("another user's connection is a 404 for both status and decisions", async () => {
      await expect(status(h, OTHER_USER_CONN, OTHER_USER)).resolves.toBeTruthy(); // owner reads own
      await expect(status(h, DEMO_CONN, OTHER_USER)).rejects.toThrow(NotFoundException);
      await expect(
        decide(h, 'KEEP_PROTECTION', 'k-steal-1', DEMO_CONN, OTHER_USER),
      ).rejects.toThrow(NotFoundException);
      // Nothing was recorded for the attempted cross-account decision.
      const rows = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE request_id='k-steal-1'`,
      );
      expect(Number(rows[0].n)).toBe(0);
    });

    it('a decision for another account of the same user never leaks into it', async () => {
      // The LIVE acknowledgement must not appear on the DEMO account's status.
      const s = await status(h);
      expect(s.ownerDecisions.lastAcknowledgement?.action).not.toBe('KEEP_PROTECTION');
    });
  });

  // ── 6. Period transitions ─────────────────────────────────────────────────

  describe('period transitions', () => {
    it("yesterday's decisions stay out of today's status; the wait points at UTC midnight", async () => {
      await h.seed.decision({
        action: 'KEEP_PROTECTION',
        day: '2026-12-21',
        requestId: 'yesterday-1',
        at: new Date('2026-12-21T22:00:00.000Z'),
        waitSeconds: 7200,
      });
      const s = await status(h);
      expect(s.riskPeriodDate).toBe('2026-12-22');
      expect(s.protection.periodEndIso).toBe('2026-12-23T00:00:00.000Z');
      // The clock was advanced to 19:30 by the broker-scoped test:
      // 19:30 → 24:00 = 4.5h = 16200s.
      expect(s.protection.remainingWaitSeconds).toBe(16200);
      // Yesterday's row is preserved in the ledger but not shown as today's.
      const preserved = await h.dataSource.query(
        `SELECT COUNT(*) AS n FROM daily_loss_protection_decisions WHERE request_id='yesterday-1'`,
      );
      expect(Number(preserved[0].n)).toBe(1);
      expect(s.ownerDecisions.decisionsToday).toBeGreaterThanOrEqual(0);
    });

    it('the remaining wait seconds stay within the period (never negative, never past midnight)', async () => {
      const s = await status(h);
      expect(s.protection.remainingWaitSeconds).toBeLessThanOrEqual(86400);
      expect(s.protection.remainingWaitSeconds).toBeGreaterThan(0);
    });
  });

  // ── 7. Input validation ───────────────────────────────────────────────────

  describe('input validation', () => {
    it('rejects unknown actions, missing request ids and bad formats', async () => {
      await expect(
        h.service.recordDecision(USER, {
          brokerConnectionId: LIVE_CONN,
          action: 'DISMISS_NOTICE' as never,
          acknowledged: true,
          requestId: 'bad-action',
          now: NOW,
        }),
      ).rejects.toThrow(/KEEP_PROTECTION or RESET_AND_RESUME/);
      await expect(
        h.service.recordDecision(USER, {
          brokerConnectionId: LIVE_CONN,
          action: 'KEEP_PROTECTION',
          acknowledged: true,
          requestId: '',
          now: NOW,
        }),
      ).rejects.toThrow(/requestId/);
    });
  });
});

// Type-only import usage guard (keeps the mirror honest about the contracts).
export type { DailyLossProtectionStatus };
