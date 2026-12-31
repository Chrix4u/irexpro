import { randomUUID } from 'crypto';
import {
  AccountHandoverCoordinator,
  HandoverStore,
  LockedHandoverStore,
  RuntimeOwnership,
  HandoverRequest,
} from './account-handover-coordinator';
const connectionId = randomUUID(),
  oldOwner = randomUUID(),
  newOwner = randomUUID();
const newSha = 'b'.repeat(40),
  digest = 'c'.repeat(64);
const proof = () => ({ digest, positionCount: 1, observedAt: new Date(), credentialGeneration: 0 });
function fixture() {
  let state: RuntimeOwnership = {
    connectionId,
    ownerInstance: oldOwner,
    generation: 1,
    phase: 'ACTIVE',
    candidateInstance: null,
    operationInFlight: false,
  };
  const trace: string[] = [];
  const store: HandoverStore & LockedHandoverStore = {
    withExclusiveHandover: async (_id, run) => run(store),
    read: async () => ({ ...state }),
    prepare: async () => {
      trace.push('prepare');
      state = {
        ...state,
        phase: state.phase === 'DRAINING' ? 'DRAINING' : 'PREPARED',
        candidateInstance: newOwner,
      };
    },
    drain: async () => {
      trace.push('drain');
      state = { ...state, phase: 'DRAINING' };
    },
    transfer: async () => {
      trace.push('transfer');
      state = {
        ...state,
        ownerInstance: newOwner,
        generation: 2,
        phase: 'ACTIVE',
        candidateInstance: null,
      };
    },
    abort: async () => {
      trace.push('abort');
      state = { ...state, phase: 'ACTIVE', candidateInstance: null };
    },
  };
  const request: HandoverRequest = {
    connectionId,
    predecessor: oldOwner,
    generation: 1,
    candidate: newOwner,
    candidateSourceSha: newSha,
    readPredecessor: async () => {
      trace.push('old-read');
      return proof();
    },
    readCandidate: async () => {
      trace.push('new-read');
      return proof();
    },
  };
  return {
    store,
    request,
    trace,
    setState: (update: Partial<RuntimeOwnership>) => {
      state = { ...state, ...update };
    },
    getState: () => state,
  };
}
describe('account handover coordinator', () => {
  it('prepares only matching independent evidence; drains one account and transfers with post-drain proof', async () => {
    const f = fixture();
    const result = await new AccountHandoverCoordinator(f.store).handover(f.request);
    expect(result).toMatchObject({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 });
    expect(f.trace).toEqual([
      'old-read',
      'new-read',
      'prepare',
      'drain',
      'old-read',
      'new-read',
      'prepare',
      'transfer',
    ]);
    expect(f.getState().ownerInstance).toBe(newOwner);
  });
  it('defers in-flight operations without draining or stopping predecessor', async () => {
    const f = fixture();
    f.setState({ operationInFlight: true });
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
      reason: 'OPERATION_IN_FLIGHT',
    });
    expect(f.trace).toEqual([]);
  });
  it('defers mismatching native readback without acquiring ownership', async () => {
    const f = fixture();
    f.request.readCandidate = async () => ({ ...proof(), digest: 'd'.repeat(64) });
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
      reason: 'NATIVE_PROOF_MISMATCH',
    });
    expect(f.trace).not.toContain('drain');
  });
  it('defers matching exposure from different credential generations and refuses unbound evidence', async () => {
    const f = fixture();
    f.request.readCandidate = async () => ({ ...proof(), credentialGeneration: 1 });
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
    });
    expect(f.trace).not.toContain('drain');
    f.request.readCandidate = async () =>
      ({ digest, positionCount: 1, observedAt: new Date() }) as never;
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
    });
    expect(f.trace).not.toContain('drain');
  });

  it('aborts if both workers use a rotated credential after drain rather than silently substituting a new proof binding', async () => {
    const f = fixture();
    let calls = 0;
    const read = async () => ({ ...proof(), credentialGeneration: Math.floor(calls++ / 2) });
    f.request.readPredecessor = read;
    f.request.readCandidate = read;
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
    });
    expect(f.trace).toContain('abort');
    expect(f.trace).not.toContain('transfer');
  });

  it('aborts before transfer when post-drain provider read fails, keeps predecessor', async () => {
    const f = fixture();
    let calls = 0;
    const read = f.request.readCandidate;
    f.request.readCandidate = async () => {
      if (++calls === 2) throw Error('broker offline');
      return read();
    };
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
      reason: 'PROOF_OR_HANDOVER_FAILED',
    });
    expect(f.trace).toContain('abort');
    expect(f.getState().ownerInstance).toBe(oldOwner);
  });
  it('does not roll back committed ownership if transfer response is lost', async () => {
    const f = fixture();
    const transfer = f.store.transfer;
    f.store.transfer = async (...args) => {
      await transfer(...args);
      throw Error('lost response');
    };
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'OWNERSHIP_TRANSFERRED',
      generation: 2,
    });
    expect(f.trace).not.toContain('abort');
  });
  it('holds if ownership readback is unavailable after uncertain transfer', async () => {
    const f = fixture();
    let uncertain = false;
    const read = f.store.read;
    f.store.read = async (...args) => {
      if (uncertain) throw Error('db offline');
      return read(...args);
    };
    f.store.transfer = async () => {
      uncertain = true;
      throw Error('db offline');
    };
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'HOLD',
      reason: 'OWNERSHIP_UNVERIFIED',
    });
    expect(f.trace).not.toContain('abort');
  });
  it('aborts on newly in-flight operation observed after drain', async () => {
    const f = fixture();
    const drain = f.store.drain;
    f.store.drain = async (...args) => {
      await drain(...args);
      f.setState({ operationInFlight: true });
    };
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
    });
    expect(f.trace).toContain('abort');
    expect(f.trace).not.toContain('transfer');
  });
  it('defers when another coordinator owns the account supervisor lock', async () => {
    const f = fixture();
    f.store.withExclusiveHandover = async () => null;
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'DEFERRED',
      reason: 'HANDOVER_LOCK_BUSY',
    });
    expect(f.trace).toEqual([]);
  });
  it('does not take over a preexisting different ownership or unfinished handover', async () => {
    const f = fixture();
    f.setState({ candidateInstance: randomUUID(), phase: 'PREPARED' });
    expect(await new AccountHandoverCoordinator(f.store).handover(f.request)).toMatchObject({
      status: 'HOLD',
      reason: 'OWNERSHIP_CHANGED',
    });
    expect(f.trace).toEqual([]);
  });
});
