import { ManagedControlPlaneCycle } from './managed-control-plane-cycle';

const session = (acquired: boolean, released = true) => ({
  connect: jest.fn().mockResolvedValue(undefined),
  end: jest.fn().mockResolvedValue(undefined),
  query: jest
    .fn()
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ acquired }] })
    .mockResolvedValueOnce({ rows: [{ released }] }),
});
describe('managed global maintenance cycle', () => {
  it('uses a dedicated session and does not run work unless lock acquired', async () => {
    const pg = session(false);
    const run = jest.fn();
    expect(await new ManagedControlPlaneCycle(() => pg).tryRun('broker-link-outbox', run)).toBe(
      false,
    );
    expect(run).not.toHaveBeenCalled();
    expect(pg.end).toHaveBeenCalledTimes(1);
  });
  it('releases after awaited work even if the callback failed', async () => {
    const pg = session(true);
    const run = jest.fn().mockRejectedValue(new Error('fixture failed'));
    await expect(
      new ManagedControlPlaneCycle(() => pg).tryRun('execution-expiry', run),
    ).rejects.toThrow('fixture failed');
    expect(pg.query.mock.calls[2][0]).toContain('pg_advisory_unlock');
    expect(pg.end).toHaveBeenCalledTimes(1);
  });
  it('closes the session and reports uncertainty if unlocking fails', async () => {
    const pg = session(true, false);
    await expect(
      new ManagedControlPlaneCycle(() => pg).tryRun('execution-expiry', async () => undefined),
    ).rejects.toThrow();
    expect(pg.end).toHaveBeenCalledTimes(1);
  });
});

import { ManagedControlPlaneComposition } from './managed-control-plane-composition';

describe('managed global control-plane lifecycle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  it('runs each DB-only job through a separate lock and drains before stop', async () => {
    let finish!: () => void;
    const sweep = jest.fn(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    const expiry = jest.fn().mockResolvedValue(undefined);
    const gate = {
      tryRun: jest.fn(async (_job, work) => {
        await work();
        return true;
      }),
    };
    const composition = new ManagedControlPlaneComposition(
      gate as unknown as ManagedControlPlaneCycle,
      sweep,
      expiry,
    );
    expect(gate.tryRun).not.toHaveBeenCalled();
    composition.startAfterLegacyDrain();
    expect(() => composition.startAfterLegacyDrain()).toThrow();
    await jest.advanceTimersByTimeAsync(0);
    expect(gate.tryRun.mock.calls.map((c) => c[0])).toEqual([
      'broker-link-outbox',
      'execution-expiry',
    ]);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(expiry).toHaveBeenCalledTimes(2);
    let stopped = false;
    const stopping = composition.stop().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(60000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await jest.advanceTimersByTimeAsync(60000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(expiry).toHaveBeenCalledTimes(2);
  });
});

it('starts each of eleven research jobs on its original staggered cadence behind its own gate', async () => {
  const { RESEARCH_CADENCES, RESEARCH_START_DELAYS } = await import('./managed-research-fence');
  jest.useFakeTimers();
  const gate = {
    tryRun: jest.fn(async (_job, work) => {
      await work();
      return true;
    }),
  };
  const research = Object.fromEntries(
    Object.keys(RESEARCH_CADENCES).map((key) => [key, jest.fn().mockResolvedValue(undefined)]),
  ) as unknown as Record<keyof typeof RESEARCH_CADENCES, jest.Mock>;
  const composition = new ManagedControlPlaneComposition(
    gate as never,
    jest.fn().mockResolvedValue(undefined),
    jest.fn().mockResolvedValue(undefined),
    () => {},
    research,
  );
  try {
    composition.startAfterLegacyDrain();
    await jest.advanceTimersByTimeAsync(9999);
    expect(gate.tryRun).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(research['post-entry-protection-shadow']).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(51000);
    for (const job of Object.keys(
      RESEARCH_START_DELAYS,
    ) as (keyof typeof RESEARCH_START_DELAYS)[]) {
      expect(gate.tryRun.mock.calls.filter((c) => c[0] === job)).toHaveLength(1);
      expect(research[job]).toHaveBeenCalledTimes(1);
    }
    await jest.advanceTimersByTimeAsync(9000);
    expect(research['post-entry-protection-shadow']).toHaveBeenCalledTimes(2);
    expect(research['m1-delayed-entry-parity']).toHaveBeenCalledTimes(1);
  } finally {
    await composition.stop();
    jest.useRealTimers();
  }
});
