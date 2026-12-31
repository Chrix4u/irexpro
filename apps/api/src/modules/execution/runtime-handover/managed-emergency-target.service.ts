import type {
  OrderRuntimeOperationService,
  RuntimeWorkClaim,
} from './order-runtime-operation.service';

export const MANAGED_EMERGENCY_TARGETS = Symbol('MANAGED_EMERGENCY_TARGETS');
interface RuntimeDb {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
interface Target {
  target_id: string;
  user_id: string;
  trade_id: string;
  broker_connection_id: string;
  generation: string;
  trade_status: string;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TERMINAL = new Set(['CLOSED', 'CANCELLED', 'REJECTED']);
const refuse = () => new Error('RUNTIME_EMERGENCY_TARGET_REFUSED');
function confirmed(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0]?.result === true;
}
/** Durable, owner-partitioned emergency de-risking. The caller must capture
 * targets transactionally with the authenticated kill-switch authority. No
 * user-supplied order terms; only the existing authenticated closeTrade path
 * may handle a captured target. Unknown outcomes and crashed claims remain
 * durable reconciliation barriers, not automatic resend permission. */
export class ManagedEmergencyTargetService {
  private running = false;
  constructor(
    private readonly worker: string,
    private readonly db: RuntimeDb,
    private readonly operations: OrderRuntimeOperationService,
    private readonly onHold: () => void = () => {},
  ) {
    if (!UUID.test(worker)) throw refuse();
  }
  private hold(): void {
    try {
      this.onHold();
    } catch {
      /* observer cannot change authority */
    }
  }
  async captureWithinTransaction(transaction: RuntimeDb, userId: string): Promise<number> {
    if (!UUID.test(userId)) throw refuse();
    const row = await transaction.query(
      'SELECT revision::text FROM trading.risk_profiles WHERE user_id=$1 AND kill_switch_active IS TRUE FOR SHARE',
      [userId],
    );
    if (!Array.isArray(row) || row.length !== 1) throw refuse();
    const revision = Number(row[0]?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) throw refuse();
    const result = await transaction.query(
      'SELECT trading.capture_runtime_emergency_targets($1,$2) AS result',
      [userId, revision],
    );
    if (
      !Array.isArray(result) ||
      result.length !== 1 ||
      !Number.isSafeInteger(result[0]?.result) ||
      result[0].result < 0
    )
      throw refuse();
    return result[0].result;
  }
  /** A managed process polls its own targets; no fleet-wide queue consumer
   * can swallow another account's emergency command. Call only after managed
   * runtime registration and initial protected bootstrap. */
  async runOwnedCycle(close: (tradeId: string, userId: string) => Promise<unknown>): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.db.query(
        `
        SELECT e.target_id,e.user_id,e.trade_id,e.broker_connection_id,o.generation::text,t.status::text AS trade_status
        FROM trading.account_runtime_emergency_targets e
        JOIN trading.account_runtime_ownership o ON o.broker_connection_id=e.broker_connection_id
        JOIN trading.trades t ON t.id=e.trade_id AND t.user_id=e.user_id AND t.broker_connection_id=e.broker_connection_id
        WHERE o.owner_instance=$1 AND o.phase IN ('ACTIVE','PREPARED') AND e.status='PENDING'
          AND (e.available_at<=clock_timestamp() OR t.status::text IN ('CLOSED','CANCELLED','REJECTED'))
          AND t.status::text IN ('OPEN','CLOSED','CANCELLED','REJECTED')
          AND NOT EXISTS(SELECT 1 FROM trading.orders p WHERE p.trade_id=t.id
            AND (t.status::text<>'OPEN' OR p.direction::text<>t.direction::text)
            AND p.status::text IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING'))
          AND NOT EXISTS(SELECT 1 FROM trading.account_runtime_operation_receipts r JOIN trading.orders p ON p.id=r.bound_order_id
            WHERE p.trade_id=t.id AND r.status<>'SETTLED' AND (t.status::text<>'OPEN' OR r.resource_kind IN ('ORDER_CLOSE','PAPER_CLOSE')))
        ORDER BY e.available_at,e.created_at,e.target_id LIMIT 100
      `,
        [this.worker],
      );
      if (!Array.isArray(rows)) throw refuse();
      for (const row of rows as Target[]) {
        const generation = Number(row.generation);
        if (
          ![row.target_id, row.user_id, row.trade_id, row.broker_connection_id].every(
            (v) => typeof v === 'string' && UUID.test(v),
          ) ||
          !Number.isSafeInteger(generation) ||
          generation < 1
        ) {
          this.hold();
          continue;
        }
        // Still-pending entry/unknown close needs read-only reconciliation.
        if (row.trade_status !== 'OPEN' && !TERMINAL.has(row.trade_status)) continue;
        let claim: RuntimeWorkClaim | undefined;
        try {
          claim = await this.operations.beginAccountWork(row.broker_connection_id, generation);
          const base = [row.broker_connection_id, this.worker, generation, row.target_id];
          if (TERMINAL.has(row.trade_status)) {
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.settle_terminal_runtime_emergency_target($1,$2,$3,$4) AS result',
                  base,
                ),
              )
            )
              this.hold();
            continue;
          }
          const scoped = [...base, claim.workId];
          if (
            !confirmed(
              await this.db.query(
                'SELECT trading.claim_runtime_emergency_target($1,$2,$3,$4,$5) AS result',
                scoped,
              ),
            )
          )
            throw refuse();
          try {
            await close(row.trade_id, row.user_id);
          } catch {
            this.hold();
          } finally {
            // A broker/close return value is not final settlement. The DB
            // checks terminal trade and reconciled order evidence, otherwise
            // target remains due for the current owner after backoff.
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.finish_runtime_emergency_target($1,$2,$3,$4,$5) AS result',
                  scoped,
                ),
              )
            )
              this.hold();
          }
        } catch {
          this.hold();
        } finally {
          if (claim) await this.operations.finishAccountWork(claim);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
