import { randomUUID } from 'node:crypto';
import type {
  RuntimeAccountRoute,
  RuntimeWorkerIdentity,
} from './account-runtime-worker-directory';
import type { TrustedManualCloseCommand } from './managed-manual-close-router';
import { RuntimeOrderAdmissionError } from './order-runtime-operation.service';

interface RuntimeDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
function exactRoute(a: RuntimeAccountRoute, b: RuntimeAccountRoute): boolean {
  return (
    a.instanceId === b.instanceId && a.sourceSha === b.sourceSha && a.generation === b.generation
  );
}
function confirmed(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0]?.result === true;
}
function reject(): never {
  throw new RuntimeOrderAdmissionError();
}
export class RuntimeManualCloseOutcomeUnknown extends Error {
  constructor() {
    super('RUNTIME_MANUAL_CLOSE_OUTCOME_UNKNOWN');
    this.name = 'RuntimeManualCloseOutcomeUnknown';
  }
}

/** Authenticated private database relay: there is no public transport listener,
 * no broker credentials in the envelope, and no process-global queue consumer.
 * PostgreSQL authenticates the existing app service; registered process
 * identity, recipient route, authenticated user/trade and generation are
 * independently checked at enqueue AND atomic claim. A claimed command holds
 * an exact durable outer work receipt until the terminal response commits.
 * No retry or route fallback is performed after a possibly committed enqueue.
 */
export class ManagedManualCloseTransport<T extends { id: string }> {
  private readonly local: Readonly<RuntimeWorkerIdentity>;
  private running = false;
  constructor(
    private readonly db: RuntimeDatabase,
    identity: RuntimeWorkerIdentity,
    private readonly pollMs = 200,
    private readonly timeoutMs = 45_000,
  ) {
    if (
      !UUID.test(identity.instanceId) ||
      !SHA.test(identity.sourceSha) ||
      !Number.isSafeInteger(pollMs) ||
      pollMs < 10 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < pollMs ||
      timeoutMs > 60_000
    )
      reject();
    this.local = Object.freeze({ ...identity });
  }
  async forward(route: RuntimeAccountRoute, command: TrustedManualCloseCommand): Promise<T> {
    if (
      !command ||
      !route ||
      !UUID.test(command.userId) ||
      !UUID.test(command.tradeId) ||
      !UUID.test(command.connectionId) ||
      !UUID.test(route.instanceId) ||
      !SHA.test(route.sourceSha) ||
      !Number.isSafeInteger(route.generation) ||
      route.generation < 1 ||
      route.instanceId === this.local.instanceId ||
      !exactRoute(route, command.destination)
    )
      reject();
    const id = randomUUID();
    const stamp = Object.freeze({ ...route });
    const { userId, tradeId, connectionId } = command;
    const aiOnly = command.aiOnly === true;
    // A communication failure can occur after PG committed the command.
    // Never enqueue again, even if the caller receives no accepted receipt.
    try {
      if (
        !confirmed(
          await this.db.query(
            'SELECT trading.enqueue_runtime_manual_close($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',
            [
              id,
              this.local.instanceId,
              this.local.sourceSha,
              stamp.instanceId,
              stamp.sourceSha,
              stamp.generation,
              userId,
              connectionId,
              tradeId,
              aiOnly,
            ],
          ),
        )
      )
        reject();
    } catch {
      throw new RuntimeManualCloseOutcomeUnknown();
    }
    const end = Date.now() + this.timeoutMs;
    while (Date.now() < end) {
      let rows: unknown;
      try {
        rows = await this.db.query(
          `SELECT status,result FROM trading.account_runtime_manual_close_commands
          WHERE request_id=$1 AND sender_instance=$2 AND sender_source_sha=$3 AND recipient_instance=$4
            AND recipient_source_sha=$5 AND generation=$6 AND user_id=$7 AND broker_connection_id=$8 AND trade_id=$9 AND ai_only=$10`,
          [
            id,
            this.local.instanceId,
            this.local.sourceSha,
            stamp.instanceId,
            stamp.sourceSha,
            stamp.generation,
            userId,
            connectionId,
            tradeId,
            aiOnly,
          ],
        );
      } catch {
        throw new RuntimeManualCloseOutcomeUnknown();
      }
      if (!Array.isArray(rows) || rows.length !== 1) throw new RuntimeManualCloseOutcomeUnknown();
      const row = rows[0];
      if (row.status === 'COMPLETED') {
        if (!row.result || typeof row.result !== 'object' || row.result.id !== tradeId)
          throw new RuntimeManualCloseOutcomeUnknown();
        return row.result as T;
      }
      if (row.status !== 'PENDING' && row.status !== 'CLAIMED')
        throw new RuntimeManualCloseOutcomeUnknown();
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(this.pollMs, Math.max(0, end - Date.now()))),
      );
    }
    throw new RuntimeManualCloseOutcomeUnknown();
  }
  /** Per-owner independent cycle. No shared Bull queue. Each candidate only
   * reads its own commands; the database claim pins work before callback.
   * On any uncertain claim/finish response never call the handler again.
   */
  async runOwnedCycle(accept: (command: TrustedManualCloseCommand) => Promise<T>): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const found = await this.db.query(
        `SELECT DISTINCT ON (broker_connection_id)
        request_id,user_id,trade_id,broker_connection_id,generation::text,ai_only FROM trading.account_runtime_manual_close_commands
        WHERE recipient_instance=$1 AND recipient_source_sha=$2 AND status='PENDING' AND expires_at>=clock_timestamp()
        ORDER BY broker_connection_id,created_at LIMIT 8`,
        [this.local.instanceId, this.local.sourceSha],
      );
      if (!Array.isArray(found)) reject();
      const results = await Promise.all(
        found.map(async (row) => {
          const generation = Number(row.generation);
          if (
            !UUID.test(row.request_id) ||
            !UUID.test(row.user_id) ||
            !UUID.test(row.trade_id) ||
            !UUID.test(row.broker_connection_id) ||
            !Number.isSafeInteger(generation) ||
            generation < 1
          )
            return 0;
          const params = [row.request_id, this.local.instanceId, this.local.sourceSha, generation];
          try {
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.claim_runtime_manual_close($1,$2,$3,$4) AS result',
                  params,
                ),
              )
            )
              return 0;
          } catch {
            return 0;
          }
          let outcome: 'COMPLETED' | 'UNKNOWN' = 'UNKNOWN',
            response: string | null = null;
          try {
            const result = await accept({
              userId: row.user_id,
              tradeId: row.trade_id,
              connectionId: row.broker_connection_id,
              destination: { ...this.local, generation },
              ...(row.ai_only === true ? { aiOnly: true } : {}),
            });
            if (result && result.id === row.trade_id) {
              const json = JSON.stringify(result);
              if (Buffer.byteLength(json) <= 32768 - 1024) {
                outcome = 'COMPLETED';
                response = json;
              }
            }
          } catch {
            /* The command may already have acted. No redispatch. */
          }
          try {
            if (
              !confirmed(
                await this.db.query(
                  'SELECT trading.finish_runtime_manual_close($1,$2,$3,$4,$5,$6::jsonb) AS result',
                  [...params, outcome, response],
                ),
              )
            )
              return 0;
          } catch {
            return 0;
          }
          return 1;
        }),
      );
      return results.reduce<number>((sum, n) => sum + n, 0);
    } finally {
      this.running = false;
    }
  }
}
