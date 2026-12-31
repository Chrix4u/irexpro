import { randomUUID } from 'node:crypto';
import { ManagedRolloutBatch, type RolloutPlan } from './managed-rollout-batch';

describe('operator-managed rolling account batch', () => {
  const old = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };
  const next = { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) };
  const plan: RolloutPlan = {
    rolloutId: randomUUID(),
    predecessor: old,
    candidate: next,
    accounts: Array.from({ length: 3 }, () => ({
      connectionId: randomUUID(),
      userId: randomUUID(),
      generation: 1,
      paperStream: false,
    })),
  };
  function fixture() {
    const journal = {
      begin: jest.fn(async () => undefined),
      finish: jest.fn(async () => undefined),
    };
    const lock = { withLock: jest.fn(async (run: () => Promise<unknown>) => run()) };
    const execute = jest.fn();
    const gate = jest.fn(async () => undefined);
    return {
      journal,
      lock,
      execute,
      gate,
      batch: new ManagedRolloutBatch(lock as never, journal, gate, execute),
    };
  }
  it('deferred customer does not block others; journals before each transfer', async () => {
    const f = fixture();
    f.execute
      .mockResolvedValueOnce({ status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' })
      .mockResolvedValue({
        status: 'OWNERSHIP_TRANSFERRED',
        generation: 2,
        proof: {
          digest: 'c'.repeat(64),
          positionCount: 1,
          credentialGeneration: 1,
          observedAt: new Date(),
        },
      });
    const result = await f.batch.run(plan);
    expect(result.status).toBe('PARTIAL');
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(f.journal.begin).toHaveBeenCalledTimes(3);
    expect(f.journal.finish).toHaveBeenCalledTimes(3);
    expect(f.journal.begin.mock.invocationCallOrder[0]).toBeLessThan(
      f.execute.mock.invocationCallOrder[0],
    );
  });
  it('unknown transfer stops batch and never retries or retires predecessor', async () => {
    const f = fixture();
    f.execute.mockResolvedValueOnce({ status: 'TRANSFERRED_VERIFICATION_HELD', generation: 2 });
    expect((await f.batch.run(plan)).status).toBe('HELD');
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.journal.finish).toHaveBeenCalledTimes(1);
  });
  it('unconfirmed journal start, gate or lock never dispatches transfer', async () => {
    const f = fixture();
    f.journal.begin.mockRejectedValueOnce(Error('write failed'));
    expect((await f.batch.run(plan)).status).toBe('HELD');
    expect(f.execute).not.toHaveBeenCalled();
    f.gate.mockRejectedValueOnce(Error('approval unavailable'));
    expect((await f.batch.run(plan)).status).toBe('HELD');
    expect(f.execute).not.toHaveBeenCalled();
    f.lock.withLock.mockResolvedValueOnce(null);
    expect((await f.batch.run(plan)).status).toBe('HELD');
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('refuses duplicate accounts and mismatched rollout generation', async () => {
    const f = fixture();
    expect(
      (await f.batch.run({ ...plan, accounts: [plan.accounts[0], plan.accounts[0]] })).status,
    ).toBe('HELD');
    expect(f.execute).not.toHaveBeenCalled();
    f.execute.mockResolvedValueOnce({ status: 'OWNERSHIP_TRANSFERRED', generation: 42, proof: {} });
    expect((await f.batch.run(plan)).status).toBe('HELD');
    expect(f.execute).toHaveBeenCalledTimes(1);
  });
});
