import { ManagedRuntimeHost } from './managed-runtime-host';
import { TradeCloseReason } from '../entities/trade.entity';

describe('managed runtime host exact service composition', () => {
  it('binds actual service cycles and existing emergency close, without auto-starting any worker', async () => {
    const runtime = {
      startReadReady: jest.fn().mockImplementation(async (cycles) => {
        await cycles.reconcile();
        await cycles.scan.run();
        await cycles.vpsScanner.run();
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
    const host = new ManagedRuntimeHost(
      runtime as never,
      reconcile as never,
      scan as never,
      profit as never,
      recovery as never,
      health as never,
      execution as never,
      vpsScanner as never,
    );
    expect(runtime.startReadReady).not.toHaveBeenCalled();
    await host.startReadReady();
    expect(reconcile.runManagedCycle).toHaveBeenCalledTimes(1);
    expect(scan.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(vpsScanner.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(profit.getManagedCycle().run).toHaveBeenCalledTimes(1);
    expect(recovery.getManagedSchedulerRecoveryCycle().run).toHaveBeenCalledTimes(1);
    expect(health.runManagedCycle).toHaveBeenCalledTimes(1);
    expect(execution.closeTrade).toHaveBeenCalledWith(
      'trade',
      'owner',
      TradeCloseReason.KILL_SWITCH_FORCE_CLOSE,
    );
    await host.retireAndStop();
    expect(runtime.retireAndStop).toHaveBeenCalledTimes(1);
  });
});
