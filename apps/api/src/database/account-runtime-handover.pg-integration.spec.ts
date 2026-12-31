import { ManagedBrokerReadRelay } from '../modules/broker/services/managed-broker-read-relay';
import { AccountRuntimeWorkerDirectory } from '../modules/execution/runtime-handover/account-runtime-worker-directory';
import { CreateDemoProfitStopAmendmentIntents1795082400000 } from './migrations/1795082400000-CreateDemoProfitStopAmendmentIntents';
import { randomUUID } from 'crypto';
import { fork, ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { OrderService } from '../modules/execution/orders/order.service';
import { ManagedEmergencyTargetService } from '../modules/execution/runtime-handover/managed-emergency-target.service';
import { Order } from '../modules/execution/orders/order.entity';
import { OrderKind, OrderTimeInForce } from '../modules/execution/orders/order.enums';
import { Client } from 'pg';
import { createDedicatedRuntimePgSession } from '../modules/execution/runtime-handover/managed-control-plane-host';
import { ManagedResearchFence } from '../modules/execution/runtime-handover/managed-research-fence';
import { ManagedControlPlaneCycle } from '../modules/execution/runtime-handover/managed-control-plane-cycle';
import { PaperDurableExposureProofService } from '../modules/execution/runtime-handover/paper-durable-exposure-proof.service';
import { ManagedPaperStreamLifetime } from '../modules/broker/services/managed-paper-stream-lifetime';
import { PaperBrokerStateService } from '../modules/broker/services/paper-broker-state.service';
import { SharedControlRevisionService } from '../modules/execution-authority/shared-control-revision.service';
import { PostgresHandoverStore } from '../modules/execution/runtime-handover/postgres-handover-store';
import { AccountHandoverCoordinator } from '../modules/execution/runtime-handover/account-handover-coordinator';
import { BrokerAdapterRegistry } from '../modules/broker/adapters/broker-adapter.registry';
import { PaperBrokerAdapter } from '../modules/broker/adapters/paper-broker.adapter';
import type {
  IBrokerAdapter,
  BrokerPosition,
} from '../modules/broker/interfaces/broker-adapter.interface';
import { RuntimeMutationGuard } from '../modules/execution/runtime-handover/runtime-mutation-guard';
import {
  OrderRuntimeOperationService,
  RuntimeOrderAdmissionError,
} from '../modules/execution/runtime-handover/order-runtime-operation.service';
import { createNativeExposureProof } from '../modules/execution/runtime-handover/native-exposure-proof';
import { CreateAccountRuntimeHandover1798800000000 } from './migrations/1798800000000-CreateAccountRuntimeHandover';
import { PreserveLegacyDemoBootstrapExceptions1798800001000 } from './migrations/1798800001000-PreserveLegacyDemoBootstrapExceptions';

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
  const fixtureUser = randomUUID();
  const otherUser = randomUUID();
  const candidate = randomUUID();
  const stranger = randomUUID();
  const oldSha = 'a'.repeat(40);
  const bootstrapToken = randomUUID();
  const newSha = 'b'.repeat(40);
  const proof = 'c'.repeat(64);
  const mismatch = 'd'.repeat(64);
  const migration = new CreateAccountRuntimeHandover1798800000000();
  const query = (sql: string, params?: unknown[]) =>
    db.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params);
  const fn = (runner: QueryRunner, name: string, params: unknown[]) => {
    // Existing synthetic evidence fixtures deliberately use credential generation zero.
    const counts: Record<string, number> = {
      bootstrap_flat_account_runtime: 8,
      prepare_account_runtime_handover: 7,
      transfer_account_runtime_handover: 6,
    };
    if (counts[name] === params.length) params = [...params, 0];
    return runner.query(
      `SELECT ${schema}.${name}(${params.map((_, i) => '$' + (i + 1)).join(',')}) AS result`,
      params,
    );
  };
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
    await query(
      "CREATE TABLE broker.broker_connections (id uuid PRIMARY KEY,user_id uuid NOT NULL,deleted_at timestamptz,account_id text NOT NULL DEFAULT 'native-account',account_type text NOT NULL DEFAULT 'LIVE',broker_id text NOT NULL DEFAULT 'pepperstone-ctrader',credential_generation integer NOT NULL DEFAULT 0,status text NOT NULL DEFAULT 'CONNECTED',credential_status text NOT NULL DEFAULT 'VERIFIED',encrypted_credentials text,credential_iv text,credential_tag text,encryption_key_id text,credential_refresh_lease_expires_at timestamptz,credential_refresh_lease_owner text,updated_at timestamptz,account_currency text,logical_account_key text)",
    );
    await query('INSERT INTO broker.broker_connections (id,user_id) VALUES ($1,$2),($3,$4)', [
      account,
      fixtureUser,
      otherAccount,
      otherUser,
    ]);
    await query(
      'CREATE TABLE trading.trades (id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,direction text NOT NULL,status text NOT NULL,lot_size numeric NOT NULL,order_id uuid,external_position_id text,external_order_id text,dispatch_certainty text,fill_price numeric,exit_price numeric, instrument text, stop_loss numeric, take_profit numeric, realised_pnl numeric, commission numeric, swap numeric, trading_session_id uuid, trade_intent_id uuid, signal_id uuid, risk_grant_id uuid,closed_at timestamptz,account_currency text,logical_account_key text)',
    );
    await query(
      'CREATE TABLE trading.orders (id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,trade_id uuid NOT NULL,direction text NOT NULL,status text NOT NULL,requested_quantity numeric NOT NULL,filled_quantity numeric NOT NULL DEFAULT 0,avg_fill_price numeric,provider_order_id text,provider_position_id text,provider_deal_id text,finalized_at timestamptz)',
    );
    await query(
      'CREATE TABLE trading.order_fill_evidence (order_id uuid NOT NULL,broker_connection_id uuid NOT NULL,quantity numeric NOT NULL,price numeric NOT NULL,provider_order_id text,provider_position_id text,provider_deal_id text,evidence_class text NOT NULL)',
    );
    await query(
      'ALTER TABLE trading.orders ADD COLUMN signal_id uuid, ADD COLUMN client_order_id text, ADD COLUMN idempotency_key text UNIQUE, ADD COLUMN order_kind text, ADD COLUMN time_in_force text, ADD COLUMN instrument text, ADD COLUMN requested_price numeric, ADD COLUMN stop_price numeric, ADD COLUMN submitted_at timestamptz, ADD COLUMN reject_reason text, ADD COLUMN created_at timestamptz, ADD COLUMN updated_at timestamptz',
    );
    await query(
      'CREATE TABLE trading.maintenance_admission (id smallint PRIMARY KEY,revision bigint,operator_token uuid)',
    );
    await query('INSERT INTO trading.maintenance_admission VALUES(1,2,$1)', [bootstrapToken]);
    await query(
      'CREATE TABLE trading.risk_profiles (user_id uuid PRIMARY KEY,revision bigint NOT NULL,kill_switch_active boolean NOT NULL)',
    );
    await new CreateDemoProfitStopAmendmentIntents1795082400000().up({
      query,
    } as unknown as QueryRunner);
    await migration.up({ query } as unknown as QueryRunner);
    a = db.createQueryRunner();
    b = db.createQueryRunner();
    await a.connect();
    await b.connect();
    await fn(a, 'register_account_runtime_worker', [owner, oldSha]);
    await fn(b, 'register_account_runtime_worker', [candidate, newSha]);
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

  it('relays a typed broker read through real owner generation work and removes the transient row', async () => {
    const sourceDir = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: candidate, sourceSha: newSha },
    );
    const ownerDir = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: owner, sourceSha: oldSha },
    );
    const sourceOps = new OrderRuntimeOperationService(candidate, { query });
    const ownerOps = new OrderRuntimeOperationService(owner, { query });
    const conn = { id: account, userId: fixtureUser, credentialGeneration: 0, status: 'CONNECTED' };
    const route = await sourceDir.route(fixtureUser, account);
    expect(route).toEqual({ instanceId: owner, sourceSha: oldSha, generation: 1 });
    const spec = {
      symbol: 'EURUSD',
      description: 'Synthetic FX',
      digits: 5,
      minLot: '0.01',
      maxLot: '1',
      lotStep: '0.01',
      contractSize: '100000',
    };
    const read = jest.fn(async () => {
      expect(ownerOps.hasCurrentAccountWork(account)).toBe(true);
      return [{ ...spec, apiKey: 'must-not-cross' }];
    });
    const module = {
      get: () => ({
        findConnectionById: async () => conn,
        getSupportedInstrumentsForConnection: read,
      }),
    };
    const sender = new ManagedBrokerReadRelay(
      { query } as never,
      module as never,
      sourceDir,
      sourceOps,
    );
    const receiver = new ManagedBrokerReadRelay(
      { query } as never,
      module as never,
      ownerDir,
      ownerOps,
    );
    const pending = sender.request(conn as never, route!, { kind: 'INSTRUMENTS' });
    const observed = pending.then(
      (v) => ({ v }),
      (e) => ({ e }),
    );
    let queued = false;
    for (let i = 0; i < 100; i++) {
      if (
        (await query('SELECT count(*)::int n FROM trading.account_runtime_broker_reads'))[0].n === 1
      ) {
        queued = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(queued).toBe(true);
    await receiver.run();
    expect(await observed).toEqual({ v: [spec] });
    expect(read).toHaveBeenCalledWith(fixtureUser, account);
    expect(
      (await query('SELECT count(*)::int n FROM trading.account_runtime_broker_reads'))[0].n,
    ).toBe(0);
    expect(
      (
        await query(
          "SELECT count(*)::int n FROM trading.account_runtime_work_claims WHERE broker_connection_id=$1 AND status='FINISHED'",
          [account],
        )
      )[0].n,
    ).toBe(1);
    await expect(
      sender.request({ ...conn, userId: otherUser } as never, route!, { kind: 'INSTRUMENTS' }),
    ).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('fences flat-only broker lifecycle work, refuses exposure and verifies terminal deletion', async () => {
    await query("UPDATE broker.broker_connections SET account_id='123456' WHERE id=$1", [account]);
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid,status text)',
    );
    const work = randomUUID();
    const begin = () =>
      fn(a, 'begin_account_runtime_lifecycle', [
        account,
        fixtureUser,
        owner,
        1,
        work,
        null,
        'DELETE_BROKER',
      ]);
    const confirm = async (digest: string, count = 0, credential = 0) =>
      fn(a, 'confirm_account_runtime_lifecycle_flat', [
        account,
        owner,
        1,
        work,
        digest,
        new Date(),
        count,
        credential,
      ]);
    const finish = (outcome: string) =>
      fn(a, 'finish_account_runtime_lifecycle', [account, owner, 1, work, outcome]);
    const empty = createNativeExposureProof(
      { connectionId: account, providerAccountId: '123456', accountMode: 'LIVE' },
      {
        connectionId: account,
        providerAccountId: '123456',
        accountMode: 'LIVE',
        observedAt: new Date(),
        positions: [],
        orders: [],
        complete: true,
      },
      new Date(),
    ).digest;
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    const session = randomUUID();
    await query("INSERT INTO trading.trading_sessions VALUES($1,$2,'PAUSED')", [session, account]);
    await expect(begin()).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trading_sessions SET status='ENDED' WHERE id=$1", [session]);
    const competing = randomUUID();
    await fn(b, 'begin_account_runtime_work', [account, owner, 1, competing]);
    await expect(begin()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(b, 'finish_account_runtime_work', [account, owner, 1, competing]);
    await begin();
    await expect(
      fn(b, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(prepare()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(confirm(empty, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(confirm(mismatch)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(confirm(empty, 0, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await confirm(empty);
    await expect(finish('ABORTED')).rejects.toMatchObject({ code: 'PHO01' });
    await expect(finish('COMPLETED')).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE broker.broker_connections SET status='DISCONNECTED',deleted_at=clock_timestamp() WHERE id=$1",
      [account],
    );
    await finish('COMPLETED');
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    expect(
      await query(
        'SELECT phase,active_work_count FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ phase: 'RETIRED', active_work_count: '0' }]);
    await expect(
      fn(a, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_lifecycle_receipts WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ status: 'COMPLETED' }]);
  });

  it('aborts before dispatch but keeps an ambiguous lifecycle fence after work completion', async () => {
    await query("UPDATE broker.broker_connections SET account_id='123456' WHERE id=$1", [account]);
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid,status text)',
    );
    const first = randomUUID(),
      second = randomUUID();
    const begin = (work: string) =>
      fn(a, 'begin_account_runtime_lifecycle', [
        account,
        fixtureUser,
        owner,
        1,
        work,
        null,
        'DISCONNECT_BROKER',
      ]);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, first]);
    await begin(first);
    await expect(reserve(b, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_lifecycle', [account, owner, 1, first, 'ABORTED']);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, first]);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, second]);
    await begin(second);
    const observedAt = new Date(Date.now() - 1000);
    const empty = createNativeExposureProof(
      { connectionId: account, providerAccountId: '123456', accountMode: 'LIVE' },
      {
        connectionId: account,
        providerAccountId: '123456',
        accountMode: 'LIVE',
        observedAt,
        positions: [],
        orders: [],
        complete: true,
      },
      new Date(),
    ).digest;
    await expect(
      fn(a, 'confirm_account_runtime_lifecycle_flat', [
        account,
        owner,
        1,
        second,
        empty,
        observedAt,
        0,
        0,
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await new Promise((r) => setTimeout(r, 10));
    await fn(a, 'confirm_account_runtime_lifecycle_flat', [
      account,
      owner,
      1,
      second,
      empty,
      new Date(),
      0,
      0,
    ]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, second]);
    await expect(
      fn(a, 'finish_account_runtime_lifecycle', [account, owner, 1, second, 'ABORTED']),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(b, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(prepare()).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_lifecycle_receipts WHERE work_id=$1',
        [second],
      ),
    ).toEqual([{ status: 'DISPATCH_READY' }]);
    const state = await dedicatedStore().withExclusiveHandover(account, (store) =>
      store.read(account),
    );
    expect(state?.operationInFlight).toBe(true);
  });

  it('rolling compatibility reads actual PostgreSQL fingerprints and never advances a shared policy', async () => {
    await db.query(
      `CREATE TABLE ${schema}.trading_policy_state(id integer PRIMARY KEY, policy_fingerprint text, current_revision integer)`,
    );
    await db.query(
      `CREATE TABLE ${schema}.provider_live_verification_state(id integer PRIMARY KEY, catalog_fingerprint text, current_revision integer)`,
    );
    await db.query(
      `CREATE TABLE ${schema}.execution_control_revision_state(id integer PRIMARY KEY, current_revision integer)`,
    );
    const store = Object.create(
      SharedControlRevisionService.prototype,
    ) as SharedControlRevisionService;
    Object.defineProperty(store, 'policyStateRepo', {
      value: { query: (sql: string) => db.query(sql.replace(/platform\./g, schema + '.')) },
    });
    await expect(store.assertRollingCompatibility(proof, mismatch)).rejects.toThrow();
    await db.query(`INSERT INTO ${schema}.trading_policy_state VALUES(1,$1,12)`, [proof]);
    await db.query(`INSERT INTO ${schema}.provider_live_verification_state VALUES(1,$1,15)`, [
      mismatch,
    ]);
    await db.query(`INSERT INTO ${schema}.execution_control_revision_state VALUES(1,7)`);
    await store.assertRollingCompatibility(proof, mismatch);
    await expect(store.assertRollingCompatibility(mismatch, proof)).rejects.toThrow();
    expect(
      await db.query(
        `SELECT policy_fingerprint,current_revision FROM ${schema}.trading_policy_state`,
      ),
    ).toEqual([{ policy_fingerprint: proof, current_revision: 12 }]);
    expect(
      await db.query(
        `SELECT catalog_fingerprint,current_revision FROM ${schema}.provider_live_verification_state`,
      ),
    ).toEqual([{ catalog_fingerprint: mismatch, current_revision: 15 }]);
    expect(
      await db.query(`SELECT current_revision FROM ${schema}.execution_control_revision_state`),
    ).toEqual([{ current_revision: 7 }]);
  });

  it('registers distinct immutable process identities and routes only authorized accounts to the current ready owner', async () => {
    await expect(fn(a, 'register_account_runtime_worker', [owner, newSha])).rejects.toMatchObject({
      code: 'PHO01',
    });
    const route = async (user = fixtureUser, id = account) =>
      query('SELECT * FROM trading.route_account_runtime_owner($1,$2)', [user, id]);
    expect(await route()).toEqual([
      { owner_instance: owner, owner_source_sha: oldSha, generation: '1' },
    ]);
    expect(await route(otherUser)).toEqual([]);
    expect(await route(fixtureUser, otherAccount)).toEqual([]);
    await prepare();
    expect((await route())[0].owner_instance).toBe(owner);
    await drain();
    expect(await route()).toEqual([]);
    await freshCandidateProof();
    await transfer();
    expect(await route()).toEqual([
      { owner_instance: candidate, owner_source_sha: newSha, generation: '2' },
    ]);
    // The predecessor cannot retire while another account still belongs to it.
    await expect(fn(a, 'retire_account_runtime_worker', [owner, oldSha])).rejects.toMatchObject({
      code: 'PHO01',
    });
  });
  it('stale or unregistered candidates cannot take ownership and heartbeat does not revoke protection authority', async () => {
    await expect(prepare(stranger)).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.account_runtime_workers SET heartbeat_at=clock_timestamp()-interval '2 minutes' WHERE instance_id=$1",
      [candidate],
    );
    await expect(prepare()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(b, 'heartbeat_account_runtime_worker', [candidate, newSha]);
    await prepare();
    await drain();
    await freshCandidateProof();
    await query(
      "UPDATE trading.account_runtime_workers SET heartbeat_at=clock_timestamp()-interval '2 minutes' WHERE instance_id=$1",
      [candidate],
    );
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await query(
      "UPDATE trading.account_runtime_workers SET heartbeat_at=clock_timestamp()-interval '2 minutes' WHERE instance_id=$1",
      [owner],
    );
    expect(
      await query('SELECT * FROM trading.route_account_runtime_owner($1,$2)', [
        fixtureUser,
        account,
      ]),
    ).toEqual([]);
    const op = randomUUID();
    await reserve(a, owner, 1, op); // stale heartbeat does not seize ownership
    await settle(a, owner, 1, op);
  });
  it('initial bootstrap requires exact protected fence, registered worker, fresh canonical native flat proof and empty internal exposure', async () => {
    const id = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections (id,user_id,account_id) VALUES($1,$2,'123456')",
      [id, fixtureUser],
    );
    const identity = {
      connectionId: id,
      providerAccountId: '123456',
      accountMode: 'LIVE' as const,
    };
    const flat = () => {
      const now = new Date();
      return createNativeExposureProof(
        identity,
        { ...identity, complete: true, positions: [], orders: [], observedAt: now },
        now,
      );
    };
    const bootstrap = (
      token = bootstrapToken,
      proof = flat(),
      instance = owner,
      sha = oldSha,
      credentialGeneration = 0,
    ) =>
      fn(a, 'bootstrap_flat_account_runtime', [
        id,
        instance,
        sha,
        2,
        token,
        proof.digest,
        proof.observedAt,
        proof.positionCount,
        credentialGeneration,
      ]);
    await expect(bootstrap(bootstrapToken, flat(), owner, oldSha, 1)).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(bootstrap(randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await expect(bootstrap(bootstrapToken, flat(), stranger)).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(bootstrap(bootstrapToken, flat(), owner, newSha)).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      bootstrap(bootstrapToken, { ...flat(), digest: 'f'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      bootstrap(bootstrapToken, { ...flat(), observedAt: new Date(Date.now() - 60000) }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(bootstrap(bootstrapToken, { ...flat(), positionCount: 1 })).rejects.toMatchObject({
      code: 'PHO01',
    });
    const trade = randomUUID();
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size) VALUES($1,$2,$3,'BUY','OPEN',0.05)",
      [trade, fixtureUser, id],
    );
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1", [trade]);
    await bootstrap();
    expect(
      await query('SELECT * FROM trading.route_account_runtime_owner($1,$2)', [fixtureUser, id]),
    ).toEqual([{ owner_instance: owner, owner_source_sha: oldSha, generation: '1' }]);
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('preserves historical DEMO close exceptions without treating them as active exposure during initial commissioning', async () => {
    const id = randomUUID(),
      trade = randomUUID(),
      order = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections (id,user_id,account_id,account_type) VALUES($1,$2,'123456','DEMO')",
      [id, fixtureUser],
    );
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size,closed_at) VALUES($1,$2,$3,'BUY','CLOSED',0.05,'2026-11-27T12:00:00Z')",
      [trade, fixtureUser, id],
    );
    await query(
      "INSERT INTO trading.orders (id,user_id,broker_connection_id,trade_id,direction,status,requested_quantity,filled_quantity,created_at) VALUES($1,$2,$3,$4,'SELL','RECONCILIATION_PENDING',0.05,0,'2026-11-27T11:59:00Z')",
      [order, fixtureUser, id, trade],
    );
    const bootstrap = async (mode: 'DEMO' | 'LIVE' = 'DEMO') => {
      const identity = { connectionId: id, providerAccountId: '123456', accountMode: mode };
      const now = new Date();
      const evidence = createNativeExposureProof(
        identity,
        { ...identity, complete: true, positions: [], orders: [], observedAt: now },
        now,
      );
      return fn(a, 'bootstrap_flat_account_runtime', [
        id,
        owner,
        oldSha,
        2,
        bootstrapToken,
        evidence.digest,
        evidence.observedAt,
        evidence.positionCount,
        0,
      ]);
    };
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await new PreserveLegacyDemoBootstrapExceptions1798800001000().up({
      query,
    } as unknown as QueryRunner);
    await query("UPDATE broker.broker_connections SET account_type='LIVE' WHERE id=$1", [id]);
    await expect(bootstrap('LIVE')).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE broker.broker_connections SET account_type='DEMO' WHERE id=$1", [id]);
    for (const [change, restore] of [
      ["status='SUBMITTED'", "status='RECONCILIATION_PENDING'"],
      ["provider_order_id='123'", 'provider_order_id=NULL'],
      ['filled_quantity=0.01', 'filled_quantity=0'],
      ["direction='BUY'", "direction='SELL'"],
      ["created_at='2026-12-01T00:00:00Z'", "created_at='2026-11-27T11:59:00Z'"],
    ]) {
      await query('UPDATE trading.orders SET ' + change + ' WHERE id=$1', [order]);
      await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
      await query('UPDATE trading.orders SET ' + restore + ' WHERE id=$1', [order]);
    }
    await query('UPDATE trading.orders SET user_id=$2 WHERE id=$1', [order, otherUser]);
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE trading.orders SET user_id=$2 WHERE id=$1', [order, fixtureUser]);
    await query(
      "INSERT INTO trading.order_fill_evidence(order_id,broker_connection_id,quantity,price,evidence_class) VALUES($1,$2,0.01,1,'NATIVE')",
      [order, id],
    );
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await query('DELETE FROM trading.order_fill_evidence WHERE order_id=$1', [order]);
    await query("UPDATE trading.trades SET status='OPEN' WHERE id=$1", [trade]);
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1", [trade]);
    await expect(bootstrap()).resolves.toEqual([{ result: true }]);
    expect(
      await query(
        'SELECT status,filled_quantity::text,provider_order_id FROM trading.orders WHERE id=$1',
        [order],
      ),
    ).toEqual([
      { status: 'RECONCILIATION_PENDING', filled_quantity: '0', provider_order_id: null },
    ]);
  });
  it('requires actual locked PAPER snapshot for bootstrap and open-position transfer; rejects changed or unmatched evidence', async () => {
    const id = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections (id,user_id,account_id,broker_id,account_type) VALUES($1,$2,'paper-account-001','paper-broker','DEMO')",
      [id, fixtureUser],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    const state = {
      version: 1,
      orderCounter: 0,
      marketTickCounter: 0,
      balance: '10000.00',
      working: [],
      positions: [],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    };
    const reader = new PaperDurableExposureProofService({ query });
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      id,
      JSON.stringify(state),
    ]);
    const bootstrap = async (digest?: string, token = bootstrapToken) => {
      const p = await reader.read(id, fixtureUser);
      return fn(a, 'bootstrap_flat_account_runtime', [
        id,
        owner,
        oldSha,
        2,
        token,
        digest ?? p.digest,
        p.observedAt,
        p.positionCount,
      ]);
    };
    await expect(bootstrap('f'.repeat(64))).rejects.toMatchObject({ code: 'PHO01' });
    await expect(bootstrap(undefined, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    const position = {
      positionId: 'paper-order-000001',
      instrument: 'EURUSD',
      direction: 'BUY',
      units: '1000',
      lotSize: '0.01',
      entryPrice: '1.1',
      stopLoss: '1.09',
      takeProfit: '1.2',
      openedAt: new Date(Date.now() - 1000).toISOString(),
    };
    const withPosition = { ...state, orderCounter: 1, marketTickCounter: 1, positions: [position] };
    await query('UPDATE broker.paper_broker_states SET state=$2::jsonb WHERE connection_id=$1', [
      id,
      JSON.stringify(withPosition),
    ]);
    await expect(bootstrap()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.paper_broker_states SET state=$2::jsonb WHERE connection_id=$1', [
      id,
      JSON.stringify(state),
    ]);
    expect(await bootstrap()).toEqual([{ result: true }]);
    const own = new OrderRuntimeOperationService(owner, { query });
    const paper = new PaperBrokerStateService({ query } as never, own);
    await own.withAccountWork(id, () => paper.save(id, withPosition));
    const readiness = async (
      p = undefined as Awaited<ReturnType<PaperDurableExposureProofService['read']>> | undefined,
    ) => {
      const proof = p ?? (await reader.read(id, fixtureUser));
      return fn(b, 'prepare_account_runtime_handover', [
        id,
        owner,
        1,
        candidate,
        newSha,
        proof.digest,
        proof.observedAt,
      ]);
    };
    // Simulator positions must match the internal trade identities/size.
    await expect(readiness()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size,external_order_id,instrument,fill_price,stop_loss,take_profit) VALUES($1,$2,$3,'BUY','OPEN',0.01,'paper-order-000001','EURUSD',1.1,1.09,1.2)",
      [randomUUID(), fixtureUser, id],
    );
    const stream = new ManagedPaperStreamLifetime(own);
    const candidateStream = new ManagedPaperStreamLifetime(
      new OrderRuntimeOperationService(candidate, { query }),
    );
    const launch = jest.fn();
    let socketClosed!: () => void;
    const socket = {
      readyState: 1,
      close: jest.fn(() => {
        socket.readyState = 2;
      }),
      addEventListener: jest.fn((_type, listener) => {
        socketClosed = listener;
      }),
    };
    await expect(candidateStream.start(id, fixtureUser, 1, launch, jest.fn())).rejects.toThrow(
      RuntimeOrderAdmissionError,
    );
    await expect(stream.start(id, otherUser, 1, launch, jest.fn())).rejects.toThrow(
      RuntimeOrderAdmissionError,
    );
    expect(launch).not.toHaveBeenCalled();
    await stream.start(
      id,
      fixtureUser,
      1,
      async () => {
        launch();
        stream.trackSocket(socket as never);
      },
      () => socket.close(),
    );
    await readiness();
    await expect(
      fn(a, 'drain_account_runtime_handover', [id, owner, 1, candidate]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    const stopping = stream.stop();
    await expect(
      fn(a, 'drain_account_runtime_handover', [id, owner, 1, candidate]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    socket.readyState = 3;
    socketClosed();
    await stopping;
    await fn(a, 'drain_account_runtime_handover', [id, owner, 1, candidate]);
    await new Promise((r) => setTimeout(r, 10));
    const prior = await reader.read(id, fixtureUser);
    await readiness(prior);
    // Broker identity changes cannot downgrade PAPER proof to the external
    // broker branch, since provider_kind was immutably set at bootstrap.
    await query("UPDATE broker.broker_connections SET broker_id='ctrader' WHERE id=$1", [id]);
    await expect(
      fn(a, 'transfer_account_runtime_handover', [
        id,
        owner,
        1,
        candidate,
        prior.digest,
        prior.observedAt,
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE broker.broker_connections SET broker_id='paper-broker' WHERE id=$1", [id]);

    // Simulated corruption/change after proofs: locked comparison must refuse.
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{marketTickCounter}','2') WHERE connection_id=$1",
      [id],
    );
    await expect(
      fn(a, 'transfer_account_runtime_handover', [
        id,
        owner,
        1,
        candidate,
        prior.digest,
        prior.observedAt,
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    const fresh = await reader.read(id, fixtureUser);
    await readiness(fresh);
    expect(
      await fn(a, 'transfer_account_runtime_handover', [
        id,
        owner,
        1,
        candidate,
        fresh.digest,
        fresh.observedAt,
      ]),
    ).toEqual([{ result: '2' }]);
    expect(await reader.read(id, fixtureUser)).toMatchObject({
      digest: fresh.digest,
      positionCount: 1,
    });
    expect(
      await query('SELECT * FROM trading.route_account_runtime_owner($1,$2)', [fixtureUser, id]),
    ).toEqual([{ owner_instance: candidate, owner_source_sha: newSha, generation: '2' }]);
    await expect(stream.start(id, fixtureUser, 1, launch, jest.fn())).rejects.toThrow(
      RuntimeOrderAdmissionError,
    );
    await candidateStream.start(id, fixtureUser, 2, launch, jest.fn());
    expect(launch).toHaveBeenCalledTimes(2);
    await candidateStream.stop();
  });

  it('permits managed token refresh only for the exact open owner work and current credential generation', async () => {
    const work = randomUUID();
    const check = (worker = owner, source = oldSha, cred = 0) =>
      fn(a, 'authorize_managed_owner_credential_refresh', [
        account,
        fixtureUser,
        worker,
        source,
        1,
        work,
        cred,
      ]);
    expect(await check()).toEqual([{ result: false }]);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    expect(await check()).toEqual([{ result: true }]);
    expect(await check(candidate, newSha)).toEqual([{ result: false }]);
    expect(await check(owner, oldSha, 1)).toEqual([{ result: false }]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    expect(await check()).toEqual([{ result: false }]);
  });
  it('never transfers or prepares an account while a credential-refresh lease remains, even if its timestamp expired', async () => {
    const hold = () =>
      query(
        "UPDATE broker.broker_connections SET credential_refresh_lease_owner='fixture-lease',credential_refresh_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [account],
      );
    const release = () =>
      query(
        'UPDATE broker.broker_connections SET credential_refresh_lease_owner=NULL,credential_refresh_lease_expires_at=NULL WHERE id=$1',
        [account],
      );
    await hold();
    expect(
      (await dedicatedStore().withExclusiveHandover(account, (store) => store.read(account)))
        ?.operationInFlight,
    ).toBe(true);
    await expect(prepare()).rejects.toMatchObject({ code: 'PHO01' });
    await release();
    await prepare();
    await hold();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await release();
    await drain();
    await freshCandidateProof();
    await hold();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await release();
    await freshCandidateProof();
    await transfer();
  });
  it('binds preparation, drain and transfer to the exact persisted credential generation, including zero', async () => {
    const prepareAt = (generation: number) =>
      fn(b, 'prepare_account_runtime_handover', [
        account,
        owner,
        1,
        candidate,
        newSha,
        proof,
        new Date(),
        generation,
      ]);
    const moveAt = (generation: number) =>
      fn(a, 'transfer_account_runtime_handover', [
        account,
        owner,
        1,
        candidate,
        proof,
        new Date(),
        generation,
      ]);
    await expect(prepareAt(1)).rejects.toMatchObject({ code: 'PHO01' });
    await prepareAt(0);
    await query('UPDATE broker.broker_connections SET credential_generation=1 WHERE id=$1', [
      account,
    ]);
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(prepareAt(1)).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await prepareAt(1);
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await prepareAt(1);
    await expect(moveAt(0)).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.broker_connections SET credential_generation=2 WHERE id=$1', [
      account,
    ]);
    await expect(moveAt(1)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(prepareAt(2)).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await prepareAt(2);
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await prepareAt(2);
    await expect(moveAt(2)).resolves.toEqual([{ result: '2' }]);
  });
  it('locks the current credential row at transfer, then rejects a concurrently rotated generation', async () => {
    await prepare();
    await drain();
    await freshCandidateProof();
    const transferPid = (await a.query('SELECT pg_backend_pid() AS pid'))[0].pid;
    const rotationPid = (await b.query('SELECT pg_backend_pid() AS pid'))[0].pid;
    await b.startTransaction();
    await b.query(`UPDATE ${schema}.broker_connections SET credential_generation=1 WHERE id=$1`, [
      account,
    ]);
    // Attach rejection handling BEFORE releasing the lock. PostgreSQL can
    // signal the refusal before commitTransaction() resolves on the other
    // connection, and an unobserved rejection made this test CI-flaky.
    const pending = transfer().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await db.query(
          'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
          [transferPid, rotationPid],
        );
        if (result[0].blocked === true) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await b.commitTransaction();
      expect(await pending).toMatchObject({ error: { code: 'PHO01' } });
      expect(
        await query(
          'SELECT owner_instance,generation FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
          [account],
        ),
      ).toEqual([{ owner_instance: owner, generation: '1' }]);
    } finally {
      if (b.isTransactionActive) await b.rollbackTransaction();
      await pending;
    }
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
  it('allows only one committed provider-call claim per reserved operation', async () => {
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    await expect(
      fn(b, 'claim_account_runtime_operation_dispatch', [account, candidate, 1, op]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    const calls = await Promise.allSettled([
      fn(a, 'claim_account_runtime_operation_dispatch', [account, owner, 1, op]),
      fn(b, 'claim_account_runtime_operation_dispatch', [account, owner, 1, op]),
    ]);
    expect(calls.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(calls.filter((r) => r.status === 'rejected')).toHaveLength(1);
    await expect(
      fn(a, 'claim_account_runtime_operation_dispatch', [account, owner, 1, op]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await settle(a, owner, 1, op);
    await expect(
      fn(a, 'claim_account_runtime_operation_dispatch', [account, owner, 1, op]),
    ).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('transfers actual synthetic open-position ownership between independently guarded adapter contexts', async () => {
    const fakePosition: BrokerPosition = {
      externalOrderId: 'synthetic-position',
      instrument: 'EURUSD',
      direction: 'BUY',
      lotSize: '0.05',
      openPrice: '1.10',
      currentPrice: '1.11',
      stopLoss: '1.09',
      takeProfit: '1.12',
      unrealisedPnl: '5',
      openedAt: new Date(Date.now() - 60_000),
      commission: '0',
      swap: '0',
    };
    let mutations = 0;
    const fakeAdapter = () =>
      ({
        brokerId: 'fixture',
        brokerName: 'Synthetic broker',
        supportsDemo: true,
        getOpenPositions: async () => [{ ...fakePosition }],
        listOrders: async () => [],
        modifyOrder: async (_id: string, modification: { newStopLoss?: string }) => {
          mutations++;
          fakePosition.stopLoss = modification.newStopLoss!;
          return { success: true, status: 'FILLED' };
        },
      }) as unknown as IBrokerAdapter;
    const oldGuard = new RuntimeMutationGuard(owner, { query });
    const candidateGuard = new RuntimeMutationGuard(candidate, { query });
    const oldRegistry = new BrokerAdapterRegistry(oldGuard);
    oldRegistry.register(fakeAdapter(), fakeAdapter);
    const newRegistry = new BrokerAdapterRegistry(candidateGuard);
    newRegistry.register(fakeAdapter(), fakeAdapter);
    const oldAdapter = oldRegistry.getAdapterForConnection(account, 'fixture');
    const newAdapter = newRegistry.getAdapterForConnection(account, 'fixture');
    const nativeIdentity = {
      connectionId: account,
      providerAccountId: 'synthetic-native-account',
      accountMode: 'LIVE' as const,
    };
    const observe = async (adapter: IBrokerAdapter) => {
      const positions = await adapter.getOpenPositions();
      const orders = await adapter.listOrders();
      const observedAt = new Date();
      return createNativeExposureProof(
        nativeIdentity,
        { ...nativeIdentity, positions, orders, complete: true, observedAt },
        observedAt,
      );
    };
    const before = await observe(newAdapter);
    expect(before.positionCount).toBe(1);
    await prepare(candidate, before.digest, before.observedAt);
    const op = randomUUID();
    await reserve(a, owner, 1, op);
    const oldPermit = { connectionId: account, generation: 1, operationId: op };
    await expect(
      candidateGuard.withPermit(oldPermit, () =>
        newAdapter.modifyOrder('synthetic-position', { newStopLoss: '1.095' }),
      ),
    ).rejects.toThrow('Runtime mutation authority unavailable');
    await expect(
      oldGuard.withPermit(oldPermit, () =>
        oldAdapter.modifyOrder('synthetic-position', { newStopLoss: '1.095' }),
      ),
    ).rejects.toThrow('Runtime mutation authority unavailable');
    fakePosition.stopLoss = '1.095'; // synthetic external broker-side modification
    await expect(
      oldGuard.withPermit(oldPermit, () =>
        oldAdapter.modifyOrder('synthetic-position', { newStopLoss: '1.096' }),
      ),
    ).rejects.toThrow('Runtime mutation authority unavailable');
    await settle(a, owner, 1, op);
    await drain();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newRead = await observe(newAdapter);
    const oldRead = await observe(oldAdapter);
    expect(newRead.digest).toBe(oldRead.digest);
    expect(newRead.digest).not.toBe(before.digest);
    await prepare(candidate, newRead.digest, newRead.observedAt);
    await transfer(oldRead.digest, oldRead.observedAt);
    await expect(
      oldGuard.withPermit(oldPermit, () =>
        oldAdapter.modifyOrder('synthetic-position', { newStopLoss: '1.096' }),
      ),
    ).rejects.toThrow('Runtime mutation authority unavailable');
    const newOperation = randomUUID();
    await reserve(b, candidate, 2, newOperation);
    await expect(
      candidateGuard.withPermit(
        { connectionId: account, generation: 2, operationId: newOperation },
        () => newAdapter.modifyOrder('synthetic-position', { newStopLoss: '1.10' }),
      ),
    ).rejects.toThrow('Runtime mutation authority unavailable');
    await settle(b, candidate, 2, newOperation);
    expect(mutations).toBe(0);
    expect((await observe(newAdapter)).positionCount).toBe(1);
    expect(fakePosition.stopLoss).toBe('1.095');
  });
  const dedicatedStore = () =>
    new PostgresHandoverStore(() => {
      const client = new Client({
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
      });
      return {
        connect: () => client.connect(),
        end: () => client.end(),
        query: (sql: string, params?: unknown[]) =>
          client.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
      };
    });
  it('serializes global control-plane cycles across independent sessions without blocking separately keyed work', async () => {
    const lock = () =>
      new ManagedControlPlaneCycle(
        () =>
          new Client({
            host: process.env.DB_HOST ?? 'localhost',
            port: Number(process.env.DB_PORT ?? 5432),
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            database: process.env.DB_NAME,
          }),
      );
    let release!: () => void, entered!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const first = lock().tryRun('broker-link-outbox', async () => {
      entered();
      await block;
    });
    await ready;
    const duplicate = jest.fn();
    try {
      expect(await lock().tryRun('broker-link-outbox', duplicate)).toBe(false);
      expect(duplicate).not.toHaveBeenCalled();
      expect(await lock().tryRun('execution-expiry', async () => undefined)).toBe(true);
    } finally {
      release();
      await first;
    }
    expect(await lock().tryRun('broker-link-outbox', async () => undefined)).toBe(true);
  });

  it('activates the global maintenance owner only under the protected fence, transfers only after both job locks drain', async () => {
    const activate = (token = bootstrapToken) =>
      fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, token]);
    await expect(activate(randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await expect(activate()).resolves.toEqual([{ result: true }]);
    await expect(activate()).rejects.toMatchObject({ code: 'PHO01' });
    const move = () => fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]);
    const gate = (worker: string, sourceSha: string, generation: number) =>
      new ManagedControlPlaneCycle(
        () => {
          const client = new Client({
            host: process.env.DB_HOST ?? 'localhost',
            port: Number(process.env.DB_PORT ?? 5432),
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            database: process.env.DB_NAME,
          });
          return {
            connect: () => client.connect(),
            end: () => client.end(),
            query: (sql: string, params?: unknown[]) =>
              client.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
          };
        },
        { instanceId: worker, sourceSha, generation },
      );
    const old = gate(owner, oldSha, 1),
      next = gate(candidate, newSha, 2);
    const unexpected = jest.fn();
    expect(await next.tryRun('execution-expiry', unexpected)).toBe(false);
    let started!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const block = new Promise<void>((r) => (release = r));
    const held = old.tryRun('broker-link-outbox', async () => {
      started();
      await block;
    });
    await ready;
    try {
      await expect(move()).rejects.toMatchObject({ code: 'PHO01' });
      expect(await old.tryRun('execution-expiry', async () => undefined)).toBe(true);
    } finally {
      release();
      await held;
    }
    expect(await move()).toEqual([{ result: '2' }]);
    expect(await old.tryRun('execution-expiry', unexpected)).toBe(false);
    expect(await next.tryRun('execution-expiry', async () => undefined)).toBe(true);
    expect(unexpected).not.toHaveBeenCalled();
    await expect(move()).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('fences research job transfer and refuses stale writes even after a lost advisory lock', async () => {
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('CREATE TABLE trading.research_fixture (value text NOT NULL)');
    const scopedDb = {
      transaction: (
        run: (manager: {
          query: (sql: string, params?: unknown[]) => Promise<unknown>;
        }) => Promise<unknown>,
      ) =>
        db.transaction((manager) =>
          run({
            query: (sql, params) =>
              manager.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
          }),
        ),
    };
    const job = 'post-entry-minute1-telemetry' as const;
    const old = new ManagedResearchFence({ instanceId: owner, sourceSha: oldSha });
    const next = new ManagedResearchFence({ instanceId: candidate, sourceSha: newSha });
    const write = (fence: ManagedResearchFence, value: string) =>
      fence.write(scopedDb as never, job, 'INSERT INTO trading.research_fixture VALUES($1)', [
        value,
      ]);
    await expect(write(old, 'unscoped')).rejects.toThrow();
    await expect(next.run(job, 2, () => write(next, 'candidate'))).rejects.toThrow();
    await a.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [
      'irexpro:managed-control-plane:' + job + ':v1',
    ]);
    try {
      await expect(
        fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]),
      ).rejects.toMatchObject({ code: 'PHO01' });
      await old.run(job, 1, () => write(old, 'old'));
    } finally {
      await a.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
        'irexpro:managed-control-plane:' + job + ':v1',
      ]);
    }
    await old.run(job, 1, async () => {
      await fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]);
      await expect(write(old, 'stale')).rejects.toThrow();
    });
    await next.run(job, 2, () => write(next, 'new'));
    expect(await query('SELECT value FROM trading.research_fixture ORDER BY value')).toEqual([
      { value: 'new' },
      { value: 'old' },
    ]);
  });

  it('stages only genuinely new supported accounts after managed activation and admits native flat or uninitialized PAPER exactly once', async () => {
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid)',
    );
    await query(
      'CREATE TABLE broker.paper_broker_states(connection_id uuid PRIMARY KEY,state_version integer,state jsonb,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now())',
    );
    const legacy = randomUUID(),
      duringFence = randomUUID(),
      native = randomUUID(),
      paper = randomUUID(),
      unsupported = randomUUID(),
      paperWithState = randomUUID();
    const insert = (
      id: string,
      brokerId: string,
      accountId: string,
      mode: string,
      status: string,
    ) =>
      query(
        'INSERT INTO broker.broker_connections(id,user_id,broker_id,account_id,account_type,status) VALUES($1,$2,$3,$4,$5,$6)',
        [id, fixtureUser, brokerId, accountId, mode, status],
      );
    await insert(legacy, 'pepperstone-ctrader', '100', 'LIVE', 'CONNECTED');
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await insert(duringFence, 'ctrader', '101', 'DEMO', 'CONNECTED');
    expect(
      await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]),
    ).toEqual([]);
    await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
    await insert(native, 'pepperstone-ctrader', '102', 'LIVE', 'CONNECTED');
    await insert(paper, 'paper-broker', 'paper-account-001', 'DEMO', 'DISCONNECTED');
    await insert(paperWithState, 'paper-broker', 'paper-account-001', 'DEMO', 'DISCONNECTED');
    await insert(unsupported, 'metatrader5', '103', 'DEMO', 'CONNECTED');
    const markers = await query(
      'SELECT broker_connection_id FROM trading.account_runtime_new_accounts',
    );
    expect(
      new Set(markers.map((r: { broker_connection_id: string }) => r.broker_connection_id)),
    ).toEqual(new Set([native, paper, paperWithState]));
    await expect(fn(b, 'claim_managed_new_accounts', [candidate, newSha, 1])).rejects.toMatchObject(
      { code: 'PHO01' },
    );
    const claimed = await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [
      owner,
      oldSha,
      1,
    ]);
    expect(new Set(claimed.map((r: { connection_id: string }) => r.connection_id))).toEqual(
      new Set([native, paper, paperWithState]),
    );
    expect(
      await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]),
    ).toEqual([]);
    const nativeIdentity = {
      connectionId: native,
      providerAccountId: '102',
      accountMode: 'LIVE' as const,
    };
    const flat = () => {
      const observedAt = new Date();
      return createNativeExposureProof(
        nativeIdentity,
        { ...nativeIdentity, observedAt, complete: true, positions: [], orders: [] },
        observedAt,
      );
    };
    const admitNative = (
      id = native,
      user = fixtureUser,
      positionCount = 0,
      generation = 0,
      worker = owner,
      source = oldSha,
      global = 1,
      digest?: string,
    ) => {
      const p = flat();
      return fn(a, 'admit_managed_new_account', [
        id,
        user,
        worker,
        source,
        global,
        generation,
        digest ?? p.digest,
        p.observedAt,
        positionCount,
      ]);
    };
    for (const id of [legacy, duringFence, unsupported])
      await expect(admitNative(id)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(admitNative(native, otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(admitNative(native, fixtureUser, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(admitNative(native, fixtureUser, 0, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      admitNative(native, fixtureUser, 0, 0, owner, oldSha, 1, 'f'.repeat(64)),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await query('INSERT INTO trading.trading_sessions VALUES($1,$2)', [randomUUID(), native]);
    await expect(admitNative()).rejects.toMatchObject({ code: 'PHO01' });
    await query('DELETE FROM trading.trading_sessions WHERE broker_connection_id=$1', [native]);
    await expect(admitNative()).resolves.toEqual([{ result: true }]);
    await expect(admitNative()).rejects.toMatchObject({ code: 'PHO01' });
    const admitPaper = (id: string) =>
      fn(a, 'admit_managed_new_account', [id, fixtureUser, owner, oldSha, 1, 0, null, null, 0]);
    await query(
      "INSERT INTO broker.paper_broker_states(connection_id,state_version,state) VALUES($1,1,'{}'::jsonb)",
      [paperWithState],
    );
    await expect(admitPaper(paperWithState)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(admitPaper(paper)).resolves.toEqual([{ result: true }]);
    expect(
      await query(
        'SELECT provider_kind,owner_instance FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [paper],
      ),
    ).toEqual([{ provider_kind: 'PAPER', owner_instance: owner }]);
    expect(
      await query(
        'SELECT proof_kind,credential_generation FROM trading.account_runtime_new_accounts WHERE broker_connection_id=$1',
        [native],
      ),
    ).toEqual([{ proof_kind: 'NATIVE_FLAT', credential_generation: 0 }]);
    expect(
      await query('SELECT * FROM broker.paper_broker_states WHERE connection_id=$1', [paper]),
    ).toEqual([]);
    const paperReader = new PaperDurableExposureProofService({ query });
    const oldProof = await paperReader.read(paper, fixtureUser);
    expect(oldProof.positionCount).toBe(0);
    const moved = await new AccountHandoverCoordinator(dedicatedStore()).handover({
      connectionId: paper,
      predecessor: owner,
      generation: 1,
      candidate,
      candidateSourceSha: newSha,
      readPredecessor: async () => {
        await new Promise((r) => setTimeout(r, 8));
        return paperReader.read(paper, fixtureUser);
      },
      readCandidate: async () => {
        await new Promise((r) => setTimeout(r, 8));
        return paperReader.read(paper, fixtureUser);
      },
    });
    expect(moved).toEqual({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 });
    const newOps = new OrderRuntimeOperationService(candidate, { query });
    const stateService = new PaperBrokerStateService({ query } as never, newOps);
    const initial = {
      version: 1,
      orderCounter: 0,
      marketTickCounter: 0,
      balance: '10000.00',
      working: [],
      positions: [],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    };
    await expect(
      newOps.withAccountWork(paper, () =>
        stateService.save(paper, { ...initial, orderCounter: 1 }),
      ),
    ).rejects.toThrow(RuntimeOrderAdmissionError);
    await newOps.withAccountWork(paper, () => stateService.save(paper, initial));
    expect((await paperReader.read(paper, fixtureUser)).digest).not.toBe(oldProof.digest);
    expect(
      await query(
        'SELECT paper_initialized_at IS NOT NULL AS initialized FROM trading.account_runtime_new_accounts WHERE broker_connection_id=$1',
        [paper],
      ),
    ).toEqual([{ initialized: true }]);
    // Missing state after initialization is not a valid fresh simulator, nor can a
    // regular managed save recreate an account after someone removes its state.
    await query('DELETE FROM broker.paper_broker_states WHERE connection_id=$1', [paper]);
    await expect(paperReader.read(paper, fixtureUser)).rejects.toThrow();
    await expect(
      newOps.withAccountWork(paper, () => stateService.save(paper, initial)),
    ).rejects.toThrow(RuntimeOrderAdmissionError);
  });
  it('rotates explicitly requested credentials of a never-admitted native account without implicit connect or adoption', async () => {
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid)',
    );
    const native = randomUUID(),
      legacy = randomUUID();
    const insert = (id: string) =>
      query(
        "INSERT INTO broker.broker_connections(id,user_id,broker_id,account_id,account_type,status) VALUES($1,$2,'pepperstone-ctrader','123456','LIVE','DISCONNECTED')",
        [id, fixtureUser],
      );
    await insert(legacy);
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
    await insert(native);
    const eligible = (id = native, user = fixtureUser, cred = 0) =>
      fn(b, 'eligible_managed_unassigned_credential_rotation', [id, user, candidate, newSha, cred]);
    const request = randomUUID(),
      rotation = randomUUID();
    const commit = (id = native, rotationId = rotation, cred = 0) =>
      fn(b, 'commit_managed_unassigned_credential_rotation', [
        rotationId,
        id,
        fixtureUser,
        candidate,
        newSha,
        cred,
        'aa'.repeat(40),
        'bb'.repeat(12),
        'cc'.repeat(16),
        'env-key-v1',
      ]);
    expect(await eligible()).toEqual([{ result: true }]);
    expect(await eligible(legacy)).toEqual([{ result: false }]);
    expect(await eligible(native, otherUser)).toEqual([{ result: false }]);
    await expect(commit(legacy)).rejects.toMatchObject({ code: 'PHO01' });
    await fn(b, 'request_managed_new_account_connect', [
      native,
      fixtureUser,
      candidate,
      newSha,
      randomUUID(),
    ]);
    expect(await eligible()).toEqual([{ result: false }]);
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.account_runtime_new_accounts SET connect_expires_at=clock_timestamp()-interval '1 second' WHERE broker_connection_id=$1",
      [native],
    );
    await a.startTransaction();
    await fn(a, 'request_managed_new_account_connect', [
      native,
      fixtureUser,
      candidate,
      newSha,
      request,
    ]);
    await fn(a, 'claim_managed_new_accounts', [owner, oldSha, 1]);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='150ms'");
    await expect(commit()).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_managed_new_account_connect_dispatch', [
      native,
      fixtureUser,
      owner,
      oldSha,
      1,
      request,
    ]);
    await fn(a, 'finish_managed_new_account_connect', [
      native,
      fixtureUser,
      owner,
      oldSha,
      1,
      request,
      'UNKNOWN',
    ]);
    await expect(
      fn(b, 'request_managed_new_account_connect', [
        native,
        fixtureUser,
        candidate,
        newSha,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    const oldSession = randomUUID();
    await query('INSERT INTO trading.trading_sessions VALUES($1,$2)', [oldSession, native]);
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    await query('DELETE FROM trading.trading_sessions WHERE id=$1', [oldSession]);
    await b.startTransaction();
    await commit();
    await b.rollbackTransaction();
    expect(await eligible()).toEqual([{ result: true }]);
    await commit();
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT credential_generation,credential_status FROM broker.broker_connections WHERE id=$1',
        [native],
      ),
    ).toEqual([{ credential_generation: 1, credential_status: 'ROTATED' }]);
    expect(
      await query(
        'SELECT connect_request_state,connect_credential_generation,admitted_at FROM trading.account_runtime_new_accounts WHERE broker_connection_id=$1',
        [native],
      ),
    ).toEqual([
      { connect_request_state: 'UNKNOWN', connect_credential_generation: 0, admitted_at: null },
    ]);
    expect(
      await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]),
    ).toEqual([]);
    const retry = randomUUID();
    await fn(b, 'request_managed_new_account_connect', [
      native,
      fixtureUser,
      candidate,
      newSha,
      retry,
    ]);
    expect(
      (
        await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [
          owner,
          oldSha,
          1,
        ])
      )[0],
    ).toMatchObject({ connection_id: native, credential_gen: 1, initial_connect_request: retry });
    expect(
      await query(
        'SELECT count(*)::int AS n FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [native],
      ),
    ).toEqual([{ n: 0 }]);
  });

  it('refuses delayed new-account admission after global ownership moves', async () => {
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid)',
    );
    await query(
      'CREATE TABLE broker.paper_broker_states(connection_id uuid PRIMARY KEY,state_version integer,state jsonb,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now())',
    );
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
    const paper = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections(id,user_id,broker_id,account_id,account_type,status) VALUES($1,$2,'paper-broker','paper-account-001','DEMO','DISCONNECTED')",
      [paper, fixtureUser],
    );
    await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]);
    await fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]);
    await expect(
      fn(a, 'admit_managed_new_account', [paper, fixtureUser, owner, oldSha, 1, 0, null, null, 0]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(b, 'admit_managed_new_account', [
        paper,
        fixtureUser,
        candidate,
        newSha,
        2,
        0,
        null,
        null,
        0,
      ]),
    ).resolves.toEqual([{ result: true }]);
  });

  it('initial native connect is explicit owner-requested, one-shot, and pins global ownership until a durable result', async () => {
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid)',
    );
    await query(
      'CREATE TABLE broker.paper_broker_states(connection_id uuid PRIMARY KEY,state_version integer,state jsonb)',
    );
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
    const native = randomUUID(),
      request = randomUUID(),
      another = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections(id,user_id,broker_id,account_id,account_type,status) VALUES($1,$2,'pepperstone-ctrader','404','LIVE','DISCONNECTED')",
      [native, fixtureUser],
    );
    const claim = () =>
      query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]);
    const ask = (user: string = fixtureUser, id: string = request, connection: string = native) =>
      fn(b, 'request_managed_new_account_connect', [connection, user, candidate, newSha, id]);
    const begin = (worker = owner, subject = fixtureUser) =>
      fn(a, 'begin_managed_new_account_connect_dispatch', [
        native,
        subject,
        worker,
        oldSha,
        1,
        request,
      ]);
    const finish = (outcome = 'CONNECTED') =>
      fn(a, 'finish_managed_new_account_connect', [
        native,
        fixtureUser,
        owner,
        oldSha,
        1,
        request,
        outcome,
      ]);
    expect(await claim()).toEqual([]);
    await expect(ask(otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(ask(fixtureUser, request, account)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(ask()).resolves.toEqual([{ result: true }]);
    await expect(ask(fixtureUser, another)).resolves.toEqual([{ result: true }]);
    expect(await claim()).toEqual([
      {
        connection_id: native,
        account_user_id: fixtureUser,
        kind: 'CTRADER',
        credential_gen: 0,
        initial_connect_request: request,
      },
    ]);
    expect(await claim()).toEqual([]);
    await expect(
      fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(begin(candidate)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(begin(owner, otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(finish()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(begin()).resolves.toEqual([{ result: true }]);
    await expect(begin()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(finish()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE broker.broker_connections SET status='CONNECTED',credential_generation=1 WHERE id=$1",
      [native],
    );
    await expect(finish()).resolves.toEqual([{ result: true }]);
    const identity = {
      connectionId: native,
      providerAccountId: '404',
      accountMode: 'LIVE' as const,
    };
    const observedAt = new Date();
    const proof = createNativeExposureProof(
      identity,
      { ...identity, observedAt, complete: true, positions: [], orders: [] },
      observedAt,
    );
    await expect(
      fn(a, 'admit_managed_new_account', [
        native,
        fixtureUser,
        owner,
        oldSha,
        1,
        1,
        proof.digest,
        proof.observedAt,
        0,
      ]),
    ).resolves.toEqual([{ result: true }]);
    await expect(
      fn(b, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]),
    ).resolves.toEqual([{ result: '2' }]);
  });
  it('uncertain initial native connect cannot be automatically repeated under the same credential generation', async () => {
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,broker_connection_id uuid)',
    );
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
    const native = randomUUID(),
      request = randomUUID();
    await query(
      "INSERT INTO broker.broker_connections(id,user_id,broker_id,account_id,account_type,status) VALUES($1,$2,'ctrader','505','DEMO','DISCONNECTED')",
      [native, fixtureUser],
    );
    await fn(b, 'request_managed_new_account_connect', [
      native,
      fixtureUser,
      candidate,
      newSha,
      request,
    ]);
    await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]);
    const refresh = (worker = owner, source = oldSha) =>
      fn(a, 'authorize_managed_initial_credential_refresh', [
        native,
        fixtureUser,
        worker,
        source,
        1,
        request,
        0,
      ]);
    expect(await refresh()).toEqual([{ result: false }]);
    await fn(a, 'begin_managed_new_account_connect_dispatch', [
      native,
      fixtureUser,
      owner,
      oldSha,
      1,
      request,
    ]);
    expect(await refresh()).toEqual([{ result: true }]);
    expect(await refresh(candidate, newSha)).toEqual([{ result: false }]);
    await fn(a, 'finish_managed_new_account_connect', [
      native,
      fixtureUser,
      owner,
      oldSha,
      1,
      request,
      'UNKNOWN',
    ]);
    expect(await refresh()).toEqual([{ result: false }]);
    await expect(
      fn(b, 'request_managed_new_account_connect', [
        native,
        fixtureUser,
        candidate,
        newSha,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query('SELECT * FROM trading.claim_managed_new_accounts($1,$2,$3)', [owner, oldSha, 1]),
    ).toEqual([]);
  });

  it('constructs a real dedicated PostgreSQL session from the exact application DataSource and prevents retiring the global owner', async () => {
    const client = createDedicatedRuntimePgSession(db);
    await client.connect();
    try {
      const actual = await client.query(
        'SELECT current_database() AS name,pg_backend_pid() AS pid',
      );
      const pool = await query('SELECT current_database() AS name,pg_backend_pid() AS pid');
      expect(actual.rows[0].name).toBe('irexpro_risk_concurrency');
      expect(actual.rows[0].name).toBe(pool[0].name);
      expect(actual.rows[0].pid).not.toBe(pool[0].pid);
    } finally {
      await client.end();
    }
    await fn(a, 'enable_managed_control_plane', [owner, oldSha, 2, bootstrapToken]);
    await query('DELETE FROM trading.account_runtime_ownership WHERE owner_instance=$1', [owner]);
    await expect(fn(a, 'retire_account_runtime_worker', [owner, oldSha])).rejects.toMatchObject({
      code: 'PHO01',
    });
    await fn(a, 'transfer_managed_control_plane', [owner, 1, candidate, newSha]);
    await expect(fn(a, 'retire_account_runtime_worker', [owner, oldSha])).resolves.toEqual([
      { result: true },
    ]);
  });
  it('uses a dedicated database supervisor lock and releases it when the callback returns', async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const ready = new Promise<void>((r) => (entered = r));
    const first = dedicatedStore().withExclusiveHandover(account, async () => {
      entered();
      await block;
      return 'first';
    });
    await ready;
    expect(await dedicatedStore().withExclusiveHandover(account, async () => 'wrong')).toBeNull();
    expect(await dedicatedStore().withExclusiveHandover(otherAccount, async () => 'other')).toBe(
      'other',
    );
    release();
    expect(await first).toBe('first');
    expect(await dedicatedStore().withExclusiveHandover(account, async () => 'second')).toBe(
      'second',
    );
  });
  it('runs the coordinator against persisted ownership with independently read synthetic open exposure', async () => {
    const read = async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { digest: proof, positionCount: 1, observedAt: new Date(), credentialGeneration: 0 };
    };
    const result = await new AccountHandoverCoordinator(dedicatedStore()).handover({
      connectionId: account,
      predecessor: owner,
      generation: 1,
      candidate,
      candidateSourceSha: newSha,
      readPredecessor: read,
      readCandidate: read,
    });
    expect(result).toEqual({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 });
    const active = await dedicatedStore().withExclusiveHandover(account, (store) =>
      store.read(account),
    );
    expect(active).toMatchObject({ ownerInstance: candidate, generation: 2, phase: 'ACTIVE' });
  });
  it('refuses noncanonical lock identity and prevents an escaped session scope', async () => {
    await expect(
      dedicatedStore().withExclusiveHandover(
        'ABCDEF12-AB12-AB12-AB12-ABCDEF123456',
        async () => true,
      ),
    ).rejects.toThrow('RUNTIME_HANDOVER_STORE_REFUSED');
    const scoped = await dedicatedStore().withExclusiveHandover(account, async (store) => store);
    expect(scoped).not.toBeNull();
    await expect(scoped!.read(account)).rejects.toThrow('RUNTIME_HANDOVER_STORE_REFUSED');
  });
  const orderFixture = async (kind: 'ENTRY' | 'CLOSE' = 'ENTRY') => {
    const user = fixtureUser,
      trade = randomUUID(),
      order = randomUUID();
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size,order_id,external_position_id,fill_price,instrument,stop_loss,take_profit) VALUES($1,$2,$3,'BUY',$4,0.05,$5,$6,$7,'EURUSD',1.09,1.12)",
      [
        trade,
        user,
        account,
        kind === 'ENTRY' ? 'PENDING' : 'OPEN',
        kind === 'ENTRY' ? order : randomUUID(),
        kind === 'ENTRY' ? null : 'native-position',
        kind === 'ENTRY' ? null : '1.1',
      ],
    );
    await query(
      "INSERT INTO trading.orders (id,user_id,broker_connection_id,trade_id,direction,status,requested_quantity,client_order_id,idempotency_key,instrument,order_kind,time_in_force) VALUES($1,$2,$3,$4,$5,'SUBMITTED',0.05,$1::uuid::text,$1::uuid::text,'EURUSD','MARKET','GTC')",
      [order, user, account, trade, kind === 'ENTRY' ? 'BUY' : 'SELL'],
    );
    return { user, trade, order };
  };
  const entryRequest = (order: string) => ({
    clientOrderId: order,
    idempotencyKey: order,
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '0.05',
    connectionReference: 'native-account',
    stopLoss: '1.09',
    takeProfit: '1.12',
    orderKind: 'MARKET',
    timeInForce: 'GTC',
  });
  const claimOrder = (order: string, kind: 'ENTRY' | 'CLOSE' = 'ENTRY', request?: object) =>
    fn(a, 'claim_bound_order_runtime_dispatch', [
      account,
      owner,
      1,
      order,
      kind === 'ENTRY' ? 'placeOrder' : 'closeOrder',
      JSON.stringify({
        connectionId: account,
        providerAccountId: 'native-account',
        accountMode: 'LIVE',
        ...(kind === 'ENTRY'
          ? entryRequest(order)
          : {
              positionId: 'native-position',
              lotSize: '0.05',
              instrument: 'EURUSD',
              direction: 'BUY',
            }),
        ...request,
      }),
    ]);
  it('binds PAPER market entry claims to exact orders and pristine simulator state, never native receipts', async () => {
    const f = await orderFixture();
    const work = randomUUID();
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    await query(
      "UPDATE trading.account_runtime_ownership SET provider_kind='PAPER' WHERE broker_connection_id=$1",
      [account],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    const state = {
      version: 1,
      orderCounter: 0,
      marketTickCounter: 0,
      balance: '10000.00',
      working: [],
      positions: [],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    };
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      account,
      JSON.stringify(state),
    ]);
    const terms = {
      ...entryRequest(f.order),
      connectionId: account,
      providerAccountId: 'paper-account-001',
      accountMode: 'DEMO',
    };
    const reservePaper = () =>
      fn(a, 'reserve_paper_order_runtime_operation', [account, owner, 1, f.order, 'ENTRY']);
    const claim = (changes: object = {}, worker = owner, generation = 1, scope = work) =>
      fn(b, 'claim_paper_order_runtime_dispatch', [
        account,
        worker,
        generation,
        f.order,
        scope,
        'placeOrder',
        JSON.stringify({ ...terms, ...changes }),
      ]);
    await expect(
      fn(a, 'reserve_order_runtime_operation', [account, owner, 1, f.order, 'ENTRY']),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(reservePaper()).resolves.toEqual([{ result: true }]);
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await expect(claim({ lotSize: '0.06' })).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({ clientOrderId: 'another' })).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({ accountMode: 'LIVE' })).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({}, candidate)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({}, owner, 2)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({}, owner, 1, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{resultsByDedupeKey}',$2::jsonb) WHERE connection_id=$1",
      [account, JSON.stringify([[f.order, { status: 'FILLED' }]])],
    );
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.paper_broker_states SET state=$2::jsonb WHERE connection_id=$1', [
      account,
      JSON.stringify(state),
    ]);
    await expect(claim()).resolves.toEqual([{ result: true }]);
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'settle_order_runtime_operation', [account, owner, 1, f.order]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT r.resource_kind,r.status,p.before_digest,p.work_id FROM trading.account_runtime_operation_receipts r JOIN trading.account_runtime_paper_dispatches p USING(broker_connection_id,operation_id) WHERE r.operation_id=$1',
        [f.order],
      ),
    ).toEqual([
      {
        resource_kind: 'PAPER_ENTRY',
        status: 'DISPATCHING',
        before_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        work_id: work,
      },
    ]);
    const filledAt = new Date().toISOString();
    const position = {
      positionId: 'paper-order-000001',
      dedupeKey: f.order,
      instrument: 'EURUSD',
      direction: 'BUY',
      units: '5000',
      lotSize: '0.05',
      entryPrice: '1.1',
      stopLoss: '1.09',
      takeProfit: '1.12',
      openedAt: filledAt,
    };
    const fill = {
      success: true,
      externalOrderId: position.positionId,
      status: 'FILLED',
      filledQuantity: '0.05',
      filledPrice: '1.1',
      filledAt,
    };
    const orderState = {
      providerOrderId: position.positionId,
      clientOrderId: f.order,
      status: 'FILLED',
      instrument: 'EURUSD',
      direction: 'BUY',
      requestedQuantity: '0.05',
      filledQuantity: '0.05',
      avgFillPrice: '1.1',
      orderKind: 'MARKET',
      timeInForce: 'GTC',
    };
    const next = {
      ...state,
      orderCounter: 1,
      positions: [position],
      orderStates: [[position.positionId, orderState]],
      resultsByDedupeKey: [[f.order, fill]],
    };
    const persist = (snapshot: object, scope = work) =>
      fn(a, 'commit_paper_runtime_outcome', [
        account,
        owner,
        1,
        f.order,
        scope,
        JSON.stringify(snapshot),
      ]);
    await expect(persist(next, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await expect(persist({ ...next, balance: '20000.00' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      persist({ ...next, positions: [{ ...position, lotSize: '0.06' }] }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    // Even the correct fill cannot overwrite intervening committed simulator data.
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{marketTickCounter}','1') WHERE connection_id=$1",
      [account],
    );
    await expect(persist(next)).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.paper_broker_states SET state=$2::jsonb WHERE connection_id=$1', [
      account,
      JSON.stringify(state),
    ]);
    await expect(persist(next)).resolves.toEqual([{ result: true }]);
    await expect(persist(next)).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query('SELECT state FROM broker.paper_broker_states WHERE connection_id=$1', [account]),
    ).toEqual([{ state: next }]);
    expect(
      await query(
        'SELECT position_id,quantity::text,price::text,after_digest FROM trading.account_runtime_paper_outcomes WHERE operation_id=$1',
        [f.order],
      ),
    ).toEqual([
      {
        position_id: position.positionId,
        quantity: '0.05',
        price: '1.1',
        after_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
    const settlePaper = () =>
      fn(b, 'settle_paper_order_runtime_operation', [account, owner, 1, f.order]);
    await expect(settlePaper()).rejects.toMatchObject({ code: 'PHO01' });
    // Reconcile the actual persisted simulator response, never invent a deal ID.
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.1,provider_order_id=$2,finalized_at=now() WHERE id=$1",
      [f.order, position.positionId],
    );
    await query(
      "UPDATE trading.trades SET status='OPEN',external_order_id=$2,fill_price=1.1 WHERE id=$1",
      [f.trade, position.positionId],
    );
    await expect(settlePaper()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,1.1,$3,NULL,NULL,'PROVIDER_RESPONSE')",
      [f.order, account, position.positionId],
    );
    await expect(settlePaper()).resolves.toEqual([{ result: true }]);
    await expect(settlePaper()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
  });
  it('binds a separate PAPER full-close claim to the persisted simulator position and rejects changed exposure', async () => {
    const f = await orderFixture('CLOSE');
    const work = randomUUID();
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    // A connection type edit cannot substitute PAPER for the immutable native owner.
    await expect(
      fn(a, 'reserve_paper_order_runtime_operation', [account, owner, 1, f.order, 'CLOSE']),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.account_runtime_ownership SET provider_kind='PAPER' WHERE broker_connection_id=$1",
      [account],
    );
    await query(
      "UPDATE trading.trades SET external_order_id='paper-order-000001',external_position_id=NULL WHERE id=$1",
      [f.trade],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    const position = {
      positionId: 'paper-order-000001',
      instrument: 'EURUSD',
      direction: 'BUY',
      lotSize: '0.05',
      entryPrice: '1.1',
      openedAt: new Date(Date.now() - 10000).toISOString(),
      stopLoss: '1.09',
      takeProfit: '1.12',
      units: '5000',
    };
    const state = {
      version: 1,
      orderCounter: 1,
      marketTickCounter: 0,
      balance: '10000.00',
      working: [],
      positions: [position],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    };
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      account,
      JSON.stringify(state),
    ]);
    await fn(a, 'reserve_paper_order_runtime_operation', [account, owner, 1, f.order, 'CLOSE']);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    const terms = {
      connectionId: account,
      providerAccountId: 'paper-account-001',
      accountMode: 'DEMO',
      positionId: position.positionId,
      instrument: 'EURUSD',
      direction: 'BUY',
      lotSize: '0.05',
    };
    const claim = (changes: object = {}) =>
      fn(b, 'claim_paper_order_runtime_dispatch', [
        account,
        owner,
        1,
        f.order,
        work,
        'closeOrder',
        JSON.stringify({ ...terms, ...changes }),
      ]);
    await expect(claim({ positionId: 'other' })).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim({ lotSize: '0.01' })).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{positions,0,lotSize}',to_jsonb('0.02'::text)) WHERE connection_id=$1",
      [account],
    );
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.paper_broker_states SET state=$2::jsonb WHERE connection_id=$1', [
      account,
      JSON.stringify(state),
    ]);
    await expect(claim()).resolves.toEqual([{ result: true }]);
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'settle_order_runtime_operation', [account, owner, 1, f.order]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT resource_kind,status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [f.order],
      ),
    ).toEqual([{ resource_kind: 'PAPER_CLOSE', status: 'DISPATCHING' }]);
    const closedAt = new Date().toISOString();
    const closed = {
      externalOrderId: position.positionId,
      instrument: position.instrument,
      direction: position.direction,
      lotSize: position.lotSize,
      openPrice: position.entryPrice,
      closePrice: '1.11',
      openedAt: position.openedAt,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      closeReason: 'MANUAL',
      realisedPnl: '50.00',
      commission: '0',
      swap: '0',
      closedAt,
    };
    const next = { ...state, balance: '10050.00', positions: [], closedTrades: [closed] };
    const persist = (snapshot: object) =>
      fn(a, 'commit_paper_runtime_outcome', [
        account,
        owner,
        1,
        f.order,
        work,
        JSON.stringify(snapshot),
      ]);
    await expect(persist({ ...next, positions: [position] })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      persist({ ...next, closedTrades: [{ ...closed, closeReason: 'SL' }] }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(persist({ ...next, balance: '10051.00' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(persist(next)).resolves.toEqual([{ result: true }]);
    await expect(persist(next)).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query('SELECT state FROM broker.paper_broker_states WHERE connection_id=$1', [account]),
    ).toEqual([{ state: next }]);
    expect(
      await query(
        'SELECT position_id,quantity::text,price::text FROM trading.account_runtime_paper_outcomes WHERE operation_id=$1',
        [f.order],
      ),
    ).toEqual([{ position_id: position.positionId, quantity: '0.05', price: '1.11' }]);
    const settlePaper = () =>
      fn(b, 'settle_paper_order_runtime_operation', [account, owner, 1, f.order]);
    await expect(settlePaper()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.11,provider_order_id=$2,finalized_at=now() WHERE id=$1",
      [f.order, position.positionId],
    );
    await query(
      "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,1.11,$3,NULL,NULL,'PROVIDER_RESPONSE')",
      [f.order, account, position.positionId],
    );
    await query(
      "UPDATE trading.trades SET status='CLOSED',exit_price=1.11,realised_pnl=51,commission=0,swap=0 WHERE id=$1",
      [f.trade],
    );
    await expect(settlePaper()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE trading.trades SET realised_pnl=50 WHERE id=$1', [f.trade]);
    await expect(settlePaper()).resolves.toEqual([{ result: true }]);
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [f.order],
      ),
    ).toEqual([{ status: 'SETTLED' }]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
  });
  it('runs actual PAPER adapter entry and full close through the guarded atomic sink, recovering a lost commit response', async () => {
    const f = await orderFixture();
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    await query(
      "UPDATE trading.account_runtime_ownership SET provider_kind='PAPER' WHERE broker_connection_id=$1",
      [account],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    // This fixture represents an already-bootstrapped legacy PAPER account;
    // it must have its committed flat simulator snapshot before managed writes.
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      account,
      JSON.stringify({
        version: 1,
        orderCounter: 0,
        marketTickCounter: 0,
        balance: '10000.00',
        working: [],
        positions: [],
        closedTrades: [],
        orderStates: [],
        resultsByDedupeKey: [],
      }),
    ]);
    const runtime = new OrderRuntimeOperationService(owner, { query });
    let loseAck = false;
    const store = new PaperBrokerStateService(
      {
        findOne: async ({ where }: { where: { connectionId: string } }) =>
          (
            await query('SELECT state FROM broker.paper_broker_states WHERE connection_id=$1', [
              where.connectionId,
            ])
          )[0] ?? null,
        query: async (sql: string, params: unknown[]) => {
          const result = await query(sql, params);
          if (loseAck && sql.includes('commit_paper_runtime_outcome')) {
            loseAck = false;
            throw Error('fixture: committed response unavailable');
          }
          return result;
        },
      } as never,
      runtime,
    );
    const registry = new BrokerAdapterRegistry(runtime.guard, runtime);
    registry.register(
      new PaperBrokerAdapter(),
      (_broker, id) => new PaperBrokerAdapter(undefined, undefined, store, id),
    );
    const identity = {
      connectionId: account,
      providerAccountId: 'paper-account-001',
      accountMode: 'DEMO' as const,
    };
    const permit = (operationId: string) => ({ connectionId: account, generation: 1, operationId });
    await runtime.withAccountWork(account, async () => {
      const adapter = registry.getAdapterForConnection(account, 'paper-broker');
      await adapter.connect({ accountId: 'paper-account-001' });
      const request = {
        ...entryRequest(f.order),
        connectionReference: 'paper-account-001',
        direction: 'BUY' as const,
        orderKind: OrderKind.MARKET,
        timeInForce: OrderTimeInForce.GTC,
      };
      const result = await runtime.withOrderOperation(
        { connectionId: account, orderId: f.order, action: 'ENTRY' },
        async () => {
          const filled = await adapter.placeOrder(request, identity);
          await query(
            "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=$2,provider_order_id=$3,finalized_at=now() WHERE id=$1",
            [f.order, filled.filledPrice, filled.externalOrderId],
          );
          await query(
            "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,$3,$4,NULL,NULL,'PROVIDER_RESPONSE')",
            [f.order, account, filled.filledPrice, filled.externalOrderId],
          );
          return filled;
        },
      );
      expect(
        await query(
          'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
          [f.order],
        ),
      ).toEqual([{ status: 'UNRESOLVED' }]);
      expect(result.status).toBe('FILLED');
      expect(
        await query(
          'SELECT position_id FROM trading.account_runtime_paper_outcomes WHERE operation_id=$1',
          [f.order],
        ),
      ).toEqual([{ position_id: result.externalOrderId }]);
      await expect(
        runtime.guard.withPermit(permit(f.order), () => adapter.placeOrder(request, identity)),
      ).rejects.toThrow();
      await query(
        "UPDATE trading.trades SET status='OPEN',external_order_id=$2,fill_price=$3 WHERE id=$1",
        [f.trade, result.externalOrderId, result.filledPrice],
      );
      expect(await runtime.settleAfterBooking(account, f.order)).toBe(true);
      const close = randomUUID();
      await query(
        "INSERT INTO trading.orders (id,user_id,broker_connection_id,trade_id,direction,status,requested_quantity,client_order_id,idempotency_key,instrument,order_kind,time_in_force) VALUES($1,$2,$3,$4,'SELL','SUBMITTED',0.05,$1::uuid::text,$1::uuid::text,'EURUSD','MARKET','GTC')",
        [close, fixtureUser, account, f.trade],
      );
      loseAck = true;
      const closeIdentity = {
        ...identity,
        positionId: result.externalOrderId!,
        instrument: 'EURUSD',
        direction: 'BUY' as const,
        lotSize: '0.05',
      };
      await expect(
        runtime.withOrderOperation(
          { connectionId: account, orderId: close, action: 'CLOSE' },
          async () => {
            try {
              return await adapter.closeOrder(result.externalOrderId!, '0.05', closeIdentity);
            } catch (err) {
              await query("UPDATE trading.orders SET status='RECONCILIATION_PENDING' WHERE id=$1", [
                close,
              ]);
              throw err;
            }
          },
        ),
      ).rejects.toMatchObject({
        dispatchCertainty: 'MAY_HAVE_REACHED_PROVIDER',
        isRetryable: false,
      });
      const outcome = await query(
        'SELECT position_id,price::text,realised_pnl::text FROM trading.account_runtime_paper_outcomes WHERE operation_id=$1',
        [close],
      );
      expect(outcome).toHaveLength(1);
      expect(outcome[0].position_id).toBe(result.externalOrderId);
      expect(
        (
          await query(
            "SELECT jsonb_array_length(state->'positions') AS positions,jsonb_array_length(state->'closedTrades') AS closes FROM broker.paper_broker_states WHERE connection_id=$1",
            [account],
          )
        )[0],
      ).toEqual({ positions: 0, closes: 1 });
      await expect(
        runtime.guard.withPermit(permit(close), () =>
          adapter.closeOrder(result.externalOrderId!, '0.05', closeIdentity),
        ),
      ).rejects.toThrow();
      expect(adapter.isConnected()).toBe(false);
      await query(
        "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=$2,provider_order_id=$3,finalized_at=now() WHERE id=$1",
        [close, outcome[0].price, result.externalOrderId],
      );
      await query(
        "UPDATE trading.trades SET status='CLOSED',exit_price=$2,realised_pnl=$3,commission=0,swap=0 WHERE id=$1",
        [f.trade, outcome[0].price, outcome[0].realised_pnl],
      );
      await query(
        "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,$3,$4,NULL,NULL,'PROVIDER_RESPONSE')",
        [close, account, outcome[0].price, result.externalOrderId],
      );
      expect(await runtime.settleAfterBooking(account, close)).toBe(true);
      registry.releaseAdapterForConnection(account);
      const recovered = registry.getAdapterForConnection(account, 'paper-broker');
      await recovered.connect({ accountId: 'paper-account-001' });
      expect(await recovered.getOpenPositions()).toEqual([]);
    });
  });
  it('settles a managed PAPER unclaimed terminal rejection only after booked rejection', async () => {
    const f = await orderFixture();
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    await query(
      "UPDATE trading.account_runtime_ownership SET provider_kind='PAPER' WHERE broker_connection_id=$1",
      [account],
    );
    const runtime = new OrderRuntimeOperationService(owner, { query });
    await runtime.withAccountWork(account, async () => {
      await runtime.withOrderOperation(
        { connectionId: account, orderId: f.order, action: 'ENTRY' },
        async () => {
          await query(
            "UPDATE trading.orders SET status='REJECTED',finalized_at=now() WHERE id=$1",
            [f.order],
          );
        },
      );
      expect(await runtime.settleAfterBooking(account, f.order)).toBe(false);
      await query("UPDATE trading.trades SET status='REJECTED' WHERE id=$1", [f.trade]);
      expect(await runtime.settleAfterBooking(account, f.order)).toBe(true);
    });
  });
  const nativeRepairObservation = (changes: Record<string, unknown> = {}) => ({
    connectionId: account,
    providerAccountId: 'native-account',
    accountMode: 'LIVE',
    positionId: 'native-position',
    nativeSymbolId: '101',
    nativeVolume: '500000',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '0.05',
    openPrice: '1.1',
    stopLoss: '0',
    takeProfit: '1.12',
    trailingStop: false,
    guaranteedStop: false,
    observedAt: new Date().toISOString(),
    ...changes,
  });
  const repairObservations = new Map<string, ReturnType<typeof nativeRepairObservation>>();
  const reserveRepair = async (
    trade: string,
    op: string,
    observation = nativeRepairObservation(),
    desiredStop = '1.09',
    desiredTarget = '1.12',
  ) => {
    const result = await fn(a, 'reserve_protection_runtime_repair', [
      account,
      owner,
      1,
      op,
      trade,
      desiredStop,
      desiredTarget,
      JSON.stringify(observation),
    ]);
    repairObservations.set(op, observation);
    return result;
  };
  const claimRepair = (
    op: string,
    position = 'native-position',
    stop = '1.09',
    target = '1.12',
    observation = repairObservations.get(op),
  ) =>
    fn(a, 'claim_protection_runtime_repair', [
      account,
      owner,
      1,
      op,
      position,
      stop,
      target,
      JSON.stringify(observation),
    ]);
  const finishRepair = (op: string, observation = nativeRepairObservation({ stopLoss: '1.09' })) =>
    fn(a, 'settle_protection_runtime_repair', [account, owner, 1, op, JSON.stringify(observation)]);
  const laterRepairObservation = async (changes: Record<string, unknown> = {}) => {
    await new Promise((r) => setTimeout(r, 10));
    return nativeRepairObservation({ stopLoss: '1.09', ...changes });
  };
  const positiveStopFixture = async () => {
    const f = await orderFixture('CLOSE'),
      ledger = randomUUID(),
      session = randomUUID(),
      intent = randomUUID();

    await query(
      "UPDATE broker.broker_connections SET account_type='DEMO',account_currency='USD',logical_account_key='fixture-identity' WHERE id=$1",
      [account],
    );
    await query("UPDATE trading.orders SET status='CANCELLED' WHERE id=$1", [f.order]);
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,status text)',
    );
    await query(
      'CREATE TABLE trading.trade_intents(id uuid PRIMARY KEY,user_id uuid,metadata jsonb)',
    );
    await query("INSERT INTO trading.trading_sessions VALUES($1,$2,$3,'ACTIVE')", [
      session,
      fixtureUser,
      account,
    ]);
    await query('INSERT INTO trading.trade_intents VALUES($1,$2,$3::jsonb)', [
      intent,
      fixtureUser,
      JSON.stringify({ multimodel_plan_b_route: 'EARLY_TRANSITION' }),
    ]);
    await query(
      "UPDATE trading.trades SET trading_session_id=$2,trade_intent_id=$3,account_currency='USD',logical_account_key='fixture-identity' WHERE id=$1",
      [f.trade, session, intent],
    );
    await new CreateDemoProfitStopAmendmentIntents1795082400000().up({
      query,
    } as unknown as QueryRunner);
    await query(
      `INSERT INTO trading.demo_profit_stop_amendment_intents(id,user_id,trade_id,broker_connection_id,strategy_route,broker_position_id,client_request_id,instrument,direction,trade_lots,entry_price,original_stop,original_take_profit,proposed_positive_stop,broker_quote_bid,broker_quote_ask,broker_quote_at,estimated_exit_cost_reserve,estimated_net_floor_after_reserve,state,expires_at)
      VALUES($1,$2,$3,$4,'EARLY_TRANSITION','native-position','fixture-stop','EURUSD','BUY',0.05,1.1,1.09,1.12,1.105,1.11,1.1101,clock_timestamp(),1,2,'DISPATCHING',clock_timestamp()+interval '30 seconds')`,
      [ledger, fixtureUser, f.trade, account],
    );
    return { f, ledger };
  };
  it('binds positive DEMO stop dispatch to exact existing ledger and settles only after authoritative stop commit', async () => {
    const { f, ledger } = await positiveStopFixture();
    const work = randomUUID();
    const obs = nativeRepairObservation({ accountMode: 'DEMO', stopLoss: '1.09' });
    const reserveStop = (observation = obs, cred = 0) =>
      fn(a, 'reserve_demo_positive_stop_runtime', [
        account,
        owner,
        1,
        work,
        ledger,
        cred,
        JSON.stringify(observation),
      ]);
    const claimStop = (stop = '1.105', observation = obs) =>
      fn(a, 'claim_demo_positive_stop_runtime', [
        account,
        owner,
        1,
        ledger,
        'native-position',
        stop,
        '1.12',
        JSON.stringify(observation),
      ]);
    await expect(reserveStop()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await expect(reserveStop({ ...obs, accountMode: 'LIVE' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(reserveStop({ ...obs, stopLoss: '1.106' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(reserveStop(obs, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.orders SET status='SUBMITTED' WHERE id=$1", [f.order]);
    await expect(reserveStop()).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.orders SET status='CANCELLED' WHERE id=$1", [f.order]);
    await query("UPDATE trading.trades SET logical_account_key='foreign' WHERE id=$1", [f.trade]);
    await expect(reserveStop()).rejects.toMatchObject({ code: 'PHO01' });
    // Historical DEMO rows keep native POSITION ID in external_order_id.
    // Strict coalesce may only use it if explicit external_position_id is absent.
    await query(
      "UPDATE trading.trades SET logical_account_key='fixture-identity', external_position_id=NULL, external_order_id='native-position' WHERE id=$1",
      [f.trade],
    );
    await reserveStop();
    await expect(
      claimRepair(ledger, 'native-position', '1.105', '1.12', obs),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claimStop('1.106')).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.broker_connections SET credential_generation=1 WHERE id=$1', [
      account,
    ]);
    await expect(claimStop()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE broker.broker_connections SET credential_generation=0 WHERE id=$1', [
      account,
    ]);
    await claimStop();
    expect(
      await query(
        'SELECT last_error_code FROM trading.demo_profit_stop_amendment_intents WHERE id=$1',
        [ledger],
      ),
    ).toEqual([{ last_error_code: 'STOP_AMEND_IO_COMMITTED' }]);
    await expect(claimStop()).rejects.toMatchObject({ code: 'PHO01' });
    const after = () => laterRepairObservation({ accountMode: 'DEMO', stopLoss: '1.105' });
    await expect(finishRepair(ledger, await after())).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'defer_protection_runtime_repair', [account, owner, 1, ledger]);
    expect(
      await query('SELECT state FROM trading.demo_profit_stop_amendment_intents WHERE id=$1', [
        ledger,
      ]),
    ).toEqual([{ state: 'NEEDS_MANUAL_RECONCILIATION' }]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    // Stand in for the existing independently verified authority-sync transaction.
    await query(
      "UPDATE trading.demo_profit_stop_amendment_intents SET state='AUTHORITY_COMMITTED',broker_ack_at=clock_timestamp(),broker_verified_at=clock_timestamp(),broker_readback_stop=proposed_positive_stop,authority_committed_at=clock_timestamp() WHERE id=$1",
      [ledger],
    );
    await expect(finishRepair(ledger, await after())).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE trading.trades SET stop_loss=1.105 WHERE id=$1', [f.trade]);
    await finishRepair(ledger, await after());
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [ledger],
      ),
    ).toEqual([{ status: 'SETTLED' }]);
  });

  it('runs the actual managed positive-stop adapter guard, pins the intent and requires both native and internal settlement', async () => {
    const { f, ledger } = await positiveStopFixture();
    const service = new OrderRuntimeOperationService(owner, { query });
    const identity = {
      connectionId: account,
      providerAccountId: 'native-account',
      accountMode: 'DEMO' as const,
    };
    let observedStop = '1.09',
      sendCount = 0;
    const createAdapter = () =>
      ({
        brokerId: 'fixture',
        brokerName: 'Synthetic',
        supportsDemo: true,
        readNativeProtectionPosition: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return {
            ...nativeRepairObservation({ accountMode: 'DEMO', stopLoss: observedStop }),
            observedAt: new Date(),
          };
        },
        modifyOrder: async (_id: string, changes: { newStopLoss: string }) => {
          sendCount++;
          observedStop = changes.newStopLoss;
          return { success: true, status: 'FILLED', externalOrderId: 'native-position' };
        },
      }) as unknown as IBrokerAdapter;
    const registry = new BrokerAdapterRegistry(service.guard);
    registry.register(createAdapter(), createAdapter);
    const adapter = registry.getAdapterForConnection(account, 'fixture');
    const request = {
      identity,
      ledgerId: ledger,
      credentialGeneration: 0,
      positionId: 'native-position',
      desiredStop: '1.105',
      desiredTarget: '1.12',
    };
    await expect(
      service.withDemoPositiveStopOperation(request, adapter, async (send) => send()),
    ).rejects.toThrow();
    await service.withAccountWork(account, async () => {
      await service.withDemoPositiveStopOperation(request, adapter, async (send) => {
        const ack = await send();
        expect(ack.success).toBe(true);
        expect(
          await query(
            'SELECT last_error_code FROM trading.demo_profit_stop_amendment_intents WHERE id=$1',
            [ledger],
          ),
        ).toEqual([{ last_error_code: 'STOP_AMEND_IO_COMMITTED' }]);
        await query(
          "UPDATE trading.demo_profit_stop_amendment_intents SET state='ACKNOWLEDGED',broker_ack_at=clock_timestamp(),broker_verified_at=clock_timestamp(),broker_readback_stop=proposed_positive_stop,last_error_code=NULL WHERE id=$1",
          [ledger],
        );
        return ack;
      });
      expect(sendCount).toBe(1);
      expect(
        await query(
          'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
          [ledger],
        ),
      ).toEqual([{ status: 'UNRESOLVED' }]);
      expect(
        await service.settleDemoPositiveStop(identity, ledger, 'native-position', adapter),
      ).toBe(false);
      await query(
        "UPDATE trading.demo_profit_stop_amendment_intents SET state='AUTHORITY_COMMITTED',authority_committed_at=clock_timestamp() WHERE id=$1",
        [ledger],
      );
      await query('UPDATE trading.trades SET stop_loss=1.105 WHERE id=$1', [f.trade]);
      expect(
        await service.settleDemoPositiveStop(identity, ledger, 'native-position', adapter),
      ).toBe(true);
      await expect(
        service.withDemoPositiveStopOperation(request, adapter, async (send) => send()),
      ).rejects.toThrow();
      expect(sendCount).toBe(1);
    });
  });
  it('only settles a never-dispatched positive-stop receipt as no-send and leaves the original stop unchanged', async () => {
    const { f, ledger } = await positiveStopFixture();
    const service = new OrderRuntimeOperationService(owner, { query });
    const identity = {
      connectionId: account,
      providerAccountId: 'native-account',
      accountMode: 'DEMO' as const,
    };
    const adapter = {
      readNativeProtectionPosition: async () => ({
        ...nativeRepairObservation({ accountMode: 'DEMO', stopLoss: '1.09' }),
        observedAt: new Date(),
      }),
      modifyOrder: jest.fn(),
    } as unknown as IBrokerAdapter;
    await service.withAccountWork(account, async () => {
      await expect(
        service.withDemoPositiveStopOperation(
          {
            identity,
            ledgerId: ledger,
            credentialGeneration: 0,
            positionId: 'native-position',
            desiredStop: '1.105',
            desiredTarget: '1.12',
          },
          adapter,
          async () => {
            throw Error('fixture predispatch refusal');
          },
        ),
      ).rejects.toThrow('fixture predispatch refusal');
    });
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
    expect(
      await query(
        'SELECT status,dispatch_claimed_at FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [ledger],
      ),
    ).toEqual([{ status: 'SETTLED', dispatch_claimed_at: null }]);
    expect(
      await query(
        'SELECT state,last_error_code FROM trading.demo_profit_stop_amendment_intents WHERE id=$1',
        [ledger],
      ),
    ).toEqual([{ state: 'FAILED', last_error_code: 'MANAGED_STOP_NOT_DISPATCHED' }]);
    expect(await query('SELECT stop_loss FROM trading.trades WHERE id=$1', [f.trade])).toEqual([
      { stop_loss: '1.09' },
    ]);
  });

  it('blocks handover for a legacy stop intent without a runtime receipt and expires only provably unclaimed work', async () => {
    const { ledger } = await positiveStopFixture();
    const state = await dedicatedStore().withExclusiveHandover(account, (store) =>
      store.read(account),
    );
    expect(state?.operationInFlight).toBe(true);
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    const work = randomUUID();
    const reconcile = () =>
      fn(a, 'reconcile_runtime_demo_stop_obligation', [
        account,
        owner,
        oldSha,
        1,
        work,
        ledger,
        null,
        null,
      ]);
    await expect(reconcile()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await expect(reconcile()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.demo_profit_stop_amendment_intents SET broker_quote_at=clock_timestamp()-interval '60 seconds',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [ledger],
    );
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    const runtime = new OrderRuntimeOperationService(owner, { query });
    expect(await runtime.settleDemoStopObligationsForAccount(account)).toBe(0);
    expect(
      await runtime.withAccountWork(account, () =>
        runtime.settleDemoStopObligationsForAccount(account),
      ),
    ).toBe(1);
    expect(
      await query('SELECT state FROM trading.demo_profit_stop_amendment_intents WHERE id=$1', [
        ledger,
      ]),
    ).toEqual([{ state: 'EXPIRED' }]);
    expect(
      await query(
        'SELECT resolution_kind FROM trading.account_runtime_demo_stop_resolutions WHERE ledger_id=$1',
        [ledger],
      ),
    ).toEqual([{ resolution_kind: 'EXPIRED_NO_DISPATCH' }]);
    expect(
      (await dedicatedStore().withExclusiveHandover(account, (store) => store.read(account)))
        ?.operationInFlight,
    ).toBe(false);
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
  });
  it('resolves an uncertain positive-stop receipt only on exact independently booked provider-deal full close, retaining uncertain stop history', async () => {
    const { f, ledger } = await positiveStopFixture();
    const obs = nativeRepairObservation({ accountMode: 'DEMO', stopLoss: '1.09' }),
      work = randomUUID();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await fn(a, 'reserve_demo_positive_stop_runtime', [
      account,
      owner,
      1,
      work,
      ledger,
      0,
      JSON.stringify(obs),
    ]);
    await fn(a, 'claim_demo_positive_stop_runtime', [
      account,
      owner,
      1,
      ledger,
      'native-position',
      '1.105',
      '1.12',
      JSON.stringify(obs),
    ]);
    await fn(a, 'defer_protection_runtime_repair', [account, owner, 1, ledger]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    const resolveWork = randomUUID();
    const reconcile = () =>
      fn(a, 'reconcile_runtime_demo_stop_obligation', [
        account,
        owner,
        oldSha,
        1,
        resolveWork,
        ledger,
        null,
        null,
      ]);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, resolveWork]);
    await query(
      "UPDATE trading.trades SET status='CLOSED',closed_at=clock_timestamp(),exit_price=1.106 WHERE id=$1",
      [f.trade],
    );
    await expect(reconcile()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.106,provider_position_id='native-position',provider_order_id='close-order',provider_deal_id='close-deal',finalized_at=clock_timestamp() WHERE id=$1",
      [f.order],
    );
    await query(
      "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,1.106,'close-order','native-position','close-deal','PROVIDER_RESPONSE')",
      [f.order, account],
    );
    await expect(reconcile()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.order_fill_evidence SET evidence_class='PROVIDER_DEAL',provider_position_id='wrong' WHERE order_id=$1",
      [f.order],
    );
    await expect(reconcile()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.order_fill_evidence SET provider_position_id='native-position' WHERE order_id=$1",
      [f.order],
    );
    await reconcile();
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, resolveWork]);
    expect(
      await query('SELECT state FROM trading.demo_profit_stop_amendment_intents WHERE id=$1', [
        ledger,
      ]),
    ).toEqual([{ state: 'NEEDS_MANUAL_RECONCILIATION' }]);
    expect(
      await query(
        'SELECT resolution_kind,close_order_id FROM trading.account_runtime_demo_stop_resolutions WHERE ledger_id=$1',
        [ledger],
      ),
    ).toEqual([{ resolution_kind: 'CLOSED_PROVIDER_DEAL', close_order_id: f.order }]);
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [ledger],
      ),
    ).toEqual([{ status: 'SETTLED' }]);
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
  });
  it('initial protected bootstrap refuses a legacy uncertain stop even on flat native exposure, then resolves only exact terminal provider deals', async () => {
    const { f, ledger } = await positiveStopFixture();
    await query('DELETE FROM trading.account_runtime_ownership WHERE broker_connection_id=$1', [
      account,
    ]);
    await query("UPDATE broker.broker_connections SET account_id='123456' WHERE id=$1", [account]);
    await query(
      "UPDATE trading.demo_profit_stop_amendment_intents SET state='NEEDS_MANUAL_RECONCILIATION',last_error_code='PROVIDER_STOP_AMEND_UNCERTAIN' WHERE id=$1",
      [ledger],
    );
    await query(
      "UPDATE trading.trades SET status='CLOSED',closed_at=clock_timestamp(),exit_price=1.106 WHERE id=$1",
      [f.trade],
    );
    const directory = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: owner, sourceSha: oldSha },
    );
    const identity = {
      connectionId: account,
      providerAccountId: '123456',
      accountMode: 'DEMO' as const,
    };
    const read = async () => {
      const observedAt = new Date();
      return {
        ...createNativeExposureProof(
          identity,
          { ...identity, observedAt, complete: true, positions: [], orders: [] },
          observedAt,
        ),
        credentialGeneration: 0,
      };
    };
    const bootstrap = () =>
      directory.bootstrapFlatAccount(account, { revision: 2, token: bootstrapToken }, read);
    await expect(bootstrap()).rejects.toThrow();
    expect(
      await query('SELECT count(*)::int AS n FROM trading.account_runtime_demo_stop_resolutions'),
    ).toEqual([{ n: 0 }]);
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.106,provider_position_id='native-position',provider_order_id='close-order',provider_deal_id='close-deal',finalized_at=clock_timestamp() WHERE id=$1",
      [f.order],
    );
    await query(
      "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,1.106,'close-order','native-position','close-deal','PROVIDER_DEAL')",
      [f.order, account],
    );
    await bootstrap();
    expect(
      await query(
        'SELECT resolution_kind,owner_generation,maintenance_revision FROM trading.account_runtime_demo_stop_resolutions WHERE ledger_id=$1',
        [ledger],
      ),
    ).toEqual([
      {
        resolution_kind: 'CLOSED_PROVIDER_DEAL',
        owner_generation: null,
        maintenance_revision: '2',
      },
    ]);
    await expect(
      query(
        "UPDATE trading.account_runtime_demo_stop_resolutions SET original_state='FAILED' WHERE ledger_id=$1",
        [ledger],
      ),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT owner_instance FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ owner_instance: owner }]);
  });
  it('binds a protection repair to fresh native account/position and authoritative trade terms without loosening a stronger stop', async () => {
    const f = await orderFixture('CLOSE');
    const op = randomUUID();
    for (const mismatch of [
      { connectionId: otherAccount },
      { providerAccountId: 'foreign' },
      { accountMode: 'DEMO' },
      { positionId: 'wrong' },
      { instrument: 'USDJPY' },
      { direction: 'SELL' },
      { lotSize: '0.1' },
      { openPrice: '1.2' },
      { stopLoss: '1.095' },
      { trailingStop: true },
      { guaranteedStop: true },
      { observedAt: new Date(Date.now() - 60_000).toISOString() },
    ])
      await expect(
        reserveRepair(f.trade, op, nativeRepairObservation(mismatch)),
      ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      reserveRepair(f.trade, op, nativeRepairObservation(), '1.08'),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await reserveRepair(f.trade, op);
    await expect(claimRepair(op, 'wrong')).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claimRepair(op, 'native-position', '1.08')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      fn(a, 'claim_account_runtime_operation_dispatch', [account, owner, 1, op]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claimOrder(op)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      claimRepair(op, 'native-position', '1.09', '1.12', {
        ...repairObservations.get(op)!,
        stopLoss: '1.08',
      }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await claimRepair(op);
    await expect(claimRepair(op)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(settle(a, owner, 1, op, true)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(finishRepair(op, nativeRepairObservation())).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      finishRepair(op, await laterRepairObservation({ takeProfit: '1.13' })),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      finishRepair(op, await laterRepairObservation({ providerAccountId: 'foreign' })),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await finishRepair(op, await laterRepairObservation());
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [op],
      ),
    ).toEqual([{ status: 'SETTLED' }]);
  });
  it('holds handover on an ambiguous repair, permits unrelated protection, and never retries the same position without proof', async () => {
    const f = await orderFixture('CLOSE');
    const op = randomUUID();
    await reserveRepair(f.trade, op);
    await claimRepair(op);
    await fn(a, 'defer_protection_runtime_repair', [account, owner, 1, op]);
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [op],
      ),
    ).toEqual([{ status: 'UNRESOLVED' }]);
    await expect(reserveRepair(f.trade, randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    const second = await orderFixture('CLOSE');
    await query("UPDATE trading.trades SET external_position_id='native-other' WHERE id=$1", [
      second.trade,
    ]);
    const op2 = randomUUID();
    await reserveRepair(second.trade, op2, nativeRepairObservation({ positionId: 'native-other' }));
    // A never-claimed scope is provably no-send, so it may be released.
    await fn(a, 'defer_protection_runtime_repair', [account, owner, 1, op2]);
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await finishRepair(op, await laterRepairObservation());
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
  });
  it('scopes protection restoration through the actual adapter guard and independent readback, including an ambiguous result', async () => {
    const f = await orderFixture('CLOSE');
    const service = new OrderRuntimeOperationService(owner, { query });
    const identity = {
      connectionId: account,
      providerAccountId: 'native-account',
      accountMode: 'LIVE' as const,
    };
    let observedStop = '0';
    let sendCount = 0;
    let applyRepair = true;
    const createAdapter = () =>
      ({
        brokerId: 'fixture',
        brokerName: 'Synthetic',
        supportsDemo: true,
        readNativeProtectionPosition: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return {
            ...nativeRepairObservation({ stopLoss: observedStop }),
            observedAt: new Date(),
          } as never;
        },
        modifyOrder: async (_id: string, changes: { newStopLoss: string }) => {
          sendCount++;
          if (applyRepair) observedStop = changes.newStopLoss;
          return { success: true, status: 'FILLED', externalOrderId: 'native-position' };
        },
      }) as unknown as IBrokerAdapter;
    const registry = new BrokerAdapterRegistry(service.guard);
    registry.register(createAdapter(), createAdapter);
    const adapter = registry.getAdapterForConnection(account, 'fixture');
    const request = {
      identity,
      tradeId: f.trade,
      positionId: 'native-position',
      desiredStop: '1.09',
      desiredTarget: '1.12',
    };
    await service.restoreProtection(request, adapter);
    expect(sendCount).toBe(1);
    expect(
      await query(
        "SELECT status FROM trading.account_runtime_operation_receipts WHERE resource_kind='PROTECTION_REPAIR'",
      ),
    ).toEqual([{ status: 'SETTLED' }]);
    // State-sweep authority is narrower than full protective repair:
    // it may not alter a currently present, differing native leg.
    observedStop = '1.08';
    await expect(
      service.restoreProtection({ ...request, onlyMissing: true }, adapter),
    ).rejects.toThrow();
    expect(sendCount).toBe(1);
    observedStop = '1.09';
    await service.restoreProtection({ ...request, onlyMissing: true }, adapter);
    expect(sendCount).toBe(1);
    observedStop = '0';
    applyRepair = false;
    await expect(service.restoreProtection(request, adapter)).rejects.toThrow();
    expect(sendCount).toBe(2);
    await expect(service.restoreProtection(request, adapter)).rejects.toThrow();
    expect(sendCount).toBe(2);
    observedStop = '1.09';
    expect(await service.settleDeferredProtectionForAccount(identity, adapter)).toBe(1);
    expect(
      await query(
        "SELECT count(*)::int AS count FROM trading.account_runtime_operation_receipts WHERE status='UNRESOLVED'",
      ),
    ).toEqual([{ count: 0 }]);
  });
  it('binds every provider entry and full-close dispatch to exact persisted action and request', async () => {
    const entry = await orderFixture();
    await orderReserve(entry.order);
    await expect(
      fn(a, 'claim_account_runtime_operation_dispatch', [account, owner, 1, entry.order]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claimOrder(entry.order, 'CLOSE')).rejects.toMatchObject({ code: 'PHO01' });
    for (const mismatch of [
      { providerAccountId: 'foreign' },
      { accountMode: 'DEMO' },
      { connectionId: otherAccount },
      { lotSize: '0.06' },
      { direction: 'SELL' },
      { instrument: 'USDJPY' },
      { clientOrderId: 'different' },
      { idempotencyKey: 'different' },
      { stopLoss: '1.08' },
      { takeProfit: '1.13' },
      { orderKind: 'LIMIT' },
      { limitPrice: '1.1' },
      { timeInForce: 'IOC' },
    ])
      await expect(
        claimOrder(entry.order, 'ENTRY', { ...entryRequest(entry.order), ...mismatch }),
      ).rejects.toMatchObject({ code: 'PHO01' });
    await claimOrder(entry.order);
    await expect(claimOrder(entry.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.orders SET status='RECONCILIATION_PENDING' WHERE id=$1", [
      entry.order,
    ]);
    await fn(a, 'defer_order_runtime_settlement', [account, owner, 1, entry.order]);
    const close = await orderFixture('CLOSE');
    await orderReserve(close.order, 'CLOSE');
    await expect(claimOrder(close.order, 'ENTRY')).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      claimOrder(close.order, 'CLOSE', { positionId: 'another', lotSize: '0.05' }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      claimOrder(close.order, 'CLOSE', { positionId: 'native-position', lotSize: '0.01' }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await claimOrder(close.order, 'CLOSE');
  });
  const orderReserve = (order: string, kind: 'ENTRY' | 'CLOSE' = 'ENTRY', id = account) =>
    fn(a, 'reserve_order_runtime_operation', [id, owner, 1, order, kind]);
  const orderSettle = (order: string) =>
    fn(a, 'settle_order_runtime_operation', [account, owner, 1, order]);
  const proveFill = async (order: string, position = 'native-position') => {
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.11,provider_order_id=$3,provider_position_id=$2,provider_deal_id=$4,finalized_at=clock_timestamp() WHERE id=$1",
      [order, position, `native-order-${order}`, `native-deal-${order}`],
    );
    await query(
      "INSERT INTO trading.order_fill_evidence VALUES($1,$2,0.05,1.11,$4,$3,$5,'PROVIDER_DEAL')",
      [order, account, position, `native-order-${order}`, `native-deal-${order}`],
    );
  };
  it('binds an order reservation to its actual account, direction, and trade', async () => {
    const f = await orderFixture();
    await expect(orderReserve(f.order, 'ENTRY', otherAccount)).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(orderReserve(f.order, 'CLOSE')).rejects.toMatchObject({ code: 'PHO01' });
    await expect(orderReserve(randomUUID())).rejects.toMatchObject({ code: 'PHO01' });
    await orderReserve(f.order);
    expect(
      await query(
        'SELECT resource_kind,bound_order_id FROM trading.account_runtime_operation_receipts WHERE broker_connection_id=$1 AND operation_id=$2',
        [account, f.order],
      ),
    ).toEqual([{ resource_kind: 'ORDER_ENTRY', bound_order_id: f.order }]);
  });
  it('never releases an order-bound permit from a boolean or a provider ACK alone', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await claimOrder(f.order);
    await query("UPDATE trading.orders SET status='ACKNOWLEDGED' WHERE id=$1", [f.order]);
    await expect(settle(a, owner, 1, f.order, true)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.orders SET status='FILLED',filled_quantity=0.05,avg_fill_price=1.11,finalized_at=clock_timestamp() WHERE id=$1",
      [f.order],
    );
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('requires native fill ledger and actual booked entry position before settlement', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await claimOrder(f.order);
    await proveFill(f.order);
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      "UPDATE trading.trades SET status='OPEN',external_position_id='wrong-position',fill_price=1.11 WHERE id=$1",
      [f.trade],
    );
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trades SET external_position_id='native-position' WHERE id=$1", [
      f.trade,
    ]);
    await orderSettle(f.order);
    expect(
      await query(
        'SELECT operation_id FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ operation_id: null }]);
  });
  it('requires matching closed-position bookkeeping, not an order fill alone, for a full close', async () => {
    const f = await orderFixture('CLOSE');
    await orderReserve(f.order, 'CLOSE');
    await claimOrder(f.order, 'CLOSE');
    await proveFill(f.order);
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trades SET status='CLOSED',exit_price=1.11 WHERE id=$1", [f.trade]);
    await orderSettle(f.order);
  });
  it('allows a terminal no-send rejection before any claim but refuses a claimed ambiguous rejection', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await query(
      "UPDATE trading.orders SET status='REJECTED',finalized_at=clock_timestamp() WHERE id=$1",
      [f.order],
    );
    await query("UPDATE trading.trades SET status='REJECTED' WHERE id=$1", [f.trade]);
    await orderSettle(f.order);
    const g = await orderFixture();
    await orderReserve(g.order);
    await claimOrder(g.order);
    await query(
      "UPDATE trading.orders SET status='REJECTED',finalized_at=clock_timestamp() WHERE id=$1",
      [g.order],
    );
    await query("UPDATE trading.trades SET status='REJECTED' WHERE id=$1", [g.trade]);
    await expect(orderSettle(g.order)).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('retains uncertain receipt as a handover blocker without starving another existing protection operation', async () => {
    const entry = await orderFixture();
    await orderReserve(entry.order);
    await claimOrder(entry.order);
    await query("UPDATE trading.orders SET status='RECONCILIATION_PENDING' WHERE id=$1", [
      entry.order,
    ]);
    await fn(a, 'defer_order_runtime_settlement', [account, owner, 1, entry.order]);
    expect(
      await query(
        'SELECT operation_id FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ operation_id: null }]);
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_operation_receipts WHERE operation_id=$1',
        [entry.order],
      ),
    ).toEqual([{ status: 'UNRESOLVED' }]);
    const closing = await orderFixture('CLOSE');
    await orderReserve(closing.order, 'CLOSE');
    // Existing application risk and provider authorization are still enforced
    // higher up; the handover layer itself must not starve this protection.
    await proveFill(entry.order);
    await query(
      "UPDATE trading.trades SET status='OPEN',external_position_id='native-position',fill_price=1.11 WHERE id=$1",
      [entry.trade],
    );
    await orderSettle(entry.order);
    expect(
      await query(
        'SELECT operation_id FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ operation_id: closing.order }]);
  });
  it('refuses transfer while a detached operation is unreconciled, even with a matching native position proof', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await claimOrder(f.order);
    await query("UPDATE trading.orders SET status='ACKNOWLEDGED' WHERE id=$1", [f.order]);
    await fn(a, 'defer_order_runtime_settlement', [account, owner, 1, f.order]);
    await expect(orderReserve(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await prepare();
    await drain();
    await freshCandidateProof();
    await expect(transfer()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    const r = await dedicatedStore().withExclusiveHandover(account, (store) => store.read(account));
    expect(r?.operationInFlight).toBe(true);
  });
  it('refuses detaching a still-submitted or unclaimed order without a durable outcome', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await expect(
      fn(a, 'defer_order_runtime_settlement', [account, owner, 1, f.order]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await claimOrder(f.order);
    await expect(
      fn(a, 'defer_order_runtime_settlement', [account, owner, 1, f.order]),
    ).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('rejects an impossible bound receipt without an order reference', async () => {
    await expect(
      query(
        "INSERT INTO trading.account_runtime_operation_receipts (broker_connection_id,operation_id,owner_instance,generation,resource_kind) VALUES($1,$2,$3,1,'ORDER_ENTRY')",
        [account, randomUUID(), owner],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('defers an unclaimed terminal refusal until the calling trade records its rejection', async () => {
    const f = await orderFixture();
    await orderReserve(f.order);
    await query(
      "UPDATE trading.orders SET status='REJECTED',finalized_at=clock_timestamp() WHERE id=$1",
      [f.order],
    );
    await fn(a, 'defer_order_runtime_settlement', [account, owner, 1, f.order]);
    expect(
      await query(
        'SELECT operation_id FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ operation_id: null }]);
    await expect(orderSettle(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.trades SET status='REJECTED' WHERE id=$1", [f.trade]);
    await orderSettle(f.order);
  });
  it('scopes the real order callback and defers ACK without blocking subsequent protection; only later ledger settles', async () => {
    const service = new OrderRuntimeOperationService(owner, { query });
    const f = await orderFixture();
    let called = 0;
    const value = await service.withOrderOperation(
      { connectionId: account, orderId: f.order, action: 'ENTRY' },
      async () => {
        await service.guard.authorize(account, 'placeOrder', [
          entryRequest(f.order),
          { connectionId: account, providerAccountId: 'native-account', accountMode: 'LIVE' },
        ]);
        called++;
        await query("UPDATE trading.orders SET status='ACKNOWLEDGED' WHERE id=$1", [f.order]);
        return 'provider-ack';
      },
    );
    expect(value).toBe('provider-ack');
    expect(called).toBe(1);
    expect(await service.settleAfterBooking(account, f.order)).toBe(false);
    expect(
      await query(
        'SELECT operation_id FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ operation_id: null }]);
    const c = await orderFixture('CLOSE');
    await query("UPDATE trading.trades SET external_position_id='native-position-2' WHERE id=$1", [
      c.trade,
    ]);
    await service.withOrderOperation(
      { connectionId: account, orderId: c.order, action: 'CLOSE' },
      async () => {
        await service.guard.authorize(account, 'closeOrder', [
          'native-position-2',
          '0.05',
          {
            connectionId: account,
            providerAccountId: 'native-account',
            accountMode: 'LIVE',
            positionId: 'native-position-2',
            instrument: 'EURUSD',
            direction: 'BUY',
            lotSize: '0.05',
          },
        ]);
        await proveFill(c.order, 'native-position-2');
        await query("UPDATE trading.trades SET status='CLOSED',exit_price=1.11 WHERE id=$1", [
          c.trade,
        ]);
      },
    );
    await proveFill(f.order);
    await query(
      "UPDATE trading.trades SET status='OPEN',external_position_id='native-position',fill_price=1.11 WHERE id=$1",
      [f.trade],
    );
    expect(await service.settleAfterBooking(account, f.order)).toBe(true);
  });
  it('never runs an order callback for a stale worker, wrong account or duplicate receipt', async () => {
    const f = await orderFixture();
    const stale = new OrderRuntimeOperationService(candidate, { query });
    const own = new OrderRuntimeOperationService(owner, { query });
    const callback = jest.fn(async () => {});
    await expect(
      stale.withOrderOperation(
        { connectionId: account, orderId: f.order, action: 'ENTRY' },
        callback,
      ),
    ).rejects.toBeInstanceOf(RuntimeOrderAdmissionError);
    await expect(
      own.withOrderOperation(
        { connectionId: otherAccount, orderId: f.order, action: 'ENTRY' },
        callback,
      ),
    ).rejects.toBeInstanceOf(RuntimeOrderAdmissionError);
    await own.withOrderOperation(
      { connectionId: account, orderId: f.order, action: 'ENTRY' },
      async () => {
        await query(
          "UPDATE trading.orders SET status='REJECTED',finalized_at=clock_timestamp() WHERE id=$1",
          [f.order],
        );
      },
    );
    await expect(
      own.withOrderOperation(
        { connectionId: account, orderId: f.order, action: 'ENTRY' },
        callback,
      ),
    ).rejects.toBeInstanceOf(RuntimeOrderAdmissionError);
    expect(callback).not.toHaveBeenCalled();
  });
  it('rolls back the new order atomically if managed reservation is refused; duplicate never gets a new permit', async () => {
    const user = fixtureUser,
      trade = randomUUID();
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size) VALUES($1,$2,$3,'BUY','PENDING',0.05)",
      [trade, user, account],
    );
    const realTx = {
      transaction: async (
        cb: (m: {
          query: (sql: string, params?: unknown[]) => Promise<unknown>;
        }) => Promise<unknown>,
      ) => {
        const r = db.createQueryRunner();
        await r.connect();
        await r.startTransaction();
        try {
          const out = await cb({
            query: (sql, params) =>
              r.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
          });
          await r.commitTransaction();
          return out;
        } catch (e) {
          await r.rollbackTransaction();
          throw e;
        } finally {
          await r.release();
        }
      },
    } as unknown as DataSource;
    const orders = new OrderService({} as Repository<Order>, realTx);
    const stale = new OrderRuntimeOperationService(candidate, { query });
    const own = new OrderRuntimeOperationService(owner, { query });
    const input = {
      userId: user,
      brokerConnectionId: account,
      tradeId: trade,
      clientOrderId: 'managed-fixture',
      orderKind: OrderKind.MARKET,
      timeInForce: OrderTimeInForce.GTC,
      instrument: 'EURUSD',
      direction: 'BUY' as const,
      requestedQuantity: '0.05',
    };
    await expect(
      orders.submitOrder(input, async (manager, order) => {
        await stale.reserveWithinTransaction(manager, {
          connectionId: account,
          orderId: order.id,
          action: 'ENTRY',
        });
      }),
    ).rejects.toBeInstanceOf(RuntimeOrderAdmissionError);
    expect(
      await query('SELECT count(*)::int AS n FROM trading.orders WHERE trade_id=$1', [trade]),
    ).toEqual([{ n: 0 }]);
    let permit;
    const submitted = await orders.submitOrder(input, async (manager, order) => {
      permit = await own.reserveWithinTransaction(manager, {
        connectionId: account,
        orderId: order.id,
        action: 'ENTRY',
      });
    });
    expect(submitted.status).toBe('RESERVED_NEW');
    expect(permit).toMatchObject({
      connectionId: account,
      operationId: submitted.order.id,
      generation: 1,
    });
    const duplicateCallback = jest.fn(async () => {});
    expect((await orders.submitOrder(input, duplicateCallback)).status).toBe('DUPLICATE_EXISTING');
    expect(duplicateCallback).not.toHaveBeenCalled();
  });
  it('rejects matching order and trade rows under a foreign connection owner or deleted connection', async () => {
    const f = await orderFixture();
    await query('UPDATE trading.orders SET user_id=$2 WHERE id=$1', [f.order, otherUser]);
    await query('UPDATE trading.trades SET user_id=$2 WHERE id=$1', [f.trade, otherUser]);
    await expect(orderReserve(f.order)).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE trading.orders SET user_id=$2 WHERE id=$1', [f.order, fixtureUser]);
    await query('UPDATE trading.trades SET user_id=$2 WHERE id=$1', [f.trade, fixtureUser]);
    await query('UPDATE broker.broker_connections SET deleted_at=clock_timestamp() WHERE id=$1', [
      account,
    ]);
    await expect(orderReserve(f.order)).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('prevents handover drain during high-level work even before an order or provider claim exists', async () => {
    const work = randomUUID();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    const state = await dedicatedStore().withExclusiveHandover(account, (store) =>
      store.read(account),
    );
    expect(state?.operationInFlight).toBe(true);
    expect(state?.phase).toBe('PREPARED');
    await expect(
      fn(b, 'finish_account_runtime_work', [account, candidate, 1, work]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await drain();
    await freshCandidateProof();
    await transfer();
    await expect(
      fn(a, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]),
    ).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('does not acquire new high-level work after drain and keeps a crashed claim durable', async () => {
    const work = randomUUID();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await a.release();
    a = db.createQueryRunner();
    await a.connect();
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await drain();
    await expect(
      fn(a, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await expect(
      fn(a, 'begin_account_runtime_work', [account, owner, 1, work]),
    ).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('keeps independent accounts transferable while another account executes high-level work', async () => {
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, randomUUID()]);
    const read = async () => {
      await new Promise((r) => setTimeout(r, 8));
      return { digest: proof, positionCount: 1, observedAt: new Date(), credentialGeneration: 0 };
    };
    const result = await new AccountHandoverCoordinator(dedicatedStore()).handover({
      connectionId: otherAccount,
      predecessor: owner,
      generation: 1,
      candidate,
      candidateSourceSha: newSha,
      readPredecessor: read,
      readCandidate: read,
    });
    expect(result.status).toBe('OWNERSHIP_TRANSFERRED');
  });
  it('serializes a racing work admission and drain on the same ownership row', async () => {
    await prepare();
    const work = randomUUID();
    await a.startTransaction();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await b.startTransaction();
    await b.query("SET LOCAL lock_timeout='150ms'");
    await expect(
      fn(b, 'drain_account_runtime_handover', [account, owner, 1, candidate]),
    ).rejects.toMatchObject({ code: '55P03' });
    await b.rollbackTransaction();
    await a.commitTransaction();
    await expect(
      fn(b, 'drain_account_runtime_handover', [account, owner, 1, candidate]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await drain();
  });
  it('reads exact durable simulator state without invoking the mutable PAPER adapter', async () => {
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    const proof = new PaperDurableExposureProofService({ query });
    await expect(proof.read(account, fixtureUser)).rejects.toThrow();
    const state = {
      version: 1,
      orderCounter: 1,
      marketTickCounter: 1,
      balance: '10000.00',
      working: [],
      positions: [
        {
          positionId: 'paper-order-000001',
          instrument: 'EURUSD',
          direction: 'BUY',
          units: '1000',
          lotSize: '0.01',
          entryPrice: '1.1',
          stopLoss: '1.09',
          takeProfit: '1.2',
          openedAt: new Date(Date.now() - 1000).toISOString(),
        },
      ],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    };
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      account,
      JSON.stringify(state),
    ]);
    const first = await proof.read(account, fixtureUser);
    const second = await new PaperDurableExposureProofService({
      query: (sql, params) => a.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
    }).read(account, fixtureUser);
    expect(first.positionCount).toBe(1);
    expect(first.digest).toBe(second.digest);
    await expect(proof.read(account, otherUser)).rejects.toThrow();
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{marketTickCounter}','2') WHERE connection_id=$1",
      [account],
    );
    expect((await proof.read(account, fixtureUser)).digest).not.toBe(first.digest);
    await query(
      "UPDATE broker.paper_broker_states SET state=jsonb_set(state,'{positions,0,stopLoss}',to_jsonb('0'::text)) WHERE connection_id=$1",
      [account],
    );
    await expect(proof.read(account, fixtureUser)).rejects.toThrow();
  });

  it('fences durable PAPER saves to exact active claims, refuses stale/foreign/detached/unscoped work', async () => {
    await query(
      "UPDATE broker.broker_connections SET broker_id='paper-broker',account_type='DEMO',account_id='paper-account-001' WHERE id=$1",
      [account],
    );
    await query(
      'CREATE TABLE broker.paper_broker_states (connection_id uuid PRIMARY KEY,state_version integer NOT NULL,state jsonb NOT NULL,created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL)',
    );
    await query(
      "UPDATE trading.account_runtime_ownership SET provider_kind='PAPER' WHERE broker_connection_id=$1",
      [account],
    );
    const own = new OrderRuntimeOperationService(owner, { query });
    const other = new OrderRuntimeOperationService(candidate, { query });
    const paper = new PaperBrokerStateService({ query } as never, own);
    const wrong = new PaperBrokerStateService({ query } as never, other);
    const snapshot = (n: number) => ({
      version: 1,
      orderCounter: n,
      marketTickCounter: n,
      balance: '10000.00',
      working: [],
      positions: [],
      closedTrades: [],
      orderStates: [],
      resultsByDedupeKey: [],
    });
    await expect(
      own.withAccountWork(account, () => paper.save(account, snapshot(0))),
    ).rejects.toThrow(RuntimeOrderAdmissionError);
    await query('INSERT INTO broker.paper_broker_states VALUES($1,1,$2::jsonb,now(),now())', [
      account,
      JSON.stringify(snapshot(0)),
    ]);
    await expect(paper.save(account, snapshot(1))).rejects.toThrow();
    await expect(paper.resetForQualification(account)).rejects.toThrow();
    await expect(
      other.withAccountWork(account, () => wrong.save(account, snapshot(1))),
    ).rejects.toThrow();
    let detached!: Promise<unknown>, release!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    await own.withAccountWork(account, async () => {
      const claim = own.requireCurrentAccountWork(account);
      expect(claim.ownerInstance).toBe(owner);
      expect(claim.generation).toBe(1);
      await paper.save(account, snapshot(3));
      await expect(paper.save(account, snapshot(2))).rejects.toThrow();
      await expect(paper.save(otherAccount, snapshot(4))).rejects.toThrow();
      await expect(
        own.runClaimedAccountWork({ ...claim }, async () => undefined),
      ).rejects.toThrow();
      detached = block.then(() => paper.save(account, snapshot(4)));
    });
    release();
    await expect(detached).rejects.toThrow();
    await own.withAccountWork(otherAccount, async () => {
      await expect(paper.save(otherAccount, snapshot(5))).rejects.toThrow(); // cTrader is not PAPER
    });
    await query(
      'UPDATE trading.account_runtime_ownership SET owner_instance=$2,owner_source_sha=$3,generation=2 WHERE broker_connection_id=$1',
      [account, candidate, newSha],
    );
    await expect(
      own.withAccountWork(account, () => paper.save(account, snapshot(8))),
    ).rejects.toThrow();
    await other.withRoutedAccountWork(account, 2, () => wrong.save(account, snapshot(5)));
    expect(
      await query(
        "SELECT state->>'orderCounter' AS n FROM broker.paper_broker_states WHERE connection_id=$1",
        [account],
      ),
    ).toEqual([{ n: '5' }]);
  });

  it('keeps a high-level work scope through the application callback and releases it on completion', async () => {
    const own = new OrderRuntimeOperationService(owner, { query }),
      other = new OrderRuntimeOperationService(candidate, { query });
    expect(await own.canRunAccount(account)).toBe(true);
    expect(await other.canRunAccount(account)).toBe(false);
    let called = false;
    await own.withAccountWork(account, async () => {
      called = true;
      await prepare();
      await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
      await abort();
    });
    expect(called).toBe(true);
    expect(
      (await dedicatedStore().withExclusiveHandover(account, (x) => x.read(account)))
        ?.operationInFlight,
    ).toBe(false);
    await expect(
      other.withAccountWork(account, async () => {
        throw Error('must not run');
      }),
    ).rejects.toBeInstanceOf(RuntimeOrderAdmissionError);
  });
  it('captures only the kill-switch activation targets, retains them across owner routing, and prioritizes emergency work over maintenance', async () => {
    const tradeA = randomUUID(),
      tradeB = randomUUID(),
      foreign = randomUUID();
    await query('INSERT INTO trading.risk_profiles VALUES($1,4,true)', [fixtureUser]);
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size) VALUES($1,$2,$3,'BUY','OPEN',0.05),($4,$2,$3,'BUY','PENDING',0.05),($5,$6,$7,'BUY','OPEN',0.05)",
      [tradeA, fixtureUser, account, tradeB, foreign, otherUser, otherAccount],
    );
    await expect(
      fn(a, 'capture_runtime_emergency_targets', [fixtureUser, 3]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(await fn(a, 'capture_runtime_emergency_targets', [fixtureUser, 4])).toEqual([
      { result: 2 },
    ]);
    expect(await fn(a, 'capture_runtime_emergency_targets', [fixtureUser, 4])).toEqual([
      { result: 0 },
    ]);
    const targets: Array<{ target_id: string; trade_id: string; status: string }> = await query(
      'SELECT target_id,trade_id,status FROM trading.account_runtime_emergency_targets ORDER BY trade_id',
    );
    expect(targets.map((row) => row.trade_id).sort()).toEqual([tradeA, tradeB].sort());
    const targetA = targets.find((r) => r.trade_id === tradeA)!.target_id;
    const work = randomUUID();
    await expect(
      fn(b, 'claim_runtime_emergency_target', [account, candidate, 1, targetA, work]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await abort();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await fn(a, 'claim_runtime_emergency_target', [account, owner, 1, targetA, work]);
    await expect(
      fn(a, 'claim_runtime_emergency_target', [account, owner, 1, targetA, work]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_runtime_emergency_target', [account, owner, 1, targetA, work]);
    expect(
      (
        await query(
          'SELECT status FROM trading.account_runtime_emergency_targets WHERE target_id=$1',
          [targetA],
        )
      )[0].status,
    ).toBe('PENDING');
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1", [tradeA]);
    await fn(a, 'settle_terminal_runtime_emergency_target', [account, owner, 1, targetA]);
    await query(
      'UPDATE trading.risk_profiles SET revision=5,kill_switch_active=false WHERE user_id=$1',
      [fixtureUser],
    );
    const late = randomUUID();
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size) VALUES($1,$2,$3,'BUY','OPEN',0.05)",
      [late, fixtureUser, account],
    );
    await expect(
      fn(a, 'capture_runtime_emergency_targets', [fixtureUser, 5]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT count(*)::int AS count FROM trading.account_runtime_emergency_targets WHERE trade_id=$1',
        [late],
      ),
    ).toEqual([{ count: 0 }]);
    await query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1", [tradeB]);
    await fn(a, 'settle_terminal_runtime_emergency_target', [
      account,
      owner,
      1,
      targets.find((r) => r.trade_id === tradeB)!.target_id,
    ]);
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
  });
  it('prioritizes an exact emergency close despite an unresolved opening order, but never repeats an unresolved closing order', async () => {
    await query('INSERT INTO trading.risk_profiles VALUES($1,4,true)', [fixtureUser]);
    const f = await orderFixture('CLOSE');
    await query("UPDATE trading.orders SET direction='BUY',status='ACKNOWLEDGED' WHERE id=$1", [
      f.order,
    ]);
    await fn(a, 'capture_runtime_emergency_targets', [fixtureUser, 4]);
    const target = (
      await query(
        'SELECT target_id FROM trading.account_runtime_emergency_targets WHERE trade_id=$1',
        [f.trade],
      )
    )[0].target_id;
    const w = randomUUID();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, w]);
    await fn(a, 'claim_runtime_emergency_target', [account, owner, 1, target, w]);
    await fn(a, 'finish_runtime_emergency_target', [account, owner, 1, target, w]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, w]);
    await query(
      'UPDATE trading.account_runtime_emergency_targets SET available_at=clock_timestamp() WHERE target_id=$1',
      [target],
    );
    await query("UPDATE trading.orders SET direction='SELL' WHERE id=$1", [f.order]);
    const w2 = randomUUID();
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, w2]);
    await expect(
      fn(a, 'claim_runtime_emergency_target', [account, owner, 1, target, w2]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, w2]);
  });
  it('processes captured emergency targets on each actual owner without a shared-queue consumer dropping the other account', async () => {
    await query('UPDATE broker.broker_connections SET user_id=$1 WHERE id=$2', [
      fixtureUser,
      otherAccount,
    ]);
    await fn(b, 'prepare_account_runtime_handover', [
      otherAccount,
      owner,
      1,
      candidate,
      newSha,
      proof,
      new Date(),
    ]);
    await fn(a, 'drain_account_runtime_handover', [otherAccount, owner, 1, candidate]);
    await new Promise((r) => setTimeout(r, 10));
    await fn(b, 'prepare_account_runtime_handover', [
      otherAccount,
      owner,
      1,
      candidate,
      newSha,
      proof,
      new Date(),
    ]);
    await fn(a, 'transfer_account_runtime_handover', [
      otherAccount,
      owner,
      1,
      candidate,
      proof,
      new Date(),
    ]);
    const oldOps = new OrderRuntimeOperationService(owner, { query }),
      nextOps = new OrderRuntimeOperationService(candidate, { query });
    const oldEmergency = new ManagedEmergencyTargetService(owner, { query }, oldOps),
      nextEmergency = new ManagedEmergencyTargetService(candidate, { query }, nextOps);
    const tradeA = randomUUID(),
      tradeB = randomUUID();
    await query('INSERT INTO trading.risk_profiles VALUES($1,5,true)', [fixtureUser]);
    await query(
      "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size) VALUES($1,$2,$3,'BUY','OPEN',0.05),($4,$2,$5,'BUY','OPEN',0.05)",
      [tradeA, fixtureUser, account, tradeB, otherAccount],
    );
    await a.startTransaction();
    const tx = {
      query: (sql: string, params: unknown[]) =>
        a.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params),
    };
    expect(await oldEmergency.captureWithinTransaction(tx, fixtureUser)).toBe(2);
    await a.commitTransaction();
    const closeA = jest.fn(async (id: string, userId: string) =>
      query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1 AND user_id=$2", [id, userId]),
    );
    const closeB = jest.fn(async (id: string, userId: string) =>
      query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1 AND user_id=$2", [id, userId]),
    );
    await oldEmergency.runOwnedCycle(closeA);
    expect(closeA.mock.calls).toEqual([[tradeA, fixtureUser]]);
    expect(
      (
        await query(
          'SELECT status FROM trading.account_runtime_emergency_targets WHERE trade_id=$1',
          [tradeB],
        )
      )[0].status,
    ).toBe('PENDING');
    await nextEmergency.runOwnedCycle(closeB);
    expect(closeB.mock.calls).toEqual([[tradeB, fixtureUser]]);
    expect(
      await query(
        "SELECT count(*)::int AS n FROM trading.account_runtime_emergency_targets WHERE status='SETTLED'",
      ),
    ).toEqual([{ n: 2 }]);
    await oldEmergency.runOwnedCycle(closeA);
    expect(closeA).toHaveBeenCalledTimes(1);
  });
  it('routes a durable local manual-close command between independent PostgreSQL sessions, claims once and pins handover', async () => {
    const f = await orderFixture('CLOSE');
    const id = randomUUID();
    const enqueue = (request = id, user = fixtureUser, source = oldSha, generation = 1) =>
      fn(b, 'enqueue_runtime_manual_close', [
        request,
        candidate,
        newSha,
        owner,
        source,
        generation,
        user,
        account,
        f.trade,
      ]);
    await expect(enqueue(id, otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(id, fixtureUser, newSha)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(id, fixtureUser, oldSha, 2)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue()).resolves.toEqual([{ result: true }]);
    await expect(enqueue()).rejects.toMatchObject({ code: 'PHO01' });
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    const claim = (worker = owner, generation = 1) =>
      fn(a, 'claim_runtime_manual_close', [id, worker, oldSha, generation]);
    await expect(claim(candidate)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim(owner, 2)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(claim()).resolves.toEqual([{ result: true }]);
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(b, 'finish_runtime_manual_close', [
        id,
        candidate,
        newSha,
        1,
        'COMPLETED',
        JSON.stringify({ id: f.trade }),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'finish_runtime_manual_close', [id, owner, oldSha, 1, 'UNKNOWN', null]),
    ).resolves.toEqual([{ result: true }]);
    await expect(
      fn(a, 'finish_runtime_manual_close', [
        id,
        owner,
        oldSha,
        1,
        'COMPLETED',
        JSON.stringify({ id: f.trade }),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT status FROM trading.account_runtime_manual_close_commands WHERE request_id=$1',
        [id],
      ),
    ).toEqual([{ status: 'UNKNOWN' }]);
    await drain();
    await freshCandidateProof();
    await expect(transfer()).resolves.toEqual([{ result: '2' }]);
    await expect(claim()).rejects.toMatchObject({ code: 'PHO01' });
  });
  it('refuses a bulk close of a manual trade and rechecks AI provenance before recipient admission', async () => {
    const f = await orderFixture('CLOSE');
    const id = randomUUID();
    const enqueue = () =>
      fn(b, 'enqueue_runtime_manual_close', [
        id,
        candidate,
        newSha,
        owner,
        oldSha,
        1,
        fixtureUser,
        account,
        f.trade,
        true,
      ]);
    await expect(enqueue()).rejects.toMatchObject({ code: 'PHO01' });
    await query('UPDATE trading.trades SET signal_id=$2 WHERE id=$1', [f.trade, randomUUID()]);
    await expect(enqueue()).resolves.toEqual([{ result: true }]);
    expect(
      await query(
        'SELECT ai_only FROM trading.account_runtime_manual_close_commands WHERE request_id=$1',
        [id],
      ),
    ).toEqual([{ ai_only: true }]);
    await query('UPDATE trading.trades SET signal_id=NULL WHERE id=$1', [f.trade]);
    await expect(fn(a, 'claim_runtime_manual_close', [id, owner, oldSha, 1])).rejects.toMatchObject(
      { code: 'PHO01' },
    );
    expect(
      await query(
        'SELECT active_work_count::int AS count FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ count: 0 }]);
    await query('UPDATE trading.trades SET signal_id=$2 WHERE id=$1', [f.trade, randomUUID()]);
    await expect(fn(a, 'claim_runtime_manual_close', [id, owner, oldSha, 1])).resolves.toEqual([
      { result: true },
    ]);
    await fn(a, 'finish_runtime_manual_close', [id, owner, oldSha, 1, 'UNKNOWN', null]);
  });
  it('routes CONNECT_BROKER only for the exact user/connection and confirms a tiny durable receipt after owner work', async () => {
    // Referenced by the generic typed command SQL; no confirmation/session is involved.
    await query(
      'CREATE TABLE trading.execution_confirmations(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,status text,expires_at timestamptz,session_id uuid,risk_grant_id uuid)',
    );
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,execution_mode text)',
    );
    await query("UPDATE broker.broker_connections SET status='DISCONNECTED' WHERE id=$1", [
      account,
    ]);
    const id = randomUUID();
    const enqueue = (user = fixtureUser, subject = account, mode: string | null = null) =>
      fn(b, 'enqueue_runtime_owner_command', [
        id,
        candidate,
        newSha,
        owner,
        oldSha,
        1,
        user,
        account,
        'CONNECT_BROKER',
        subject,
        mode,
      ]);
    await expect(enqueue(otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(fixtureUser, otherAccount)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(fixtureUser, account, 'FULL_AUTO')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(enqueue()).resolves.toEqual([{ result: true }]);
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'claim_runtime_owner_command', [id, owner, oldSha, 1]);
    const receipt = { brokerConnectionId: account, status: 'CONNECTED' };
    const finish = (result: object) =>
      fn(a, 'finish_runtime_owner_command', [
        id,
        owner,
        oldSha,
        1,
        'COMPLETED',
        JSON.stringify(result),
      ]);
    await expect(finish(receipt)).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE broker.broker_connections SET status='CONNECTED' WHERE id=$1", [account]);
    await expect(finish({ ...receipt, encryptedCredentials: 'synthetic' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      finish({ brokerConnectionId: otherAccount, status: 'CONNECTED' }),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(finish(receipt)).resolves.toEqual([{ result: true }]);
    expect(
      await query('SELECT result FROM trading.account_runtime_owner_commands WHERE request_id=$1', [
        id,
      ]),
    ).toEqual([{ result: receipt }]);
    await drain();
  });
  it('pins encrypted credential rotation requests to owner, user and old credential generation and erases queued ciphertext', async () => {
    await query(
      'CREATE TABLE trading.execution_confirmations(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,status text,expires_at timestamptz,session_id uuid,risk_grant_id uuid)',
    );
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,execution_mode text,status text)',
    );
    const id = randomUUID(),
      work = randomUUID();
    const enqueue = (request = id, user = fixtureUser, cred = 0, cipher = 'ab'.repeat(40)) =>
      fn(b, 'enqueue_runtime_credential_rotation', [
        request,
        candidate,
        newSha,
        owner,
        oldSha,
        1,
        user,
        account,
        cred,
        cipher,
        'bc'.repeat(12),
        'cd'.repeat(16),
        'env-key-v1',
      ]);
    await expect(enqueue(id, otherUser)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(id, fixtureUser, 1)).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(id, fixtureUser, 0, 'plain fixture secret')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await enqueue();
    await expect(
      fn(a, 'claim_runtime_owner_command', [id, owner, oldSha, 2]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'claim_runtime_owner_command', [id, owner, oldSha, 1]);
    const consume = () =>
      fn(a, 'consume_runtime_credential_rotation', [id, owner, oldSha, 1, work]);
    await expect(consume()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await query("UPDATE broker.broker_connections SET account_id='drifted' WHERE id=$1", [account]);
    await expect(consume()).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE broker.broker_connections SET account_id='native-account' WHERE id=$1", [
      account,
    ]);
    const payload = (await consume())[0].result;
    expect(payload).toMatchObject({ ciphertext: 'ab'.repeat(40), credentialGeneration: 0 });
    await expect(consume()).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT ciphertext,iv,tag FROM trading.account_runtime_credential_rotations WHERE request_id=$1',
        [id],
      ),
    ).toEqual([{ ciphertext: null, iv: null, tag: null }]);
    const finish = (result: object) =>
      fn(a, 'finish_runtime_owner_command', [
        id,
        owner,
        oldSha,
        1,
        'COMPLETED',
        JSON.stringify(result),
      ]);
    const receipt = { brokerConnectionId: account, status: 'ROTATED', credentialGeneration: 1 };
    await expect(finish(receipt)).rejects.toMatchObject({ code: 'PHO01' });
    const commit = (generation = 0) =>
      fn(a, 'commit_runtime_credential_rotation', [
        id,
        owner,
        oldSha,
        1,
        work,
        generation,
        'fa'.repeat(40),
        'fb'.repeat(12),
        'fc'.repeat(16),
        'env-key-v1',
      ]);
    await expect(commit(1)).rejects.toMatchObject({ code: 'PHO01' });
    const otherWork = randomUUID();
    await fn(b, 'begin_account_runtime_work', [account, owner, 1, otherWork]);
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    await fn(b, 'finish_account_runtime_work', [account, owner, 1, otherWork]);
    await query(
      "UPDATE broker.broker_connections SET credential_refresh_lease_owner='fixture-lease',credential_refresh_lease_expires_at=clock_timestamp()+interval '10 seconds' WHERE id=$1",
      [account],
    );
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    await query(
      'UPDATE broker.broker_connections SET credential_refresh_lease_owner=NULL,credential_refresh_lease_expires_at=NULL WHERE id=$1',
      [account],
    );
    await a.startTransaction();
    await commit();
    await a.rollbackTransaction(); // simulated failure of coupled authority update
    expect(
      await query('SELECT credential_generation FROM broker.broker_connections WHERE id=$1', [
        account,
      ]),
    ).toEqual([{ credential_generation: 0 }]);
    await commit();
    await expect(commit()).rejects.toMatchObject({ code: 'PHO01' });
    expect(
      await query(
        'SELECT credential_generation,credential_status,encrypted_credentials FROM broker.broker_connections WHERE id=$1',
        [account],
      ),
    ).toEqual([
      {
        credential_generation: 1,
        credential_status: 'ROTATED',
        encrypted_credentials: 'fa'.repeat(40),
      },
    ]);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await expect(finish({ ...receipt, token: 'fixture' })).rejects.toMatchObject({ code: 'PHO01' });
    await finish(receipt);
    const expired = randomUUID();
    await enqueue(expired, fixtureUser, 1);
    await query(
      "UPDATE trading.account_runtime_owner_commands SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=$1",
      [expired],
    );
    await fn(a, 'purge_expired_runtime_credential_rotations', [owner, oldSha]);
    expect(
      await query(
        'SELECT ciphertext,iv,tag FROM trading.account_runtime_credential_rotations WHERE request_id=$1',
        [expired],
      ),
    ).toEqual([{ ciphertext: null, iv: null, tag: null }]);
    const local = randomUUID();
    await fn(a, 'enqueue_runtime_credential_rotation', [
      local,
      owner,
      oldSha,
      owner,
      oldSha,
      1,
      fixtureUser,
      account,
      1,
      'ab'.repeat(40),
      'bc'.repeat(12),
      'cd'.repeat(16),
      'env-key-v1',
    ]);
    await fn(a, 'claim_runtime_owner_command', [local, owner, oldSha, 1]);
    await query(
      "UPDATE trading.account_runtime_owner_commands SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=$1",
      [local],
    );
    await fn(b, 'purge_expired_runtime_credential_rotations', [candidate, newSha]);
    expect(
      await query(
        'SELECT status,ciphertext FROM trading.account_runtime_credential_rotations WHERE request_id=$1',
        [local],
      ),
    ).toEqual([{ status: 'ERASED', ciphertext: null }]);
  });
  it('routes remote deletion with the exact claimed outer work and retires only after a verified terminal response', async () => {
    await query(
      'CREATE TABLE trading.execution_confirmations(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,status text,expires_at timestamptz,session_id uuid,risk_grant_id uuid)',
    );
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid,broker_connection_id uuid,execution_mode text,status text)',
    );
    await query("UPDATE broker.broker_connections SET account_id='123456' WHERE id=$1", [account]);
    const request = randomUUID(),
      work = randomUUID();
    const enqueue = () =>
      fn(b, 'enqueue_runtime_owner_command', [
        request,
        candidate,
        newSha,
        owner,
        oldSha,
        1,
        fixtureUser,
        account,
        'DELETE_BROKER',
        account,
        null,
      ]);
    await enqueue();
    await fn(a, 'claim_runtime_owner_command', [request, owner, oldSha, 1]);
    await fn(a, 'begin_account_runtime_work', [account, owner, 1, work]);
    await expect(
      fn(a, 'begin_account_runtime_lifecycle', [
        account,
        fixtureUser,
        owner,
        1,
        work,
        null,
        'DELETE_BROKER',
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'begin_account_runtime_lifecycle', [
        account,
        fixtureUser,
        owner,
        1,
        work,
        request,
        'DISCONNECT_BROKER',
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'begin_account_runtime_lifecycle', [
      account,
      fixtureUser,
      owner,
      1,
      work,
      request,
      'DELETE_BROKER',
    ]);
    const receipt = { brokerConnectionId: account, status: 'DELETED' };
    const finish = (value: object) =>
      fn(a, 'finish_runtime_owner_command', [
        request,
        owner,
        oldSha,
        1,
        'COMPLETED',
        JSON.stringify(value),
      ]);
    await expect(finish(receipt)).rejects.toMatchObject({ code: 'PHO01' });
    await new Promise((r) => setTimeout(r, 10));
    const observedAt = new Date();
    const empty = createNativeExposureProof(
      { connectionId: account, providerAccountId: '123456', accountMode: 'LIVE' },
      {
        connectionId: account,
        providerAccountId: '123456',
        accountMode: 'LIVE',
        observedAt,
        positions: [],
        orders: [],
        complete: true,
      },
      new Date(),
    ).digest;
    await fn(a, 'confirm_account_runtime_lifecycle_flat', [
      account,
      owner,
      1,
      work,
      empty,
      observedAt,
      0,
      0,
    ]);
    await query(
      "UPDATE broker.broker_connections SET status='DISCONNECTED',deleted_at=clock_timestamp() WHERE id=$1",
      [account],
    );
    await expect(finish(receipt)).rejects.toMatchObject({ code: 'PHO01' });
    await fn(a, 'finish_account_runtime_lifecycle', [account, owner, 1, work, 'COMPLETED']);
    await fn(a, 'finish_account_runtime_work', [account, owner, 1, work]);
    await expect(finish({ ...receipt, secret: 'fixture' })).rejects.toMatchObject({
      code: 'PHO01',
    });
    await finish(receipt);
    expect(
      await query(
        'SELECT phase,active_work_count FROM trading.account_runtime_ownership WHERE broker_connection_id=$1',
        [account],
      ),
    ).toEqual([{ phase: 'RETIRED', active_work_count: '0' }]);
  });
  it('pins owner-routed start/confirmation commands to exact account and unconsumed confirmation, never replays', async () => {
    await query(
      'CREATE TABLE trading.execution_confirmations(id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,status text NOT NULL,expires_at timestamptz NOT NULL,session_id uuid,risk_grant_id uuid)',
    );
    await query(
      'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,execution_mode text NOT NULL)',
    );
    const start = randomUUID(),
      confirmation = randomUUID(),
      confirm = randomUUID();
    await query(
      "INSERT INTO trading.execution_confirmations(id,user_id,broker_connection_id,status,expires_at) VALUES($1,$2,$3,'PENDING',now()+interval '1 minute')",
      [confirmation, fixtureUser, account],
    );
    const enqueue = (
      id: string,
      action: string,
      subject: string,
      mode: string | null,
      user = fixtureUser,
      accountId = account,
    ) =>
      fn(b, 'enqueue_runtime_owner_command', [
        id,
        candidate,
        newSha,
        owner,
        oldSha,
        1,
        user,
        accountId,
        action,
        subject,
        mode,
      ]);
    await expect(enqueue(start, 'START_SESSION', account, 'UNSUPPORTED')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(enqueue(start, 'START_SESSION', otherAccount, 'FULL_AUTO')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await expect(
      enqueue(start, 'START_SESSION', account, 'FULL_AUTO', otherUser),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(start, 'START_SESSION', account, 'FULL_AUTO')).resolves.toEqual([
      { result: true },
    ]);
    await expect(enqueue(start, 'START_SESSION', account, 'FULL_AUTO')).rejects.toMatchObject({
      code: 'PHO01',
    });
    await prepare();
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    await expect(fn(a, 'claim_runtime_owner_command', [start, owner, oldSha, 1])).resolves.toEqual([
      { result: true },
    ]);
    await expect(
      fn(a, 'claim_runtime_owner_command', [start, owner, oldSha, 1]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(drain()).rejects.toMatchObject({ code: 'PHO01' });
    const session = randomUUID();
    const startResult = JSON.stringify({
      id: session,
      brokerConnectionId: account,
      executionMode: 'FULL_AUTO',
    });
    await expect(
      fn(a, 'finish_runtime_owner_command', [start, owner, oldSha, 1, 'COMPLETED', startResult]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await query("INSERT INTO trading.trading_sessions VALUES($1,$2,$3,'FULL_AUTO')", [
      session,
      fixtureUser,
      account,
    ]);
    await expect(
      fn(a, 'finish_runtime_owner_command', [start, owner, oldSha, 1, 'COMPLETED', startResult]),
    ).resolves.toEqual([{ result: true }]);
    await expect(
      enqueue(confirm, 'CONFIRM_EXECUTION', confirmation, 'FULL_AUTO'),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      enqueue(confirm, 'CONFIRM_EXECUTION', confirmation, null, otherUser),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(enqueue(confirm, 'CONFIRM_EXECUTION', confirmation, null)).resolves.toEqual([
      { result: true },
    ]);
    await query("UPDATE trading.execution_confirmations SET status='REVOKED' WHERE id=$1", [
      confirmation,
    ]);
    await expect(
      fn(a, 'claim_runtime_owner_command', [confirm, owner, oldSha, 1]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await query("UPDATE trading.execution_confirmations SET status='PENDING' WHERE id=$1", [
      confirmation,
    ]);
    await expect(
      fn(a, 'claim_runtime_owner_command', [confirm, owner, oldSha, 1]),
    ).resolves.toEqual([{ result: true }]);
    await expect(
      fn(a, 'claim_runtime_owner_command', [confirm, owner, oldSha, 1]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'finish_runtime_owner_command', [
        confirm,
        owner,
        oldSha,
        1,
        'REJECTED',
        JSON.stringify({ code: 'TRADING_NOT_READY', missingSteps: ['PROFILE'] }),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'finish_runtime_owner_command', [
        confirm,
        owner,
        oldSha,
        1,
        'REJECTED',
        JSON.stringify({ code: 'CURRENT_RISK_REJECTED', extra: 'not allowed' }),
      ]),
    ).rejects.toMatchObject({ code: 'PHO01' });
    await expect(
      fn(a, 'finish_runtime_owner_command', [
        confirm,
        owner,
        oldSha,
        1,
        'REJECTED',
        JSON.stringify({ code: 'CURRENT_RISK_REJECTED' }),
      ]),
    ).resolves.toEqual([{ result: true }]);
    await drain();
    await freshCandidateProof();
    expect(await transfer()).toEqual([{ result: '2' }]);
  });
  it('rehearses two independent process owners with shared fake broker, partial account handover, routed protection and lost ACK', async () => {
    await query(
      'CREATE TABLE trading.fixture_broker_positions (account uuid PRIMARY KEY,position_id text,instrument text,direction text,lot_size numeric,open_price numeric,stop_value numeric,target_value numeric)',
    );
    await query(
      'CREATE TABLE trading.fixture_provider_mutations (account uuid,worker uuid,pid int,stop_value numeric,target_value numeric)',
    );
    const ids = [randomUUID(), randomUUID()];
    const oldId = randomUUID(),
      newId = randomUUID();
    for (let i = 0; i < ids.length; i++)
      await query(
        'INSERT INTO broker.broker_connections (id,user_id,account_id) VALUES($1,$2,$3)',
        [ids[i], fixtureUser, String(10001 + i)],
      );
    const children: ChildProcess[] = [];
    let messageId = 0;
    const launch = (instanceId: string, sourceSha: string) => {
      const child = fork(
        resolve(process.cwd(), 'test/fixtures/runtime-handover-worker.fixture.ts'),
        [],
        {
          execArgv: ['-r', require.resolve('ts-node/register/transpile-only')],
          env: {
            ...process.env,
            IREX_FIXTURE_SCHEMA: schema,
            IREX_FIXTURE_WORKER: instanceId,
            IREX_FIXTURE_SHA: sourceSha,
            TS_NODE_PROJECT: resolve(process.cwd(), 'tsconfig.json'),
          },
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      children.push(child);
      const call = (action: string, args: object = {}) =>
        new Promise<any>((resolve, reject) => {
          const id = ++messageId;
          const timer = setTimeout(() => {
            cleanup();
            reject(new Error('fixture worker timed out: ' + action));
          }, 10_000);
          const cleanup = () => {
            clearTimeout(timer);
            child.off('message', onMessage);
            child.off('exit', onExit);
          };
          const onMessage = (response: any) => {
            if (response?.id !== id) return;
            cleanup();
            if (response.ok) resolve(response.value);
            else reject(new Error(response.error));
          };
          const onExit = () => {
            cleanup();
            reject(new Error('fixture worker exited'));
          };
          child.on('message', onMessage);
          child.once('exit', onExit);
          child.send({ id, action, ...args }, (error) => {
            if (error) {
              cleanup();
              reject(error);
            }
          });
        });
      return { child, call };
    };
    const old = launch(oldId, oldSha),
      next = launch(newId, newSha);
    const handover = (id: string) =>
      new AccountHandoverCoordinator(dedicatedStore()).handover({
        connectionId: id,
        predecessor: oldId,
        generation: 1,
        candidate: newId,
        candidateSourceSha: newSha,
        readPredecessor: () => old.call('proof', { account: id }),
        readCandidate: () => next.call('proof', { account: id }),
      });
    try {
      const pids = await Promise.all([old.call('register'), next.call('register')]);
      expect(pids[0]).not.toBe(pids[1]);
      expect(pids[0]).not.toBe(process.pid);
      for (const id of ids)
        await old.call('bootstrap', { account: id, token: bootstrapToken, revision: 2 });
      await query('UPDATE trading.maintenance_admission SET operator_token=NULL WHERE id=1');
      const trades = [randomUUID(), randomUUID()];
      for (let i = 0; i < ids.length; i++) {
        await query(
          "INSERT INTO trading.trades (id,user_id,broker_connection_id,direction,status,lot_size,external_position_id,fill_price,instrument,stop_loss,take_profit) VALUES($1,$2,$3,'BUY','OPEN',0.05,$4,1.1,'EURUSD',1.09,1.12)",
          [trades[i], fixtureUser, ids[i], String(20001 + i)],
        );
        await query(
          "INSERT INTO trading.fixture_broker_positions VALUES($1,$2,'EURUSD','BUY',0.05,1.1,1.08,1.12)",
          [ids[i], String(20001 + i)],
        );
      }
      const args = (i: number, generation: number, extra: object = {}) => ({
        account: ids[i],
        tradeId: trades[i],
        positionId: String(20001 + i),
        generation,
        desiredStop: '1.09',
        desiredTarget: '1.12',
        ...extra,
      });
      expect(await old.call('route', { account: ids[0], userId: fixtureUser })).toMatchObject({
        instanceId: oldId,
        generation: 1,
      });
      await expect(next.call('repair', args(0, 1))).rejects.toThrow();
      const held = await old.call('hold', { account: ids[0], generation: 1 });
      expect(await handover(ids[0])).toMatchObject({
        status: 'DEFERRED',
        reason: 'OPERATION_IN_FLIGHT',
      });
      expect(await handover(ids[1])).toEqual({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 });
      expect(await next.call('route', { account: ids[1], userId: fixtureUser })).toMatchObject({
        instanceId: newId,
        generation: 2,
      });
      await expect(old.call('repair', args(1, 1))).rejects.toThrow();
      // Fake provider writes once then throws; the independent readback
      // settles the receipt without pretending the lost response was an ACK.
      await expect(next.call('repair', args(1, 2, { lostAck: true }))).rejects.toThrow(
        'FIXTURE_LOST_RESPONSE',
      );
      expect(
        await query(
          'SELECT status FROM trading.account_runtime_operation_receipts WHERE broker_connection_id=$1',
          [ids[1]],
        ),
      ).toEqual([{ status: 'SETTLED' }]);
      await old.call('finish', { workId: held });
      await old.call('repair', args(0, 1));
      expect(await handover(ids[0])).toEqual({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 });
      await expect(old.call('repair', args(0, 1))).rejects.toThrow();
      await expect(next.call('repair', args(0, 1))).rejects.toThrow();
      const writes = await query(
        'SELECT account,worker,pid,stop_value::text FROM trading.fixture_provider_mutations ORDER BY account',
      );
      expect(writes).toHaveLength(2);
      expect(writes).toEqual(
        expect.arrayContaining([
          { account: ids[0], worker: oldId, pid: pids[0], stop_value: '1.09' },
          { account: ids[1], worker: newId, pid: pids[1], stop_value: '1.09' },
        ]),
      );
      expect(
        await query(
          'SELECT count(*)::int AS count FROM trading.fixture_broker_positions WHERE stop_value=1.09 AND target_value=1.12',
        ),
      ).toEqual([{ count: 2 }]);
      await query(
        'CREATE TABLE trading.fixture_manual_close(trade_id uuid PRIMARY KEY,worker uuid,pid integer)',
      );
      const waitForCommand = async (trade: string) => {
        for (let i = 0; i < 100; i++) {
          if (
            (
              await query(
                "SELECT request_id FROM trading.account_runtime_manual_close_commands WHERE trade_id=$1 AND status='PENDING'",
                [trade],
              )
            ).length === 1
          )
            return;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw Error('fixture close not enqueued');
      };
      // The ingress is on the old process, but the new owner alone receives
      // the actual database-routed command. Both processes are still real OS
      // processes; the close callback is synthetic and touches no provider.
      const routed = old.call('manual-close-forward', { userId: fixtureUser, tradeId: trades[0] });
      await waitForCommand(trades[0]);
      expect(await next.call('manual-close-poll')).toBe(1);
      expect(await routed).toEqual({ id: trades[0], pid: pids[1] });
      const uncertain = old.call('manual-close-forward', {
        userId: fixtureUser,
        tradeId: trades[1],
      });
      const uncertainty = expect(uncertain).rejects.toThrow('RUNTIME_MANUAL_CLOSE_OUTCOME_UNKNOWN');
      await waitForCommand(trades[1]);
      expect(await next.call('manual-close-poll', { lostAck: true })).toBe(1);
      await uncertainty;
      expect(await next.call('manual-close-poll')).toBe(0);
      expect(await query('SELECT trade_id,worker,pid FROM trading.fixture_manual_close')).toEqual(
        expect.arrayContaining(
          trades.map((trade) => ({ trade_id: trade, worker: newId, pid: pids[1] })),
        ),
      );
      expect(
        await query(
          'SELECT status FROM trading.account_runtime_manual_close_commands ORDER BY status',
        ),
      ).toEqual([{ status: 'COMPLETED' }, { status: 'UNKNOWN' }]);
      await query(
        'CREATE TABLE trading.trading_sessions(id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,execution_mode text NOT NULL)',
      );
      await query(
        'CREATE TABLE trading.execution_confirmations(id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,status text NOT NULL,expires_at timestamptz NOT NULL,session_id uuid,risk_grant_id uuid)',
      );
      const startedSession = randomUUID(),
        confirmationId = randomUUID();
      await query(
        "INSERT INTO trading.execution_confirmations(id,user_id,broker_connection_id,status,expires_at) VALUES($1,$2,$3,'PENDING',now()+interval '1 minute')",
        [confirmationId, fixtureUser, ids[1]],
      );
      const waitOwnerCommand = async (subject: string) => {
        for (let i = 0; i < 100; i++) {
          if (
            (
              await query(
                "SELECT request_id FROM trading.account_runtime_owner_commands WHERE subject_id=$1 AND status='PENDING'",
                [subject],
              )
            ).length === 1
          )
            return;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw Error('fixture owner command not enqueued');
      };
      await query("UPDATE broker.broker_connections SET status='DISCONNECTED' WHERE id=$1", [
        ids[0],
      ]);
      const connectRequest = old.call('owner-command-forward', {
        userId: fixtureUser,
        account: ids[0],
        commandAction: 'CONNECT_BROKER',
        subjectId: ids[0],
        mode: null,
      });
      await waitOwnerCommand(ids[0]);
      expect(await next.call('owner-command-poll')).toBe(1);
      expect(await connectRequest).toEqual({ brokerConnectionId: ids[0], status: 'CONNECTED' });
      const startRequest = old.call('owner-command-forward', {
        userId: fixtureUser,
        account: ids[0],
        commandAction: 'START_SESSION',
        subjectId: ids[0],
        mode: 'FULL_AUTO',
      });
      await waitOwnerCommand(ids[0]);
      expect(await next.call('owner-command-poll', { sessionId: startedSession })).toBe(1);
      expect(await startRequest).toEqual({
        id: startedSession,
        brokerConnectionId: ids[0],
        executionMode: 'FULL_AUTO',
      });
      const confirmSession = randomUUID(),
        confirmGrant = randomUUID();
      await query(
        'UPDATE trading.execution_confirmations SET session_id=$2,risk_grant_id=$3 WHERE id=$1',
        [confirmationId, confirmSession, confirmGrant],
      );
      await query('UPDATE trading.trades SET trading_session_id=$2,risk_grant_id=$3 WHERE id=$1', [
        trades[1],
        confirmSession,
        confirmGrant,
      ]);
      const confirmationRequest = old.call('owner-command-forward', {
        userId: fixtureUser,
        account: ids[1],
        commandAction: 'CONFIRM_EXECUTION',
        subjectId: confirmationId,
        mode: null,
      });
      await waitOwnerCommand(confirmationId);
      expect(await next.call('owner-command-poll', { tradeId: trades[1] })).toBe(1);
      expect(await confirmationRequest).toEqual({
        confirmationId,
        status: 'CONSUMED',
        tradeId: trades[1],
        tradeStatus: 'CLOSED',
      });
      expect(await next.call('owner-command-poll')).toBe(0);
      await old.call('retire');
      expect(
        await query('SELECT state FROM trading.account_runtime_workers WHERE instance_id=$1', [
          oldId,
        ]),
      ).toEqual([{ state: 'RETIRED' }]);
    } finally {
      for (const child of children) {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        }
      }
    }
  }, 30000);
  it('rejects delayed routed work stamped with the wrong generation before the callback', async () => {
    const old = new OrderRuntimeOperationService(owner, { query });
    const next = new OrderRuntimeOperationService(candidate, { query });
    const callback = jest.fn(async () => true);
    await expect(old.withRoutedAccountWork(account, 2, callback)).rejects.toBeInstanceOf(
      RuntimeOrderAdmissionError,
    );
    expect(callback).not.toHaveBeenCalled();
    await old.withRoutedAccountWork(account, 1, callback);
    await prepare();
    await drain();
    await freshCandidateProof();
    await transfer();
    await expect(next.withRoutedAccountWork(account, 1, callback)).rejects.toBeInstanceOf(
      RuntimeOrderAdmissionError,
    );
    await expect(old.withRoutedAccountWork(account, 1, callback)).rejects.toBeInstanceOf(
      RuntimeOrderAdmissionError,
    );
    await next.withRoutedAccountWork(account, 2, callback);
    expect(callback).toHaveBeenCalledTimes(2);
  });
  it('fails closed if ownership missing; never implicitly creates one', async () => {
    await expect(reserve(a, owner, 1, randomUUID(), randomUUID())).rejects.toMatchObject({
      code: 'PHO01',
    });
  });
});
