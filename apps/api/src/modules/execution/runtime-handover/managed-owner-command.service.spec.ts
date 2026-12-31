import { ConfigService } from '@nestjs/config';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { BrokerMode } from '../../broker/interfaces/broker-adapter.interface';
import { randomUUID } from 'node:crypto';
import { ManagedOwnerCommandService } from './managed-owner-command.service';
import { ExecutionMode } from '../interfaces/execution-authority';
import { ExecutionConfirmationController } from '../execution-confirmation.controller';
import { BrokerService } from '../../broker/broker.service';
import { BrokerController } from '../../broker/broker.controller';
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
  it('connects an owned broker only within its exact runtime work and returns no credentials', async () => {
    const directory = { identity, route: jest.fn().mockResolvedValue(route) };
    const ops = { withRoutedAccountWork: jest.fn(async (_id, _gen, run) => run()) };
    const connectBroker = jest.fn().mockResolvedValue({
      id: account,
      userId: user,
      status: 'CONNECTED',
      encryptedCredentials: 'fixture-secret',
    });
    const service = new ManagedOwnerCommandService(
      { query: jest.fn() } as never,
      {
        get: jest.fn((token) => (token === BrokerService ? { connectBroker } : undefined)),
      } as never,
      directory as never,
      ops as never,
    );
    expect(await service.connect(user, account)).toEqual({
      brokerConnectionId: account,
      status: 'CONNECTED',
    });
    expect(ops.withRoutedAccountWork).toHaveBeenCalledWith(account, 2, expect.any(Function));
    expect(connectBroker).toHaveBeenCalledWith(account, user);
  });
  it('routes disconnect and delete through the exact owner without returning credentials', async () => {
    const directory = { identity, route: jest.fn().mockResolvedValue(route) };
    const ops = { withRoutedAccountWork: jest.fn(async (_id, _gen, run) => run()) };
    const disconnectBroker = jest.fn().mockResolvedValue(undefined);
    const deleteConnection = jest.fn().mockResolvedValue(undefined);
    const service = new ManagedOwnerCommandService(
      { query: jest.fn() } as never,
      {
        get: jest.fn().mockReturnValue({ disconnectBroker, deleteConnection }),
      } as never,
      directory as never,
      ops as never,
    );
    await expect(service.disconnect(user, account)).resolves.toEqual({
      brokerConnectionId: account,
      status: 'DISCONNECTED',
    });
    await expect(service.remove(user, account)).resolves.toEqual({
      brokerConnectionId: account,
      status: 'DELETED',
    });
    expect(disconnectBroker).toHaveBeenCalledWith(account, user, undefined, undefined);
    expect(deleteConnection).toHaveBeenCalledWith(account, user, undefined, undefined);
    const managed = {
      enabled: true,
      disconnect: jest.fn().mockRejectedValue(Error('unknown')),
      remove: jest.fn().mockResolvedValue({ brokerConnectionId: account, status: 'DELETED' }),
    };
    const legacy = { disconnectBroker: jest.fn(), deleteConnection: jest.fn() };
    const controller = new BrokerController(
      legacy as never,
      {} as never,
      directory as never,
      { get: jest.fn().mockReturnValue(managed) } as never,
    );
    await expect(controller.disconnectBroker(account, user)).rejects.toThrow('unknown');
    await controller.deleteConnection(account, user);
    expect(legacy.disconnectBroker).not.toHaveBeenCalled();
    expect(legacy.deleteConnection).not.toHaveBeenCalled();
    expect(managed.remove).toHaveBeenCalledWith(user, account);
  });
  it('queues even same-process credential rotation sealed, awaits exact generation, and never calls legacy rotation', async () => {
    const directory = { identity, route: jest.fn().mockResolvedValue(route) };
    const encryption = new CredentialEncryptionService(
      new ConfigService({
        BROKER_ENCRYPTION_KEY: 'fixture-only-secret-key-material-for-test-123456',
      }),
    );
    const dto = {
      brokerId: 'pepperstone-ctrader',
      accountId: '123456',
      accountType: BrokerMode.LIVE,
      apiKey: 'fixture-secret-credential',
    };
    const result = { brokerConnectionId: account, status: 'ROTATED', credentialGeneration: 4 };
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockResolvedValueOnce([{ status: 'COMPLETED', result }]);
    const moduleRef = { get: jest.fn().mockReturnValue(encryption) };
    const service = new ManagedOwnerCommandService(
      { query } as never,
      moduleRef as never,
      directory as never,
      {} as never,
    );
    await expect(service.rotate(user, account, 3, dto)).resolves.toEqual(result);
    expect(query.mock.calls[0][0]).toContain('enqueue_runtime_credential_rotation');
    expect(query.mock.calls[0][1].slice(1, 9)).toEqual([
      identity.instanceId,
      identity.sourceSha,
      identity.instanceId,
      identity.sourceSha,
      2,
      user,
      account,
      3,
    ]);
    expect(JSON.stringify(query.mock.calls)).not.toContain('fixture-secret-credential');
    expect(moduleRef.get).toHaveBeenCalledTimes(1);
    expect(moduleRef.get).toHaveBeenCalledWith(CredentialEncryptionService, { strict: false });
  });
  it('requests initial connection only through the durable authenticated enrollment path and waits for exact assigned owner', async () => {
    const directory = {
      identity,
      route: jest.fn().mockResolvedValueOnce(null).mockResolvedValue(route),
    };
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockResolvedValueOnce([{ status: 'CONNECTED' }]);
    const moduleRef = { get: jest.fn() };
    const service = new ManagedOwnerCommandService(
      { query } as never,
      moduleRef as never,
      directory as never,
      {} as never,
    );
    expect(await service.connect(user, account)).toEqual({
      brokerConnectionId: account,
      status: 'CONNECTED',
    });
    expect(query.mock.calls[0][0]).toContain('request_managed_new_account_connect');
    expect(query.mock.calls[0][1]).toEqual([
      account,
      user,
      identity.instanceId,
      identity.sourceSha,
      expect.any(String),
    ]);
    expect(moduleRef.get).not.toHaveBeenCalled();
  });
  it('controller reloads owner-scoped connection only after managed connect; never falls back on uncertain response', async () => {
    const broker = {
      connectBroker: jest.fn(),
      findConnectionById: jest.fn().mockResolvedValue({ id: account, status: 'CONNECTED' }),
    };
    const managed = {
      enabled: true,
      connect: jest
        .fn()
        .mockResolvedValueOnce({ brokerConnectionId: account, status: 'CONNECTED' })
        .mockRejectedValueOnce(Error('unknown')),
    };
    const controller = new BrokerController(
      broker as never,
      {} as never,
      { identity } as never,
      { get: jest.fn().mockReturnValue(managed) } as never,
    );
    expect(await controller.connectBroker(account, user)).toMatchObject({
      id: account,
      status: 'CONNECTED',
    });
    expect(managed.connect).toHaveBeenCalledWith(user, account);
    expect(broker.findConnectionById).toHaveBeenCalledWith(account, user);
    await expect(controller.connectBroker(account, user)).rejects.toThrow('unknown');
    expect(broker.connectBroker).not.toHaveBeenCalled();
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
