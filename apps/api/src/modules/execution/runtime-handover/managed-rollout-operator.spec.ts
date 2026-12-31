import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { migrationLedgerDigest, type ManagedRolloutApproval } from './managed-rollout-approval';
import { preflightManagedRollout, rolloutDatabaseConfig } from './managed-rollout-operator';

describe('managed operator preflight', () => {
  function fixture() {
    const now = Date.now();
    const ledger = [
      { timestamp: '1798800000000', name: 'CreateAccountRuntimeHandover1798800000000' },
    ];
    const approval: ManagedRolloutApproval = {
      status: 'PROTECTED_MANAGED_ROLLOUT_APPROVED',
      plan: {
        rolloutId: randomUUID(),
        predecessor: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
        candidate: { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) },
        accounts: [
          { connectionId: randomUUID(), userId: randomUUID(), generation: 1, paperStream: false },
        ],
      },
      predecessorRelease: '/srv/old',
      candidateRelease: '/srv/new',
      databaseName: 'irexpro_fixture',
      hostedRunId: '123',
      approvalRunId: '456',
      approvedAt: new Date(now - 100).toISOString(),
      expiresAt: new Date(now + 600000).toISOString(),
      backupVerifiedAt: new Date(now - 1000).toISOString(),
      backupSha256: 'c'.repeat(64),
      settingsSha256: 'd'.repeat(64),
      migrationLedgerSha256: migrationLedgerDigest(ledger),
      maintenanceRevision: 5,
      paperStreamConnectionId: null,
    };
    const config = {
      DB_NAME: approval.databaseName,
      DB_HOST: '127.0.0.1',
      DB_USER: 'fixture',
      DB_PASSWORD: 'fixture',
      DB_PORT: '5432',
      DB_SSL: 'false',
    };
    const state = {
      database: approval.databaseName,
      revision: '5',
      operator_token: null,
      ready: true,
      n: 0,
      generation: '1',
    };
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('current_database')) return { rows: [{ database: state.database }] };
      if (sql.includes('FROM migrations')) return { rows: ledger };
      if (sql.includes('maintenance_admission'))
        return { rows: [{ revision: state.revision, operator_token: state.operator_token }] };
      if (sql.includes('account_runtime_workers')) return { rows: [{ ready: state.ready }] };
      if (sql.includes('count(*)')) return { rows: [{ n: state.n }] };
      return {
        rows: [
          {
            owner_instance: approval.plan.predecessor.instanceId,
            owner_source_sha: approval.plan.predecessor.sourceSha,
            generation: state.generation,
            provider_kind: 'CTRADER',
          },
        ],
      };
    });
    return { approval, config, state, db: { query } as unknown as Client, query };
  }
  it('requires explicit matched local DB target and verified TLS when enabled', () => {
    const f = fixture();
    expect(rolloutDatabaseConfig(f.config, f.approval)).toMatchObject({
      database: f.approval.databaseName,
      ssl: false,
    });
    expect(rolloutDatabaseConfig({ ...f.config, DB_SSL: 'true' }, f.approval).ssl).toEqual({
      rejectUnauthorized: true,
    });
    expect(() => rolloutDatabaseConfig({ ...f.config, DB_NAME: 'other' }, f.approval)).toThrow();
    expect(() =>
      rolloutDatabaseConfig({ ...f.config, DB_HOST: 'example.com' }, f.approval),
    ).toThrow();
    expect(() => rolloutDatabaseConfig({ ...f.config, DB_PASSWORD: '' }, f.approval)).toThrow();
  });
  it('checks DB, migration, maintenance, worker and exact route with SELECT only', async () => {
    const f = fixture();
    await preflightManagedRollout(f.db, f.approval, true);
    expect(f.query.mock.calls.every(([sql]) => /^SELECT /.test(sql))).toBe(true);
    for (const [field, value] of [
      ['database', 'other'],
      ['revision', '6'],
      ['operator_token', 'held'],
      ['ready', false],
      ['n', 1],
      ['generation', '2'],
    ] as const) {
      const bad = fixture();
      Object.assign(bad.state, { [field]: value });
      await expect(preflightManagedRollout(bad.db, bad.approval, true)).rejects.toThrow();
    }
  });
});
