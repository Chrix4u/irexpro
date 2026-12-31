import { DynamicModule, Logger, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import {
  MANAGED_CREDENTIAL_ROTATION_PORT,
  MANAGED_OWNER_COMMAND_PORT,
  type ManagedCredentialRotationPort,
} from './managed-credential-rotation-port';
import {
  AccountRuntimeWorkerDirectory,
  type RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import {
  ManagedEmergencyTargetService,
  MANAGED_EMERGENCY_TARGETS,
} from './managed-emergency-target.service';
import { ManagedReconciliationLoop } from './managed-reconciliation-loop';
import {
  OrderRuntimeOperationService,
  ORDER_RUNTIME_OPERATIONS,
} from './order-runtime-operation.service';
import { ManagedResearchFence } from './managed-research-fence';
import { RUNTIME_MUTATION_GUARD } from './runtime-mutation-guard';

interface RuntimeDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
interface ManagedScheduledCycle {
  readonly intervalMs: number;
  readonly minimumDelayMs?: number;
  run(): Promise<unknown>;
}
interface ManagedRuntimeCycles {
  /** Must be the owner-filtered TradeReconciliationCycle.runManagedCycle. */
  reconcile(): Promise<unknown>;
  /** Owner-scoped cycles from the actual injected scheduler services. */
  scan: ManagedScheduledCycle;
  vpsScanner: ManagedScheduledCycle;
  paperMark: ManagedScheduledCycle;
  paperProtection: ManagedScheduledCycle;
  brokerParity: ManagedScheduledCycle;
  demoDrawdown: ManagedScheduledCycle;
  profit: ManagedScheduledCycle;
  schedulerRecovery: ManagedScheduledCycle;
  health: ManagedScheduledCycle;
  manualClose: ManagedScheduledCycle;
  ownerCommands: ManagedScheduledCycle;
  brokerReads?: ManagedScheduledCycle;
  ctraderQuoteHistory: ManagedScheduledCycle;
  ctraderLiveQuotes: ManagedScheduledCycle;
  ctraderMinute: ManagedScheduledCycle;
  metaApiQuotes: ManagedScheduledCycle;
  /** Must be the established ExecutionService.closeTrade kill-switch path. */
  close(tradeId: string, userId: string): Promise<unknown>;
}
type RuntimeCycle =
  | 'heartbeat'
  | 'emergency'
  | 'reconciliation'
  | 'scan'
  | 'vpsScanner'
  | 'paperMark'
  | 'paperProtection'
  | 'brokerParity'
  | 'demoDrawdown'
  | 'profit'
  | 'schedulerRecovery'
  | 'health'
  | 'manualClose'
  | 'ownerCommands'
  | 'brokerReads'
  | 'ctraderQuoteHistory'
  | 'ctraderLiveQuotes'
  | 'ctraderMinute'
  | 'metaApiQuotes';

/** Explicit, process-local managed component composition. Merely binding these
 * providers does not register a worker, seed owners, start jobs, or enable
 * managed production. The future certified supervisor must compose the
 * managed-only app graph, remove legacy queue consumers and bind actual
 * owner-scoped cycles before calling startReadReady. */
export class ManagedRuntimeComposition {
  readonly directory: AccountRuntimeWorkerDirectory;
  readonly operations: OrderRuntimeOperationService;
  readonly emergencyTargets: ManagedEmergencyTargetService;
  private state: 'NEW' | 'REGISTERING' | 'RUNNING' | 'RETIRING' | 'RETIRED' | 'FAILED' = 'NEW';
  private loops: ManagedReconciliationLoop[] = [];

  constructor(
    db: RuntimeDatabase,
    identity: RuntimeWorkerIdentity,
    private readonly onHold: (cycle: RuntimeCycle | 'operation') => void = () => {},
  ) {
    this.directory = new AccountRuntimeWorkerDirectory(db, identity);
    this.operations = new OrderRuntimeOperationService(this.directory.identity.instanceId, db, () =>
      this.report('operation'),
    );
    this.emergencyTargets = new ManagedEmergencyTargetService(
      this.directory.identity.instanceId,
      db,
      this.operations,
      () => this.report('emergency'),
    );
  }

  private report(cycle: RuntimeCycle | 'operation'): void {
    try {
      this.onHold(cycle);
    } catch {
      /* Observability cannot alter ownership. */
    }
  }

  async startReadReady(cycles: ManagedRuntimeCycles): Promise<void> {
    if (
      this.state !== 'NEW' ||
      typeof cycles?.reconcile !== 'function' ||
      typeof cycles?.close !== 'function' ||
      typeof cycles?.scan?.run !== 'function' ||
      typeof cycles?.vpsScanner?.run !== 'function' ||
      typeof cycles?.paperMark?.run !== 'function' ||
      cycles.paperMark.intervalMs !== 5000 ||
      typeof cycles?.paperProtection?.run !== 'function' ||
      cycles.paperProtection.intervalMs !== 1000 ||
      typeof cycles?.brokerParity?.run !== 'function' ||
      cycles.brokerParity.intervalMs !== 15000 ||
      typeof cycles?.demoDrawdown?.run !== 'function' ||
      cycles.demoDrawdown.intervalMs !== 15000 ||
      cycles.vpsScanner.intervalMs !== 15_000 ||
      typeof cycles?.profit?.run !== 'function' ||
      typeof cycles?.schedulerRecovery?.run !== 'function' ||
      typeof cycles?.health?.run !== 'function' ||
      typeof cycles?.manualClose?.run !== 'function' ||
      cycles.manualClose.intervalMs !== 200 ||
      typeof cycles?.ownerCommands?.run !== 'function' ||
      cycles.ownerCommands.intervalMs !== 200 ||
      typeof cycles?.ctraderQuoteHistory?.run !== 'function' ||
      typeof cycles?.ctraderLiveQuotes?.run !== 'function' ||
      typeof cycles?.ctraderMinute?.run !== 'function' ||
      typeof cycles?.metaApiQuotes?.run !== 'function' ||
      cycles.health.intervalMs !== 60_000 ||
      cycles.schedulerRecovery.intervalMs !== 30_000 ||
      !Number.isSafeInteger(cycles.scan.intervalMs) ||
      cycles.scan.intervalMs < 1 ||
      cycles.scan.intervalMs > 2147483647 ||
      cycles.profit.intervalMs !== 5000
    ) {
      throw new Error('Managed runtime startup refused');
    }
    this.state = 'REGISTERING';
    // Capture callbacks before advertising readiness; each loop has an
    // independent cadence. Candidate owns zero accounts until DB authority
    // is explicitly assigned; these callbacks are not authority.
    const reconcile = cycles.reconcile.bind(cycles);
    const close = cycles.close.bind(cycles);
    this.loops = [
      new ManagedReconciliationLoop(
        () => this.directory.heartbeat(),
        5_000,
        () => this.report('heartbeat'),
      ),
      new ManagedReconciliationLoop(
        () => this.emergencyTargets.runOwnedCycle(close),
        1_000,
        () => this.report('emergency'),
      ),
      ...(
        ['ctraderQuoteHistory', 'ctraderLiveQuotes', 'ctraderMinute', 'metaApiQuotes'] as const
      ).map(
        (name) =>
          new ManagedReconciliationLoop(
            cycles[name].run.bind(cycles[name]),
            cycles[name].intervalMs,
            () => this.report(name),
            cycles[name].minimumDelayMs,
          ),
      ),
      new ManagedReconciliationLoop(cycles.ownerCommands.run.bind(cycles.ownerCommands), 200, () =>
        this.report('ownerCommands'),
      ),
      ...(cycles.brokerReads
        ? [
            new ManagedReconciliationLoop(
              cycles.brokerReads.run.bind(cycles.brokerReads),
              200,
              () => this.report('brokerReads'),
            ),
          ]
        : []),
      new ManagedReconciliationLoop(cycles.manualClose.run.bind(cycles.manualClose), 200, () =>
        this.report('manualClose'),
      ),
      new ManagedReconciliationLoop(reconcile, 60_000, () => this.report('reconciliation')),
      new ManagedReconciliationLoop(cycles.scan.run.bind(cycles.scan), cycles.scan.intervalMs, () =>
        this.report('scan'),
      ),
      new ManagedReconciliationLoop(
        cycles.vpsScanner.run.bind(cycles.vpsScanner),
        cycles.vpsScanner.intervalMs,
        () => this.report('vpsScanner'),
      ),
      new ManagedReconciliationLoop(
        cycles.paperMark.run.bind(cycles.paperMark),
        cycles.paperMark.intervalMs,
        () => this.report('paperMark'),
      ),
      new ManagedReconciliationLoop(
        cycles.paperProtection.run.bind(cycles.paperProtection),
        cycles.paperProtection.intervalMs,
        () => this.report('paperProtection'),
      ),
      new ManagedReconciliationLoop(
        cycles.brokerParity.run.bind(cycles.brokerParity),
        cycles.brokerParity.intervalMs,
        () => this.report('brokerParity'),
      ),
      new ManagedReconciliationLoop(
        cycles.demoDrawdown.run.bind(cycles.demoDrawdown),
        cycles.demoDrawdown.intervalMs,
        () => this.report('demoDrawdown'),
      ),
      new ManagedReconciliationLoop(
        cycles.schedulerRecovery.run.bind(cycles.schedulerRecovery),
        cycles.schedulerRecovery.intervalMs,
        () => this.report('schedulerRecovery'),
      ),
      new ManagedReconciliationLoop(
        cycles.health.run.bind(cycles.health),
        cycles.health.intervalMs,
        () => this.report('health'),
      ),
      new ManagedReconciliationLoop(
        cycles.profit.run.bind(cycles.profit),
        cycles.profit.intervalMs,
        () => this.report('profit'),
      ),
    ];
    try {
      await this.directory.registerReadReady();
    } catch (error) {
      // An uncertain registration is not proof of readiness; never retry
      // with this worker identity or run jobs on an uncertain registration.
      this.state = 'FAILED';
      throw error;
    }
    this.state = 'RUNNING';
    for (const loop of this.loops) loop.start();
  }

  /** Retirement is a DB CAS which prevents assignment and refuses any current
   * or candidate account. Only then may the process stop its protective
   * cycles. Failure leaves every safety loop alive, including heartbeat.
   * This is not an automatic process-signal handler: the supervisor must
   * not terminate a refused owner, and must drain other ingress first. */
  async retireAndStop(): Promise<void> {
    if (this.state !== 'RUNNING') throw new Error('Managed runtime retirement refused');
    this.state = 'RETIRING';
    try {
      await this.directory.retire();
    } catch (error) {
      this.state = 'RUNNING';
      throw error;
    }
    await Promise.all(this.loops.map((loop) => loop.stop()));
    this.state = 'RETIRED';
  }
}

const credentialRotationPortProvider = {
  provide: MANAGED_CREDENTIAL_ROTATION_PORT,
  inject: [ModuleRef],
  useFactory: (module: ModuleRef): ManagedCredentialRotationPort => ({
    rotate: (...args) => {
      const owner = module.get<ManagedCredentialRotationPort & { enabled: boolean }>(
        MANAGED_OWNER_COMMAND_PORT,
        { strict: false },
      );
      if (!owner.enabled) throw Error('Managed broker runtime unavailable');
      return owner.rotate(...args);
    },
  }),
};

@Module({})
export class ManagedRuntimeBindingsModule {
  /** Actual managed Nest root resolves the existing TypeORM DataSource, not
   * an independent connection pool. No starts, side effects or environment
   * toggle. The certified supervisor still owns explicit boot/drain. */
  static forIdentity(identity: RuntimeWorkerIdentity): DynamicModule {
    const immutableIdentity = Object.freeze({ ...identity });
    const providers = [
      credentialRotationPortProvider,
      {
        provide: ManagedRuntimeComposition,
        inject: [DataSource],
        useFactory: (db: DataSource) => {
          const logger = new Logger('ManagedRuntimeComposition');
          return new ManagedRuntimeComposition(db, immutableIdentity, (cycle) =>
            logger.error('Managed runtime cycle held: ' + cycle),
          );
        },
      },
      {
        provide: ManagedResearchFence,
        inject: [ManagedRuntimeComposition],
        useFactory: (r: ManagedRuntimeComposition) =>
          new ManagedResearchFence(r.directory.identity),
      },
      {
        provide: AccountRuntimeWorkerDirectory,
        inject: [ManagedRuntimeComposition],
        useFactory: (r: ManagedRuntimeComposition) => r.directory,
      },
      {
        provide: ORDER_RUNTIME_OPERATIONS,
        inject: [ManagedRuntimeComposition],
        useFactory: (r: ManagedRuntimeComposition) => r.operations,
      },
      {
        provide: RUNTIME_MUTATION_GUARD,
        inject: [ManagedRuntimeComposition],
        useFactory: (r: ManagedRuntimeComposition) => r.operations.guard,
      },
      {
        provide: MANAGED_EMERGENCY_TARGETS,
        inject: [ManagedRuntimeComposition],
        useFactory: (r: ManagedRuntimeComposition) => r.emergencyTargets,
      },
    ];
    return {
      module: ManagedRuntimeBindingsModule,
      global: true,
      providers,
      exports: providers.map((p) => p.provide),
    };
  }

  /** A single explicit import in the managed root. Legacy AppModule never
   * imports this module; no environment variable silently switches modes. */
  static bind(runtime: ManagedRuntimeComposition): DynamicModule {
    const providers = [
      credentialRotationPortProvider,
      { provide: ManagedRuntimeComposition, useValue: runtime },
      {
        provide: ManagedResearchFence,
        useValue: new ManagedResearchFence(runtime.directory.identity),
      },
      { provide: AccountRuntimeWorkerDirectory, useValue: runtime.directory },
      { provide: ORDER_RUNTIME_OPERATIONS, useValue: runtime.operations },
      { provide: RUNTIME_MUTATION_GUARD, useValue: runtime.operations.guard },
      { provide: MANAGED_EMERGENCY_TARGETS, useValue: runtime.emergencyTargets },
    ];
    return {
      module: ManagedRuntimeBindingsModule,
      global: true,
      providers,
      exports: providers.map((p) => p.provide),
    };
  }
}
