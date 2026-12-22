import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { BrokerConnection } from '../broker/entities/broker-connection.entity';
import { CreateDailyLossProtectionDecisions1796280000000 } from '../../database/migrations/1796280000000-CreateDailyLossProtectionDecisions';
import { DailyLossProtectionService } from './daily-loss-protection.service';

class FixtureService extends DailyLossProtectionService {
  constructor(
    db: DataSource,
    private readonly schema: string,
  ) {
    super(
      db,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
  }

  protected tradesTableName(): string {
    return this.schema + '.trades';
  }

  protected decisionRequestsTableName(): string {
    return this.schema + '.daily_loss_protection_requests';
  }

  period(now: Date) {
    return this.getLiveAllocationPeriod(now);
  }

  gross(connectionId: string, start: Date) {
    return this.getLiveGrossDailyLoss(connectionId, start);
  }

  lock<T>(key: string, fn: () => Promise<T>) {
    return this.withDecisionLock(key, fn);
  }

  claim(userId: string, requestId: string, connectionId: string) {
    return this.claimDecisionRequest(userId, requestId, 'RESET_AND_RESUME', {
      connection: { id: connectionId, accountType: 'DEMO' } as BrokerConnection,
      logicalAccountKey: 'fixture-account',
      accountCurrency: 'USD',
    });
  }
}

describe('Daily-loss protection — real PostgreSQL review regressions', () => {
  let db: DataSource;
  let schema: string;
  let service: FixtureService;
  const migration = new CreateDailyLossProtectionDecisions1796280000000();
  const query = (statement: string, params?: unknown[]) =>
    db.query(statement.replace(/trading\./g, schema + '.'), params);

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'irexpro_risk_concurrency') {
      throw new Error('Daily-loss integration requires the disposable CI database');
    }
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
      extra: { options: '-c timezone=America/Toronto' },
    });
    await db.initialize();
  });

  beforeEach(async () => {
    schema = 'daily_loss_fixture_' + randomUUID().replace(/-/g, '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await query(`CREATE TABLE trading.trades (
      broker_connection_id uuid NOT NULL, status text NOT NULL,
      realised_pnl numeric, commission numeric, swap numeric, closed_at timestamptz
    )`);
    await migration.up({ query } as unknown as QueryRunner);
    service = new FixtureService(db, schema);
  });

  afterEach(async () => {
    if (db?.isInitialized && /^daily_loss_fixture_[a-f0-9]{32}$/.test(schema)) {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  it('matches gross losing trades and the deployed allocation day, including DST', async () => {
    const connectionId = randomUUID();
    const now = new Date('2026-12-21T16:00:00Z');
    const period = await service.period(now);
    expect(period.start.toISOString()).toBe('2026-12-21T05:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-12-22T05:00:00.000Z');
    await query(
      `INSERT INTO trading.trades VALUES
       ($1,'CLOSED',-2.28,-0.06,0,'2026-12-21T06:00:00Z'),
       ($1,'CLOSED',0.81,-0.06,0,'2026-12-21T07:00:00Z'),
       ($1,'CLOSED',-99,0,0,'2026-12-21T04:59:59Z'),
       ($2,'CLOSED',-99,0,0,'2026-12-21T07:00:00Z')`,
      [connectionId, randomUUID()],
    );
    expect(Number(await service.gross(connectionId, period.start))).toBe(2.34);
    const spring = await service.period(new Date('2026-03-08T15:00:00Z'));
    expect(spring.end.getTime() - spring.start.getTime()).toBe(23 * 3600_000);
    const fall = await service.period(new Date('2026-11-01T15:00:00Z'));
    expect(fall.end.getTime() - fall.start.getTime()).toBe(25 * 3600_000);
  });

  it('serializes concurrent account decisions across separate database connections', async () => {
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const key = schema + ':account';
    const first = service.lock(key, async () => {
      entered();
      await hold;
    });
    try {
      await ready;
      const competing = new FixtureService(db, schema);
      await expect(competing.lock(key, async () => 'unexpected')).rejects.toThrow(/in progress/);
      await expect(competing.lock(key + ':other', async () => 'ok')).resolves.toBe('ok');
    } finally {
      release();
      await first;
    }
    await expect(service.lock(key, async () => 'released')).resolves.toBe('released');
  });

  it('persists a unique immutable claim even when there is no completion receipt', async () => {
    const user = randomUUID();
    const connection = randomUUID();
    await service.claim(user, 'uncertain', connection);
    const competing = new FixtureService(db, schema);
    await expect(competing.claim(user, 'uncertain', randomUUID())).rejects.toThrow(
      /already claimed/,
    );
    await expect(
      query(`DELETE FROM trading.daily_loss_protection_requests WHERE user_id=$1`, [user]),
    ).rejects.toThrow(/append-only/);
    await expect(migration.down({ query } as unknown as QueryRunner)).rejects.toThrow(
      /must be retained/,
    );
  });
});
