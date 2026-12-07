import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { AuditService } from './audit.service';
import { AuditLog } from './entities/audit-log.entity';
import { AuditAction } from '../../common/enums/audit-action.enum';

/** Disposable test database; transactional DDL and a non-financial marker. */
describe('transaction-bound audit append — real PostgreSQL', () => {
  let db: DataSource;
  let runner: QueryRunner;
  let service: AuditService;
  let resourceId: string;

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test' || process.env.DB_NAME !== 'irexpro_risk_concurrency') {
      throw new Error('Requires the explicitly named disposable test database');
    }
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      entities: [AuditLog],
      synchronize: false,
      logging: false,
    });
    await db.initialize();
    runner = db.createQueryRunner();
    await runner.connect();
    service = new AuditService(db.getRepository(AuditLog));
  });

  beforeEach(async () => {
    await runner.startTransaction();
    resourceId = randomUUID();
    await runner.query('CREATE SCHEMA IF NOT EXISTS audit');
    await runner.query(`
      CREATE TABLE IF NOT EXISTS audit.audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_user_id uuid, actor_type varchar(20) NOT NULL DEFAULT 'USER',
        action varchar(100) NOT NULL, resource_type varchar(100),
        resource_id varchar(255), correlation_id uuid, ip_address varchar(45),
        user_agent varchar(500), metadata jsonb,
        severity varchar(20) NOT NULL DEFAULT 'INFO',
        created_at timestamptz NOT NULL DEFAULT NOW()
      )
    `);
    await runner.query('CREATE TEMP TABLE audit_test_marker (value int NOT NULL) ON COMMIT DROP');
    await runner.query('INSERT INTO audit_test_marker VALUES (0)');
  });

  afterEach(async () => {
    if (runner?.isTransactionActive) await runner.rollbackTransaction();
  });

  afterAll(async () => {
    if (runner && !runner.isReleased) await runner.release();
    if (db?.isInitialized) await db.destroy();
  });

  const dto = () => ({
    action: AuditAction.USER_LOGIN_SUCCESS,
    resourceType: 'SyntheticTest',
    resourceId,
  });

  it('shares the same transaction and rolls both writes back on a later failure', async () => {
    await expect(
      runner.manager.transaction(async (manager) => {
        await manager.query('UPDATE audit_test_marker SET value=1');
        await service.logInTransaction(dto(), manager);
        expect(await manager.getRepository(AuditLog).countBy({ resourceId })).toBe(1);
        throw new Error('synthetic domain rollback');
      }),
    ).rejects.toThrow('synthetic domain rollback');
    expect(await runner.query('SELECT value FROM audit_test_marker')).toEqual([{ value: 0 }]);
    expect(await runner.manager.getRepository(AuditLog).countBy({ resourceId })).toBe(0);
  });

  it('propagates a real insert failure and rolls back the preceding marker update', async () => {
    await expect(
      runner.manager.transaction(async (manager) => {
        await manager.query('UPDATE audit_test_marker SET value=1');
        await service.logInTransaction({ ...dto(), action: 'X'.repeat(101) }, manager);
      }),
    ).rejects.toMatchObject({ code: '22001' });
    expect(await runner.query('SELECT value FROM audit_test_marker')).toEqual([{ value: 0 }]);
    expect(await runner.manager.getRepository(AuditLog).countBy({ resourceId })).toBe(0);
  });

  it('retains both writes on success within the isolated outer fixture', async () => {
    await runner.manager.transaction(async (manager) => {
      await manager.query('UPDATE audit_test_marker SET value=1');
      await service.logInTransaction(dto(), manager);
    });
    expect(await runner.query('SELECT value FROM audit_test_marker')).toEqual([{ value: 1 }]);
    expect(await runner.manager.getRepository(AuditLog).countBy({ resourceId })).toBe(1);
  });
});
