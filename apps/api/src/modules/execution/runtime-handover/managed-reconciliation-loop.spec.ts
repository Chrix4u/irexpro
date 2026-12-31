import { ManagedReconciliationLoop } from './managed-reconciliation-loop';

describe('managed reconciliation loop', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('runs immediately and schedules only after completion, never overlaps', async () => {
    let finish!: () => void;
    const run = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    const loop = new ManagedReconciliationLoop(run, 60_000);
    loop.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(59_999);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await loop.stop();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('preserves start-to-start quote cadence without overlapping slow provider reads', async () => {
    let finish!: () => void;
    const run = jest
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => (finish = r)))
      .mockResolvedValue(undefined);
    const loop = new ManagedReconciliationLoop(run, 15000, () => {}, 1000);
    loop.start();
    await jest.advanceTimersByTimeAsync(10000);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(4999);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await loop.stop();
  });
  it('shutdown waits for in-flight work; duplicate start cannot restart during drain', async () => {
    let finish!: () => void;
    const run = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const loop = new ManagedReconciliationLoop(run, 60_000);
    loop.start();
    expect(() => loop.start()).toThrow();
    await jest.advanceTimersByTimeAsync(0);
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    expect(() => loop.start()).toThrow();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('contains failed cycles, reports them, and runs the next cycle without replay', async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(new Error('fixture failure'))
      .mockResolvedValue(undefined);
    const onError = jest.fn();
    const loop = new ManagedReconciliationLoop(run, 60_000, onError);
    loop.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    await loop.stop();
  });
});
