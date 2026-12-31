import { randomUUID } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { NestFactory } from '@nestjs/core';
import {
  ManagedRuntimeComposition,
  ManagedRuntimeBindingsModule,
} from './managed-runtime-composition';
import { ORDER_RUNTIME_OPERATIONS } from './order-runtime-operation.service';
import { RUNTIME_MUTATION_GUARD } from './runtime-mutation-guard';
import { MANAGED_EMERGENCY_TARGETS } from './managed-emergency-target.service';
import { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';

const safetyCycles = () => ({
  metaApiQuotes: { intervalMs: 30000, run: jest.fn() },
  ctraderQuoteHistory: { intervalMs: 15000, run: jest.fn() },
  ctraderLiveQuotes: { intervalMs: 1000, run: jest.fn() },
  ctraderMinute: { intervalMs: 1000, run: jest.fn() },
  ownerCommands: { intervalMs: 200, run: jest.fn().mockResolvedValue(undefined) },
  manualClose: { intervalMs: 200, run: jest.fn().mockResolvedValue(undefined) },
  paperMark: { intervalMs: 5000, run: jest.fn().mockResolvedValue(undefined) },
  paperProtection: { intervalMs: 1000, run: jest.fn().mockResolvedValue(undefined) },
  brokerParity: { intervalMs: 15000, run: jest.fn().mockResolvedValue(undefined) },
  demoDrawdown: { intervalMs: 15000, run: jest.fn().mockResolvedValue(undefined) },
  vpsScanner: { intervalMs: 15000, run: jest.fn().mockResolvedValue(undefined) },
  health: { intervalMs: 60000, run: jest.fn().mockResolvedValue(undefined) },
  scan: { intervalMs: 15000, run: jest.fn().mockResolvedValue(undefined) },
  profit: { intervalMs: 5000, run: jest.fn().mockResolvedValue(undefined) },
  schedulerRecovery: { intervalMs: 30000, run: jest.fn().mockResolvedValue(undefined) },
});

const identity = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };

describe('managed runtime composition', () => {
  it('shares one exact permit guard, directory and emergency service through real Nest injection; no auto-start', async () => {
    const query = jest.fn().mockResolvedValue([{ result: true }]);
    const runtime = new ManagedRuntimeComposition({ query }, identity);
    @Module({ imports: [ManagedRuntimeBindingsModule.bind(runtime)] })
    class TestModule {}
    const app = await NestFactory.createApplicationContext(TestModule, { logger: false });
    try {
      expect(app.get(ORDER_RUNTIME_OPERATIONS)).toBe(runtime.operations);
      expect(app.get(RUNTIME_MUTATION_GUARD)).toBe(runtime.operations.guard);
      expect(app.get(MANAGED_EMERGENCY_TARGETS)).toBe(runtime.emergencyTargets);
      expect(app.get(AccountRuntimeWorkerDirectory)).toBe(runtime.directory);
      expect(app.get(ManagedRuntimeComposition)).toBe(runtime);
      expect(query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('creates managed singleton bindings from the Nest DataSource without a second database pool', async () => {
    const query = jest.fn();
    @Global()
    @Module({ providers: [{ provide: DataSource, useValue: { query } }], exports: [DataSource] })
    class FixtureDatabase {}
    @Module({ imports: [FixtureDatabase, ManagedRuntimeBindingsModule.forIdentity(identity)] })
    class FixtureManagedRoot {}
    const app = await NestFactory.createApplicationContext(FixtureManagedRoot, { logger: false });
    try {
      const runtime = app.get(ManagedRuntimeComposition);
      expect(app.get(ORDER_RUNTIME_OPERATIONS)).toBe(runtime.operations);
      expect(app.get(RUNTIME_MUTATION_GUARD)).toBe(runtime.operations.guard);
      expect(app.get(MANAGED_EMERGENCY_TARGETS)).toBe(runtime.emergencyTargets);
      expect(app.get(AccountRuntimeWorkerDirectory)).toBe(runtime.directory);
      expect(query).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  describe('explicit lifecycle', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    it('refuses duplicate start, registers before polling, keeps independent heartbeat and emergency cadence', async () => {
      const query = jest
        .fn()
        .mockImplementation(async (sql: string) =>
          sql.includes('SELECT e.target_id') ? [] : [{ result: true }],
        );
      const runtime = new ManagedRuntimeComposition({ query }, identity);
      let finish!: () => void;
      const reconcile = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const close = jest.fn();
      const safety = safetyCycles();
      await runtime.startReadReady({ reconcile, close, ...safety });
      await expect(
        runtime.startReadReady({ reconcile, close, ...safetyCycles() }),
      ).rejects.toThrow();
      expect(query.mock.calls[0][0]).toContain('register_account_runtime_worker');
      expect(reconcile).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(0);
      expect(reconcile).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(
        query.mock.calls.filter((c) => c[0].includes('heartbeat_account_runtime_worker')),
      ).toHaveLength(3);
      expect(query.mock.calls.filter((c) => c[0].includes('SELECT e.target_id'))).toHaveLength(11);
      expect(close).not.toHaveBeenCalled();
      expect(safety.profit.run).toHaveBeenCalledTimes(3);
      expect(safety.paperMark.run).toHaveBeenCalledTimes(3);
      expect(safety.paperProtection.run).toHaveBeenCalledTimes(11);
      expect(safety.brokerParity.run).toHaveBeenCalledTimes(1);
      expect(safety.demoDrawdown.run).toHaveBeenCalledTimes(1);
      expect(safety.scan.run).toHaveBeenCalledTimes(1);
      expect(safety.vpsScanner.run).toHaveBeenCalledTimes(1);
      expect(safety.health.run).toHaveBeenCalledTimes(1);
      const stopped = runtime.retireAndStop();
      finish();
      await stopped;
      const count = query.mock.calls.length;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(query).toHaveBeenCalledTimes(count);
      expect(safety.profit.run).toHaveBeenCalledTimes(3);
      expect(safety.paperMark.run).toHaveBeenCalledTimes(3);
      expect(safety.paperProtection.run).toHaveBeenCalledTimes(11);
      expect(safety.brokerParity.run).toHaveBeenCalledTimes(1);
      expect(safety.demoDrawdown.run).toHaveBeenCalledTimes(1);
      expect(safety.scan.run).toHaveBeenCalledTimes(1);
      expect(safety.vpsScanner.run).toHaveBeenCalledTimes(1);
      expect(safety.health.run).toHaveBeenCalledTimes(1);
    });

    it('cannot shut down/stop protection while retirement refused; retries only explicit retirement', async () => {
      const query = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('retire_account_runtime_worker')) return [{ result: false }];
        return sql.includes('SELECT e.target_id') ? [] : [{ result: true }];
      });
      const runtime = new ManagedRuntimeComposition({ query }, identity);
      await runtime.startReadReady({
        reconcile: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(),
        ...safetyCycles(),
      });
      await expect(runtime.retireAndStop()).rejects.toThrow();
      await jest.advanceTimersByTimeAsync(1000);
      expect(query.mock.calls.filter((c) => c[0].includes('SELECT e.target_id'))).toHaveLength(2);
      query.mockImplementation(async (sql: string) =>
        sql.includes('SELECT e.target_id') ? [] : [{ result: true }],
      );
      await runtime.retireAndStop();
    });

    it('failed registration starts no timers and is never silently retried', async () => {
      const query = jest.fn().mockRejectedValue(new Error('uncertain registration'));
      const runtime = new ManagedRuntimeComposition({ query }, identity);
      const reconcile = jest.fn(),
        close = jest.fn();
      await expect(
        runtime.startReadReady({ reconcile, close, ...safetyCycles() }),
      ).rejects.toThrow();
      await expect(
        runtime.startReadReady({ reconcile, close, ...safetyCycles() }),
      ).rejects.toThrow();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(query).toHaveBeenCalledTimes(1);
      expect(reconcile).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    });
  });
});
