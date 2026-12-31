import { ManagedNewAccountAdmissionService } from './managed-new-account-admission.service';
import { randomUUID } from 'node:crypto';

describe('managed enrollment worker', () => {
  const worker = randomUUID(),
    user = randomUUID(),
    paper = randomUUID(),
    native = randomUUID(),
    blocked = randomUUID();
  const identities = { instanceId: worker, sourceSha: 'a'.repeat(40) };
  it('enrolls only claimed new accounts, paper without invented provider evidence and native with fresh exact flat evidence', async () => {
    const now = new Date(),
      digest = 'b'.repeat(64);
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { connection_id: paper, account_user_id: user, kind: 'PAPER', credential_gen: 0 },
        { connection_id: blocked, account_user_id: user, kind: 'CTRADER', credential_gen: 0 },
        { connection_id: native, account_user_id: user, kind: 'CTRADER', credential_gen: 2 },
      ])
      .mockResolvedValue([{ result: true }]);
    const readRuntimeHandoverProof = jest.fn().mockImplementation(async (id) => ({
      digest,
      observedAt: now,
      credentialGeneration: id === native ? 2 : 0,
      positionCount: id === blocked ? 1 : 0,
    }));
    const service = new ManagedNewAccountAdmissionService(
      { query } as never,
      { identity: identities } as never,
      { readRuntimeHandoverProof } as never,
    );
    expect(await service.run(3)).toEqual({ claimed: 3, admitted: 2, held: 1 });
    expect(readRuntimeHandoverProof.mock.calls).toEqual([
      [blocked, user],
      [native, user],
    ]);
    expect(query.mock.calls[0][1]).toEqual([worker, identities.sourceSha, 3]);
    expect(query.mock.calls.slice(1).map((c) => c[1])).toEqual([
      [paper, user, worker, identities.sourceSha, 3, 0, null, null, 0],
      [native, user, worker, identities.sourceSha, 3, 2, digest, now, 0],
    ]);
  });
  it('runs only a claimed initial native connect, acknowledges its durable outcome, then admits using fresh possibly rotated credentials', async () => {
    const request = randomUUID(),
      now = new Date(),
      digest = 'b'.repeat(64);
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        {
          connection_id: native,
          account_user_id: user,
          kind: 'CTRADER',
          credential_gen: 0,
          initial_connect_request: request,
        },
      ])
      .mockResolvedValue([{ result: true }]);
    const connectInitialManagedBroker = jest
      .fn()
      .mockResolvedValue({ id: native, userId: user, status: 'CONNECTED' });
    const readRuntimeHandoverProof = jest
      .fn()
      .mockResolvedValue({ digest, observedAt: now, credentialGeneration: 1, positionCount: 0 });
    const service = new ManagedNewAccountAdmissionService(
      { query } as never,
      { identity: identities } as never,
      { connectInitialManagedBroker, readRuntimeHandoverProof } as never,
    );
    expect(await service.run(3)).toEqual({ claimed: 1, admitted: 1, held: 0 });
    expect(connectInitialManagedBroker).toHaveBeenCalledWith(native, user, request, 3);
    expect(query.mock.calls[1][1]).toEqual([
      native,
      user,
      worker,
      identities.sourceSha,
      3,
      request,
      'CONNECTED',
    ]);
    expect(query.mock.calls[2][1]).toEqual([
      native,
      user,
      worker,
      identities.sourceSha,
      3,
      1,
      digest,
      now,
      0,
    ]);
    expect(readRuntimeHandoverProof).toHaveBeenCalledTimes(1);
  });
  it('does not read providers when global claim is refused, or admit a changed credential generation', async () => {
    const query = jest
      .fn()
      .mockRejectedValueOnce(Error('not global owner'))
      .mockResolvedValueOnce([
        { connection_id: native, account_user_id: user, kind: 'CTRADER', credential_gen: 0 },
      ]);
    const readRuntimeHandoverProof = jest.fn().mockResolvedValue({
      digest: 'b'.repeat(64),
      observedAt: new Date(),
      credentialGeneration: 1,
      positionCount: 0,
    });
    const service = new ManagedNewAccountAdmissionService(
      { query } as never,
      { identity: identities } as never,
      { readRuntimeHandoverProof } as never,
    );
    await expect(service.run(1)).rejects.toThrow();
    expect(readRuntimeHandoverProof).not.toHaveBeenCalled();
    expect(await service.run(2)).toEqual({ claimed: 1, admitted: 0, held: 1 });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
