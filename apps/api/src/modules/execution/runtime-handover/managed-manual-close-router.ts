import type {
  AccountRuntimeWorkerDirectory,
  RuntimeAccountRoute,
} from './account-runtime-worker-directory';
import {
  RuntimeOrderAdmissionError,
  type OrderRuntimeOperationService,
} from './order-runtime-operation.service';

interface RuntimeDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
export interface TrustedManualCloseCommand {
  readonly userId: string;
  readonly tradeId: string;
  readonly connectionId: string;
  readonly destination: RuntimeAccountRoute;
  readonly aiOnly?: boolean;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Typed routing seam only. Not a public HTTP endpoint and not a network
 * authentication mechanism. The managed ingress must pass the authenticated
 * principal, never a request-body user ID. Its internal transport must
 * authenticate sender/recipient and integrity-protect the entire envelope.
 * The receiver independently resolves ownership and rechecks the stamped
 * generation with durable admission; the normal closeTrade path retains
 * all execution, broker and idempotency checks. No fallback dispatch or
 * automatic retry after a lost reply. */
export class ManagedManualCloseRouter<T> {
  constructor(
    private readonly db: RuntimeDatabase,
    private readonly directory: AccountRuntimeWorkerDirectory,
    private readonly operations: OrderRuntimeOperationService,
    private readonly close: (tradeId: string, userId: string) => Promise<T>,
    private readonly forward: (
      route: RuntimeAccountRoute,
      command: TrustedManualCloseCommand,
    ) => Promise<T>,
  ) {}

  private async resolveConnection(
    userId: string,
    tradeId: string,
    aiOnly = false,
  ): Promise<string> {
    if (!UUID.test(userId) || !UUID.test(tradeId)) throw new RuntimeOrderAdmissionError();
    const rows = await this.db.query(
      `SELECT t.broker_connection_id FROM trading.trades t
       JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id AND b.deleted_at IS NULL
       WHERE t.id=$1 AND t.user_id=$2 AND t.status::text='OPEN'${aiOnly ? ' AND (t.trading_session_id IS NOT NULL OR t.trade_intent_id IS NOT NULL OR t.signal_id IS NOT NULL)' : ''}`,
      [tradeId, userId],
    );
    if (!Array.isArray(rows) || rows.length !== 1 || !UUID.test(rows[0]?.broker_connection_id)) {
      throw new RuntimeOrderAdmissionError();
    }
    return rows[0].broker_connection_id;
  }

  async closeOwnedTrade(authenticatedUserId: string, tradeId: string, aiOnly = false): Promise<T> {
    const connectionId = await this.resolveConnection(authenticatedUserId, tradeId, aiOnly);
    const route = await this.directory.route(authenticatedUserId, connectionId);
    if (!route) throw new RuntimeOrderAdmissionError();
    const command = Object.freeze({
      userId: authenticatedUserId,
      tradeId,
      connectionId,
      destination: Object.freeze({ ...route }),
      ...(aiOnly ? { aiOnly: true } : {}),
    });
    if (route.instanceId === this.directory.identity.instanceId) return this.acceptTrusted(command);
    // Transport gets an identity from the DB, not a URL or caller-selected
    // destination. Any lost result is surfaced, never dispatched again.
    return this.forward(command.destination, command);
  }

  async acceptTrusted(command: TrustedManualCloseCommand): Promise<T> {
    // Snapshot primitive values before any asynchronous validation.
    const userId = command?.userId,
      tradeId = command?.tradeId,
      connectionId = command?.connectionId;
    const aiOnly = command?.aiOnly === true;
    const route = command?.destination;
    const generation = route?.generation;
    if (
      !UUID.test(connectionId) ||
      route?.instanceId !== this.directory.identity.instanceId ||
      route?.sourceSha !== this.directory.identity.sourceSha ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      throw new RuntimeOrderAdmissionError();
    if ((await this.resolveConnection(userId, tradeId, aiOnly)) !== connectionId)
      throw new RuntimeOrderAdmissionError();
    return this.operations.withRoutedAccountWork(connectionId, generation, () =>
      this.close(tradeId, userId),
    );
  }
}
