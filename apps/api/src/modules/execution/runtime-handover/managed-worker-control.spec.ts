import { randomUUID } from 'node:crypto';
import { ManagedWorkerControl } from './managed-worker-control';

describe('private managed worker control', () => {
  const identity = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };
  const connectionId = randomUUID(),
    userId = randomUUID();
  const command = (action: Record<string, unknown>) => ({
    requestId: randomUUID(),
    ...identity,
    ...action,
  });
  const fixture = () => {
    const runtime = {
      startReadReady: jest.fn().mockResolvedValue(undefined),
      readExposureProof: jest.fn().mockResolvedValue({
        digest: 'b'.repeat(64),
        observedAt: new Date(),
        credentialGeneration: 2,
        positionCount: 1,
      }),
      readOwnedExposure: jest.fn().mockResolvedValue({
        digest: 'b'.repeat(64),
        observedAt: new Date(),
        credentialGeneration: 2,
        positionCount: 1,
      }),
      startPaperStreams: jest.fn().mockResolvedValue(undefined),
      stopPaperStreams: jest.fn().mockResolvedValue(undefined),
      retireAndStop: jest.fn().mockResolvedValue(undefined),
    };
    const control = {
      startOwned: jest.fn().mockResolvedValue(undefined),
      transferTo: jest.fn().mockResolvedValue(4),
    };
    const close = jest.fn().mockResolvedValue(undefined);
    const c = new ManagedWorkerControl(identity, runtime, control, close);
    return { c, runtime, control, close };
  };
  it('starts explicitly, then permits only strictly scoped proof requests without exposing raw provider data', async () => {
    const f = fixture(),
      read = command({ action: 'READ_EXPOSURE', connectionId, userId });
    expect(await f.c.handle(read)).toMatchObject({ ok: false });
    expect(f.runtime.readExposureProof).not.toHaveBeenCalled();
    await f.c.start();
    expect(f.runtime.startReadReady).toHaveBeenCalledTimes(1);
    expect(f.control.startOwned).not.toHaveBeenCalled();
    expect(await f.c.handle({ ...read, sourceSha: 'c'.repeat(40) })).toMatchObject({ ok: false });
    expect(await f.c.handle({ ...read, secret: 'unexpected' })).toMatchObject({ ok: false });
    expect(await f.c.handle(read)).toEqual({
      requestId: read.requestId,
      ...identity,
      ok: true,
      result: {
        digest: 'b'.repeat(64),
        observedAt: expect.any(String),
        credentialGeneration: 2,
        positionCount: 1,
      },
    });
    expect(f.runtime.readExposureProof).toHaveBeenCalledWith(connectionId, userId);
    expect(f.runtime.readExposureProof).toHaveBeenCalledTimes(1);
  });
  it('only returns owner-scoped proof for the exact generation and reports a safe read failure', async () => {
    const f = fixture();
    await f.c.start();
    const request = command({ action: 'READ_OWNED_EXPOSURE', connectionId, userId, generation: 4 });
    expect(await f.c.handle(request)).toMatchObject({ ok: true, result: { positionCount: 1 } });
    expect(f.runtime.readOwnedExposure).toHaveBeenCalledWith(connectionId, userId, 4);
    f.runtime.readOwnedExposure.mockRejectedValueOnce(Error('ownership changed'));
    expect(await f.c.handle(request)).toMatchObject({
      ok: false,
      code: 'CONTROL_READ_UNAVAILABLE',
    });
    expect(
      await f.c.handle(command({ action: 'READ_EXPOSURE', connectionId, userId })),
    ).toMatchObject({ ok: true });
  });
  it('explicitly controls private HTTP ingress and refuses retiring an undrained listener', async () => {
    const f = fixture();
    const ingress = {
      open: jest.fn().mockResolvedValue({ host: '127.0.0.1', port: 43210 }),
      drain: jest.fn().mockResolvedValue(undefined),
      assertRetirable: jest.fn(),
    };
    const control = new ManagedWorkerControl(identity, f.runtime, f.control, f.close, ingress);
    await control.start();
    expect(ingress.open).not.toHaveBeenCalled();
    expect(
      await control.handle(command({ action: 'OPEN_INGRESS', port: 0, host: '0.0.0.0' })),
    ).toMatchObject({ ok: false });
    expect(await control.handle(command({ action: 'OPEN_INGRESS', port: 0 }))).toMatchObject({
      ok: true,
      result: { host: '127.0.0.1', port: 43210 },
    });
    ingress.assertRetirable.mockImplementationOnce(() => {
      throw Error('ingress held');
    });
    expect(await control.handle(command({ action: 'RETIRE' }))).toMatchObject({ ok: false });
    expect(f.runtime.retireAndStop).not.toHaveBeenCalled();
    expect(await control.handle(command({ action: 'DRAIN_INGRESS' }))).toMatchObject({
      ok: true,
      result: { drained: true },
    });
    expect(await control.handle(command({ action: 'RETIRE' }))).toMatchObject({ ok: true });
  });
  it('keeps the worker alive on retirement refusal, then closes only after DB-backed retirement', async () => {
    const f = fixture();
    await f.c.start();
    f.runtime.retireAndStop.mockRejectedValueOnce(Error('fixture-secret'));
    const attempt = command({ action: 'RETIRE' });
    const refusal = await f.c.handle(attempt);
    expect(refusal).toEqual({
      requestId: attempt.requestId,
      ...identity,
      ok: false,
      code: 'CONTROL_HELD',
    });
    expect(f.close).not.toHaveBeenCalled();
    expect(
      await f.c.handle(command({ action: 'READ_EXPOSURE', userId, connectionId })),
    ).toMatchObject({ ok: true });
    expect(await f.c.handle(command({ action: 'RETIRE' }))).toMatchObject({
      ok: true,
      result: { retired: true },
    });
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(await f.c.handle(command({ action: 'START_GLOBAL' }))).toMatchObject({ ok: false });
    expect(f.control.startOwned).not.toHaveBeenCalled();
  });
  it('refuses a concurrent retirement while a provider proof is still in flight, and does not retry unknown mutations', async () => {
    const f = fixture();
    await f.c.start();
    let resume!: (proof: unknown) => void;
    f.runtime.readExposureProof.mockImplementationOnce(
      () => new Promise((resolve) => (resume = resolve)),
    );
    const pending = f.c.handle(command({ action: 'READ_EXPOSURE', connectionId, userId }));
    expect(await f.c.handle(command({ action: 'RETIRE' }))).toMatchObject({
      ok: false,
      code: 'CONTROL_BUSY',
    });
    expect(f.runtime.retireAndStop).not.toHaveBeenCalled();
    resume({
      digest: 'b'.repeat(64),
      observedAt: new Date(),
      credentialGeneration: 2,
      positionCount: 1,
    });
    await pending;
    const transfer = command({
      action: 'TRANSFER_GLOBAL',
      candidateInstanceId: randomUUID(),
      candidateSourceSha: 'c'.repeat(40),
    });
    f.control.transferTo.mockRejectedValueOnce(Error('unknown result'));
    expect(await f.c.handle(transfer)).toMatchObject({ ok: false, code: 'CONTROL_HELD' });
    expect(await f.c.handle(transfer)).toMatchObject({ ok: false, code: 'CONTROL_REPLAY' });
    expect(f.control.transferTo).toHaveBeenCalledTimes(1);
  });
});
