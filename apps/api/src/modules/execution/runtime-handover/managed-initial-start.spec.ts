import { randomUUID } from 'node:crypto';
import { startCommissionedManagedRuntime } from './managed-initial-start';
import type { InitialCommissioningPlan } from './managed-initial-commissioning';

describe('initial global and ingress start while admission remains fenced', () => {
  const plan: InitialCommissioningPlan = {
    identity: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
    fence: { revision: 2, token: randomUUID() },
    accounts: [{ connectionId: randomUUID(), userId: randomUUID() }],
  };
  function fixture() {
    const query = jest.fn(async () => ({ rows: [{ result: true }] }));
    const worker = {
      identity: plan.identity,
      readOwnedExposure: jest.fn(async () => ({
        digest: 'a'.repeat(64),
        positionCount: 0,
        credentialGeneration: 1,
        observedAt: new Date(),
      })),
      startGlobal: jest.fn(async () => undefined),
      startPaper: jest.fn(async () => undefined),
      openIngress: jest.fn(async () => ({ host: '127.0.0.1' as const, port: 3010 })),
    };
    return { db: { query }, worker };
  }
  it('starts only approved existing roles and ingress under exact fence', async () => {
    const f = fixture();
    const result = await startCommissionedManagedRuntime(
      plan,
      3010,
      plan.accounts[0].connectionId,
      f.db,
      f.worker,
    );
    expect(result).toEqual({
      status: 'STARTED_FENCE_RETAINED',
      host: '127.0.0.1',
      port: 3010,
      accounts: 1,
    });
    expect(f.worker.startGlobal).toHaveBeenCalledTimes(1);
    expect(f.worker.startPaper).toHaveBeenCalledWith(plan.accounts[0].connectionId, 1);
    expect(f.worker.openIngress).toHaveBeenCalledWith(3010);
  });
  it('does not start roles when the fence or native flat proof is invalid', async () => {
    const f = fixture();
    f.db.query.mockResolvedValueOnce({ rows: [{ result: false }] });
    expect((await startCommissionedManagedRuntime(plan, 3010, null, f.db, f.worker)).status).toBe(
      'HELD',
    );
    expect(f.worker.startGlobal).not.toHaveBeenCalled();
  });
  it('does not open ingress or retry after an uncertain global start', async () => {
    const f = fixture();
    f.worker.startGlobal.mockRejectedValueOnce(Error('unknown'));
    expect((await startCommissionedManagedRuntime(plan, 3010, null, f.db, f.worker)).status).toBe(
      'HELD',
    );
    expect(f.worker.startGlobal).toHaveBeenCalledTimes(1);
    expect(f.worker.openIngress).not.toHaveBeenCalled();
  });
});
