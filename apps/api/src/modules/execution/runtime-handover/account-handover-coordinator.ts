import type { BrokerBoundExposureProof } from './native-exposure-proof';

export interface RuntimeOwnership {
  connectionId: string;
  ownerInstance: string;
  generation: number;
  phase: 'ACTIVE' | 'PREPARED' | 'DRAINING';
  candidateInstance: string | null;
  operationInFlight: boolean;
}
export interface HandoverRequest {
  connectionId: string;
  predecessor: string;
  generation: number;
  candidate: string;
  candidateSourceSha: string;
  /** Independently authenticated, account-bound provider readers on each runtime. */
  readPredecessor: () => Promise<BrokerBoundExposureProof>;
  readCandidate: () => Promise<BrokerBoundExposureProof>;
}
export interface LockedHandoverStore {
  read(connectionId: string): Promise<RuntimeOwnership | null>;
  prepare(request: HandoverRequest, proof: BrokerBoundExposureProof): Promise<void>;
  drain(request: HandoverRequest): Promise<void>;
  transfer(request: HandoverRequest, proof: BrokerBoundExposureProof): Promise<void>;
  abort(request: HandoverRequest): Promise<void>;
}
export interface HandoverStore {
  /** The implementation must use one dedicated, pinned DB session and all
   * state-changing methods must be tied to that session. No lock expiry or
   * automatic takeover. null means another supervisor is working this account. */
  withExclusiveHandover<T>(
    connectionId: string,
    run: (store: LockedHandoverStore) => Promise<T>,
  ): Promise<T | null>;
}
export type HandoverResult =
  | { status: 'OWNERSHIP_TRANSFERRED'; generation: number }
  | { status: 'DEFERRED' | 'HOLD'; reason: string };
const READ_TIMEOUT_MS = 2000;
const MAX_PROOF_AGE_MS = 15_000;
function valid(p: BrokerBoundExposureProof): boolean {
  const elapsed = Date.now() - p?.observedAt?.getTime();
  return (
    !!p &&
    /^[0-9a-f]{64}$/.test(p.digest) &&
    Number.isSafeInteger(p.positionCount) &&
    p.positionCount >= 0 &&
    Number.isSafeInteger(p.credentialGeneration) &&
    p.credentialGeneration >= 0 &&
    Number.isFinite(elapsed) &&
    elapsed >= 0 &&
    elapsed <= MAX_PROOF_AGE_MS
  );
}
function same(a: BrokerBoundExposureProof, b: BrokerBoundExposureProof): boolean {
  return (
    valid(a) &&
    valid(b) &&
    a.digest === b.digest &&
    a.positionCount === b.positionCount &&
    a.credentialGeneration === b.credentialGeneration
  );
}
async function bounded<T>(fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('NATIVE_READ_TIMEOUT')), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const hold = (reason: string): HandoverResult => ({ status: 'HOLD', reason });
const defer = (reason: string): HandoverResult => ({ status: 'DEFERRED', reason });

/** Account-local transfer coordinator. No order, stop modification, session
 * or broker mutation API. The returned success proves persisted ownership
 * only; production must additionally verify candidate scheduler readiness,
 * active protection heartbeat and reconciled broker state after transfer. */
export class AccountHandoverCoordinator {
  constructor(private readonly store: HandoverStore) {}
  async handover(request: HandoverRequest): Promise<HandoverResult> {
    if (
      request.predecessor === request.candidate ||
      !Number.isSafeInteger(request.generation) ||
      request.generation < 1 ||
      !/^[0-9a-f]{40}$/.test(request.candidateSourceSha)
    )
      return hold('INVALID_REQUEST');
    try {
      return (
        (await this.store.withExclusiveHandover(request.connectionId, (store) =>
          this.locked(store, request),
        )) ?? defer('HANDOVER_LOCK_BUSY')
      );
    } catch {
      return hold('OWNERSHIP_UNVERIFIED');
    }
  }
  private async locked(store: LockedHandoverStore, r: HandoverRequest): Promise<HandoverResult> {
    const initial = await store.read(r.connectionId);
    if (
      !this.oldOwner(initial, r) ||
      initial?.phase !== 'ACTIVE' ||
      initial.candidateInstance !== null
    )
      return hold('OWNERSHIP_CHANGED');
    if (initial.operationInFlight) return defer('OPERATION_IN_FLIGHT');
    let attemptedPreparation = false;
    try {
      const [oldFirst, newFirst] = await Promise.all([
        bounded(r.readPredecessor),
        bounded(r.readCandidate),
      ]);
      if (!same(oldFirst, newFirst)) return defer('NATIVE_PROOF_MISMATCH');
      attemptedPreparation = true;
      await store.prepare(r, newFirst);
      // Prefer aborting while the predecessor can still protect freely if a
      // request raced the initial check; the atomic transfer enforces zero
      // operations again even after these reads.
      const prepared = await store.read(r.connectionId);
      if (
        !this.oldOwner(prepared, r) ||
        prepared?.candidateInstance !== r.candidate ||
        prepared.phase !== 'PREPARED' ||
        prepared.operationInFlight
      )
        throw new Error('PREPARED_CHANGED');
      await store.drain(r);
      const drained = await store.read(r.connectionId);
      if (
        !this.oldOwner(drained, r) ||
        drained?.candidateInstance !== r.candidate ||
        drained.phase !== 'DRAINING' ||
        drained.operationInFlight
      )
        throw new Error('DRAIN_CHANGED');
      const [oldFinal, newFinal] = await Promise.all([
        bounded(r.readPredecessor),
        bounded(r.readCandidate),
      ]);
      if (
        !same(oldFinal, newFinal) ||
        oldFinal.credentialGeneration !== oldFirst.credentialGeneration
      )
        throw new Error('FINAL_NATIVE_PROOF_MISMATCH');
      await store.prepare(r, newFinal);
      await store.transfer(r, oldFinal);
      const confirmed = await store.read(r.connectionId);
      return this.newOwner(confirmed, r)
        ? { status: 'OWNERSHIP_TRANSFERRED', generation: r.generation + 1 }
        : hold('OWNERSHIP_UNVERIFIED');
    } catch {
      if (!attemptedPreparation) return defer('PROOF_OR_HANDOVER_FAILED');
      // Lost ACK is not proof of failed transfer. Re-read the durable state
      // under the same lock. Never abort or reverse a committed transfer.
      try {
        const current = await store.read(r.connectionId);
        if (this.newOwner(current, r))
          return { status: 'OWNERSHIP_TRANSFERRED', generation: r.generation + 1 };
        if (!this.oldOwner(current, r)) return hold('OWNERSHIP_CHANGED');
        if (current?.phase === 'ACTIVE' && current.candidateInstance === null)
          return defer('PROOF_OR_HANDOVER_FAILED');
        if (
          current?.candidateInstance !== r.candidate ||
          !['PREPARED', 'DRAINING'].includes(current.phase)
        )
          return hold('OWNERSHIP_CHANGED');
        await store.abort(r);
        const resumed = await store.read(r.connectionId);
        return this.oldOwner(resumed, r) &&
          resumed?.phase === 'ACTIVE' &&
          resumed.candidateInstance === null
          ? defer('PROOF_OR_HANDOVER_FAILED')
          : hold('OWNERSHIP_UNVERIFIED');
      } catch {
        return hold('OWNERSHIP_UNVERIFIED');
      }
    }
  }
  private oldOwner(s: RuntimeOwnership | null, r: HandoverRequest): boolean {
    return (
      !!s &&
      s.connectionId === r.connectionId &&
      s.ownerInstance === r.predecessor &&
      s.generation === r.generation
    );
  }
  private newOwner(s: RuntimeOwnership | null, r: HandoverRequest): boolean {
    return (
      !!s &&
      s.connectionId === r.connectionId &&
      s.ownerInstance === r.candidate &&
      s.generation === r.generation + 1 &&
      s.phase === 'ACTIVE' &&
      s.candidateInstance === null
    );
  }
}
