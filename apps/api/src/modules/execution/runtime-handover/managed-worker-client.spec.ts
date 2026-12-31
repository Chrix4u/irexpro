import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ManagedWorkerClient } from './managed-worker-client';

describe('supervisor private IPC client', () => {
  const identity = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };
  const fixture = () => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      pid: 123,
      send: jest.fn(),
      kill: jest.fn(),
    });
    const client = new ManagedWorkerClient(identity, child as never, 50);
    return { client, child };
  };
  it('binds readiness and proof to the exact child identity and request', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity });
    await ready;
    const result = f.client.readExposure(randomUUID(), randomUUID());
    const request = f.child.send.mock.calls[0][0];
    f.child.emit('message', {
      requestId: randomUUID(),
      ...identity,
      ok: true,
      result: { retired: true },
    });
    f.child.emit('message', {
      requestId: request.requestId,
      ...identity,
      ok: true,
      result: {
        digest: 'b'.repeat(64),
        positionCount: 1,
        credentialGeneration: 0,
        observedAt: new Date().toISOString(),
      },
    });
    expect(await result).toMatchObject({
      digest: 'b'.repeat(64),
      positionCount: 1,
      credentialGeneration: 0,
      observedAt: expect.any(Date),
    });
    expect(f.child.kill).not.toHaveBeenCalled();
  });
  it('does not poison other accounts when an exact read-only proof is refused', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity });
    await ready;
    const read = f.client.readOwnedExposure(randomUUID(), randomUUID(), 4);
    const request = f.child.send.mock.calls[0][0];
    f.child.emit('message', {
      requestId: request.requestId,
      ...identity,
      ok: false,
      code: 'CONTROL_READ_UNAVAILABLE',
    });
    await expect(read).rejects.toThrow('CONTROL_READ_UNAVAILABLE');
    const next = f.client.readExposure(randomUUID(), randomUUID());
    const second = f.child.send.mock.calls[1][0];
    f.child.emit('message', {
      requestId: second.requestId,
      ...identity,
      ok: true,
      result: {
        digest: 'b'.repeat(64),
        positionCount: 1,
        credentialGeneration: 0,
        observedAt: new Date().toISOString(),
      },
    });
    expect(await next).toMatchObject({ positionCount: 1 });
  });
  it('serializes one child command lane and allows the next account after completion', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity });
    await ready;
    const first = f.client.readExposure(randomUUID(), randomUUID());
    await expect(f.client.readExposure(randomUUID(), randomUUID())).rejects.toThrow(
      'CONTROL_OUTCOME_UNKNOWN',
    );
    expect(f.child.send).toHaveBeenCalledTimes(1);
    const answer = (requestId: string) => ({
      ...identity,
      requestId,
      ok: true,
      result: {
        digest: 'b'.repeat(64),
        positionCount: 1,
        credentialGeneration: 0,
        observedAt: new Date().toISOString(),
      },
    });
    f.child.emit('message', answer(f.child.send.mock.calls[0][0].requestId));
    await first;
    const next = f.client.readExposure(randomUUID(), randomUUID());
    f.child.emit('message', answer(f.child.send.mock.calls[1][0].requestId));
    await expect(next).resolves.toMatchObject({ positionCount: 1 });
  });
  it('checks actual loopback listener identity and refuses forged host receipts', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity });
    await ready;
    const open = f.client.openIngress(0);
    const first = f.child.send.mock.calls[0][0];
    f.child.emit('message', {
      requestId: first.requestId,
      ...identity,
      ok: true,
      result: { host: '127.0.0.1', port: 43210 },
    });
    expect(await open).toEqual({ host: '127.0.0.1', port: 43210 });
    const drain = f.client.drainIngress();
    const second = f.child.send.mock.calls[1][0];
    f.child.emit('message', {
      requestId: second.requestId,
      ...identity,
      ok: true,
      result: { drained: true },
    });
    await drain;
    const bad = fixture();
    const badReady = bad.client.waitReadReady();
    bad.child.emit('message', { event: 'READ_READY', ...identity });
    await badReady;
    const refused = bad.client.openIngress(0);
    const third = bad.child.send.mock.calls[0][0];
    bad.child.emit('message', {
      requestId: third.requestId,
      ...identity,
      ok: true,
      result: { host: '0.0.0.0', port: 43210 },
    });
    await expect(refused).rejects.toThrow('CONTROL_OUTCOME_UNKNOWN');
  });
  it('never kills or retries when a critical response is lost', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity });
    await ready;
    await expect(f.client.retire()).rejects.toThrow('CONTROL_OUTCOME_UNKNOWN');
    await expect(f.client.retire()).rejects.toThrow('CONTROL_OUTCOME_UNKNOWN');
    expect(f.child.send).toHaveBeenCalledTimes(1);
    expect(f.child.kill).not.toHaveBeenCalled();
  });
  it('a mismatched readiness identity never authorizes a command', async () => {
    const f = fixture();
    const ready = f.client.waitReadReady();
    f.child.emit('message', { event: 'READ_READY', ...identity, sourceSha: 'c'.repeat(40) });
    await expect(ready).rejects.toThrow();
    await expect(f.client.readExposure(randomUUID(), randomUUID())).rejects.toThrow();
    expect(f.child.send).not.toHaveBeenCalled();
  });
});

it('uses inherited OS IPC with two independently started worker processes', async () => {
  const { fork } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const ids = [
    { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
    { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) },
  ];
  const children = ids.map((identity) =>
    fork(
      resolve(process.cwd(), 'test/fixtures/managed-worker-ipc.fixture.ts'),
      [identity.instanceId, identity.sourceSha],
      {
        execArgv: ['-r', require.resolve('ts-node/register/transpile-only')],
        env: { ...process.env, TS_NODE_PROJECT: resolve(process.cwd(), 'tsconfig.json') },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    ),
  );
  const clients = children.map((child, i) => new ManagedWorkerClient(ids[i], child, 10000));
  try {
    await Promise.all(clients.map((client) => client.waitReadReady()));
    expect(clients[0].pid).not.toBe(clients[1].pid);
    expect(clients[0].pid).not.toBe(process.pid);
    const [old, next] = await Promise.all(
      clients.map((client) => client.readExposure(randomUUID(), randomUUID())),
    );
    expect(old.digest).toEqual(next.digest);
    expect(old.positionCount).toBe(1);
    await Promise.all(clients.map((client) => client.retire()));
    await Promise.all(
      children.map((child) =>
        child.exitCode !== null
          ? Promise.resolve()
          : new Promise<void>((resolve) => child.once('exit', () => resolve())),
      ),
    );
  } finally {
    // Only synthetic disposable fixtures, never production processes.
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}, 20000);
