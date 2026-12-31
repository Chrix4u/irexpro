import { randomUUID } from 'node:crypto';
import { ManagedOwnerCommandService } from './managed-owner-command.service';
import { ExecutionMode } from '../interfaces/execution-authority';
import { ExecutionConfirmationController } from '../execution-confirmation.controller';
import { TradingService } from '../../trading/trading.service';
import { ExecutionConfirmationService } from '../execution-confirmation.service';
describe('managed typed owner commands', () => {
  const identity = { instanceId: randomUUID(), sourceSha: 'e'.repeat(40) };
  const route = { ...identity, generation: 2 };
  const user = randomUUID(),
    account = randomUUID(),
    session = randomUUID(),
    confirmation = randomUUID(),
    trade = randomUUID();
  it('pins actual owner scope before the existing start and confirmation service callbacks', async () => {
    const db = { query: jest.fn().mockResolvedValue([{ broker_connection_id: account }]) };
    const directory = { identity, route: jest.fn().mockResolvedValue(route) };
    const ops = { withRoutedAccountWork: jest.fn(async (_account, _generation, run) => run()) };
    const start = jest.fn().mockResolvedValue({
      id: session,
      brokerConnectionId: account,
      executionMode: ExecutionMode.SEMI_AUTO,
    });
    const confirm = jest.fn().mockResolvedValue({
      confirmationId: confirmation,
      status: 'CONSUMED',
      tradeId: trade,
      tradeStatus: 'OPEN',
    });
    const moduleRef = {
      get: jest.fn((token) =>
        token === TradingService
          ? { startTradingSession: start }
          : token === ExecutionConfirmationService
            ? { confirm }
            : undefined,
      ),
    };
    const service = new ManagedOwnerCommandService(
      db as never,
      moduleRef as never,
      directory as never,
      ops as never,
    );
    expect(await service.start(user, account, ExecutionMode.SEMI_AUTO)).toMatchObject({
      id: session,
      brokerConnectionId: account,
    });
    expect(await service.confirm(user, confirmation)).toMatchObject({
      confirmationId: confirmation,
      status: 'CONSUMED',
    });
    expect(ops.withRoutedAccountWork).toHaveBeenCalledTimes(2);
    expect(ops.withRoutedAccountWork).toHaveBeenCalledWith(account, 2, expect.any(Function));
    expect(start).toHaveBeenCalledWith(user, account, ExecutionMode.SEMI_AUTO);
    expect(confirm).toHaveBeenCalledWith(user, confirmation);
    directory.route.mockResolvedValueOnce(route).mockResolvedValueOnce({ ...route, generation: 3 });
    await expect(service.start(user, account, ExecutionMode.SEMI_AUTO)).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('does not fall back to local execution after ambiguous confirmation', async () => {
    const legacy = { confirm: jest.fn() };
    const result = {
      confirmationId: confirmation,
      status: 'CONSUMED',
      tradeId: trade,
      tradeStatus: 'OPEN',
    };
    const managed = {
      enabled: true,
      confirm: jest.fn().mockResolvedValueOnce(result).mockRejectedValueOnce(Error('unknown')),
    };
    const controller = new ExecutionConfirmationController(legacy as never, managed as never);
    expect(await controller.confirm(user, confirmation)).toEqual(result);
    expect(managed.confirm).toHaveBeenCalledWith(user, confirmation);
    await expect(controller.confirm(user, confirmation)).rejects.toThrow('unknown');
    expect(legacy.confirm).not.toHaveBeenCalled();
  });
});
