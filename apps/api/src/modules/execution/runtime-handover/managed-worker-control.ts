import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_MUTATING_REQUESTS = 4096;
function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}
function sha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}
function generation(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}
type RuntimePort = {
  startReadReady(): Promise<void>;
  readExposureProof(account: string, user: string): Promise<BrokerBoundExposureProof>;
  readOwnedExposure(
    account: string,
    user: string,
    generation: number,
  ): Promise<BrokerBoundExposureProof>;
  startPaperStreams(account: string, generation: number): Promise<void>;
  stopPaperStreams(account: string, generation: number): Promise<void>;
  retireAndStop(): Promise<void>;
};
type GlobalPort = {
  startOwned(): Promise<void>;
  transferTo(candidate: RuntimeWorkerIdentity): Promise<number | null>;
};
type IngressPort = {
  open(port: number): Promise<{ host: string; port: number }>;
  drain(): Promise<void>;
  assertRetirable(): void;
};
type RefusalCode =
  | 'CONTROL_HELD'
  | 'CONTROL_BUSY'
  | 'CONTROL_REPLAY'
  | 'CONTROL_INVALID'
  | 'CONTROL_NOT_READY'
  | 'CONTROL_READ_UNAVAILABLE';
export type WorkerControlResponse = RuntimeWorkerIdentity & { requestId: string | null } & (
    | { ok: true; result: Readonly<Record<string, unknown>> }
    | { ok: false; code: RefusalCode }
  );
type Command = {
  requestId: string;
  instanceId: string;
  sourceSha: string;
  action: string;
  [key: string]: unknown;
};
const actionKeys: Readonly<Record<string, readonly string[]>> = Object.freeze({
  READ_EXPOSURE: ['connectionId', 'userId'],
  READ_OWNED_EXPOSURE: ['connectionId', 'userId', 'generation'],
  START_GLOBAL: [],
  TRANSFER_GLOBAL: ['candidateInstanceId', 'candidateSourceSha'],
  START_PAPER: ['connectionId', 'generation'],
  STOP_PAPER: ['connectionId', 'generation'],
  OPEN_INGRESS: ['port'],
  DRAIN_INGRESS: [],
  RETIRE: [],
});
function exactCommand(input: unknown, identity: RuntimeWorkerIdentity): input is Command {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const cmd = input as Record<string, unknown>;
  if (
    !uuid(cmd.requestId) ||
    cmd.instanceId !== identity.instanceId ||
    cmd.sourceSha !== identity.sourceSha ||
    typeof cmd.action !== 'string' ||
    !Object.prototype.hasOwnProperty.call(actionKeys, cmd.action)
  )
    return false;
  const keys = ['requestId', 'instanceId', 'sourceSha', 'action', ...actionKeys[cmd.action]];
  return (
    Object.keys(cmd).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(cmd, key))
  );
}
function safeProof(proof: BrokerBoundExposureProof) {
  const age = Date.now() - proof?.observedAt?.getTime();
  if (
    typeof proof?.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(proof.digest) ||
    !Number.isSafeInteger(proof.positionCount) ||
    proof.positionCount < 0 ||
    !Number.isSafeInteger(proof.credentialGeneration) ||
    proof.credentialGeneration < 0 ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 15000
  )
    throw Error('Invalid runtime proof');
  return Object.freeze({
    digest: proof.digest,
    positionCount: proof.positionCount,
    credentialGeneration: proof.credentialGeneration,
    observedAt: proof.observedAt.toISOString(),
  });
}

/** One serial, parent-only command lane. No HTTP controller/credentials/raw adapter,
 * no order API, and no automatic retry or takeover. The OS IPC endpoint must
 * belong to the trusted launcher; identity validation is additional binding,
 * not a substitute for private IPC. Bootstrap admission remains a separate
 * protected operation requiring independently verified predecessor drain. */
export class ManagedWorkerControl {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  private state: 'NEW' | 'STARTING' | 'READY' | 'FAILED' | 'RETIRED' = 'NEW';
  private busy = false;
  private readonly mutations = new Set<string>();
  constructor(
    identity: RuntimeWorkerIdentity,
    private readonly runtime: RuntimePort,
    private readonly global: GlobalPort,
    private readonly close: () => Promise<void>,
    private readonly ingress?: IngressPort,
  ) {
    if (!uuid(identity.instanceId) || !sha(identity.sourceSha))
      throw Error('Invalid worker identity');
    this.identity = Object.freeze({ ...identity });
  }
  async start(): Promise<void> {
    if (this.state !== 'NEW') throw Error('Managed worker start refused');
    this.state = 'STARTING';
    try {
      await this.runtime.startReadReady();
      this.state = 'READY';
    } catch (error) {
      this.state = 'FAILED';
      throw error;
    }
  }
  async handle(input: unknown): Promise<WorkerControlResponse> {
    const requestId =
      input && typeof input === 'object' && uuid((input as Command).requestId)
        ? (input as Command).requestId
        : null;
    const failed = (code: RefusalCode): WorkerControlResponse => ({
      ...this.identity,
      requestId,
      ok: false,
      code,
    });
    const success = (result: Readonly<Record<string, unknown>>): WorkerControlResponse => ({
      ...this.identity,
      requestId,
      ok: true,
      result,
    });
    if (!exactCommand(input, this.identity)) return failed('CONTROL_INVALID');
    if (this.state !== 'READY') return failed('CONTROL_NOT_READY');
    if (this.busy) return failed('CONTROL_BUSY');
    const cmd = input;
    if (this.mutations.has(cmd.requestId)) return failed('CONTROL_REPLAY');
    const readOnly = cmd.action === 'READ_EXPOSURE' || cmd.action === 'READ_OWNED_EXPOSURE';
    if (!readOnly) {
      if (this.mutations.size >= MAX_MUTATING_REQUESTS) return failed('CONTROL_HELD');
      this.mutations.add(cmd.requestId);
    }
    this.busy = true;
    try {
      switch (cmd.action) {
        case 'READ_EXPOSURE':
          if (!uuid(cmd.connectionId) || !uuid(cmd.userId)) return failed('CONTROL_INVALID');
          return success(
            safeProof(await this.runtime.readExposureProof(cmd.connectionId, cmd.userId)),
          );
        case 'READ_OWNED_EXPOSURE':
          if (!uuid(cmd.connectionId) || !uuid(cmd.userId) || !generation(cmd.generation))
            return failed('CONTROL_INVALID');
          return success(
            safeProof(
              await this.runtime.readOwnedExposure(cmd.connectionId, cmd.userId, cmd.generation),
            ),
          );
        case 'START_GLOBAL':
          await this.global.startOwned();
          return success({ started: true });
        case 'TRANSFER_GLOBAL': {
          if (
            !uuid(cmd.candidateInstanceId) ||
            !sha(cmd.candidateSourceSha) ||
            cmd.candidateInstanceId === this.identity.instanceId
          )
            return failed('CONTROL_INVALID');
          const next = await this.global.transferTo({
            instanceId: cmd.candidateInstanceId,
            sourceSha: cmd.candidateSourceSha,
          });
          if (next === null) return success({ deferred: true });
          if (!generation(next)) return failed('CONTROL_HELD');
          return success({ generation: next });
        }
        case 'START_PAPER':
          if (!uuid(cmd.connectionId) || !generation(cmd.generation))
            return failed('CONTROL_INVALID');
          await this.runtime.startPaperStreams(cmd.connectionId, cmd.generation);
          return success({ started: true });
        case 'STOP_PAPER':
          if (!uuid(cmd.connectionId) || !generation(cmd.generation))
            return failed('CONTROL_INVALID');
          await this.runtime.stopPaperStreams(cmd.connectionId, cmd.generation);
          return success({ stopped: true });
        case 'OPEN_INGRESS':
          if (
            !this.ingress ||
            typeof cmd.port !== 'number' ||
            !Number.isSafeInteger(cmd.port) ||
            cmd.port < 0 ||
            cmd.port > 65535 ||
            (cmd.port > 0 && cmd.port < 1024)
          )
            return failed('CONTROL_INVALID');
          return success(await this.ingress.open(cmd.port));
        case 'DRAIN_INGRESS':
          if (!this.ingress) return failed('CONTROL_INVALID');
          await this.ingress.drain();
          return success({ drained: true });
        case 'RETIRE':
          this.ingress?.assertRetirable();
          // DB CAS refuses assigned/candidate/global owners. Never close app on refusal.
          await this.runtime.retireAndStop();
          this.state = 'RETIRED';
          await this.close();
          return success({ retired: true });
        default:
          return failed('CONTROL_INVALID');
      }
    } catch {
      return failed(readOnly ? 'CONTROL_READ_UNAVAILABLE' : 'CONTROL_HELD');
    } finally {
      this.busy = false;
    }
  }
}
