/**
 * Unit tests for TradeReconciliationJob (Sprint 50 PR-4 worker).
 *
 * Both `bullmq` and `@nestjs/bullmq` are mocked at the module level so that:
 *   1. No BullMQ Worker is instantiated (no Redis TCP connection).
 *   2. bullmq does not register process-level async_hooks or event handlers
 *      that prevent the Jest worker process from exiting cleanly.
 */
jest.mock('bullmq', () => ({
  Job: class Job {},
  Worker: class Worker {
    close() {
      return Promise.resolve();
    }
  },
  Queue: class Queue {
    close() {
      return Promise.resolve();
    }
  },
}));

jest.mock('@nestjs/bullmq', () => {
  class WorkerHost {
    worker: null = null;
    onApplicationBootstrap() {}
    onModuleDestroy() {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async process(_job: any): Promise<any> {
      return undefined;
    }
  }
  return {
    WorkerHost,
    Processor: () => (Class: unknown) => Class,
    InjectQueue: () => (target: object, key: string) => {
      // no-op: the queue injection is not exercised in unit tests
      void target;
      void key;
    },
  };
});

import { Test } from '@nestjs/testing';
import { OrderRuntimeOperationService } from '../runtime-handover/order-runtime-operation.service';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TradeReconciliationJob, TradeReconciliationCycle } from './trade-reconciliation.job';
import { TradeReconciliationProducer } from './trade-reconciliation.producer';
import {
  ReconciliationRunOutcome,
  StateReconciliationService,
} from '../reconciliation/state-reconciliation.service';
import {
  ProtectiveOrderReconciliationService,
  ProtectiveReconciliationOutcome,
} from '../reconciliation/protective-order-reconciliation.service';
import { ReconciliationRunStatus } from '../reconciliation/reconciliation.enums';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { ExecutionService } from '../execution.service';
import { LivePaperMarketDataService } from '../../broker/services/live-paper-market-data.service';

const makeConnection = (id: string): BrokerConnection =>
  ({ id, userId: `user-${id}`, brokerId: 'paper-broker' }) as unknown as BrokerConnection;

const makeOutcome = (
  id: string,
  overrides: Partial<ReconciliationRunOutcome> = {},
): ReconciliationRunOutcome => ({
  runId: `run-${id}`,
  brokerConnectionId: id,
  status: ReconciliationRunStatus.COMPLETED,
  discrepanciesDetected: 0,
  discrepanciesNew: 0,
  discrepanciesAutoResolved: 0,
  discrepanciesOpen: 0,
  errors: 0,
  ...overrides,
});

const fakeJob = { id: 'job-1', data: {} } as never;

const makeProtectiveOutcome = (
  overrides: Partial<ProtectiveReconciliationOutcome> = {},
): ProtectiveReconciliationOutcome => ({
  checked: 0,
  protectedCount: 0,
  repairedCount: 0,
  repairFailedCount: 0,
  skippedCount: 0,
  status: 'OK',
  ...overrides,
});

describe('TradeReconciliationJob', () => {
  let job: TradeReconciliationJob;
  let runtimeOrders: {
    settleDeferredForAccount: jest.Mock;
    settleDemoStopObligationsForAccount: jest.Mock;
    canRunAccount: jest.Mock;
    withAccountWork: jest.Mock;
  };
  let managedJob: TradeReconciliationCycle;
  let legacyCycle: TradeReconciliationCycle;
  let stateReconciliation: {
    findReconcilableConnections: jest.Mock;
    runForConnection: jest.Mock;
    getProviderQuotaCooldownUntil: jest.Mock;
  };
  let protectiveOrderReconciliation: { reconcileProtectiveOrders: jest.Mock };
  let executionService: { closeStopRequestedAiPositions: jest.Mock };
  let livePaperMarketData: { isLiveConnection: jest.Mock };
  let configService: { get: jest.Mock };

  beforeEach(async () => {
    runtimeOrders = {
      settleDeferredForAccount: jest.fn().mockResolvedValue(0),
      settleDemoStopObligationsForAccount: jest.fn().mockResolvedValue(0),
      canRunAccount: jest.fn().mockResolvedValue(true),
      withAccountWork: jest.fn(async (_id, run) => run()),
    };
    stateReconciliation = {
      findReconcilableConnections: jest.fn().mockResolvedValue([]),
      runForConnection: jest.fn(),
      getProviderQuotaCooldownUntil: jest.fn().mockReturnValue(null),
    };
    protectiveOrderReconciliation = {
      reconcileProtectiveOrders: jest.fn().mockResolvedValue(makeProtectiveOutcome()),
    };
    executionService = {
      closeStopRequestedAiPositions: jest.fn().mockResolvedValue([]),
    };
    livePaperMarketData = {
      isLiveConnection: jest.fn().mockReturnValue(false),
    };
    configService = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };

    const module = await Test.createTestingModule({
      providers: [
        TradeReconciliationJob,
        TradeReconciliationCycle,
        { provide: StateReconciliationService, useValue: stateReconciliation },
        {
          provide: ProtectiveOrderReconciliationService,
          useValue: protectiveOrderReconciliation,
        },
        { provide: ExecutionService, useValue: executionService },
        { provide: LivePaperMarketDataService, useValue: livePaperMarketData },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();
    module.useLogger(false);
    job = module.get(TradeReconciliationJob);
    legacyCycle = module.get(TradeReconciliationCycle);
    managedJob = new TradeReconciliationCycle(
      stateReconciliation as unknown as StateReconciliationService,
      protectiveOrderReconciliation as unknown as ProtectiveOrderReconciliationService,
      executionService as unknown as ExecutionService,
      livePaperMarketData as unknown as LivePaperMarketDataService,
      configService as unknown as ConfigService,
      runtimeOrders as unknown as OrderRuntimeOperationService,
    );
    Logger.overrideLogger(false);
  });

  it('rechecks detached managed receipts only after successful native reconciliation', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    stateReconciliation.runForConnection
      .mockResolvedValueOnce(makeOutcome('conn-1'))
      .mockResolvedValueOnce(makeOutcome('conn-2', { status: ReconciliationRunStatus.FAILED }));
    await managedJob.runManagedCycle();
    expect(runtimeOrders.settleDeferredForAccount.mock.calls).toEqual([['conn-1']]);
    expect(runtimeOrders.settleDemoStopObligationsForAccount.mock.calls).toEqual([
      ['conn-1'],
      ['conn-2'],
    ]);
  });
  it('managed workers refuse consuming the shared legacy queue before discovery', async () => {
    await expect(new TradeReconciliationJob(managedJob).process(fakeJob)).rejects.toThrow(
      'Managed reconciliation cannot consume the legacy queue',
    );
    expect(stateReconciliation.findReconcilableConnections).not.toHaveBeenCalled();
  });

  it('each managed cycle holds ownership for all safety work and skips foreign accounts', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('own'),
      makeConnection('foreign'),
      makeConnection('changed'),
    ]);
    runtimeOrders.canRunAccount.mockImplementation(async (id) => id !== 'foreign');
    runtimeOrders.withAccountWork.mockImplementation(async (id, run) => {
      if (id === 'changed') throw new Error('lost admission before work');
      return run();
    });
    stateReconciliation.runForConnection.mockResolvedValue(makeOutcome('own'));
    const result = await managedJob.runManagedCycle();
    expect(runtimeOrders.withAccountWork.mock.calls.map(([id]) => id)).toEqual(['own', 'changed']);
    expect(stateReconciliation.runForConnection.mock.calls.map(([c]) => c.id)).toEqual(['own']);
    expect(
      protectiveOrderReconciliation.reconcileProtectiveOrders.mock.calls.map(([c]) => c.id),
    ).toEqual(['own']);
    expect(executionService.closeStopRequestedAiPositions.mock.calls).toEqual([
      ['user-own', 'own'],
    ]);
    expect(result.connectionsReconciled).toBe(1);
    expect(result.failedConnections).toBe(1);
  });

  it('managed runtime does not overlap periodic cycles or lose the next cycle after completion', async () => {
    let finish!: (value: BrokerConnection[]) => void;
    stateReconciliation.findReconcilableConnections.mockImplementationOnce(
      () =>
        new Promise<BrokerConnection[]>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = managedJob.runManagedCycle();
    await expect(managedJob.runManagedCycle()).rejects.toThrow(
      'Managed reconciliation already running',
    );
    expect(stateReconciliation.findReconcilableConnections).toHaveBeenCalledTimes(1);
    finish([]);
    await pending;
    await managedJob.runManagedCycle();
    expect(stateReconciliation.findReconcilableConnections).toHaveBeenCalledTimes(2);
    await expect(legacyCycle.runManagedCycle()).rejects.toThrow(
      'Managed reconciliation not configured',
    );
  });

  it('refuses to schedule or remove shared Redis jobs in managed mode', async () => {
    const queue = {
      getRepeatableJobs: jest.fn(),
      removeRepeatableByKey: jest.fn(),
      add: jest.fn(),
    };
    const producer = new TradeReconciliationProducer(
      queue as never,
      runtimeOrders as unknown as OrderRuntimeOperationService,
    );
    await expect(producer.onModuleInit()).resolves.toBeUndefined();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
    expect(queue.getRepeatableJobs).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('leaves the legacy repeatable and immediate recovery producer behavior intact', async () => {
    const queue = {
      getRepeatableJobs: jest.fn().mockResolvedValue([{ key: 'old' }]),
      removeRepeatableByKey: jest.fn().mockResolvedValue(undefined),
      add: jest.fn().mockResolvedValue(undefined),
    };
    await new TradeReconciliationProducer(queue as never).onModuleInit();
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith('old');
    expect(queue.add).toHaveBeenCalledTimes(2);
  });

  it('returns zero aggregates when no connections need reconciliation', async () => {
    const result = await job.process(fakeJob);
    expect(result).toEqual({
      connectionsReconciled: 0,
      discrepanciesDetected: 0,
      discrepanciesNew: 0,
      discrepanciesAutoResolved: 0,
      discrepanciesOpen: 0,
      failedConnections: 0,
      protectiveOrdersChecked: 0,
      protectiveOrdersRepaired: 0,
      protectiveRepairsFailed: 0,
    });
    expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
  });

  it('runs ONE full state reconciliation per discovered connection', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    stateReconciliation.runForConnection
      .mockResolvedValueOnce(
        makeOutcome('conn-1', {
          discrepanciesDetected: 2,
          discrepanciesNew: 1,
          discrepanciesOpen: 1,
        }),
      )
      .mockResolvedValueOnce(makeOutcome('conn-2', { discrepanciesAutoResolved: 3 }));

    const result = await job.process(fakeJob);

    expect(stateReconciliation.runForConnection).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      connectionsReconciled: 2,
      discrepanciesDetected: 2,
      discrepanciesNew: 1,
      discrepanciesAutoResolved: 3,
      discrepanciesOpen: 1,
      failedConnections: 0,
    });
  });

  it('counts FAILED runs without breaking the cycle', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    stateReconciliation.runForConnection
      .mockResolvedValueOnce(
        makeOutcome('conn-1', { status: ReconciliationRunStatus.FAILED, errors: 1 }),
      )
      .mockResolvedValueOnce(makeOutcome('conn-2'));

    const result = await job.process(fakeJob);
    expect(result.failedConnections).toBe(1);
  });

  it('survives a run that throws (the loop never breaks)', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    stateReconciliation.runForConnection
      .mockRejectedValueOnce(new Error('unexpected explosion'))
      .mockResolvedValueOnce(makeOutcome('conn-2'));

    const result = await job.process(fakeJob);
    expect(result.failedConnections).toBe(1);
    expect(stateReconciliation.runForConnection).toHaveBeenCalledTimes(2);
  });

  it('processes connections SEQUENTIALLY (stateful adapter model)', async () => {
    const order: string[] = [];
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    stateReconciliation.runForConnection.mockImplementation(async (conn: BrokerConnection) => {
      order.push(`start:${conn.id}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end:${conn.id}`);
      return makeOutcome(conn.id);
    });

    await job.process(fakeJob);
    expect(order).toEqual(['start:conn-1', 'end:conn-1', 'start:conn-2', 'end:conn-2']);
  });

  // ─── Round 6 §8: the protective-order loop ─────────────────────────────

  it('defers the heavy live-PAPER sweep while the FX weekly session is closed and preserves safety follow-ups', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-17T12:00:00.000Z'));
    try {
      const connection = makeConnection('conn-weekend');
      livePaperMarketData.isLiveConnection.mockReturnValue(true);
      stateReconciliation.findReconcilableConnections.mockResolvedValue([connection]);

      const result = await job.process(fakeJob);

      expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
      expect(executionService.closeStopRequestedAiPositions).toHaveBeenCalledWith(
        'user-conn-weekend',
        'conn-weekend',
      );
      expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledWith(
        connection,
      );
      expect(result).toMatchObject({ connectionsReconciled: 0, failedConnections: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses the configured VPS live-PAPER binding during bootstrap before the in-memory claim exists', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-17T12:00:00.000Z'));
    try {
      const connection = makeConnection('conn-configured-live-paper');
      livePaperMarketData.isLiveConnection.mockReturnValue(false);
      configService.get.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'vpsForexScanner.enabled') return true;
        if (key === 'vpsForexScanner.brokerConnectionId') return connection.id;
        return fallback;
      });
      stateReconciliation.findReconcilableConnections.mockResolvedValue([connection]);

      const result = await job.process(fakeJob);

      expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
      expect(executionService.closeStopRequestedAiPositions).toHaveBeenCalledWith(
        'user-conn-configured-live-paper',
        'conn-configured-live-paper',
      );
      expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledWith(
        connection,
      );
      expect(result).toMatchObject({ connectionsReconciled: 0, failedConnections: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses the configured broker-parity live-PAPER binding during bootstrap', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-17T12:00:00.000Z'));
    try {
      const connection = makeConnection('conn-parity-live-paper');
      livePaperMarketData.isLiveConnection.mockReturnValue(false);
      configService.get.mockImplementation((key: string, fallback?: unknown) => {
        if (key === 'brokerParityV7.enabled') return true;
        if (key === 'brokerParityV7.paperConnectionId') return connection.id;
        return fallback;
      });
      stateReconciliation.findReconcilableConnections.mockResolvedValue([connection]);

      const result = await job.process(fakeJob);

      expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
      expect(result).toMatchObject({ connectionsReconciled: 0, failedConnections: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('defers only the heavy sweep for a suspended broker and preserves safety follow-ups', async () => {
    const suspended = {
      ...makeConnection('conn-suspended'),
      status: 'SUSPENDED',
    } as BrokerConnection;
    stateReconciliation.findReconcilableConnections.mockResolvedValue([suspended]);

    const result = await job.process(fakeJob);

    expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
    expect(executionService.closeStopRequestedAiPositions).toHaveBeenCalledWith(
      'user-conn-suspended',
      'conn-suspended',
    );
    expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn-suspended' }),
    );
    expect(result).toMatchObject({
      connectionsReconciled: 0,
      failedConnections: 0,
    });
  });

  it('defers only the heavy sweep during provider quota cooldown and preserves safety follow-ups', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([makeConnection('conn-1')]);
    stateReconciliation.getProviderQuotaCooldownUntil.mockReturnValue(
      new Date('2026-10-04T18:30:00.000Z'),
    );

    const result = await job.process(fakeJob);

    expect(stateReconciliation.runForConnection).not.toHaveBeenCalled();
    expect(executionService.closeStopRequestedAiPositions).toHaveBeenCalledWith(
      'user-conn-1',
      'conn-1',
    );
    expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn-1' }),
    );
    expect(result).toMatchObject({
      connectionsReconciled: 0,
      failedConnections: 0,
    });
  });

  it('runs the protective-order loop AFTER each connection state sweep', async () => {
    const order: string[] = [];
    stateReconciliation.findReconcilableConnections.mockResolvedValue([makeConnection('conn-1')]);
    stateReconciliation.runForConnection.mockImplementation(async () => {
      order.push('state-sweep');
      return makeOutcome('conn-1');
    });
    protectiveOrderReconciliation.reconcileProtectiveOrders.mockImplementation(async () => {
      order.push('protective-loop');
      return makeProtectiveOutcome();
    });

    await job.process(fakeJob);
    expect(order).toEqual(['state-sweep', 'protective-loop']);
    expect(executionService.closeStopRequestedAiPositions).toHaveBeenCalledWith(
      'user-conn-1',
      'conn-1',
    );
    expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn-1' }),
    );
  });

  it('continues a durable user-stop flatten after the provider state sweep', async () => {
    const order: string[] = [];
    stateReconciliation.findReconcilableConnections.mockResolvedValue([makeConnection('conn-1')]);
    stateReconciliation.runForConnection.mockImplementation(async () => {
      order.push('state-sweep');
      return makeOutcome('conn-1');
    });
    executionService.closeStopRequestedAiPositions.mockImplementation(async () => {
      order.push('stop-flatten');
      return [];
    });
    protectiveOrderReconciliation.reconcileProtectiveOrders.mockImplementation(async () => {
      order.push('protective-loop');
      return makeProtectiveOutcome();
    });

    await job.process(fakeJob);

    expect(order).toEqual(['state-sweep', 'stop-flatten', 'protective-loop']);
  });

  it('aggregates protective-order counts across connections', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    protectiveOrderReconciliation.reconcileProtectiveOrders
      .mockResolvedValueOnce(
        makeProtectiveOutcome({ checked: 3, repairedCount: 1, repairFailedCount: 1 }),
      )
      .mockResolvedValueOnce(makeProtectiveOutcome({ checked: 2, repairedCount: 2 }));

    const result = await job.process(fakeJob);
    expect(result).toMatchObject({
      protectiveOrdersChecked: 5,
      protectiveOrdersRepaired: 3,
      protectiveRepairsFailed: 1,
    });
  });

  it('survives a protective-loop throw (the cycle never breaks)', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([
      makeConnection('conn-1'),
      makeConnection('conn-2'),
    ]);
    protectiveOrderReconciliation.reconcileProtectiveOrders
      .mockRejectedValueOnce(new Error('protective explosion'))
      .mockResolvedValueOnce(makeProtectiveOutcome({ checked: 1 }));

    const result = await job.process(fakeJob);
    expect(result.protectiveOrdersChecked).toBe(1);
    expect(protectiveOrderReconciliation.reconcileProtectiveOrders).toHaveBeenCalledTimes(2);
  });

  it('labels carried reconciliation state as open discrepancies, not open positions', async () => {
    stateReconciliation.findReconcilableConnections.mockResolvedValue([makeConnection('conn-1')]);
    stateReconciliation.runForConnection.mockResolvedValue(
      makeOutcome('conn-1', { discrepanciesOpen: 11 }),
    );
    const logSpy = jest
      .spyOn((legacyCycle as any).logger, 'log')
      .mockImplementation(() => undefined);

    await job.process(fakeJob);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('11 open discrepancies'));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('11 open, 0 failed'));
  });
});
