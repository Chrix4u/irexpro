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
