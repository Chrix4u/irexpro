import { randomUUID } from 'node:crypto';
import { ManagedRollingAccountHandover } from './managed-rolling-account-handover';

describe('supervisor account transfer', () => {
  const account = randomUUID(),
    user = randomUUID();
  const fixture = () => {
    const predecessor = {
      identity: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
      waitReadReady: jest.fn().mockResolvedValue(undefined),
      readExposure: jest.fn(),
      readOwnedExposure: jest.fn(),
    };
    const candidate = {
      identity: { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) },
      waitReadReady: jest.fn().mockResolvedValue(undefined),
      readExposure: jest.fn(),
      readOwnedExposure: jest.fn().mockResolvedValue({
        digest: 'a'.repeat(64),
        positionCount: 1,
        credentialGeneration: 2,
        observedAt: new Date(),
      }),
    };
    const directory = {
      route: jest
        .fn()
        .mockResolvedValueOnce({ ...predecessor.identity, generation: 1 })
        .mockResolvedValue({ ...candidate.identity, generation: 2 }),
    };
    const coordinator = {
      handover: jest.fn().mockResolvedValue({ status: 'OWNERSHIP_TRANSFERRED', generation: 2 }),
    };
    const supervisor = new ManagedRollingAccountHandover(directory, coordinator);
    return { predecessor, candidate, directory, coordinator, supervisor };
  };
  it('binds the two exact workers and checks candidate owner work after committed transfer', async () => {
    const f = fixture();
    const result = await f.supervisor.transfer(account, user, 1, f.predecessor, f.candidate);
    expect(result).toMatchObject({
      status: 'OWNERSHIP_TRANSFERRED',
      generation: 2,
      proof: { positionCount: 1 },
    });
    expect(f.coordinator.handover).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: account,
        predecessor: f.predecessor.identity.instanceId,
        candidate: f.candidate.identity.instanceId,
        candidateSourceSha: f.candidate.identity.sourceSha,
        generation: 1,
      }),
    );
    const request = f.coordinator.handover.mock.calls[0][0];
    await request.readPredecessor();
    await request.readCandidate();
    expect(f.predecessor.readExposure).toHaveBeenCalledWith(account, user);
    expect(f.candidate.readExposure).toHaveBeenCalledWith(account, user);
    expect(f.candidate.readOwnedExposure).toHaveBeenCalledWith(account, user, 2);
  });
  it('never rolls back or marks a transfer safe when post-transfer verification is unknown', async () => {
    const f = fixture();
    f.candidate.readOwnedExposure.mockRejectedValueOnce(Error('unknown'));
    expect(await f.supervisor.transfer(account, user, 1, f.predecessor, f.candidate)).toEqual({
      status: 'TRANSFERRED_VERIFICATION_HELD',
      generation: 2,
    });
    expect(f.coordinator.handover).toHaveBeenCalledTimes(1);
  });
  it('does not request transfer on a stale route or proceed when an account is busy', async () => {
    const f = fixture();
    f.directory.route.mockReset().mockResolvedValue({ ...f.predecessor.identity, generation: 3 });
    expect(await f.supervisor.transfer(account, user, 1, f.predecessor, f.candidate)).toMatchObject(
      { status: 'HOLD' },
    );
    expect(f.coordinator.handover).not.toHaveBeenCalled();
    f.directory.route.mockResolvedValue({ ...f.predecessor.identity, generation: 1 });
    f.coordinator.handover.mockResolvedValueOnce({
      status: 'DEFERRED',
      reason: 'OPERATION_IN_FLIGHT',
    });
    expect(await f.supervisor.transfer(account, user, 1, f.predecessor, f.candidate)).toEqual({
      status: 'DEFERRED',
      reason: 'OPERATION_IN_FLIGHT',
    });
    expect(f.candidate.readOwnedExposure).not.toHaveBeenCalled();
  });
});
