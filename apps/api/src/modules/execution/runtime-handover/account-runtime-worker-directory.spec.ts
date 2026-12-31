import { randomUUID } from 'crypto';
import { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';

const worker = randomUUID(),
  account = randomUUID(),
  user = randomUUID(),
  token = randomUUID();
const sourceSha = 'a'.repeat(40);
describe('account runtime worker directory', () => {
  it('registration and heartbeat never bootstrap account ownership', async () => {
    const query = jest.fn().mockResolvedValue([{ result: true }]);
    const directory = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: worker, sourceSha },
    );
    await directory.registerReadReady();
    await directory.heartbeat();
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('register_account_runtime_worker'), [worker, sourceSha]],
      [expect.stringContaining('heartbeat_account_runtime_worker'), [worker, sourceSha]],
    ]);
  });
  it('routes only exact owned account and validated destination identity; does not guess on empty/stale state', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { owner_instance: worker, owner_source_sha: sourceSha, generation: '7' },
      ])
      .mockResolvedValueOnce([
        { owner_instance: 'bad', owner_source_sha: sourceSha, generation: '7' },
      ]);
    const directory = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: worker, sourceSha },
    );
    expect(await directory.route(user, account)).toBeNull();
    expect(await directory.route(user, account)).toEqual({
      instanceId: worker,
      sourceSha,
      generation: 7,
    });
    expect(await directory.route(user, account)).toBeNull();
    expect(query.mock.calls[0]).toEqual([
      expect.stringContaining('route_account_runtime_owner'),
      [user, account],
    ]);
  });
  it('bootstraps only with fresh independently read empty exposure and held exact fence credentials', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ result: true }]);
    const directory = new AccountRuntimeWorkerDirectory(
      { query },
      { instanceId: worker, sourceSha },
    );
    const observedAt = new Date(),
      digest = 'b'.repeat(64);
    const read = jest
      .fn()
      .mockResolvedValueOnce({ positionCount: 1, observedAt, digest })
      .mockResolvedValueOnce({ positionCount: 0, observedAt: new Date(Date.now() - 60000), digest })
      .mockResolvedValueOnce({ positionCount: 0, observedAt, digest, credentialGeneration: 0 });
    await expect(
      directory.bootstrapFlatAccount(account, { revision: 2, token }, read),
    ).rejects.toThrow();
    await expect(
      directory.bootstrapFlatAccount(account, { revision: 2, token }, read),
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
    await directory.bootstrapFlatAccount(account, { revision: 2, token }, read);
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('runtime_demo_stop_obligation_ids'), [account]],
      [
        expect.stringContaining('bootstrap_flat_account_runtime'),
        [account, worker, sourceSha, 2, token, digest, observedAt, 0, 0],
      ],
    ]);
  });
});
