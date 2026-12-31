import { ManagedResearchFence } from './managed-research-fence';

describe('global shadow research generation fence', () => {
  const identity = { instanceId: 'worker', sourceSha: 'sha' };
  it('refuses unscoped and stale writes and only executes within an exact owner transaction', async () => {
    const fence = new ManagedResearchFence(identity);
    const manager = {
      query: jest
        .fn()
        .mockResolvedValueOnce([{ ready: 1 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
    };
    const db = { transaction: jest.fn(async (run) => run(manager)) };
    const write = () =>
      fence.write(
        db as never,
        'post-entry-minute1-telemetry',
        'INSERT INTO trading.post_entry_shadow_observations VALUES($1)',
        ['fixture'],
      );
    await expect(write()).rejects.toThrow();
    await fence.run('post-entry-minute1-telemetry', 1, write);
    expect(manager.query.mock.calls[0][0]).toContain('FOR SHARE OF c');
    expect(manager.query.mock.calls[0][1]).toEqual(['worker', 'sha', 1]);
    expect(manager.query.mock.calls[1][0]).toContain('INSERT');
    await expect(fence.run('post-entry-minute1-telemetry', 1, write)).rejects.toThrow();
    expect(manager.query).toHaveBeenCalledTimes(3);
    await expect(fence.run('profit-exit-alternatives', 1, write)).rejects.toThrow();
    expect(manager.query).toHaveBeenCalledTimes(3);
  });
  it('invalidates detached callbacks after the owning research cycle returns', async () => {
    const fence = new ManagedResearchFence(identity);
    let later!: () => void;
    const pending = new Promise<void>((resolve) => {
      later = resolve;
    });
    const db = { transaction: jest.fn() };
    let detached!: Promise<unknown>;
    await fence.run('post-entry-minute1-telemetry', 1, async () => {
      detached = pending.then(() =>
        fence.write(db as never, 'post-entry-minute1-telemetry', 'INSERT ...', []),
      );
    });
    later();
    await expect(detached).rejects.toThrow();
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
