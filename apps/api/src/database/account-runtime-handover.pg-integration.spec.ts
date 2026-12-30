import { randomUUID } from 'crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { CreateAccountRuntimeHandover1798800000000 } from './migrations/1798800000000-CreateAccountRuntimeHandover';

// A synthetic broker connection only. Actual native evidence must be supplied
// by the future runtime integration, never by a trading test on production.
describe('account runtime handover — real PostgreSQL', () => {
  let db: DataSource;
  let schema: string;
  let a: QueryRunner;
  let b: QueryRunner;
  let account: string;
  let otherAccount: string;
  const owner = randomUUID();
  const candidate = randomUUID();
  const stranger = randomUUID();
  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  const proof = 'c'.repeat(64);
  const mismatch = 'd'.repeat(64);
  const migration = new CreateAccountRuntimeHandover1798800000000();
  const query = (sql: string, params?: unknown[]) =>
    db.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params);
  const fn = (runner: QueryRunner, name: string, params: unknown[]) =>
    runner.query(
      `SELECT ${schema}.${name}(${params.map((_, i) => '$' + (i + 1)).join(',')}) AS result`,
      params,
    );
  const reserve = (
    runner: QueryRunner,
    worker: string,
    generation: number,
    operation: string,
    id = account,
  ) => fn(runner, 'reserve_account_runtime_operation', [id, worker, generation, operation]);
  const settle = (
    runner: QueryRunner,
    worker: string,
    generation: number,
    operation: string,
    settled = true,
  ) =>
    fn(runner, 'settle_account_runtime_operation', [
      account,
      worker,
      generation,
      operation,
      settled,
    ]);
  const prepare = (worker = candidate, digest = proof, observedAt = new Date()) =>
    fn(b, 'prepare_account_runtime_handover', [
      account,
      owner,
      1,
      worker,
      newSha,
      digest,
      observedAt,
    ]);
  const freshCandidateProof = async () => {
    // JS has millisecond precision; ensure the synthetic observation occurs
    // after PostgreSQL's microsecond-resolution drain receipt.
    await new Promise((resolve) => setTimeout(resolve, 10));
    return prepare();
  };
  const drain = () => fn(a, 'drain_account_runtime_handover', [account, owner, 1, candidate]);
  const transfer = (digest = proof, observedAt = new Date()) =>
    fn(a, 'transfer_account_runtime_handover', [account, owner, 1, candidate, digest, observedAt]);
  const abort = () => fn(a, 'abort_account_runtime_handover', [account, owner, 1, candidate]);

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'irexpro_risk_concurrency' || process.env.NODE_ENV !== 'test')
      throw new Error('Disposable CI database required');
    db = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      synchronize: false,
      logging: false,
    });
    await db.initialize();
  });
  beforeEach(async () => {
    schema = 'runtime_handover_' + randomUUID().replace(/-/g, '');
    await db.query(`CREATE SCHEMA ${schema}`);
    account = randomUUID();
    otherAccount = randomUUID();
    await query('CREATE TABLE broker.broker_connections (id uuid PRIMARY KEY)');
    await query('INSERT INTO broker.broker_connections VALUES ($1),($2)', [account, otherAccount]);
    await migration.up({ query } as unknown as QueryRunner);
    a = db.createQueryRunner();
    b = db.createQueryRunner();
    await a.connect();
    await b.connect();
    await query(
      'INSERT INTO trading.account_runtime_ownership (broker_connection_id,owner_instance,owner_source_sha) VALUES ($1,$2,$3),($4,$2,$3)',
      [account, owner, oldSha, otherAccount],
    );
  });
  afterEach(async () => {
    for (const r of [a, b]) {
      if (!r) continue;
      if (r.isTransactionActive) await r.rollbackTransaction();
      await r.release();
    }
    if (db?.isInitialized && /^runtime_handover_[a-f0-9]{32}$/.test(schema))
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
  });
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });

  it('rejects candidate and stale generations before any handover', async () => {
    await expect(reserve(b, candidate, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await expect(reserve(a, owner, 2, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await settle(a, owner, 1, op);
  });
  it('serializes competing provider operations and isolates different accounts', async () => {
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await expect(reserve(b, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await reserve(b, owner, 1, randomUUID(), otherAccount);
    await settle(a, owner, 1, op);
  });
  it('does not lose committed reservations when another connection races', async () => {
    await a.startTransaction();
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='150ms'");
    await expect(reserve(b, owner, 1, randomUUID())).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await expect(reserve(b, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('preparation is read-only for candidate and lets predecessor continue protections', async () => {
    await prepare();
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await expect(reserve(b, candidate, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await settle(a, owner, 1, op);
    await drain();
    await expect(reserve(a, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('transfers an account with matching nonempty native exposure proof and fences old owner', async () => {
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).resolves.toEqual([{ result: '2' }]);
    await expect(reserve(a, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    const op = randomUUID();
    await reserve(b, candidate, 2, op);
    await settle(b, candidate, 2, op);
    expect(
      await query(
        'SELECT owner_instance, generation::text FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ owner_instance: candidate, generation: '2' }]);
  });
  it('holds on an in-flight or uncertain operation and refuses incorrect settlement', async () => {
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(settle(b, candidate, 1, op)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(settle(a, owner, 1, op, false)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await settle(a, owner, 1, op, true);
    await transfer();
  });
  it('rejects stale, future, mismatched or wrong candidate proof', async () => {
    await expect(prepare(candidate, proof, new Date(Date.now() - 60_000))).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(prepare(candidate, proof, new Date(Date.now() + 60_000))).rejects.toMatchObject({
      code: 'PHO01',
    });
    await prepare();
    await expect(prepare(stranger)).rejects.toMatchObject({ code: 'PHO01' });
    await drain();
    await expect(transfer(mismatch)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(transfer(proof, new Date(Date.now() - 60_000))).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(transfer(proof, new Date(Date.now() + 60_000))).rejects.toMatchObject({
      code: 'PHO01',
    });
    await freshCandidateProof();
    await transfer();
  });
  it('aborts before transfer without revoking predecessor authority; cannot roll back by stale token', async () => {
    await prepare();
    await drain();
    await abort();
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await settle(a, owner, 1, op);
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
    await expect(abort()).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('refuses a previously settled operation identifier, even after transfer', async () => {
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await settle(a, owner, 1, op);
    await expect(reserve(a, owner, 1, op)).rejects.toMatchObject({ code: 'PHO01' });
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
    await expect(reserve(b, candidate, 2, op)).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT owner_instance,generation::text,status FROM trading.account_runtime_operation_receipts WHERE broker_connection_id=$1 AND operation_id=$2',
        [account, op],
      ),
    ).toEqual([{ owner_instance: owner, generation: '1', status: 'SETTLED' }]);
  });
  it('holds a durable unsettled operation across connection loss and aborted handover', async () => {
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await a.release();
    a = db.createQueryRunner();
    await a.connect();
    await prepare();
    await drain();
    await abort();
    await expect(reserve(b, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await settle(a, owner, 1, op);
  });
  it('requires a new candidate observation after drain and exactly one transfer wins', async () => {
    await prepare();
    await drain();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await freshCandidateProof();
    const now = new Date();
    const attempts = await Promise.allSettled([
      transfer(proof, now),
      fn(b, 'transfer_account_runtime_handover', [account, owner, 1, candidate, proof, now]),
    ]);
    expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((x) => x.status === 'rejected')).toHaveLength(1);
  });
  it('fails closed if ownership missing; never implicitly creates one', async () => {
    await expect(reserve(a, owner, 1, randomUUID(), randomUUID())).rejects.toMatchObject({
      code: 'PHO01',
    });
  });
});
