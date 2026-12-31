import { ManagedPaperStreamLifetime } from './managed-paper-stream-lifetime';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('managed public PAPER stream lifetime', () => {
  const claim = { connectionId: 'paper', generation: 4, workId: 'work' };
  const operations = () => ({
    beginAccountWork: jest.fn().mockResolvedValue(claim),
    requirePaperStreamBinding: jest.fn().mockResolvedValue(undefined),
    runClaimedAccountWork: jest.fn(async (_claim, run) => run()),
    finishAccountWork: jest.fn().mockResolvedValue(undefined),
  });
  it('rejects a candidate before any socket and forbids concurrent starts', async () => {
    const op = operations();
    const gate = new ManagedPaperStreamLifetime(op as never);
    const start = jest.fn();
    const stop = jest.fn();
    op.beginAccountWork.mockRejectedValueOnce(new Error('not owner'));
    await expect(gate.start('paper', 'owner', 4, start, stop)).rejects.toThrow('not owner');
    expect(start).not.toHaveBeenCalled();
    await gate.start('paper', 'owner', 4, start, stop);
    await expect(gate.start('paper', 'owner', 4, start, stop)).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
    expect(op.finishAccountWork).not.toHaveBeenCalled();
    await gate.stop();
    expect(op.finishAccountWork).toHaveBeenCalledWith(claim);
  });
  it('pins the account until actual socket closure and in-flight work, with no new callbacks during drain', async () => {
    const op = operations();
    const gate = new ManagedPaperStreamLifetime(op as never);
    const task = deferred();
    const socketClosed = deferred();
    let closeListener!: () => void;
    const socket = {
      readyState: 1,
      close: jest.fn(() => {
        socket.readyState = 2;
      }),
      addEventListener: jest.fn((_type, listener) => {
        closeListener = listener;
      }),
    };
    await gate.start(
      'paper',
      'owner',
      4,
      async () => {
        gate.trackSocket(socket as never);
        gate.trackTask(task.promise);
      },
      async () => {
        socket.close();
        await socketClosed.promise;
      },
    );
    expect(gate.acceptsCallbacks).toBe(true);
    const stopping = gate.stop();
    expect(gate.acceptsCallbacks).toBe(false);
    socketClosed.resolve();
    task.resolve();
    await Promise.resolve();
    expect(op.finishAccountWork).not.toHaveBeenCalled();
    socket.readyState = 3;
    closeListener();
    await stopping;
    expect(op.finishAccountWork).toHaveBeenCalledTimes(1);
    expect(gate.hasPendingSockets).toBe(false);
  });
  it('rejects wrong provider/user binding, without launching any stream', async () => {
    const op = operations();
    op.requirePaperStreamBinding.mockRejectedValueOnce(new Error('wrong binding'));
    const gate = new ManagedPaperStreamLifetime(op as never);
    const start = jest.fn();
    await expect(gate.start('paper', 'wrong', 4, start, jest.fn())).rejects.toThrow(
      'wrong binding',
    );
    expect(start).not.toHaveBeenCalled();
    expect(op.finishAccountWork).toHaveBeenCalledWith(claim);
  });
});

it('does not open a connection if stop arrives during account admission', async () => {
  let admit!: () => void;
  const pending = new Promise<void>((resolve) => {
    admit = resolve;
  });
  const runtime = {
    beginAccountWork: jest.fn(async () => {
      await pending;
      return { connectionId: 'paper', generation: 1, workId: 'work' };
    }),
    requirePaperStreamBinding: jest.fn(),
    finishAccountWork: jest.fn(),
  };
  const gate = new ManagedPaperStreamLifetime(runtime as never);
  const launch = jest.fn();
  const started = gate.start('paper', 'user', 1, launch, jest.fn());
  const stopping = gate.stop();
  admit();
  await Promise.all([started, stopping]);
  expect(launch).not.toHaveBeenCalled();
  expect(runtime.finishAccountWork).toHaveBeenCalledTimes(1);
});
