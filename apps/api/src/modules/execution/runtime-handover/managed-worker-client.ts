import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';
import type { BrokerBoundExposureProof } from './native-exposure-proof';
import { verifyManagedWorkerLaunch } from './managed-worker-launch';

type PrivateChild = {
  readonly connected: boolean;
  readonly pid?: number;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit' | 'disconnect' | 'error', listener: () => void): unknown;
  send(message: object, callback: (error: Error | null) => void): unknown;
};
const unknown = () => new Error('CONTROL_OUTCOME_UNKNOWN');
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]) {
  return (
    Object.keys(value).length === expected.length &&
    expected.every((k) => Object.prototype.hasOwnProperty.call(value, k))
  );
}
function proof(value: Record<string, unknown>): BrokerBoundExposureProof {
  const observedAt = new Date(typeof value.observedAt === 'string' ? value.observedAt : '');
  const age = Date.now() - observedAt.getTime();
  if (
    !keys(value, ['digest', 'positionCount', 'credentialGeneration', 'observedAt']) ||
    typeof value.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.digest) ||
    typeof value.positionCount !== 'number' ||
    !Number.isSafeInteger(value.positionCount) ||
    value.positionCount < 0 ||
    typeof value.credentialGeneration !== 'number' ||
    !Number.isSafeInteger(value.credentialGeneration) ||
    value.credentialGeneration < 0 ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 15000 ||
    observedAt.toISOString() !== value.observedAt
  )
    throw unknown();
  return {
    digest: value.digest,
    positionCount: value.positionCount,
    credentialGeneration: value.credentialGeneration,
    observedAt,
  };
}
type Pending = {
  requestId: string;
  readOnly: boolean;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
/** Supervisory control over one exact forked worker. Never calls kill(),
 * never retries a lost mutation, and never treats transport success as
 * ownership. Durable DB authority still decides every transfer/retirement. */
export class ManagedWorkerClient {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  private state: 'STARTING' | 'READY' | 'HELD' | 'RETIRED' = 'STARTING';
  private pending?: Pending;
  private readonly ready: Promise<void>;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readyTimer: ReturnType<typeof setTimeout>;
  constructor(
    identity: RuntimeWorkerIdentity,
    private readonly child: PrivateChild,
    private readonly timeoutMs = 10000,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw unknown();
    this.identity = Object.freeze({ ...identity });
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    void this.ready.catch(() => undefined);
    this.readyTimer = setTimeout(() => this.hold(), timeoutMs);
    child.on('message', (message) => this.receive(message));
    child.on('exit', () => this.hold());
    child.on('disconnect', () => this.hold());
    child.on('error', () => this.hold());
  }
  get pid() {
    return this.child.pid;
  }
  waitReadReady() {
    return this.ready;
  }
  private hold() {
    if (this.state === 'RETIRED' || this.state === 'HELD') return;
    this.state = 'HELD';
    clearTimeout(this.readyTimer);
    this.readyReject(unknown());
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(unknown());
    }
  }
  private receive(message: unknown) {
    if (!object(message)) return;
    const matching =
      message.instanceId === this.identity.instanceId &&
      message.sourceSha === this.identity.sourceSha;
    if (this.state === 'STARTING') {
      if (
        !matching ||
        !keys(message, ['event', 'instanceId', 'sourceSha']) ||
        message.event !== 'READ_READY'
      ) {
        this.hold();
        return;
      }
      clearTimeout(this.readyTimer);
      this.state = 'READY';
      this.readyResolve();
      return;
    }
    const current = this.pending;
    if (this.state !== 'READY' || !current || message.requestId !== current.requestId) return;
    if (!matching) {
      this.hold();
      return;
    }
    if (
      current.readOnly &&
      message.ok === false &&
      keys(message, ['requestId', 'instanceId', 'sourceSha', 'ok', 'code']) &&
      ['CONTROL_READ_UNAVAILABLE', 'CONTROL_BUSY', 'CONTROL_INVALID'].includes(String(message.code))
    ) {
      clearTimeout(current.timer);
      this.pending = undefined;
      current.reject(new Error('CONTROL_READ_UNAVAILABLE'));
      return;
    }
    if (
      message.ok !== true ||
      !keys(message, ['requestId', 'instanceId', 'sourceSha', 'ok', 'result']) ||
      !object(message.result)
    ) {
      // A generic worker refusal may conceal an uncertain durable commit.
      this.hold();
      return;
    }
    clearTimeout(current.timer);
    this.pending = undefined;
    current.resolve(message.result);
  }
  private async command(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.state !== 'READY' || !this.child.connected || this.pending) throw unknown();
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => this.hold(), this.timeoutMs);
      this.pending = {
        requestId,
        resolve,
        reject,
        timer,
        readOnly: command.action === 'READ_EXPOSURE' || command.action === 'READ_OWNED_EXPOSURE',
      };
      try {
        this.child.send({ ...command, ...this.identity, requestId }, (error) => {
          if (error) this.hold();
        });
      } catch {
        this.hold();
      }
    });
  }
  private async exactFlag(action: string, flag: string, args: Record<string, unknown> = {}) {
    const result = await this.command({ action, ...args });
    if (!keys(result, [flag]) || result[flag] !== true) {
      this.hold();
      throw unknown();
    }
  }
  async readExposure(connectionId: string, userId: string): Promise<BrokerBoundExposureProof> {
    const result = await this.command({ action: 'READ_EXPOSURE', connectionId, userId });
    try {
      return proof(result);
    } catch {
      this.hold();
      throw unknown();
    }
  }
  async readOwnedExposure(
    connectionId: string,
    userId: string,
    generation: number,
  ): Promise<BrokerBoundExposureProof> {
    const result = await this.command({
      action: 'READ_OWNED_EXPOSURE',
      connectionId,
      userId,
      generation,
    });
    try {
      return proof(result);
    } catch {
      this.hold();
      throw unknown();
    }
  }
  startGlobal() {
    return this.exactFlag('START_GLOBAL', 'started');
  }
  async transferGlobal(candidate: RuntimeWorkerIdentity, expectedGeneration: number) {
    const result = await this.command({
      action: 'TRANSFER_GLOBAL',
      candidateInstanceId: candidate.instanceId,
      candidateSourceSha: candidate.sourceSha,
    });
    if (keys(result, ['deferred']) && result.deferred === true) return null;
    if (
      !keys(result, ['generation']) ||
      !Number.isSafeInteger(expectedGeneration) ||
      expectedGeneration < 1 ||
      result.generation !== expectedGeneration + 1
    ) {
      this.hold();
      throw unknown();
    }
    return result.generation as number;
  }
  startPaper(connectionId: string, generation: number) {
    return this.exactFlag('START_PAPER', 'started', { connectionId, generation });
  }
  stopPaper(connectionId: string, generation: number) {
    return this.exactFlag('STOP_PAPER', 'stopped', { connectionId, generation });
  }
  async openIngress(port: number): Promise<{ host: '127.0.0.1'; port: number }> {
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || (port > 0 && port < 1024))
      throw unknown();
    const result = await this.command({ action: 'OPEN_INGRESS', port });
    if (
      !keys(result, ['host', 'port']) ||
      result.host !== '127.0.0.1' ||
      typeof result.port !== 'number' ||
      !Number.isSafeInteger(result.port) ||
      result.port < 1024 ||
      result.port > 65535 ||
      (port !== 0 && port !== result.port)
    ) {
      this.hold();
      throw unknown();
    }
    return { host: '127.0.0.1', port: result.port };
  }
  drainIngress() {
    return this.exactFlag('DRAIN_INGRESS', 'drained');
  }
  async retire() {
    await this.exactFlag('RETIRE', 'retired');
    this.state = 'RETIRED';
  }
}

/** Caller must independently authenticate the exact staged release, approved
 * configuration and supervisor authority before launching. This is not an
 * activation or cutover entry point. The only communication is inherited
 * OS IPC; the candidate binds no public listener. */
export function forkManagedWorker(
  entry: string,
  identity: RuntimeWorkerIdentity,
  env: NodeJS.ProcessEnv,
): ManagedWorkerClient {
  const args = ['--managed-worker', identity.sourceSha, identity.instanceId];
  verifyManagedWorkerLaunch(args, entry, true);
  const child = fork(entry, args, {
    cwd: resolve(dirname(entry), '..'),
    env,
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    serialization: 'json',
  });
  return new ManagedWorkerClient(identity, child, 60000);
}
