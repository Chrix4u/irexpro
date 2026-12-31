import { BrokerParityV7Service } from './broker-parity-v7.service';

describe('managed broker parity collector', () => {
  it('candidate cannot start a legacy timer or consume an unowned target slot; the exact owner may collect it', async () => {
    const values: Record<string, unknown> = {
      'brokerParityV7.enabled': true,
      'brokerParityV7.userId': 'fixture-user',
      'brokerParityV7.sourceConnectionId': 'source',
      'brokerParityV7.paperConnectionId': 'paper',
    };
    const config = { get: jest.fn((k, f) => values[k] ?? f) };
    const broker = {
      findConnectionById: jest.fn().mockImplementation(async (id) => ({
        brokerId: id === 'source' ? 'metatrader5' : 'paper-broker',
      })),
      getOhlcvForConnection: jest.fn().mockResolvedValue([]),
    };
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(false),
      requireCurrentAccountWork: jest.fn().mockReturnValue({ generation: 1 }),
      withAccountWork: jest.fn().mockImplementation(async (_id, run) => run()),
    };
    const service = new BrokerParityV7Service(
      config as never,
      broker as never,
      {} as never,
      {} as never,
      { prepareManagedGeneration: jest.fn() } as never,
      runtime as never,
    );
    const timer = jest.spyOn(global, 'setInterval');
    try {
      service.onModuleInit();
      expect(timer).not.toHaveBeenCalled();
      expect(service.getManagedCycle().intervalMs).toBe(15000);
      const now = new Date('2026-10-05T10:10:00.000Z');
      await service.maybeCollect(now);
      await service.collectOnce(now);
      expect(broker.findConnectionById).not.toHaveBeenCalled();
      runtime.canRunAccount.mockResolvedValue(true);
      await service.maybeCollect(now);
      expect(runtime.withAccountWork).toHaveBeenCalledWith('paper', expect.any(Function));
      expect(broker.findConnectionById).toHaveBeenCalledWith('source', 'fixture-user');
      expect(broker.findConnectionById).toHaveBeenCalledWith('paper', 'fixture-user');
      expect(broker.getOhlcvForConnection).toHaveBeenCalledTimes(1);
      await service.maybeCollect(now);
      expect(broker.getOhlcvForConnection).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
      service.onModuleDestroy();
    }
  });
});
