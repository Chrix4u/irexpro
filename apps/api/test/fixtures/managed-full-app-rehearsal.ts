/** Exact compiled Nest workers against disposable, fully migrated CI
 * PostgreSQL and Redis. PAPER and native fake-provider protected exposure,
 * account-local handoff, forward-generation rollback and retirement.
 * No real broker accounts, network provider calls or trading actions. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  readFileSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from 'pg';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createRequire } from 'node:module';
// Runtime is Socket.IO client v4; avoid the repository's older ambient
// @types/socket.io-client v1 declarations in this exact test fixture.
interface Socket {
  once(event: 'connect', handler: () => void): void;
  once(event: 'connect_error', handler: (error: Error) => void): void;
  once(event: 'disconnect', handler: (reason: string) => void): void;
  on(event: 'system.notification', handler: (payload: Record<string, unknown>) => void): void;
  timeout(ms: number): {
    emitWithAck(event: string, payload: unknown): Promise<Record<string, unknown>>;
  };
  disconnect(): void;
}
const { io } = createRequire(__filename)('socket.io-client') as {
  io: (uri: string, options: Record<string, unknown>) => Socket;
};

import { EligibilityService } from '../../src/modules/users/eligibility.service';
import { computeProviderCatalogFingerprint } from '../../src/modules/execution-authority/shared-control-plane.bootstrap';
import { ManagedWorkerClient } from '../../src/modules/execution/runtime-handover/managed-worker-client';
import { connectManagedWorkerSocket } from '../../src/modules/execution/runtime-handover/managed-worker-socket';
import { verifyManagedWorkerLaunch } from '../../src/modules/execution/runtime-handover/managed-worker-launch';
import { AccountRuntimeWorkerDirectory } from '../../src/modules/execution/runtime-handover/account-runtime-worker-directory';
import { AccountHandoverCoordinator } from '../../src/modules/execution/runtime-handover/account-handover-coordinator';
import { PostgresHandoverStore } from '../../src/modules/execution/runtime-handover/postgres-handover-store';
import { ManagedRollingAccountHandover } from '../../src/modules/execution/runtime-handover/managed-rolling-account-handover';
import { runManagedRolloutOperator } from '../../src/modules/execution/runtime-handover/managed-rollout-operator';
import {
  migrationLedgerDigest,
  type ManagedRolloutApproval,
} from '../../src/modules/execution/runtime-handover/managed-rollout-approval';
import { CredentialEncryptionService } from '../../src/modules/broker/services/credential-encryption.service';
import { commissionManagedRuntime } from '../../src/modules/execution/runtime-handover/managed-initial-commissioning';
import { startCommissionedManagedRuntime } from '../../src/modules/execution/runtime-handover/managed-initial-start';
import { DeterministicPaperClock } from '../../src/modules/broker/adapters/paper-broker.adapter';

const sha = process.env.CANDIDATE_SHA;
if (
  process.env.NODE_ENV !== 'test' ||
  process.env.DB_HOST !== '127.0.0.1' ||
  process.env.DB_NAME !== 'irexpro_managed_boot_fixture' ||
  process.env.DB_USER !== 'postgres' ||
  process.env.DB_PASSWORD !== 'ci_disposable_password' ||
  process.env.REDIS_HOST !== '127.0.0.1' ||
  process.env.REDIS_PORT !== '6379' ||
  !sha ||
  !/^[a-f0-9]{40}$/.test(sha)
)
  throw Error('Disposable managed app boot fixture only');
const fixtureEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'test',
  APP_HOST: '127.0.0.1',
  IREXPRO_SYNTHETIC_NATIVE_TRANSPORT: 'ci-disposable-only',
  CTRADER_CLIENT_ID: 'fixture-app-id',
  CTRADER_CLIENT_SECRET: 'fixture-app-secret',
  DB_HOST: '127.0.0.1',
  DB_PORT: process.env.DB_PORT ?? '5432',
  DB_NAME: process.env.DB_NAME,
  DB_USER: 'postgres',
  DB_PASSWORD: 'ci_disposable_password',
  DB_SSL: 'false',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6379',
  REDIS_KEY_PREFIX: 'irexpro:managed-fixture:',
  JWT_SECRET: 'fixture_jwt_secret_minimum_32_characters_long',
  COOKIE_SECRET: 'fixture_cookie_secret_min_16',
  BROKER_ENCRYPTION_KEY: 'fixture_only_credential_key_32_chars',
  NESTJS_INTERNAL_API_KEY: 'fixture_only_internal_key',
  VPS_FOREX_SCANNER_ENABLED: 'false',
  AI_ENGINE_SCHEDULER_ENABLED: 'false',
  EXTERNAL_SIGNAL_PROVIDER_ENABLED: 'false',
  TRADINGVIEW_WEBHOOK_ENABLED: 'false',
};
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jwt = new JwtService({ secret: fixtureEnv.JWT_SECRET });
function accessTokenFor(
  userId: string,
  tokenType: 'access' | 'refresh' = 'access',
  sessionVersion = 1,
) {
  return jwt.sign(
    { sub: userId, roles: [], tokenType, sessionVersion },
    { algorithm: 'HS256', expiresIn: '5m' },
  );
}
async function request(port: number, path: string, bearer?: string) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
    headers: {
      ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
      'X-Correlation-Id': 'caller-controlled',
    },
    signal: AbortSignal.timeout(5000),
  });
  return { response, body: await response.json() };
}
async function assertUserViews(
  port: number,
  account: { id: string; user: string; session: string; trade: string },
) {
  const access = accessTokenFor(account.user);
  const open = await request(
    port,
    'execution/positions/open?brokerConnectionId=' + account.id,
    access,
  );
  assert.equal(open.response.status, 200);
  assert.equal(open.body.length, 1);
  assert.equal(open.body[0].id, account.trade);
  assert.equal(open.body[0].status, 'OPEN');
  assert.equal(Number(open.body[0].stopLoss), 0.9);
  assert.equal(Number(open.body[0].takeProfit), 1.5);
  assert.notEqual(open.response.headers.get('x-correlation-id'), 'caller-controlled');
  assert.ok(open.response.headers.get('x-content-type-options'));
  const active = await request(port, 'trading/sessions/active', access);
  assert.equal(active.response.status, 200);
  assert.equal(active.body.session.id, account.session);
  assert.equal(active.body.session.status, 'ACTIVE');
  assert.equal(active.body.session.authorityGeneration, 1);
  assert.match(active.response.headers.get('cache-control') ?? '', /no-store/);
  const report = await request(
    port,
    'execution/trades/closed/report?brokerConnectionId=' + account.id,
    access,
  );
  assert.equal(report.response.status, 200);
  assert.ok(Array.isArray(report.body.trades));
}
async function connectRealtime(
  port: number,
  account: { user: string; session: string },
): Promise<Socket> {
  const socket = io('http://127.0.0.1:' + port + '/realtime', {
    transports: ['websocket'],
    auth: { token: accessTokenFor(account.user) },
    timeout: 5000,
    reconnection: false,
    forceNew: true,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    const authenticated = await socket.timeout(5000).emitWithAck('authenticate', {});
    assert.equal(authenticated.status, 'authenticated');
    assert.equal(authenticated.userId, account.user);
    const joined = await socket
      .timeout(5000)
      .emitWithAck('join-session', { sessionId: account.session });
    assert.equal(joined.status, 'joined');
    return socket;
  } catch (error) {
    socket.disconnect();
    throw error;
  }
}
function waitDisconnected(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Managed fixture socket drain timed out')), 10000);
    socket.once('disconnect', (reason) => {
      clearTimeout(timer);
      resolve(reason);
    });
  });
}
async function exited(child: ChildProcess) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      assert.equal(child.exitCode, 0);
      return;
    }
    await delay(100);
  }
  throw Error('Retired full application did not exit');
}
async function run() {
  const db = new Client({
    host: '127.0.0.1',
    port: Number(fixtureEnv.DB_PORT),
    database: fixtureEnv.DB_NAME,
    user: 'postgres',
    password: 'ci_disposable_password',
  });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'irex-managed-app-')));
  const children: ChildProcess[] = [];
  const sockets: Socket[] = [];
  await db.connect();
  try {
    // No hidden activation path. Seed the same fingerprint values that the
    // predecessor would have published, only in this disposable empty DB.
    const policy = new EligibilityService(
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      new ConfigService({}),
      null as never,
      null as never,
      null as never,
    ).getActivePolicyFingerprint().fingerprint;
    const catalog = computeProviderCatalogFingerprint();
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM broker.broker_connections')).rows[0].n,
      0,
    );
    await db.query(
      'INSERT INTO platform.trading_policy_state(id,current_revision,policy_fingerprint) VALUES(1,1,$1)',
      [policy],
    );
    await db.query(
      'INSERT INTO platform.provider_live_verification_state(id,current_revision,catalog_fingerprint) VALUES(1,1,$1)',
      [catalog],
    );
    await db.query(
      'INSERT INTO platform.execution_control_revision_state(id,current_revision) VALUES(1,1)',
    );
    await db.query(`CREATE TABLE trading.fixture_native_provider_accounts (
      account_id bigint PRIMARY KEY,mode text NOT NULL CHECK(mode IN ('LIVE','DEMO')),
      synthetic_token text UNIQUE NOT NULL,positions jsonb NOT NULL,working_orders jsonb NOT NULL
    ); CREATE TABLE trading.fixture_native_provider_observations(
      id bigserial PRIMARY KEY,pid integer NOT NULL,transport_id uuid NOT NULL,mode text NOT NULL,
      payload_type integer NOT NULL,account_id bigint,accepted boolean NOT NULL
    ); CREATE TABLE trading.fixture_paper_stream_events(id bigserial PRIMARY KEY,pid integer NOT NULL,socket_id uuid NOT NULL,event text NOT NULL CHECK(event IN ('OPEN','CLOSED')))`);
    mkdirSync(join(root, 'api'), { recursive: true });
    cpSync(resolve('dist'), join(root, 'api', 'dist'), { recursive: true });
    // Test fixture uses the installed CI dependencies, not an authenticated
    // package or production deployment directory.
    symlinkSync(realpathSync('node_modules'), join(root, 'api', 'node_modules'), 'dir');
    writeFileSync(join(root, 'SOURCE_SHA'), sha + '\n');
    writeFileSync(join(root, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE\n');
    // Two synthetic release identities; both use the exact candidate's
    // compiled implementation so this certifies the operator contract, not
    // cross-version compatibility with any unmodified historical runtime.
    const oldRoot = join(root, 'predecessor');
    const oldSha = sha === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);
    mkdirSync(join(oldRoot, 'api'), { recursive: true });
    cpSync(resolve('dist'), join(oldRoot, 'api', 'dist'), { recursive: true });
    symlinkSync(realpathSync('node_modules'), join(oldRoot, 'api', 'node_modules'), 'dir');
    writeFileSync(join(oldRoot, 'SOURCE_SHA'), oldSha + '\n');
    writeFileSync(join(oldRoot, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE\n');
    const identities = [
      { instanceId: randomUUID(), sourceSha: oldSha },
      { instanceId: randomUUID(), sourceSha: sha! },
    ];
    const accounts = [0, 1].map(() => ({
      id: randomUUID(),
      user: randomUUID(),
      trade: randomUUID(),
      session: randomUUID(),
      key: randomUUID(),
    }));
    const execArgv = ['--require', resolve('test/fixtures/managed-native-transport.fixture.cjs')];
    const childEnv = {
      ...fixtureEnv,
      VPS_FOREX_SCANNER_BROKER_CONNECTION_ID: accounts[1].id,
      VPS_FOREX_SCANNER_USER_ID: accounts[1].user,
    };
    const controlDir = join(root, 'control');
    mkdirSync(controlDir, { mode: 0o700 });
    chmodSync(controlDir, 0o700);
    for (const [index, release] of [oldRoot, root].entries()) {
      const id = identities[index],
        entry = join(release, 'api', 'dist', 'managed-worker.js');
      verifyManagedWorkerLaunch(['--managed-worker', id.sourceSha, id.instanceId], entry, true);
      children.push(
        spawn(
          process.execPath,
          [...execArgv, entry, '--managed-worker-socket', id.sourceSha, id.instanceId, controlDir],
          {
            cwd: join(release, 'api'),
            env: childEnv,
            // Candidate emulates PM2's inherited IPC. Explicit socket mode
            // must accept the supervisor transport but never accept commands there.
            stdio:
              index === 1
                ? ['ignore', 'inherit', 'inherit', 'ipc']
                : ['ignore', 'inherit', 'inherit'],
          },
        ),
      );
    }
    const nextChild = children[1];
    const deadline = Date.now() + 60000;
    for (const [index, id] of identities.entries()) {
      const socketPath = join(controlDir, id.instanceId + '.sock');
      for (;;) {
        assert.ok(children[index].exitCode === null && children[index].signalCode === null);
        assert.ok(Date.now() < deadline, 'Managed Unix socket readiness timed out');
        try {
          const stat = lstatSync(socketPath);
          if (stat.isSocket() && (stat.mode & 0o777) === 0o600) break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await delay(50);
      }
    }
    const oldControl = connectManagedWorkerSocket(controlDir, identities[0]);
    let nextControl = connectManagedWorkerSocket(controlDir, identities[1]);
    const clients = [oldControl.client, nextControl.client];
    await Promise.all(clients.map((client) => client.waitReadReady()));
    assert.notEqual(children[0].pid, children[1].pid);
    assert.notEqual(children[0].pid, process.pid);
    const rows = (
      await db.query(
        'SELECT instance_id,source_sha,state,heartbeat_at FROM trading.account_runtime_workers ORDER BY instance_id',
      )
    ).rows;
    assert.equal(rows.length, 2);
    assert.ok(
      rows.every(
        (row) =>
          identities.some(
            (i) => i.instanceId === row.instance_id && i.sourceSha === row.source_sha,
          ) && row.state === 'READ_READY',
      ),
    );
    assert.deepEqual(
      rows.map((row) => row.instance_id),
      identities.map((i) => i.instanceId).sort(),
    );
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_ownership')).rows[0].n,
      0,
    );
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_control_plane')).rows[0]
        .n,
      0,
    );
    assert.equal(
      (await db.query('SELECT current_revision FROM platform.trading_policy_state WHERE id=1'))
        .rows[0].current_revision,
      1,
    );
    // Signal cannot bypass retirement. Both processes continue DB heartbeat.
    children[0].kill('SIGTERM');
    await delay(6000);
    const refreshed = (
      await db.query(
        'SELECT instance_id,heartbeat_at FROM trading.account_runtime_workers ORDER BY instance_id',
      )
    ).rows;
    assert.ok(refreshed.every((r, i) => r.heartbeat_at > rows[i].heartbeat_at));
    assert.ok(children.every((child) => child.exitCode === null && child.signalCode === null));
    console.log('MANAGED_FULL_NEST_READ_READY_HEARTBEAT_OK');
    const directory = new AccountRuntimeWorkerDirectory(
      { query: async (sql, params) => (await db.query(sql, params)).rows },
      identities[0],
    );
    const store = new PostgresHandoverStore(
      () =>
        new Client({
          host: '127.0.0.1',
          port: Number(fixtureEnv.DB_PORT),
          database: fixtureEnv.DB_NAME,
          user: 'postgres',
          password: 'ci_disposable_password',
        }),
    );
    const supervisor = new ManagedRollingAccountHandover(
      directory,
      new AccountHandoverCoordinator(store),
    );
    const nativeId = 'paper-account-001',
      logicalKey = 'paper-broker|paper-broker|paper-account-001';
    const baseState = {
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
    const encryption = new CredentialEncryptionService(new ConfigService(fixtureEnv));
    const encrypted = encryption.encrypt({ accountId: nativeId, apiKey: 'synthetic-fixture-only' });
    for (const account of accounts) {
      await db.query(
        "INSERT INTO identity.users(id,email,password_hash,status) VALUES($1,$2,'synthetic-fixture-no-login','ACTIVE')",
        [account.user, account.user + '@example.invalid'],
      );
      await db.query(
        `INSERT INTO broker.broker_connections (id,user_id,broker_id,broker_name,account_id,account_type,account_currency,status,credential_status,authorization_status,logical_account_key,encrypted_credentials,credential_iv,credential_tag,encryption_key_id)
        VALUES($1,$2,'paper-broker','Synthetic PAPER', $3,'DEMO','USD','CONNECTED','VERIFIED','ACTIVE',$4,$5,$6,$7,$8)`,
        [
          account.id,
          account.user,
          nativeId,
          logicalKey,
          encrypted.ciphertext,
          encrypted.iv,
          encrypted.tag,
          encrypted.keyId,
        ],
      );
      await db.query('INSERT INTO broker.paper_broker_states(connection_id,state) VALUES($1,$2)', [
        account.id,
        JSON.stringify(baseState),
      ]);
    }
    const token = randomUUID();
    const fence = Number(
      (
        await db.query(
          "SELECT trading.acquire_maintenance_admission(1,$1,'managed-fixture-no-legacy-worker') AS revision",
          [token],
        )
      ).rows[0].revision,
    );
    assert.equal(fence, 2);

    // This fixture has no predecessor legacy process, so flat initial admission
    // is independently known. Both actual worker processes authenticate and
    // read the committed PAPER state; exact DB CAS verifies the proof.
    const initialPlan = {
      identity: identities[0],
      fence: { revision: fence, token },
      accounts: accounts.map((account) => ({ connectionId: account.id, userId: account.user })),
    };
    const initial = await commissionManagedRuntime(initialPlan, db, clients[0], async () => {
      // Disposable-only independent fact: this fixture launched no legacy API.
      assert.equal(process.env.DB_NAME, 'irexpro_managed_boot_fixture');
      assert.ok(children.every((child) => child.exitCode === null && child.signalCode === null));
    });
    assert.deepEqual(initial, { status: 'COMMISSIONED_FENCE_RETAINED', accounts: 2 });
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_bootstrap_receipts'))
        .rows[0].n,
      2,
    );
    console.log('MANAGED_FULL_NEST_INITIAL_ATOMIC_COMMISSIONING_FENCE_RETAINED_OK');
    const started = await startCommissionedManagedRuntime(
      initialPlan,
      13011,
      accounts[1].id,
      db,
      clients[0],
    );
    assert.deepEqual(started, {
      status: 'STARTED_FENCE_RETAINED',
      host: '127.0.0.1',
      port: 13011,
      accounts: 2,
    });
    const oldIngress = { host: '127.0.0.1', port: 13011 };
    // Verify the first startup transport while still fenced. Then stop only
    // its synthetic PAPER stream to exercise the later protected handover.
    const initialHealth = await fetch('http://127.0.0.1:13011/api/v1/health/live', {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(initialHealth.status, 200);
    const streamDeadline = Date.now() + 5000;
    while (
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.fixture_paper_stream_events WHERE event='OPEN'",
        )
      ).rows[0].n < 1
    ) {
      assert.ok(Date.now() < streamDeadline, 'Initial PAPER stream not observed');
      await delay(25);
    }
    await clients[0].stopPaper(accounts[1].id, 1);
    console.log('MANAGED_FULL_NEST_INITIAL_ROLES_AND_INGRESS_FENCE_RETAINED_OK');

    assert.equal(
      Number(
        (
          await db.query('SELECT trading.release_maintenance_admission($1,$2) AS revision', [
            fence,
            token,
          ])
        ).rows[0].revision,
      ),
      3,
    );
    console.log('MANAGED_FULL_NEST_PAPER_FLAT_BOOTSTRAP_OK');
    const openedAt = new Date(Date.now() - 1000).toISOString(),
      positionId = 'paper-order-1';
    for (const account of accounts) {
      // Account zero uses deterministic simulator time, while account one
      // uses the configured live PAPER stream and real lifecycle timestamps.
      // A wall-clock fixture opened in 2026 cannot close on the simulator's
      // 2024 epoch and MUST be rejected by the exact durable receipt check.
      const paperOpenedAt =
        account.id === accounts[0].id
          ? new DeterministicPaperClock().now().toISOString()
          : openedAt;
      // Seed a protected simulated position as a pre-existing fixture, not an
      // order placement. All durable economics match the simulator snapshot.
      await db.query(
        `INSERT INTO trading.trading_sessions(id,user_id,broker_connection_id,logical_account_key,status,execution_mode,opening_balance,peak_equity,account_currency)
        VALUES($1,$2,$3,$4,'ACTIVE','PAPER_ONLY',10000,10000,'USD')`,
        [account.session, account.user, account.id, logicalKey],
      );
      await db.query(
        `INSERT INTO trading.trades(id,user_id,broker_connection_id,trading_session_id,logical_account_key,account_currency,idempotency_key,instrument,direction,lot_size,fill_price,stop_loss,take_profit,status,external_order_id,external_position_id,opened_at)
        VALUES($1,$2,$3,$4,$5,'USD',$6,'EURUSD','BUY',0.05,1.1,0.9,1.5,'OPEN',$7,$7,$8)`,
        [
          account.trade,
          account.user,
          account.id,
          account.session,
          logicalKey,
          account.key,
          positionId,
          paperOpenedAt,
        ],
      );
      const pos = {
        positionId,
        dedupeKey: account.key,
        comment: 'synthetic-fixture',
        instrument: 'EURUSD',
        direction: 'BUY',
        units: '5000',
        lotSize: '0.05',
        entryPrice: '1.1',
        stopLoss: '0.9',
        takeProfit: '1.5',
        openedAt: paperOpenedAt,
      };
      const order = {
        providerOrderId: positionId,
        clientOrderId: account.key,
        status: 'FILLED',
        instrument: 'EURUSD',
        direction: 'BUY',
        requestedQuantity: '0.05',
        filledQuantity: '0.05',
        avgFillPrice: '1.1',
        orderKind: 'MARKET',
        limitPrice: null,
        stopPrice: null,
        timeInForce: 'GTC',
        placedAt: paperOpenedAt,
        updatedAt: paperOpenedAt,
      };
      const fill = {
        success: true,
        externalOrderId: positionId,
        filledPrice: '1.1',
        filledQuantity: '0.05',
        filledAt: paperOpenedAt,
        status: 'FILLED',
        brokerMessage: 'synthetic recovered fixture',
      };
      const state = {
        ...baseState,
        orderCounter: 1,
        positions: [pos],
        orderStates: [[positionId, order]],
        resultsByDedupeKey: [[account.key, fill]],
      };
      await db.query('UPDATE broker.paper_broker_states SET state=$2 WHERE connection_id=$1', [
        account.id,
        JSON.stringify(state),
      ]);
    }
    // A worker has one explicit private IPC lane. Independent account
    // transfers may be scheduled separately but requests to one child must
    // not overlap. The prior fixture incorrectly issued two simultaneous
    // proof requests to the same worker.
    const snapshots: Awaited<ReturnType<ManagedWorkerClient['readExposure']>>[] = [];
    for (const account of accounts)
      snapshots.push(await clients[0].readOwnedExposure(account.id, account.user, 1));
    console.log('MANAGED_FULL_NEST_PAPER_OWNED_PROOFS_OK');
    assert.equal(oldIngress.host, '127.0.0.1');
    await assertUserViews(oldIngress.port, accounts[1]);
    assert.equal((await request(oldIngress.port, 'execution/positions/open')).response.status, 401);
    assert.equal(
      (
        await request(
          oldIngress.port,
          'execution/positions/open',
          accessTokenFor(accounts[1].user, 'refresh'),
        )
      ).response.status,
      401,
    );
    assert.equal(
      (
        await request(
          oldIngress.port,
          'trading/sessions/' + accounts[1].session,
          accessTokenFor(accounts[0].user),
        )
      ).response.status,
      404,
    );
    const oldSocket = await connectRealtime(oldIngress.port, accounts[1]);
    sockets.push(oldSocket);

    assert.ok(snapshots.every((p) => p.positionCount === 1));
    // Persist a busy orchestration claim on the first account; this must
    // never prevent another customer's independent protected handover.
    const hold = randomUUID();
    assert.equal(
      (
        await db.query('SELECT trading.begin_account_runtime_work($1,$2,1,$3) AS result', [
          accounts[0].id,
          identities[0].instanceId,
          hold,
        ])
      ).rows[0].result,
      true,
    );
    assert.deepEqual(
      await supervisor.transfer(accounts[0].id, accounts[0].user, 1, clients[0], clients[1]),
      { status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' },
    );
    await clients[0].startPaper(accounts[1].id, 1);
    assert.deepEqual(
      await supervisor.transfer(accounts[1].id, accounts[1].user, 1, clients[0], clients[1]),
      { status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' },
    );
    const journalDir = join(root, 'journal');
    mkdirSync(journalDir, { mode: 0o700 });
    const rolloutId = randomUUID();
    const approvalNow = Date.now();
    const approval: ManagedRolloutApproval = {
      status: 'PROTECTED_MANAGED_ROLLOUT_APPROVED',
      plan: {
        rolloutId,
        predecessor: identities[0],
        candidate: identities[1],
        accounts: accounts.map((account, index) => ({
          connectionId: account.id,
          userId: account.user,
          generation: 1,
          paperStream: index === 1,
        })),
      },
      predecessorRelease: oldRoot,
      candidateRelease: root,
      databaseName: fixtureEnv.DB_NAME!,
      hostedRunId: '1',
      approvalRunId: '2',
      approvedAt: new Date(approvalNow - 100).toISOString(),
      expiresAt: new Date(approvalNow + 600000).toISOString(),
      backupVerifiedAt: new Date(approvalNow - 1000).toISOString(),
      backupSha256: 'c'.repeat(64),
      settingsSha256: 'd'.repeat(64),
      maintenanceRevision: 3,
      migrationLedgerSha256: migrationLedgerDigest(
        (
          await db.query(
            'SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name',
          )
        ).rows,
      ),
      paperStreamConnectionId: accounts[1].id,
    };
    const operatorArgs = {
      approval,
      controlDirectory: controlDir,
      journalDirectory: journalDir,
      config: {
        host: '127.0.0.1',
        port: Number(fixtureEnv.DB_PORT),
        database: fixtureEnv.DB_NAME,
        user: 'postgres',
        password: 'ci_disposable_password',
      },
    };
    assert.deepEqual(await runManagedRolloutOperator({ ...operatorArgs, execute: false }), {
      status: 'CHECKED_NOT_EXECUTED',
      accounts: 2,
    });
    assert.deepEqual(await runManagedRolloutOperator({ ...operatorArgs, execute: true }), {
      status: 'PARTIAL',
      verified: 1,
      deferred: 1,
    });
    console.log('MANAGED_FULL_NEST_OPERATOR_PREFLIGHT_AND_BATCH_OK');
    const moved = JSON.parse(
      readFileSync(join(journalDir, rolloutId + '-' + accounts[1].id + '.outcome.json'), 'utf8'),
    ).result;
    assert.equal(moved.status, 'OWNERSHIP_TRANSFERRED', 'Protected PAPER handover unverified');
    assert.equal(moved.generation, 2);
    assert.equal(moved.proof.positionCount, 1);
    assert.equal(moved.proof.digest, snapshots[1].digest);
    const deferredReceipt = JSON.parse(
      readFileSync(join(journalDir, rolloutId + '-' + accounts[0].id + '.outcome.json'), 'utf8'),
    ).result;
    assert.deepEqual(deferredReceipt, { status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' });
    console.log('MANAGED_FULL_NEST_OPERATOR_BATCH_DURABLE_PARTIAL_TRANSFER_OK');
    console.log('MANAGED_FULL_NEST_PAPER_PARTIAL_TRANSFER_OK');
    // Lose the supervisor transport while candidate owns a protected
    // open PAPER position and an active session. A new connection to
    // the same process must recover read access without changing authority.
    nextControl.disconnect();
    nextControl = connectManagedWorkerSocket(controlDir, identities[1]);
    clients[1] = nextControl.client;
    await clients[1].waitReadReady();
    assert.equal(
      (await clients[1].readOwnedExposure(accounts[1].id, accounts[1].user, 2)).digest,
      snapshots[1].digest,
    );
    assert.equal(nextChild.exitCode, null);
    console.log('MANAGED_FULL_NEST_PRIVATE_CONTROL_RECONNECT_PROTECTION_OK');
    const nextIngress = await clients[1].openIngress(0);
    assert.equal(nextIngress.host, '127.0.0.1');
    assert.notEqual(nextIngress.port, oldIngress.port);
    let unexpectedIpcReply = false;
    nextChild.on('message', () => {
      unexpectedIpcReply = true;
    });
    assert.equal(nextChild.connected, true);
    await new Promise<void>((resolve, reject) =>
      nextChild.send(
        {
          ...identities[1],
          requestId: randomUUID(),
          action: 'DRAIN_INGRESS',
        },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    await delay(100);
    nextChild.disconnect();
    assert.equal(unexpectedIpcReply, false);
    await assertUserViews(nextIngress.port, accounts[1]);
    console.log('MANAGED_FULL_NEST_PM2_IPC_IGNORED_SOCKET_AUTHORITY_RETAINED_OK');

    // Account zero remains on the predecessor while the next HTTP ingress
    // is already available. A genuine internal AI candles request must be
    // served by the exact owner (not a new synthetic state on the candidate).
    const readPaperCandles = async (port: number, userId: string) => {
      const query = new URLSearchParams({
        userId,
        brokerConnectionId: accounts[0].id,
        instrument: 'EURUSD',
        timeframe: 'M5',
        limit: '10',
        advanceSimulation: 'false',
      });
      const response = await fetch(
        'http://127.0.0.1:' + port + '/api/v1/market-data/internal/ohlcv?' + query,
        {
          headers: { 'x-irexpro-internal-api-key': fixtureEnv.NESTJS_INTERNAL_API_KEY! },
          signal: AbortSignal.timeout(10000),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    const ownCandles = await readPaperCandles(oldIngress.port, accounts[0].user);
    const relayedCandles = await readPaperCandles(nextIngress.port, accounts[0].user);
    assert.equal(ownCandles.status, 200);
    assert.equal(relayedCandles.status, 200);
    assert.equal(relayedCandles.body.count, 10);
    assert.equal(relayedCandles.body.source, 'paper-broker');
    assert.deepEqual(
      relayedCandles.body.candles.map((c: { open: string; close: string }) => [c.open, c.close]),
      ownCandles.body.candles.map((c: { open: string; close: string }) => [c.open, c.close]),
    );
    assert.notEqual((await readPaperCandles(nextIngress.port, accounts[1].user)).status, 200);
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_broker_reads')).rows[0]
        .n,
      0,
    );
    console.log('MANAGED_FULL_NEST_OWNER_ROUTED_PAPER_MARKET_READ_OK');

    await Promise.all([
      assertUserViews(oldIngress.port, accounts[1]),
      assertUserViews(nextIngress.port, accounts[1]),
      assertUserViews(oldIngress.port, accounts[0]),
    ]);
    const wrongUser = await request(
      nextIngress.port,
      'execution/positions/open?brokerConnectionId=' + accounts[1].id,
      accessTokenFor(accounts[0].user),
    );
    assert.equal(wrongUser.response.status, 200);
    assert.deepEqual(wrongUser.body, []);
    const nextSocket = await connectRealtime(nextIngress.port, accounts[1]);
    sockets.push(nextSocket);
    console.log('MANAGED_FULL_NEST_AUTHENTICATED_HTTP_AND_REALTIME_ON_BOTH_WORKERS_OK');
    // The actual source worker publishes a mapped DomainEventBus event.
    // Both local and remote sockets must receive it exactly once, and only
    // the intended current user. A revoked socket on the other worker is
    // disconnected before delivery, not trusted because it joined earlier.
    const unrelated = await connectRealtime(oldIngress.port, accounts[0]);
    const unrelatedSource = await connectRealtime(nextIngress.port, accounts[0]);
    sockets.push(unrelated, unrelatedSource);
    const code = randomUUID();
    const received: string[] = [];
    const waitNotice = (socket: Socket, route: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error('Managed cross-worker notification missing: ' + route)),
          5000,
        );
        socket.on('system.notification', (payload) => {
          if (payload.code !== code) return;
          received.push(route);
          clearTimeout(timer);
          resolve();
        });
      });
    let leaked = false;
    unrelated.on('system.notification', (payload) => {
      if (payload.code === code) leaked = true;
    });
    const notices = Promise.all([waitNotice(oldSocket, 'old'), waitNotice(nextSocket, 'next')]);
    assert.equal(
      (await nextSocket.timeout(5000).emitWithAck('fixture:notification', { code })).status,
      'published',
    );
    await notices;
    await delay(200);
    assert.deepEqual(received.sort(), ['next', 'old']);
    assert.equal(leaked, false);

    // Fixture stimulus is explicitly test-only; no real user command is
    // authorized by this message. Revocation is a disposable identity update.
    const revokedCode = randomUUID();
    unrelated.on('system.notification', (payload) => {
      if (payload.code === revokedCode) leaked = true;
    });
    const revokedDisconnect = waitDisconnected(unrelated);
    await db.query('UPDATE identity.users SET session_version=session_version+1 WHERE id=$1', [
      accounts[0].user,
    ]);
    assert.equal(
      (
        await unrelatedSource
          .timeout(5000)
          .emitWithAck('fixture:notification', { code: revokedCode })
      ).status,
      'published',
    );
    assert.equal(await revokedDisconnect, 'io server disconnect');
    assert.equal(leaked, false);
    console.log('MANAGED_FULL_NEST_CROSS_WORKER_NOTIFICATION_REVOKED_AND_TENANT_SCOPE_OK');

    await assert.rejects(
      clients[0].readOwnedExposure(accounts[1].id, accounts[1].user, 1),
      /CONTROL_READ_UNAVAILABLE/,
    );
    assert.equal(
      (await clients[0].readOwnedExposure(accounts[0].id, accounts[0].user, 1)).positionCount,
      1,
    );
    assert.equal(
      (
        await db.query('SELECT trading.finish_account_runtime_work($1,$2,1,$3) AS result', [
          accounts[0].id,
          identities[0].instanceId,
          hold,
        ])
      ).rows[0].result,
      true,
    );
    const second = await supervisor.transfer(
      accounts[0].id,
      accounts[0].user,
      1,
      clients[0],
      clients[1],
    );
    assert.equal(second.status, 'OWNERSHIP_TRANSFERRED');
    const reversed = await supervisor.transferPaperStream(
      accounts[1].id,
      accounts[1].user,
      2,
      clients[1],
      clients[0],
    );
    assert.equal(
      reversed.status,
      'OWNERSHIP_TRANSFERRED',
      'Forward-generation rollback unverified',
    );
    assert.equal(reversed.generation, 3);
    assert.equal(reversed.proof.digest, snapshots[1].digest);
    await clients[0].stopPaper(accounts[1].id, 3);
    const streamEvents = (
      await db.query(
        'SELECT pid,event,socket_id FROM trading.fixture_paper_stream_events ORDER BY id',
      )
    ).rows;
    assert.deepEqual(
      streamEvents.map((e) => [e.pid, e.event]),
      [
        [children[0].pid, 'OPEN'],
        [children[0].pid, 'CLOSED'],
        [children[0].pid, 'OPEN'],
        [children[0].pid, 'CLOSED'],
        [children[1].pid, 'OPEN'],
        [children[1].pid, 'CLOSED'],
        [children[0].pid, 'OPEN'],
        [children[0].pid, 'CLOSED'],
      ],
    );
    assert.equal(
      new Set(streamEvents.filter((e) => e.event === 'OPEN').map((e) => e.socket_id)).size,
      4,
    );
    console.log('MANAGED_FULL_NEST_PAPER_STREAM_DRAIN_AND_FORWARD_ROLLBACK_OK');

    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.trading_sessions WHERE status='ACTIVE' AND authority_generation=1",
        )
      ).rows[0].n,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.trades WHERE status='OPEN' AND stop_loss=0.9 AND take_profit=1.5",
        )
      ).rows[0].n,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.account_runtime_work_claims WHERE status='OPEN'",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_operation_receipts'))
        .rows[0].n,
      0,
    );
    // An owner cannot retire while even one protected simulated account remains.
    for (const identity of identities)
      await assert.rejects(
        db.query('SELECT trading.retire_account_runtime_worker($1,$2)', [
          identity.instanceId,
          identity.sourceSha,
        ]),
        /still assigned/,
      );
    console.log('MANAGED_FULL_NEST_PROTECTED_PAPER_HANDOVER_AND_FORWARD_ROLLBACK_OK');
    // Native fake transport speaks the exact cTrader protocol through the
    // real client/session implementation and raw adapter proof generator.
    const nativeAccounts = (['LIVE', 'DEMO'] as const).map((mode, index) => ({
      id: randomUUID(),
      user: randomUUID(),
      trade: randomUUID(),
      session: randomUUID(),
      key: randomUUID(),
      mode,
      nativeId: 88001 + index,
      positionId: 99001 + index,
      syntheticToken: 'fixture-' + randomUUID(),
    }));
    const nativeFenceToken = randomUUID();
    const nativeFence = Number(
      (
        await db.query(
          "SELECT trading.acquire_maintenance_admission(3,$1,'managed-native-fixture-no-legacy-worker') AS revision",
          [nativeFenceToken],
        )
      ).rows[0].revision,
    );
    assert.equal(nativeFence, 4);
    for (const account of nativeAccounts) {
      const nativeKey = 'ctrader|pepperstone|' + account.nativeId;
      const credentials = encryption.encrypt({
        accountId: String(account.nativeId),
        apiKey: account.syntheticToken,
      });
      await db.query(
        "INSERT INTO identity.users(id,email,password_hash,status) VALUES($1,$2,'synthetic-fixture-no-login','ACTIVE')",
        [account.user, account.user + '@example.invalid'],
      );
      await db.query(
        `INSERT INTO broker.broker_connections (id,user_id,broker_id,broker_name,account_id,account_type,account_currency,status,credential_status,authorization_status,logical_account_key,provider_broker_identity,encrypted_credentials,credential_iv,credential_tag,encryption_key_id)
        VALUES($1,$2,'pepperstone-ctrader','Synthetic Pepperstone',$3,$4,'USD','CONNECTED','VERIFIED','ACTIVE',$5,'pepperstone',$6,$7,$8,$9)`,
        [
          account.id,
          account.user,
          String(account.nativeId),
          account.mode,
          nativeKey,
          credentials.ciphertext,
          credentials.iv,
          credentials.tag,
          credentials.keyId,
        ],
      );
      await db.query(
        "INSERT INTO trading.fixture_native_provider_accounts VALUES($1,$2,$3,'[]','[]')",
        [account.nativeId, account.mode, account.syntheticToken],
      );
      const flat = await clients[0].readExposure(account.id, account.user);
      assert.equal(flat.positionCount, 0);
      await directory.bootstrapFlatAccount(
        account.id,
        { revision: nativeFence, token: nativeFenceToken },
        () => clients[0].readExposure(account.id, account.user),
      );
    }
    // The earlier atomic commissioning assigned global ownership; this
    // second synthetic-only native cohort must not replace or restart it.
    assert.deepEqual(
      (
        await db.query(
          'SELECT owner_instance,owner_source_sha,generation::text FROM trading.account_runtime_control_plane WHERE id=1',
        )
      ).rows,
      [
        {
          owner_instance: identities[0].instanceId,
          owner_source_sha: identities[0].sourceSha,
          generation: '1',
        },
      ],
    );
    assert.equal(
      Number(
        (
          await db.query('SELECT trading.release_maintenance_admission($1,$2) AS revision', [
            nativeFence,
            nativeFenceToken,
          ])
        ).rows[0].revision,
      ),
      5,
    );
    for (const account of nativeAccounts) {
      const nativeKey = 'ctrader|pepperstone|' + account.nativeId;
      await db.query(
        `INSERT INTO trading.trading_sessions(id,user_id,broker_connection_id,logical_account_key,status,execution_mode,opening_balance,peak_equity,account_currency)
        VALUES($1,$2,$3,$4,'ACTIVE','FULL_AUTO',10000,10000,'USD')`,
        [account.session, account.user, account.id, nativeKey],
      );
      await db.query(
        `INSERT INTO trading.trades(id,user_id,broker_connection_id,trading_session_id,logical_account_key,account_currency,idempotency_key,instrument,direction,lot_size,fill_price,stop_loss,take_profit,status,external_order_id,external_position_id,opened_at)
        VALUES($1,$2,$3,$4,$5,'USD',$6,'EURUSD','BUY',0.05,1.1,0.9,1.5,'OPEN',$7,$7,$8)`,
        [
          account.trade,
          account.user,
          account.id,
          account.session,
          nativeKey,
          account.key,
          String(account.positionId),
          openedAt,
        ],
      );
      const position = {
        positionId: account.positionId,
        tradeData: {
          symbolId: 1,
          volume: 500000,
          tradeSide: 1,
          openTimestamp: Date.parse(openedAt),
        },
        positionStatus: 1,
        swap: 0,
        price: 1.1,
        stopLoss: 0.9,
        takeProfit: 1.5,
        usedMargin: 0,
        moneyDigits: 2,
        trailingStopLoss: false,
        guaranteedStopLoss: false,
      };
      await db.query(
        'UPDATE trading.fixture_native_provider_accounts SET positions=$2 WHERE account_id=$1',
        [account.nativeId, JSON.stringify([position])],
      );
    }
    console.log('MANAGED_FULL_NEST_NATIVE_PROTECTED_FIXTURES_READY');
    const [nativeLive, nativeDemo] = nativeAccounts;
    const nativeProofs = await Promise.all([
      clients[0].readOwnedExposure(nativeLive.id, nativeLive.user, 1),
      clients[1].readExposure(nativeLive.id, nativeLive.user),
    ]);
    assert.equal(nativeProofs[0].positionCount, 1);
    assert.equal(nativeProofs[0].digest, nativeProofs[1].digest);
    // A pending order in a distinct DEMO account is intentionally uncertified;
    // it must remain safely on its predecessor, not delay LIVE migration.
    await db.query(
      'UPDATE trading.fixture_native_provider_accounts SET working_orders=$2 WHERE account_id=$1',
      [nativeDemo.nativeId, JSON.stringify([{ orderId: 77701 }])],
    );
    const deferred = await supervisor.transfer(
      nativeDemo.id,
      nativeDemo.user,
      1,
      clients[0],
      clients[1],
    );
    assert.equal(deferred.status, 'DEFERRED');
    assert.equal(
      (await directory.route(nativeDemo.user, nativeDemo.id))?.instanceId,
      identities[0].instanceId,
    );
    const liveMoved = await supervisor.transfer(
      nativeLive.id,
      nativeLive.user,
      1,
      clients[0],
      clients[1],
    );
    assert.equal(liveMoved.status, 'OWNERSHIP_TRANSFERRED');
    assert.equal(liveMoved.proof.digest, nativeProofs[0].digest);
    assert.equal(liveMoved.proof.positionCount, 1);
    await assert.rejects(
      clients[0].readOwnedExposure(nativeLive.id, nativeLive.user, 1),
      /CONTROL_READ_UNAVAILABLE/,
    );
    await db.query(
      "UPDATE trading.fixture_native_provider_accounts SET working_orders='[]' WHERE account_id=$1",
      [nativeDemo.nativeId],
    );
    const demoProof = await clients[0].readOwnedExposure(nativeDemo.id, nativeDemo.user, 1);
    const demoMoved = await supervisor.transfer(
      nativeDemo.id,
      nativeDemo.user,
      1,
      clients[0],
      clients[1],
    );
    assert.equal(demoMoved.status, 'OWNERSHIP_TRANSFERRED');
    assert.equal(demoMoved.proof.digest, demoProof.digest);
    const liveBack = await supervisor.transfer(
      nativeLive.id,
      nativeLive.user,
      2,
      clients[1],
      clients[0],
    );
    assert.equal(liveBack.status, 'OWNERSHIP_TRANSFERRED');
    assert.equal(liveBack.generation, 3);
    assert.equal(liveBack.proof.digest, nativeProofs[0].digest);
    // Provider proof must be independently authenticated through distinct
    // transport identities on both real application PIDs, not a cached read.
    for (const account of nativeAccounts) {
      const observations = (
        await db.query(
          `SELECT pid,mode,count(DISTINCT transport_id)::int AS transports
        FROM trading.fixture_native_provider_observations WHERE account_id=$1 AND payload_type=2124 AND accepted GROUP BY pid,mode`,
          [account.nativeId],
        )
      ).rows;
      assert.equal(observations.length, 2);
      assert.ok(
        observations.every(
          (row) =>
            row.mode === account.mode &&
            row.transports >= 2 &&
            children.some((child) => child.pid === row.pid),
        ),
      );
    }
    assert.equal(
      (
        await db.query(`SELECT count(*)::int n FROM trading.fixture_native_provider_observations p
      WHERE p.payload_type=2124 AND p.accepted AND (
        NOT EXISTS(SELECT 1 FROM trading.fixture_native_provider_observations a WHERE a.transport_id=p.transport_id AND a.pid=p.pid AND a.payload_type=2100 AND a.accepted AND a.id<p.id)
        OR NOT EXISTS(SELECT 1 FROM trading.fixture_native_provider_observations a WHERE a.transport_id=p.transport_id AND a.pid=p.pid AND a.account_id=p.account_id AND a.payload_type=2102 AND a.accepted AND a.id<p.id))`)
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await db.query(`SELECT count(*)::int n FROM trading.fixture_native_provider_accounts
      WHERE jsonb_array_length(positions)=1 AND positions->0->>'stopLoss'='0.9'
      AND positions->0->>'takeProfit'='1.5' AND jsonb_array_length(working_orders)=0`)
      ).rows[0].n,
      2,
    );
    assert.equal(
      (
        await db.query(
          'SELECT count(*)::int n FROM trading.fixture_native_provider_observations WHERE payload_type IN (2106,2108,2109,2110,2111)',
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.trading_sessions WHERE status='ACTIVE' AND authority_generation=1",
        )
      ).rows[0].n,
      4,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.trades WHERE status='OPEN' AND stop_loss=0.9 AND take_profit=1.5",
        )
      ).rows[0].n,
      4,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.account_runtime_work_claims WHERE status='OPEN'",
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (await db.query('SELECT count(*)::int n FROM trading.account_runtime_operation_receipts'))
        .rows[0].n,
      0,
    );
    console.log('MANAGED_FULL_NEST_PROTECTED_CTRADER_LIVE_DEMO_FAKE_TRANSPORT_HANDOVER_OK');
    // An authenticated request arriving at the predecessor must close only
    // the intended PAPER position through its new owner. Nothing in the
    // cTrader fake transport permits a provider mutation.
    const closePaper = async (user: string, sessionVersion = 1) => {
      const response = await fetch(
        'http://127.0.0.1:' +
          oldIngress.port +
          '/api/v1/execution/positions/' +
          accounts[0].trade +
          '/close',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + accessTokenFor(user, 'access', sessionVersion) },
          signal: AbortSignal.timeout(20000),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    assert.ok((await closePaper(accounts[1].user)).status >= 400);
    // The notification test revoked this user's old JWT earlier. A freshly
    // authenticated token with the actual incremented version is mandatory.
    assert.equal((await closePaper(accounts[0].user)).status, 401);
    const manual = await closePaper(accounts[0].user, 2);
    assert.ok(
      [200, 201].includes(manual.status),
      'Managed PAPER manual close HTTP status ' + manual.status,
    );
    assert.equal(manual.body.id, accounts[0].trade);
    assert.equal(manual.body.status, 'CLOSED');
    assert.equal(
      (await clients[1].readOwnedExposure(accounts[0].id, accounts[0].user, 2)).positionCount,
      0,
    );
    assert.equal(
      (await clients[0].readOwnedExposure(accounts[1].id, accounts[1].user, 3)).positionCount,
      1,
    );
    const closeReceipt = () =>
      db.query(
        `SELECT r.status,r.resource_kind,r.owner_instance,r.generation::text,o.status AS order_status
         FROM trading.account_runtime_operation_receipts r
         JOIN trading.orders o ON o.id=r.bound_order_id
         WHERE r.broker_connection_id=$1`,
        [accounts[0].id],
      );
    const expectedReceipt = [
      {
        status: 'SETTLED',
        resource_kind: 'PAPER_CLOSE',
        owner_instance: identities[1].instanceId,
        generation: '2',
        order_status: 'FILLED',
      },
    ];
    assert.deepEqual((await closeReceipt()).rows, expectedReceipt);
    assert.deepEqual(
      (
        await db.query(
          'SELECT sender_instance,recipient_instance,generation::text,status FROM trading.account_runtime_manual_close_commands WHERE trade_id=$1',
          [accounts[0].trade],
        )
      ).rows,
      [
        {
          sender_instance: identities[0].instanceId,
          recipient_instance: identities[1].instanceId,
          generation: '2',
          status: 'COMPLETED',
        },
      ],
    );
    assert.ok((await closePaper(accounts[0].user, 2)).status >= 400);
    assert.deepEqual((await closeReceipt()).rows, expectedReceipt);
    console.log('MANAGED_FULL_NEST_OWNER_ROUTED_PAPER_MANUAL_CLOSE_OK');
    // Explicit HTTP/realtime drain is separate from owner retirement.
    // Transport closes without terminating protection, and the next worker
    // can still serve the same persisted records using the same JWT.
    const oldDisconnected = waitDisconnected(oldSocket);
    const [oldReason] = await Promise.all([oldDisconnected, clients[0].drainIngress()]);
    assert.equal(oldReason, 'transport close');
    assert.equal(
      (await clients[0].readOwnedExposure(accounts[1].id, accounts[1].user, 3)).positionCount,
      1,
    );
    await assertUserViews(nextIngress.port, accounts[1]);
    await assert.rejects(
      request(oldIngress.port, 'trading/sessions/active', accessTokenFor(accounts[1].user)),
    );
    const nextDisconnected = waitDisconnected(nextSocket);
    const [nextReason] = await Promise.all([nextDisconnected, clients[1].drainIngress()]);
    assert.equal(nextReason, 'transport close');
    assert.equal(
      (await clients[1].readOwnedExposure(accounts[0].id, accounts[0].user, 2)).positionCount,
      0,
    );
    console.log('MANAGED_FULL_NEST_PRIVATE_INGRESS_DRAIN_PROTECTION_RETAINED_OK');
    // The global producer/maintenance role is shared separately from trading
    // ownership. Starting it requires exact persisted generation.
    const heldJobKey = 'irexpro:managed-control-plane:trade-entry-path-forensics:v1';
    // Separate physical session holds a real global job lock, forcing a
    // definitive SQL rollback after local jobs drain. Exact predecessor
    // generation resumes and can later transfer without poisoning its IPC.
    assert.equal(
      (
        await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [
          heldJobKey,
        ])
      ).rows[0].locked,
      true,
    );
    try {
      assert.equal(await clients[0].transferGlobal(identities[1], 1), null);
      assert.deepEqual(
        (
          await db.query(
            'SELECT owner_instance,generation::text FROM trading.account_runtime_control_plane WHERE id=1',
          )
        ).rows,
        [{ owner_instance: identities[0].instanceId, generation: '1' }],
      );
    } finally {
      assert.equal(
        (
          await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released', [
            heldJobKey,
          ])
        ).rows[0].released,
        true,
      );
    }
    assert.equal(await clients[0].transferGlobal(identities[1], 1), 2);
    await clients[1].startGlobal();
    assert.deepEqual(
      (
        await db.query(
          'SELECT owner_instance,generation::text FROM trading.account_runtime_control_plane WHERE id=1',
        )
      ).rows,
      [{ owner_instance: identities[1].instanceId, generation: '2' }],
    );
    assert.equal(
      (await clients[0].readOwnedExposure(accounts[1].id, accounts[1].user, 3)).positionCount,
      1,
    );
    assert.equal(
      (await clients[1].readOwnedExposure(accounts[0].id, accounts[0].user, 2)).positionCount,
      0,
    );
    // Reverse by advancing the generation, not by resurrecting a former one.
    assert.equal(await clients[1].transferGlobal(identities[0], 2), 3);
    await clients[0].startGlobal();
    assert.deepEqual(
      (
        await db.query(
          'SELECT owner_instance,generation::text FROM trading.account_runtime_control_plane WHERE id=1',
        )
      ).rows,
      [{ owner_instance: identities[0].instanceId, generation: '3' }],
    );
    console.log('MANAGED_FULL_NEST_GLOBAL_ROLE_DRAIN_DEFER_TRANSFER_AND_FORWARD_ROLLBACK_OK');

    // Disposable fixture teardown ONLY. No production runtime may mark an
    // account retired this way. All protected position evidence is verified
    // before discarding the synthetic ownership, allowing safe worker exit.
    await db.query(
      "UPDATE trading.account_runtime_ownership SET phase='RETIRED' WHERE broker_connection_id=ANY($1::uuid[])",
      [[...accounts, ...nativeAccounts].map((account) => account.id)],
    );
    await db.query('DELETE FROM trading.account_runtime_control_plane WHERE id=1'); // disposable fixture only
    await Promise.all(clients.map((client) => client.retire()));
    await Promise.all(children.map(exited));
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM trading.account_runtime_workers WHERE state='RETIRED'",
        )
      ).rows[0].n,
      2,
    );
    console.log('MANAGED_FULL_NEST_READ_READY_AND_RETIREMENT_OK');
  } finally {
    for (const socket of sockets) socket.disconnect();
    // Synthetic CI children only; never terminate a production runtime.
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await db.end();
    rmSync(root, { recursive: true, force: true });
  }
}
void run().catch((error) => {
  console.error(
    'Disposable managed app rehearsal failed:',
    error instanceof Error ? error.message : 'unknown',
  );
  process.exitCode = 1;
});
