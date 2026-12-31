import { randomUUID } from 'node:crypto';
import {
  commissionManagedRuntime,
  type InitialCommissioningPlan,
} from './managed-initial-commissioning';

describe('one-time managed commissioning under the exact legacy drain fence', () => {
  const plan: InitialCommissioningPlan = {
    identity: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
    fence: { revision: 2, token: randomUUID() },
    accounts: [0, 1].map(() => ({ connectionId: randomUUID(), userId: randomUUID() })),
  };
  function fixture() {
    const proof = () => ({
      digest: 'b'.repeat(64),
      positionCount: 0,
      credentialGeneration: 1,
      observedAt: new Date(),
    });
    const rows = plan.accounts.map((a) => ({
      connection_id: a.connectionId,
      user_id: a.userId,
      broker_id: 'paper-broker',
    }));
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('maintenance_admission')) return { rows: [{ result: true }] };
      if (sql.includes('account_runtime_workers')) return { rows: [{ result: true }] };
      if (
        (sql.includes('account_runtime_ownership') ||
          sql.includes('account_runtime_control_plane')) &&
        sql.includes('count')
      )
        return { rows: [{ n: 0 }] };
      if (sql.includes('FROM broker.broker_connections')) return { rows };
      if (sql.includes('runtime_demo_stop_obligation_ids')) return { rows: [] };
      if (
        sql.includes('bootstrap_flat_account_runtime') ||
        sql.includes('enable_managed_control_plane')
      )
        return { rows: [{ result: true }] };
      return { rows: [] };
    });
    const worker = {
      identity: plan.identity,
      waitReadReady: jest.fn(async () => undefined),
      readExposure: jest.fn(async () => proof()),
      readOwnedExposure: jest.fn(async () => proof()),
    };
    const gate = jest.fn(async () => undefined);
    return { query, worker, gate, db: { query } };
  }
  it('all native flat proofs before any admission, one atomic transaction, no fence release', async () => {
    const f = fixture();
    const r = await commissionManagedRuntime(plan, f.db, f.worker, f.gate);
    expect(r).toEqual({ status: 'COMMISSIONED_FENCE_RETAINED', accounts: 2 });
    const statements = f.query.mock.calls.map(([sql]) => sql);
    expect(statements.filter((s) => s.includes('bootstrap_flat_account_runtime'))).toHaveLength(2);
    expect(statements.filter((s) => s.includes('enable_managed_control_plane'))).toHaveLength(1);
    expect(statements).toContain('COMMIT');
    expect(statements.some((s) => s.includes('release_maintenance_admission'))).toBe(false);
    expect(f.worker.readExposure).toHaveBeenCalledTimes(4);
    expect(f.worker.readOwnedExposure).toHaveBeenCalledTimes(2);
  });
  it('refuses nonflat exposure before any ownership write', async () => {
    const f = fixture();
    f.worker.readExposure.mockResolvedValueOnce({
      digest: 'b'.repeat(64),
      positionCount: 1,
      credentialGeneration: 1,
      observedAt: new Date(),
    });
    expect((await commissionManagedRuntime(plan, f.db, f.worker, f.gate)).status).toBe('HELD');
    expect(f.query.mock.calls.some(([s]) => s.includes('bootstrap_flat_account_runtime'))).toBe(
      false,
    );
  });
  it('rolls back all admissions on any SQL refusal, never retries', async () => {
    const f = fixture();
    const original = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (sql) => {
      if (sql.includes('enable_managed_control_plane')) throw Error('refused');
      return original(sql);
    });
    expect((await commissionManagedRuntime(plan, f.db, f.worker, f.gate)).status).toBe('HELD');
    expect(f.query.mock.calls.map(([s]) => s)).toContain('ROLLBACK');
    expect(f.query.mock.calls.map(([s]) => s)).not.toContain('COMMIT');
  });
});
