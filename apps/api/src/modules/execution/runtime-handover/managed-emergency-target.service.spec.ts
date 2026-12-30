import { randomUUID } from 'crypto';
import { ManagedEmergencyTargetService } from './managed-emergency-target.service';
import type { OrderRuntimeOperationService } from './order-runtime-operation.service';

const worker = randomUUID(),
  account = randomUUID(),
  user = randomUUID(),
  trade = randomUUID(),
  target = randomUUID(),
  work = randomUUID();
describe('managed emergency target service', () => {
  it('captures the exact active risk revision on the caller transaction, not outside it', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ revision: '4' }])
      .mockResolvedValueOnce([{ result: 2 }]);
    const db = { query: jest.fn() };
    const service = new ManagedEmergencyTargetService(
      worker,
      db,
      {} as OrderRuntimeOperationService,
    );
    expect(await service.captureWithinTransaction({ query }, user)).toBe(2);
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('risk_profiles'), [user]],
      [expect.stringContaining('capture_runtime_emergency_targets'), [user, 4]],
    ]);
    expect(db.query).not.toHaveBeenCalled();
  });
  it('claims only an owned routed target, releases work after callback failure, and does not immediately retry', async () => {
    const query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT e.target_id'))
        return [
          {
            target_id: target,
            user_id: user,
            trade_id: trade,
            broker_connection_id: account,
            generation: '2',
            trade_status: 'OPEN',
          },
        ];
      return [{ result: true }];
    });
    const ops = {
      beginAccountWork: jest
        .fn()
        .mockResolvedValue({ connectionId: account, generation: 2, workId: work }),
      finishAccountWork: jest.fn().mockResolvedValue(undefined),
    };
    const service = new ManagedEmergencyTargetService(
      worker,
      { query },
      ops as unknown as OrderRuntimeOperationService,
    );
    const close = jest.fn().mockRejectedValue(new Error('fixture unknown outcome'));
    await service.runOwnedCycle(close);
    expect(ops.beginAccountWork).toHaveBeenCalledWith(account, 2);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('claim_runtime_emergency_target'), [
      account,
      worker,
      2,
      target,
      work,
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(trade, user);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('finish_runtime_emergency_target'), [
      account,
      worker,
      2,
      target,
      work,
    ]);
    expect(ops.finishAccountWork).toHaveBeenCalledTimes(1);
  });
  it('does not call close if native outcome is pending or ownership changed', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([
        {
          target_id: target,
          user_id: user,
          trade_id: trade,
          broker_connection_id: account,
          generation: '2',
          trade_status: 'PENDING',
        },
      ]);
    const ops = {
      beginAccountWork: jest.fn().mockRejectedValue(new Error('owner changed')),
      finishAccountWork: jest.fn(),
    };
    const service = new ManagedEmergencyTargetService(
      worker,
      { query },
      ops as unknown as OrderRuntimeOperationService,
    );
    const close = jest.fn();
    await service.runOwnedCycle(close);
    expect(close).not.toHaveBeenCalled();
    expect(ops.beginAccountWork).not.toHaveBeenCalled();
    query.mockResolvedValue([
      {
        target_id: target,
        user_id: user,
        trade_id: trade,
        broker_connection_id: account,
        generation: '2',
        trade_status: 'OPEN',
      },
    ]);
    await service.runOwnedCycle(close);
    expect(ops.beginAccountWork).toHaveBeenCalledWith(account, 2);
    expect(close).not.toHaveBeenCalled();
  });
});
