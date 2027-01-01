/**
 * Engine concurrency coordinator — REAL PostgreSQL concurrency matrix
 * (architect-review P0-4). Runs only on the disposable CI database
 * (risk-concurrency workflow, jest-pg config): the admission race, the
 * same-instrument reservation conflict, netting conflicts with legacy NULL
 * rows, engine/account caps, cross-account isolation, and reservation
 * conversion on uncertain execution are all proven against a real
 * pg_advisory_xact_lock-serialized database.
 */
import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { EngineConcurrencyService } from './engine-concurrency.service';
import { EngineSlotReservationEntity } from './entities/engine-slot-reservation.entity';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import { CreateEngineRuntimeFoundation1799000000000 } from '../../../database/migrations/1799000000000-CreateEngineRuntimeFoundation';
import { CreateEngineSlotReservations1799000002000 } from '../../../database/migrations/1799000002000-CreateEngineSlotReservations';

describe('engine concurrency coordinator (real PostgreSQL, P0-4)', () => {
  let db: DataSource;
  let service: EngineConcurrencyService;
  let reservations: Repository<EngineSlotReservationEntity>;

  beforeAll(async () => {
    if (
      process.env.NODE_ENV !== 'test' ||
      process.env.DB_NAME !== 'irexpro_risk_concurrency'
    ) {
      throw new Error('Engine concurrency integration requires the disposable CI database');
    }
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
      entities: [EngineSlotReservationEntity, EngineRuntimeConfigEntity],
    });
    await db.initialize();
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  beforeEach(async () => {
    await db.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
    await db.query(`CREATE SCHEMA trading`);
    // Base trades table WITHOUT the engine-ownership columns — the foundation
    // migration adds them (real migration path, not a pre-shaped fixture).
    await db.query(`CREATE TABLE trading.trades (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      logical_account_key varchar(255),
      instrument varchar(20) NOT NULL,
      status varchar(24) NOT NULL
    )`);
    const query = async (sql: string) => db.query(sql);
    const qr = { query } as unknown as QueryRunner;
    await new CreateEngineRuntimeFoundation1799000000000().up(qr);
    await new CreateEngineSlotReservations1799000002000().up(qr);
    // The user has RAPID_SCALPING enabled for DEMO (missing row would mean
    // descriptor default = disabled — fail-closed, mirroring production).
    await db.query(
      `INSERT INTO trading.engine_runtime_configs (id, user_id, account_type, engine, enabled, config)
       VALUES ($1, $2, 'DEMO', 'RAPID_SCALPING', true, '{}'::jsonb)`,
      [randomUUID(), USER],
    );

    reservations = db.getRepository(EngineSlotReservationEntity);
    const configs = db.getRepository(EngineRuntimeConfigEntity);
    service = new EngineConcurrencyService(db, reservations, configs);
  });

  afterEach(async () => {
    await db.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
  });

  const USER = randomUUID();
  const LAK = 'broker::demo::acct-concurrency';

  async function insertOpenTrade(overrides: Partial<{
    user_id: string;
    logical_account_key: string;
    instrument: string;
    engine_code: string | null;
    status: string;
    entry_decision_id: string;
  }> = {}) {
    await db.query(
      `INSERT INTO trading.trades (id, user_id, logical_account_key, instrument, status, entry_decision_id, engine_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        overrides.user_id ?? USER,
        overrides.logical_account_key ?? LAK,
        overrides.instrument ?? 'EURUSD',
        overrides.status ?? 'OPEN',
        overrides.entry_decision_id ?? null,
        overrides.engine_code ?? null,
      ],
    );
  }

  function reserveRequest(overrides: Partial<Parameters<EngineConcurrencyService['reserveSlot']>[0]> = {}) {
    return {
      userId: USER,
      logicalAccountKey: LAK,
      accountType: 'DEMO' as const,
      engine: 'RAPID_SCALPING' as const,
      instrument: 'EURUSD',
      operatingMode: 'DEMO_ACTIVE' as const,
      hasActiveFullAutoSession: true,
      accountConcurrentCeiling: null,
      positionAccountingMode: 'HEDGING' as const,
      ...overrides,
    };
  }

  it('admission race on one instrument: parallel reserves admit EXACTLY ONE (same-instrument reservation conflict)', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        service.reserveSlot(reserveRequest()).catch((e) => ({ error: e })),
      ),
    );
    const allowed = results.filter(
      (r) => 'decision' in r && (r as { decision: { allowed: boolean } }).decision.allowed,
    );
    expect(allowed).toHaveLength(1);
    const conflicts = results.filter(
      (r) =>
        'decision' in r &&
        (r as { decision: { failureCode?: string } }).decision.failureCode ===
          'ENGINE_CONCURRENCY_INSTRUMENT_RESERVATION_CONFLICT',
    );
    expect(conflicts.length).toBeGreaterThanOrEqual(4);
    expect(results.every((r) => !('error' in r))).toBe(true);
  });

  it('cross-account isolation: two accounts reserve the SAME instrument independently (no cross-account contamination)', async () => {
    const userB = randomUUID();
    const lakB = 'broker::demo::acct-B';
    // User B has RAPID_SCALPING enabled too (missing row = fail-closed disabled).
    await db.query(
      `INSERT INTO trading.engine_runtime_configs (id, user_id, account_type, engine, enabled, config)
       VALUES ($1, $2, 'DEMO', 'RAPID_SCALPING', true, '{}'::jsonb)`,
      [randomUUID(), userB],
    );
    const [a, b] = await Promise.all([
      service.reserveSlot(reserveRequest()),
      service.reserveSlot(
        reserveRequest({ userId: userB, logicalAccountKey: lakB }),
      ),
    ]);
    expect(a.decision.allowed).toBe(true);
    expect(b.decision.allowed).toBe(true);
  });

  it('netting accounts: a LEGACY NULL-ownership position on the instrument blocks a new engine (fail-closed)', async () => {
    await insertOpenTrade({ engine_code: null, instrument: 'EURUSD' });
    const denied = await service.reserveSlot(
      reserveRequest({ positionAccountingMode: 'NETTING' }),
    );
    expect(denied.decision.allowed).toBe(false);
    expect(denied.decision.failureCode).toBe(
      'ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT',
    );
    // HEDGING accounts admit it (positions independently controllable).
    const hedging = await service.reserveSlot(reserveRequest());
    expect(hedging.decision.allowed).toBe(true);
  });

  it('UNKNOWN position-accounting mode is treated as netting (fail-closed)', async () => {
    await insertOpenTrade({ engine_code: null, instrument: 'EURUSD' });
    const denied = await service.reserveSlot(
      reserveRequest({ positionAccountingMode: 'UNKNOWN' }),
    );
    expect(denied.decision.allowed).toBe(false);
    expect(denied.decision.failureCode).toBe(
      'ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT',
    );
  });

  it('engine cap (default 3) enforced against real open-position census', async () => {
    for (const instrument of ['EURUSD', 'GBPUSD', 'USDJPY']) {
      await insertOpenTrade({ engine_code: 'RAPID_SCALPING', instrument });
    }
    const denied = await service.reserveSlot(reserveRequest({ instrument: 'AUDUSD' }));
    expect(denied.decision.allowed).toBe(false);
    expect(denied.decision.failureCode).toBe('ENGINE_CONCURRENCY_ENGINE_LIMIT');
  });

  it('account ceiling enforced across ALL engines (legacy rows count as STANDARD_AI)', async () => {
    for (let i = 0; i < 10; i++) {
      await insertOpenTrade({ engine_code: null, instrument: `I${i}` });
    }
    const denied = await service.reserveSlot(reserveRequest({ instrument: 'EURUSD' }));
    expect(denied.decision.allowed).toBe(false);
    expect(denied.decision.failureCode).toBe('ENGINE_CONCURRENCY_ACCOUNT_LIMIT');
  });

  it('reservation conversion (P0-4): released ONLY when the stamped trade is census-visible', async () => {
    const decisionId = 'rse-entry-' + randomUUID();
    const reserve = await service.reserveSlot(
      reserveRequest({ reservationKey: 'rk-' + randomUUID() }),
    );
    expect(reserve.decision.allowed).toBe(true);
    const key = reserve.reservationKey;

    // No trade stamped yet (uncertain execution) → RETAINED (TTL backstop owns it).
    const convertedEarly = await service.convertReservationToTrade(key, USER, decisionId);
    expect(convertedEarly).toBe(false);
    expect(await reservations.count()).toBe(1);

    // The pipeline opens the trade with the entry decision id → conversion releases.
    await insertOpenTrade({
      engine_code: 'RAPID_SCALPING',
      entry_decision_id: decisionId,
      instrument: 'EURUSD',
    });
    const converted = await service.convertReservationToTrade(key, USER, decisionId);
    expect(converted).toBe(true);
    expect(await reservations.count()).toBe(0);
  });

  it('TTL sweep expires unconverted reservations', async () => {
    const reserve = await service.reserveSlot(reserveRequest());
    expect(reserve.decision.allowed).toBe(true);
    const swept = await service.sweepExpired(
      new Date(Date.now() + 120_000), // beyond the 60s TTL
    );
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await reservations.count()).toBe(0);
  });
});
