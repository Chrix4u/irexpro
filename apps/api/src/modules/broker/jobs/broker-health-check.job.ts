import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../../execution/runtime-handover/order-runtime-operation.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Job } from 'bullmq';
import { BrokerService } from '../broker.service';
import { BrokerConnection } from '../entities/broker-connection.entity';
import { BrokerConnectionStatus } from '../interfaces/broker-adapter.interface';
import { BrokerAuthorizationStatus } from '../authorization/broker-authorization-status';
import { BrokerLinkOutboxService } from '../services/broker-link-outbox.service';

export const BROKER_HEALTH_QUEUE = 'broker-health-check';
export const BROKER_HEALTH_JOB = 'health-check-all';
export const BROKER_HEALTH_CHECK_INTERVAL_MS = 60_000;
const SUSPENDED_RECOVERY_BACKOFF_MS = 5 * 60_000;

/**
 * Log-privacy helper (Phase F): account identifiers never reach the logs in
 * full — only the last 4 characters survive.
 */
function maskLikeId(value: string | null | undefined): string {
  if (!value || value.length < 4) return '•••';
  return `•••${String(value).slice(-4)}`;
}

/**
 * BrokerHealthCheckJob — BullMQ processor for periodic broker connection health checks.
 *
 * Runs on a configurable interval (default 60s via BrokerHealthCheckProducer).
 * For each BrokerConnection with status=CONNECTED:
 *   1. Calls BrokerService.healthCheck(connectionId)
 *   2. BrokerService decrypts credentials, calls adapter.connect() (pool reuse), then getAccountBalance()
 *   3. On 3 consecutive failures: connection is auto-suspended + audit event logged
 *
 * Sprint 56 correction round 5 (architect issue #332): every tick ALSO sweeps
 * the broker_link_outbox — the durable retry/backoff delivery of post-commit
 * broker-link audit/event work (committed atomically with connection
 * creation). The sweep never throws into the job (its own failure is logged
 * and retried on the next tick).
 *
 * See: docs/architecture/09-broker-integration-architecture.md §7
 */
@Injectable()
export class BrokerHealthCheckCycle {
  private readonly logger = new Logger(BrokerHealthCheckCycle.name);
  private running = false;

  constructor(
    private readonly brokerService: BrokerService,
    @InjectRepository(BrokerConnection)
    private readonly connectionRepo: Repository<BrokerConnection>,
    private readonly linkOutbox: BrokerLinkOutboxService,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly operations?: OrderRuntimeOperationService,
  ) {}

  async runLegacyCycle(id: string): Promise<{ checked: number; failed: number }> {
    if (this.operations) throw new Error('Managed health cannot consume the legacy queue');
    return this.runCycle(id);
  }

  async runManagedCycle(): Promise<{ checked: number; failed: number }> {
    if (!this.operations || this.running) throw new Error('Managed health cycle unavailable');
    this.running = true;
    try {
      return await this.runCycle('managed-runtime');
    } finally {
      this.running = false;
    }
  }

  private async runCycle(id: string): Promise<{ checked: number; failed: number }> {
    this.logger.debug(`Running broker health check job: ${id}`);

    // #332: outbox sweep first — the audit/event delivery schedule rides the
    // existing 60s broker job cadence (the sweep itself is guarded and never
    // throws).
    // The managed global outbox has its own single control-plane cycle.
    const outboxResult = this.operations ? null : await this.linkOutbox.sweep();
    if (outboxResult && (outboxResult.delivered > 0 || outboxResult.failed > 0)) {
      this.logger.log(
        `Broker link outbox sweep: ${outboxResult.delivered} delivered, ` +
          `${outboxResult.failed} failed (will retry after backoff), ` +
          `${outboxResult.deferred} deferred`,
      );
    }

    const connections = await this.connectionRepo.find({
      where: { status: BrokerConnectionStatus.CONNECTED },
      select: ['id', 'userId', 'brokerId', 'accountId'],
    });
    const suspendedConnections = await this.connectionRepo.find({
      where: { status: BrokerConnectionStatus.SUSPENDED },
      select: [
        'id',
        'userId',
        'brokerId',
        'accountId',
        'authorizationStatus',
        'consecutiveFailureCount',
        'lastErrorMessage',
        'updatedAt',
      ],
    });
    const now = Date.now();
    const recoveryCandidates = suspendedConnections.filter((connection) => {
      const updatedAt = connection.updatedAt ? new Date(connection.updatedAt).getTime() : 0;
      const securitySuspension = connection.lastErrorMessage
        ?.toLowerCase()
        .includes('environment mismatch');
      return (
        connection.authorizationStatus === BrokerAuthorizationStatus.SUSPENDED &&
        connection.consecutiveFailureCount >= 3 &&
        !securitySuspension &&
        now - updatedAt >= SUSPENDED_RECOVERY_BACKOFF_MS
      );
    });

    if (connections.length === 0 && recoveryCandidates.length === 0) {
      this.logger.debug('No active broker connections or transient suspensions to health check');
      return { checked: 0, failed: 0 };
    }

    if (connections.length > 0) {
      this.logger.log(`Health checking ${connections.length} active broker connection(s)`);
    }

    let checked = 0;
    let failed = 0;

    await Promise.allSettled(
      connections.map(async (conn) => {
        try {
          const operations = this.operations;
          if (operations && !(await operations.canRunAccount(conn.id))) return;
          const run = () => this.brokerService.healthCheck(conn.id);
          const healthy = operations ? await operations.withAccountWork(conn.id, run) : await run();
          if (healthy) {
            checked++;
          } else {
            failed++;
            this.logger.warn(
              `Health check failed for connection ${conn.id} (broker=${conn.brokerId}, account=${maskLikeId(conn.accountId)})`,
            );
          }
        } catch (err) {
          failed++;
          this.logger.error(
            `Health check threw for connection ${conn.id}: ${(err as Error).message}`,
          );
        }
      }),
    );

    let recovered = 0;
    let recoveryFailed = 0;
    await Promise.allSettled(
      recoveryCandidates.map(async (conn) => {
        try {
          // A health-failure suspension is fail-closed while unhealthy, but it
          // must not become a permanent dead-end. Reuse the full provider
          // handshake/environment validation. Failure remains SUSPENDED; a
          // successful LIVE recovery returns only CONNECTED (never ACTIVE), so
          // real-money execution authority is never silently restored.
          const operations = this.operations;
          if (operations && !(await operations.canRunAccount(conn.id))) return;
          const run = () =>
            this.brokerService.connectBroker(conn.id, conn.userId, undefined, {
              preserveSuspendedOnFailure: true,
            });
          if (operations) await operations.withAccountWork(conn.id, run);
          else await run();
          recovered++;
          this.logger.log(
            `Recovered transiently suspended broker connection ${conn.id} ` +
              `(broker=${conn.brokerId}, account=${maskLikeId(conn.accountId)})`,
          );
        } catch (err) {
          recoveryFailed++;
          this.logger.warn(
            `Suspended broker recovery deferred for connection ${conn.id}: ` +
              `${(err as Error).message}`,
          );
        }
      }),
    );

    this.logger.log(
      `Health check complete: ${checked} healthy, ${failed} failed; ` +
        `${recovered} suspended recovered, ${recoveryFailed} recovery deferred`,
    );
    return { checked, failed };
  }
}

@Processor(BROKER_HEALTH_QUEUE)
export class BrokerHealthCheckJob extends WorkerHost {
  constructor(private readonly cycle: BrokerHealthCheckCycle) {
    super();
  }
  async process(job: Job): Promise<{ checked: number; failed: number }> {
    return this.cycle.runLegacyCycle(String(job.id));
  }
}
