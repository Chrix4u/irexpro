import {
  mkdtempSync,
  mkdirSync,
  chmodSync,
  rmSync,
  symlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  ManagedWorkerSocket,
  connectManagedWorkerSocket,
  validateManagedControlDirectory,
} from './managed-worker-socket';

describe('private managed worker reconnectable control', () => {
  const identity = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };
  const account = randomUUID(),
    user = randomUUID();
  const proof = () => ({
    digest: 'b'.repeat(64),
    positionCount: 1,
    credentialGeneration: 2,
    observedAt: new Date().toISOString(),
  });
  let root: string;
  let server: ManagedWorkerSocket | undefined;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'irex-sock-')));
    chmodSync(root, 0o700);
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    rmSync(root, { recursive: true, force: true });
  });
  it('refuses readable directories and symlink aliases', () => {
    expect(validateManagedControlDirectory(root)).toBe(root);
    chmodSync(root, 0o755);
    expect(() => validateManagedControlDirectory(root)).toThrow();
    chmodSync(root, 0o700);
    const real = join(root, 'real'),
      alias = join(root, 'alias');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, alias);
    expect(() => validateManagedControlDirectory(alias)).toThrow();
  });
  it('keeps exact worker identity available after supervisor disconnect without replay', async () => {
    const handler = jest.fn(async (cmd: Record<string, unknown>) => ({
      ...identity,
      requestId: String(cmd.requestId),
      ok: true as const,
      result: proof(),
    }));
    server = new ManagedWorkerSocket(root, identity, handler);
    await server.listen();
    expect(statSync(server.path).mode & 0o777).toBe(0o600);
    const first = connectManagedWorkerSocket(root, identity);
    await first.client.waitReadReady();
    expect((await first.client.readOwnedExposure(account, user, 1)).positionCount).toBe(1);
    first.disconnect();
    const second = connectManagedWorkerSocket(root, identity);
    await second.client.waitReadReady();
    expect((await second.client.readOwnedExposure(account, user, 1)).positionCount).toBe(1);
    second.disconnect();
    expect(handler).toHaveBeenCalledTimes(2);
  });
  it('holds a lost command receipt and reconnects for evidence without replay', async () => {
    let release!: () => void;
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = jest.fn(async (cmd: Record<string, unknown>) => {
      if (cmd.action === 'START_GLOBAL') {
        started();
        await blocked;
        return {
          ...identity,
          requestId: String(cmd.requestId),
          ok: true as const,
          result: { started: true },
        };
      }
      return { ...identity, requestId: String(cmd.requestId), ok: true as const, result: proof() };
    });
    server = new ManagedWorkerSocket(root, identity, handler);
    await server.listen();
    const first = connectManagedWorkerSocket(root, identity);
    await first.client.waitReadReady();
    const outcome = first.client.startGlobal();
    const held = expect(outcome).rejects.toThrow('CONTROL_OUTCOME_UNKNOWN');
    await dispatched;
    first.disconnect();
    await held;
    release();
    const second = connectManagedWorkerSocket(root, identity);
    await second.client.waitReadReady();
    expect((await second.client.readOwnedExposure(account, user, 1)).positionCount).toBe(1);
    second.disconnect();
    expect(handler.mock.calls.map(([cmd]) => cmd.action)).toEqual([
      'START_GLOBAL',
      'READ_OWNED_EXPOSURE',
    ]);
  });
  it('never replaces an existing socket', async () => {
    server = new ManagedWorkerSocket(root, identity, async () => {
      throw Error('no');
    });
    await server.listen();
    const duplicate = new ManagedWorkerSocket(root, identity, async () => {
      throw Error('no');
    });
    await expect(duplicate.listen()).rejects.toThrow();
    await duplicate.close();
    expect(statSync(server.path).isSocket()).toBe(true);
  });
});
