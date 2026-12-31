import {
  RESEARCH_CADENCES,
  RESEARCH_START_DELAYS,
  type ResearchJob,
} from './managed-research-fence';
import type { ControlPlaneJob, ManagedControlPlaneCycle } from './managed-control-plane-cycle';
import { ManagedReconciliationLoop } from './managed-reconciliation-loop';

/** Explicit global maintenance role, not an account worker. The certified
 * supervisor proves legacy queue producers/consumers drained before starting
 * these. Locks are supplementary to the existing DB mutation CAS, not an
 * authority grant, and no broker dispatch is allowed in these callbacks. */
export class ManagedControlPlaneComposition {
  private state: 'NEW' | 'RUNNING' | 'STOPPING' | 'STOPPED' = 'NEW';
  private readonly loops: readonly ManagedReconciliationLoop[];
  constructor(
    gate: ManagedControlPlaneCycle,
    sweepBrokerLinkOutbox: () => Promise<unknown>,
    sweepExecutionExpiry: () => Promise<unknown>,
    report: (job: ControlPlaneJob) => void = () => {},
    research?: Readonly<Record<ResearchJob, () => Promise<unknown>>>,
    newAccountAdmission?: () => Promise<unknown>,
  ) {
    this.loops = [
      new ManagedReconciliationLoop(
        () => gate.tryRun('broker-link-outbox', sweepBrokerLinkOutbox),
        60_000,
        () => report('broker-link-outbox'),
      ),
      new ManagedReconciliationLoop(
        () => gate.tryRun('execution-expiry', sweepExecutionExpiry),
        60_000,
        () => report('execution-expiry'),
      ),
      ...(newAccountAdmission
        ? [
            new ManagedReconciliationLoop(
              () => gate.tryRun('new-account-admission', newAccountAdmission),
              2000,
              () => report('new-account-admission'),
              1000,
            ),
          ]
        : []),
      ...(research ? (Object.keys(RESEARCH_CADENCES) as ResearchJob[]) : []).map(
        (job) =>
          new ManagedReconciliationLoop(
            () => gate.tryRun(job, research![job]),
            RESEARCH_CADENCES[job],
            () => report(job),
            1000,
            RESEARCH_START_DELAYS[job],
          ),
      ),
    ];
  }

  startAfterLegacyDrain(): void {
    if (this.state !== 'NEW') throw new Error('Managed control-plane startup refused');
    this.state = 'RUNNING';
    for (const loop of this.loops) loop.start();
  }
  async stop(): Promise<void> {
    if (this.state !== 'RUNNING') throw new Error('Managed control-plane stop refused');
    this.state = 'STOPPING';
    await Promise.all(this.loops.map((loop) => loop.stop()));
    this.state = 'STOPPED';
  }
}
