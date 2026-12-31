/** Exact compiled Nest worker boot against disposable, fully migrated CI
 * PostgreSQL and Redis. Deliberately no users, broker credentials, external
 * provider requests or trading actions. This proves real initial readiness
 * and clean retirement, not open-position acceptance. */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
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
import { EligibilityService } from '../../src/modules/users/eligibility.service';
import { computeProviderCatalogFingerprint } from '../../src/modules/execution-authority/shared-control-plane.bootstrap';
import { ManagedWorkerClient } from '../../src/modules/execution/runtime-handover/managed-worker-client';
import { verifyManagedWorkerLaunch } from '../../src/modules/execution/runtime-handover/managed-worker-launch';
import { AccountRuntimeWorkerDirectory } from '../../src/modules/execution/runtime-handover/account-runtime-worker-directory';
import { AccountHandoverCoordinator } from '../../src/modules/execution/runtime-handover/account-handover-coordinator';
import { PostgresHandoverStore } from '../../src/modules/execution/runtime-handover/postgres-handover-store';
import { ManagedRollingAccountHandover } from '../../src/modules/execution/runtime-handover/managed-rolling-account-handover';
import { CredentialEncryptionService } from '../../src/modules/broker/services/credential-encryption.service';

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
    mkdirSync(join(root, 'api'), { recursive: true });
    cpSync(resolve('dist'), join(root, 'api', 'dist'), { recursive: true });
    // Test fixture uses the installed CI dependencies, not an authenticated
    // package or production deployment directory.
    symlinkSync(realpathSync('node_modules'), join(root, 'api', 'node_modules'), 'dir');
    writeFileSync(join(root, 'SOURCE_SHA'), sha + '\n');
    writeFileSync(join(root, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE\n');
    const entry = join(root, 'api', 'dist', 'managed-worker.js');
    const identities = [
      { instanceId: randomUUID(), sourceSha: sha! },
      { instanceId: randomUUID(), sourceSha: sha! },
    ];
    const clients = identities.map((identity) => {
      const args = ['--managed-worker', identity.sourceSha, identity.instanceId];
      verifyManagedWorkerLaunch(args, entry, true);
      const child = fork(entry, args, {
        cwd: join(root, 'api'),
        env: fixtureEnv,
        execArgv: [],
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      children.push(child);
      return new ManagedWorkerClient(identity, child, 60000);
    });
    await Promise.all(clients.map((client) => client.waitReadReady()));
    assert.notEqual(clients[0].pid, clients[1].pid);
    assert.notEqual(clients[0].pid, process.pid);
    const rows = (
      await db.query(
        'SELECT instance_id,source_sha,state,heartbeat_at FROM trading.account_runtime_workers ORDER BY instance_id',
      )
    ).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.source_sha === sha && row.state === 'READ_READY'));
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
    const accounts = [0, 1].map(() => ({
      id: randomUUID(),
      user: randomUUID(),
      trade: randomUUID(),
      session: randomUUID(),
      key: randomUUID(),
    }));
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
    for (const account of accounts) {
      const flat = await clients[0].readExposure(account.id, account.user);
      assert.equal(flat.positionCount, 0);
      await directory.bootstrapFlatAccount(account.id, { revision: fence, token }, () =>
        clients[0].readExposure(account.id, account.user),
      );
    }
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
    const openedAt = new Date(Date.now() - 1000).toISOString(),
      positionId = 'paper-order-1';
    for (const account of accounts) {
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
          openedAt,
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
        openedAt,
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
        placedAt: openedAt,
        updatedAt: openedAt,
      };
      const fill = {
        success: true,
        externalOrderId: positionId,
        filledPrice: '1.1',
        filledQuantity: '0.05',
        filledAt: openedAt,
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
    const snapshots = await Promise.all(
      accounts.map((account) => clients[0].readOwnedExposure(account.id, account.user, 1)),
    );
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
    const moved = await supervisor.transfer(
      accounts[1].id,
      accounts[1].user,
      1,
      clients[0],
      clients[1],
    );
    assert.equal(moved.status, 'OWNERSHIP_TRANSFERRED', 'Protected PAPER handover unverified');
    assert.equal(moved.generation, 2);
    assert.equal(moved.proof.positionCount, 1);
    assert.equal(moved.proof.digest, snapshots[1].digest);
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
    const reversed = await supervisor.transfer(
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
    // Disposable fixture teardown ONLY. No production runtime may mark an
    // account retired this way. All protected position evidence is verified
    // before discarding the synthetic ownership, allowing safe worker exit.
    await db.query(
      "UPDATE trading.account_runtime_ownership SET phase='RETIRED' WHERE broker_connection_id=ANY($1::uuid[])",
      [accounts.map((account) => account.id)],
    );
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
