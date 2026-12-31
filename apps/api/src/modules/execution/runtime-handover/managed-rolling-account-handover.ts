import type {
  RuntimeAccountRoute,
  RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import type { HandoverRequest, HandoverResult } from './account-handover-coordinator';
import type { BrokerBoundExposureProof } from './native-exposure-proof';

interface Worker {
  readonly identity: Readonly<RuntimeWorkerIdentity>;
  waitReadReady(): Promise<void>;
  readExposure(connectionId: string, userId: string): Promise<BrokerBoundExposureProof>;
  readOwnedExposure(
    connectionId: string,
    userId: string,
    generation: number,
  ): Promise<BrokerBoundExposureProof>;
}
interface PaperStreamWorker extends Worker {
  startPaper(connectionId: string, generation: number): Promise<void>;
  stopPaper(connectionId: string, generation: number): Promise<void>;
}
interface Directory {
  route(userId: string, connectionId: string): Promise<RuntimeAccountRoute | null>;
}
interface Coordinator {
  handover(request: HandoverRequest): Promise<HandoverResult>;
}
export type VerifiedTransfer =
  | { status: 'OWNERSHIP_TRANSFERRED'; generation: number; proof: BrokerBoundExposureProof }
  | { status: 'TRANSFERRED_VERIFICATION_HELD'; generation: number }
  | { status: 'DEFERRED' | 'HOLD'; reason: string };
function matches(
  route: RuntimeAccountRoute | null,
  identity: RuntimeWorkerIdentity,
  generation: number,
) {
  return (
    route?.instanceId === identity.instanceId &&
    route.sourceSha === identity.sourceSha &&
    route.generation === generation
  );
}

/** Bind the exact independently started processes to account-local DB CAS.
 * This doesn't own a global deployment lock, route public traffic, start
 * streams or change execution policy. The supervisor must independently
 * certify those operations. A busy/uncertain account can stay on its
 * predecessor while others move. Reversal is another forward generation,
 * never an automatic rollback or copying broker state. */
export class ManagedRollingAccountHandover {
  constructor(
    private readonly directory: Directory,
    private readonly coordinator: Coordinator,
  ) {}
  async transfer(
    connectionId: string,
    userId: string,
    generation: number,
    predecessor: Worker,
    candidate: Worker,
  ): Promise<VerifiedTransfer> {
    if (
      predecessor.identity.instanceId === candidate.identity.instanceId ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      return { status: 'HOLD', reason: 'INVALID_REQUEST' };
    try {
      await Promise.all([predecessor.waitReadReady(), candidate.waitReadReady()]);
      if (
        !matches(await this.directory.route(userId, connectionId), predecessor.identity, generation)
      )
        return { status: 'HOLD', reason: 'OWNERSHIP_CHANGED' };
      const result = await this.coordinator.handover({
        connectionId,
        predecessor: predecessor.identity.instanceId,
        generation,
        candidate: candidate.identity.instanceId,
        candidateSourceSha: candidate.identity.sourceSha,
        readPredecessor: () => predecessor.readExposure(connectionId, userId),
        readCandidate: () => candidate.readExposure(connectionId, userId),
      });
      if (result.status !== 'OWNERSHIP_TRANSFERRED') return result;
      if (result.generation !== generation + 1)
        return { status: 'HOLD', reason: 'OWNERSHIP_UNVERIFIED' };
      try {
        if (
          !matches(
            await this.directory.route(userId, connectionId),
            candidate.identity,
            result.generation,
          )
        )
          return { status: 'TRANSFERRED_VERIFICATION_HELD', generation: result.generation };
        const proof = await candidate.readOwnedExposure(connectionId, userId, result.generation);
        const age = Date.now() - proof.observedAt.getTime();
        if (
          !/^[a-f0-9]{64}$/.test(proof.digest) ||
          !Number.isSafeInteger(proof.positionCount) ||
          proof.positionCount < 0 ||
          !Number.isSafeInteger(proof.credentialGeneration) ||
          proof.credentialGeneration < 0 ||
          !Number.isFinite(age) ||
          age < 0 ||
          age > 15000 ||
          !matches(
            await this.directory.route(userId, connectionId),
            candidate.identity,
            result.generation,
          )
        )
          return { status: 'TRANSFERRED_VERIFICATION_HELD', generation: result.generation };
        return { status: 'OWNERSHIP_TRANSFERRED', generation: result.generation, proof };
      } catch {
        return { status: 'TRANSFERRED_VERIFICATION_HELD', generation: result.generation };
      }
    } catch {
      return { status: 'HOLD', reason: 'OWNERSHIP_UNVERIFIED' };
    }
  }
  /** Only the configured PAPER stream uses this path. Drain its exact prior
   * generation before the account CAS; never restart on uncertain ownership. */
  async transferPaperStream(
    connectionId: string,
    userId: string,
    generation: number,
    predecessor: PaperStreamWorker,
    candidate: PaperStreamWorker,
  ): Promise<VerifiedTransfer> {
    if (
      predecessor.identity.instanceId === candidate.identity.instanceId ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      return { status: 'HOLD', reason: 'INVALID_REQUEST' };
    try {
      await Promise.all([predecessor.waitReadReady(), candidate.waitReadReady()]);
      if (
        !matches(await this.directory.route(userId, connectionId), predecessor.identity, generation)
      )
        return { status: 'HOLD', reason: 'OWNERSHIP_CHANGED' };
      await predecessor.stopPaper(connectionId, generation);
    } catch {
      return { status: 'HOLD', reason: 'PAPER_STREAM_DRAIN_UNVERIFIED' };
    }
    const result = await this.transfer(connectionId, userId, generation, predecessor, candidate);
    if (result.status === 'OWNERSHIP_TRANSFERRED') {
      try {
        await candidate.startPaper(connectionId, result.generation);
        if (
          !matches(
            await this.directory.route(userId, connectionId),
            candidate.identity,
            result.generation,
          )
        )
          throw Error('PAPER stream owner changed');
      } catch {
        return { status: 'TRANSFERRED_VERIFICATION_HELD', generation: result.generation };
      }
    } else if (result.status === 'DEFERRED') {
      try {
        if (
          !matches(
            await this.directory.route(userId, connectionId),
            predecessor.identity,
            generation,
          )
        )
          throw Error('PAPER stream owner changed');
        await predecessor.startPaper(connectionId, generation);
      } catch {
        return { status: 'HOLD', reason: 'PAPER_STREAM_RESUME_UNVERIFIED' };
      }
    }
    return result;
  }
}
