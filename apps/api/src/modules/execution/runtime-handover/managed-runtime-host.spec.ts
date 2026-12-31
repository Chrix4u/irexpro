import { ManagedRuntimeHost } from './managed-runtime-host';
import { TradeCloseReason } from '../entities/trade.entity';

describe('managed runtime host exact service composition', () => {
  it('binds actual service cycles and existing emergency close, without auto-starting any worker', async () => {
    const identity = { instanceId: 'worker', sourceSha: 'a'.repeat(40) };
    const claim = { connectionId: 'account', generation: 2, workId: 'work' };
    const route = jest.fn().mockResolvedValue({ ...identity, generation: 2 });
    const operations = {
      beginAccountWork: jest.fn().mockResolvedValue(claim),
      runClaimedAccountWork: jest.fn(async (_claim, run) => run()),
      finishAccountWork: jest.fn().mockResolvedValue(undefined),
      requireCompletedAccountWork: jest.fn().mockResolvedValue(undefined),
    };
    const broker = {
      readRuntimeHandoverProof: jest.fn().mockResolvedValue({
        digest: 'b'.repeat(64),
        positionCount: 1,
        credentialGeneration: 0,
        observedAt: new Date(),
      }),
    };
    const runtime = {
      directory: { identity, route },
      operations,
      startReadReady: jest.fn().mockImplementation(async (cycles) => {
        await cycles.reconcile();
        await cycles.manualClose.run();
        await cycles.ownerCommands.run();
        await cycles.ctraderQuoteHistory.run();
        await cycles.ctraderLiveQuotes.run();
        await cycles.ctraderMinute.run();
        await cycles.metaApiQuotes.run();
        await cycles.scan.run();
        await cycles.vpsScanner.run();
        await cycles.paperMark.run();
        await cycles.paperProtection.run();
        await cycles.brokerParity.run();
        await cycles.demoDrawdown.run();
        await cycles.profit.run();
        await cycles.schedulerRecovery.run();
        await cycles.health.run();
        await cycles.close('trade', 'owner');
      }),
      retireAndStop: jest.fn().mockResolvedValue(undefined),
    };
    const reconcile = { runManagedCycle: jest.fn() };
    const scan = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 15000, run: jest.fn() }),
    };
    const profit = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 5000, run: jest.fn() }),
    };
    const recovery = {
      getManagedSchedulerRecoveryCycle: jest
        .fn()
        .mockReturnValue({ intervalMs: 30000, run: jest.fn() }),
    };
    const health = { runManagedCycle: jest.fn() };
    const execution = { closeTrade: jest.fn() };
    const vpsScanner = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 15000, run: jest.fn() }),
    };
    const paperCycles = {
      mark: { intervalMs: 5000, run: jest.fn() },
      protection: { intervalMs: 1000, run: jest.fn() },
    };
    const paper = { getManagedCycles: jest.fn().mockReturnValue(paperCycles) };
    const parity = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 15000, run: jest.fn() }),
    };
    const drawdown = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 15000, run: jest.fn() }),
    };
    const manual = {
      getManagedCycle: jest.fn().mockReturnValue({ intervalMs: 200, run: jest.fn() }),
    };
    const quotes = {
      history: { intervalMs: 15000, run: jest.fn() },
      quotes: { intervalMs: 1000, run: jest.fn() },
      minute: { intervalMs: 1000, run: jest.fn() },
    };
    const twelve = { startManaged: jest.fn(), stopManaged: jest.fn() };
    const deriv = { startManaged: jest.fn(), stopManaged: jest.fn() };
    const host = new ManagedRuntimeHost(
      runtime as never,
      reconcile as never,
      scan as never,
      profit as never,
      recovery as never,
      health as never,
      execution as never,
      vpsScanner as never,
      paper as never,
      parity as never,
      drawdown as never,
      manual as never,
      manual as never,
      { getManagedCycles: () => quotes } as never,
      { getManagedCycle: () => ({ intervalMs: 30000, run: jest.fn() }) } as never,
      twelve as never,
      deriv as never,
      broker as never,
    );
    expect(runtime.startReadReady).not.toHaveBeenCalled();
    await host.startReadReady();
    expect(reconcile.runManagedCycle).toHaveBeenCalledTimes(1);
    expect(manual.getManagedCycle().run).toHaveBeenCalledTimes(2);
    expect(quotes.history.run).toHaveBeenCalledTimes(1);
    expect(quotes.quotes.run).toHaveBeenCalledTimes(1);
    expect(quotes.minute.run).toHaveBeenCalledTimes(1);
    expect(scan.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(vpsScanner.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(paperCycles.mark.run).toHaveBeenCalledTimes(1);
    expect(paperCycles.protection.run).toHaveBeenCalledTimes(1);
    expect(parity.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(drawdown.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(profit.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(recovery.getManagedSchedulerRecoveryCycle().run).toHaveBeenCalledTimes(1);
    expect(health.runManagedCycle).toHaveBeenCalledTimes(1);
    expect(execution.closeTrade).toHaveBeenCalledWith(
      'trade',
      'owner',
      TradeCloseReason.KILL_SWITCH_FORCE_CLOSE,
    );
    expect(twelve.startManaged).not.toHaveBeenCalled();
    expect(deriv.startManaged).not.toHaveBeenCalled();
    await host.startPaperStreams('paper', 3);
    expect(twelve.startManaged).toHaveBeenCalledWith('paper', 3);
    expect(deriv.startManaged).toHaveBeenCalledWith('paper', 3);
    await expect(host.stopPaperStreams('other', 3)).rejects.toThrow('binding mismatch');
    expect(twelve.stopManaged).not.toHaveBeenCalled();
    await host.stopPaperStreams('paper', 3);
    expect(twelve.stopManaged).toHaveBeenCalledTimes(1);
    expect(deriv.stopManaged).toHaveBeenCalledTimes(1);
    expect(await host.readOwnedExposure('account', 'user', 2)).toMatchObject({ positionCount: 1 });
    expect(operations.beginAccountWork).toHaveBeenCalledWith('account', 2);
    expect(operations.runClaimedAccountWork).toHaveBeenCalledWith(claim, expect.any(Function));
    expect(operations.finishAccountWork).toHaveBeenCalledWith(claim);
    expect(operations.requireCompletedAccountWork).toHaveBeenCalledWith(claim);
    route.mockResolvedValueOnce({ ...identity, generation: 3 });
    await expect(host.readOwnedExposure('account', 'user', 2)).rejects.toThrow();
    expect(operations.beginAccountWork).toHaveBeenCalledTimes(1);
    operations.requireCompletedAccountWork.mockRejectedValueOnce(Error('unknown completion'));
    await expect(host.readOwnedExposure('account', 'user', 2)).rejects.toThrow(
      'unknown completion',
    );
    await host.retireAndStop();
    expect(runtime.retireAndStop).toHaveBeenCalledTimes(1);
  });
});
