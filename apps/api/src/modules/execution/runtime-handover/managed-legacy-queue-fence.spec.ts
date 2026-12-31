import { Module } from '@nestjs/common';
import { NestFactory, ModuleRef } from '@nestjs/core';
import { BullModule, BullRegistrar } from '@nestjs/bullmq';
import { TradeReconciliationProducer } from '../jobs/trade-reconciliation.producer';
import { ExecutionExpiryProducer } from '../jobs/execution-expiry.producer';
import { BrokerHealthCheckProducer } from '../../broker/jobs/broker-health-check.producer';

describe('managed queue startup isolation', () => {
  it('actual BullMQ registrar will not register workers when managed root uses manualRegistration', async () => {
    @Module({
      imports: [
        BullModule.forRootAsync({
          useFactory: () => ({ connection: { host: '127.0.0.1', port: 1 } }),
          extraOptions: { manualRegistration: true },
        }),
      ],
    })
    class Fixture {}
    const app = await NestFactory.createApplicationContext(Fixture, { logger: false });
    try {
      const explorer = { register: jest.fn() };
      const registrar = new BullRegistrar(app.get(ModuleRef), explorer as never);
      registrar.onModuleInit();
      expect(explorer.register).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('all three legacy repeatable producers do no Redis writes on managed boot', async () => {
    const queue = {
      getRepeatableJobs: jest.fn(),
      removeRepeatableByKey: jest.fn(),
      add: jest.fn(),
    };
    const runtime = {} as never;
    await new TradeReconciliationProducer(queue as never, runtime).onModuleInit();
    await new ExecutionExpiryProducer(queue as never, runtime).onModuleInit();
    await new BrokerHealthCheckProducer(queue as never, runtime).onModuleInit();
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });
  it('legacy producers retain normal scheduling', async () => {
    const queue = {
      getRepeatableJobs: jest.fn().mockResolvedValue([]),
      removeRepeatableByKey: jest.fn(),
      add: jest.fn().mockResolvedValue(undefined),
    };
    await new TradeReconciliationProducer(queue as never).onModuleInit();
    await new ExecutionExpiryProducer(queue as never).onModuleInit();
    await new BrokerHealthCheckProducer(queue as never).onModuleInit();
    expect(queue.getRepeatableJobs).toHaveBeenCalledTimes(3);
    expect(queue.add).toHaveBeenCalledTimes(4);
  });
});
