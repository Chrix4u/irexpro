import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import type {
  IBrokerAdapter,
  BrokerOrderResult,
} from '../../broker/interfaces/broker-adapter.interface';
import type { NativeExposureIdentity, NativeProtectionPosition } from './native-exposure-proof';
import { RuntimeMutationGuard, type RuntimeOperationPermit } from './runtime-mutation-guard';

export const ORDER_RUNTIME_OPERATIONS = Symbol('ORDER_RUNTIME_OPERATIONS');
export interface OrderRuntimeRequest {
  connectionId: string;
  orderId: string;
  action: 'ENTRY' | 'CLOSE';
}
export interface RestoreProtectionRequest {
  identity: NativeExposureIdentity;
  tradeId: string;
  positionId: string;
  desiredStop: string;
  desiredTarget: string;
  /** State sweep restores missing protection only; do not change a present leg. */
  onlyMissing?: boolean;
}
export interface RuntimeWorkClaim {
  readonly connectionId: string;
  readonly generation: number;
  readonly workId: string;
}
export interface RuntimeWorkAuthority extends RuntimeWorkClaim {
  readonly ownerInstance: string;
}
interface RuntimeWorkScope {
  readonly claim: RuntimeWorkClaim;
  active: boolean;
}
interface RuntimeDatabase {
  query(sql: string, params: unknown[]): Promise<unknown>;
}
export class RuntimeOrderAdmissionError extends Error {
  constructor() {
    super('Account runtime order admission unavailable');
    this.name = 'RuntimeOrderAdmissionError';
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function rows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) throw new Error('Runtime ledger result unavailable');
  return result;
}
function confirmed(result: unknown): boolean {
  const rs = rows(result);
  return rs.length === 1 && rs[0].result === true;
}

/** Shared managed-mode provider permit and existing order-lifecycle bridge.
 * It is not registered by the legacy process. A production managed runtime
 * must inject this service AND its exact guard instance into the registry.
 * Neither outcome mapping nor provider acknowledgement is settlement. The DB
 * accepts settlement only based on durable existing order/fill/trade evidence.
 */
export class OrderRuntimeOperationService {
  readonly guard: RuntimeMutationGuard;
  private readonly workScopes = new AsyncLocalStorage<RuntimeWorkScope>();
  private readonly activeClaims = new WeakSet<RuntimeWorkClaim>();
  private readonly enteredClaims = new WeakSet<RuntimeWorkClaim>();
  constructor(
    private readonly worker: string,
    private readonly db: RuntimeDatabase,
    private readonly onHold: () => void = () => {},
  ) {
    if (!UUID.test(worker)) throw new RuntimeOrderAdmissionError();
    this.guard = new RuntimeMutationGuard(worker, db);
  }
  private notifyHold(): void {
    try {
      this.onHold();
    } catch {
      /* Observer cannot change execution outcome. */
    }
  }
  private async ownedGeneration(database: RuntimeDatabase, connectionId: string): Promise<number> {
    if (!UUID.test(connectionId)) throw new RuntimeOrderAdmissionError();
    const state = rows(
      await database.query(
        "SELECT generation::text FROM trading.account_runtime_ownership WHERE broker_connection_id=$1 AND owner_instance=$2 AND phase IN ('ACTIVE','PREPARED')",
        [connectionId, this.worker],
      ),
    );
    const generation = Number(state[0]?.generation);
    if (state.length !== 1 || !Number.isSafeInteger(generation) || generation < 1)
      throw new RuntimeOrderAdmissionError();
    return generation;
  }
  async canRunAccount(connectionId: string): Promise<boolean> {
    try {
      await this.ownedGeneration(this.db, connectionId);
      return true;
    } catch {
      return false;
    }
  }
  /** Pins high-level work before any irreversible intent/order reservation.
   * Persisted work counts fence drain; a crash leaves evidence, not a lease
   * timeout which could silently transfer authority. */
  async beginAccountWork(
    connectionId: string,
    expectedGeneration?: number,
  ): Promise<RuntimeWorkClaim> {
    try {
      const generation = await this.ownedGeneration(this.db, connectionId);
      if (
        expectedGeneration !== undefined &&
        (!Number.isSafeInteger(expectedGeneration) ||
          expectedGeneration < 1 ||
          expectedGeneration !== generation)
      )
        throw new RuntimeOrderAdmissionError();
      const workId = randomUUID();
      if (
        !confirmed(
          await this.db.query('SELECT trading.begin_account_runtime_work($1,$2,$3,$4) AS result', [
            connectionId,
            this.worker,
            generation,
            workId,
          ]),
        )
      )
        throw new RuntimeOrderAdmissionError();
      const claim = Object.freeze({ connectionId, generation, workId });
      this.activeClaims.add(claim);
      return claim;
    } catch {
      this.notifyHold();
      throw new RuntimeOrderAdmissionError();
    }
  }
  /** The configured public PAPER stream may only pin the existing exact
   * PAPER account, never a native LIVE/DEMO account or another user. */
  async requirePaperStreamBinding(claim: RuntimeWorkClaim, userId: string): Promise<void> {
    if (!this.activeClaims.has(claim) || !UUID.test(userId)) throw new RuntimeOrderAdmissionError();
    const result = rows(
      await this.db.query(
        `SELECT o.generation FROM trading.account_runtime_ownership o
       JOIN broker.broker_connections b ON b.id=o.broker_connection_id
       WHERE o.broker_connection_id=$1 AND o.owner_instance=$2 AND o.generation=$3
         AND o.provider_kind='PAPER' AND o.phase IN ('ACTIVE','PREPARED')
         AND b.user_id=$4 AND b.deleted_at IS NULL AND b.broker_id='paper-broker'
         AND b.account_type='DEMO' AND b.account_id='paper-account-001'`,
        [claim.connectionId, this.worker, claim.generation, userId],
      ),
    );
    if (result.length !== 1) throw new RuntimeOrderAdmissionError();
  }

  async finishAccountWork(claim: RuntimeWorkClaim): Promise<void> {
    // Invalidate the in-memory scope before SQL, even on uncertain completion.
    if (!this.activeClaims.delete(claim)) {
      this.notifyHold();
      return;
    }
    try {
      if (
        !confirmed(
          await this.db.query('SELECT trading.finish_account_runtime_work($1,$2,$3,$4) AS result', [
            claim.connectionId,
            this.worker,
            claim.generation,
            claim.workId,
          ]),
        )
      )
        this.notifyHold();
    } catch {
      this.notifyHold();
    }
  }
  /** High-level work context is only attached to a receipt minted by this
   * instance, once. Nested work can have its own claim; detached async
   * callbacks lose authority once the original callback settles. Database
   * sinks still independently verify the exact OPEN claim and owner row. */
  async runClaimedAccountWork<T>(claim: RuntimeWorkClaim, run: () => Promise<T>): Promise<T> {
    if (!this.activeClaims.has(claim) || this.enteredClaims.has(claim))
      throw new RuntimeOrderAdmissionError();
    this.enteredClaims.add(claim);
    const scope: RuntimeWorkScope = { claim, active: true };
    return this.workScopes.run(scope, async () => {
      try {
        return await run();
      } finally {
        scope.active = false;
      }
    });
  }

  hasCurrentAccountWork(connectionId: string): boolean {
    const scope = this.workScopes.getStore();
    return (
      !!scope?.active &&
      scope.claim.connectionId === connectionId &&
      this.activeClaims.has(scope.claim)
    );
  }

  requireCurrentAccountWork(connectionId: string): Readonly<RuntimeWorkAuthority> {
    const scope = this.workScopes.getStore();
    if (
      !scope?.active ||
      scope.claim.connectionId !== connectionId ||
      !this.activeClaims.has(scope.claim)
    )
      throw new RuntimeOrderAdmissionError();
    return Object.freeze({ ...scope.claim, ownerInstance: this.worker });
  }

  /** A supervisory post-transfer observation must confirm its exact claim
   * actually finished; a logged SQL error is insufficient certification. */
  async requireCompletedAccountWork(claim: RuntimeWorkClaim): Promise<void> {
    const result = rows(
      await this.db.query(
        `SELECT work_id FROM trading.account_runtime_work_claims
        WHERE broker_connection_id=$1 AND work_id=$2 AND owner_instance=$3
          AND generation=$4 AND status='FINISHED' AND finished_at IS NOT NULL`,
        [claim.connectionId, claim.workId, this.worker, claim.generation],
      ),
    );
    if (result.length !== 1 || result[0].work_id !== claim.workId)
      throw new RuntimeOrderAdmissionError();
  }

  async withAccountWork<T>(connectionId: string, run: () => Promise<T>): Promise<T> {
    const claim = await this.beginAccountWork(connectionId);
    try {
      return await this.runClaimedAccountWork(claim, run);
    } finally {
      await this.finishAccountWork(claim);
    }
  }

  /** Every externally routed command carries its observed generation.
   * A delayed delivery is rejected even if this same process later owns
   * the account again after another handover. */
  async withRoutedAccountWork<T>(
    connectionId: string,
    expectedGeneration: number,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1)
      throw new RuntimeOrderAdmissionError();
    const claim = await this.beginAccountWork(connectionId, expectedGeneration);
    try {
      return await this.runClaimedAccountWork(claim, run);
    } finally {
      await this.finishAccountWork(claim);
    }
  }

  async reserveWithinTransaction(
    database: RuntimeDatabase,
    request: OrderRuntimeRequest,
  ): Promise<RuntimeOperationPermit> {
    let generation: number;
    let paper = false;
    try {
      if (
        !UUID.test(request.connectionId) ||
        !UUID.test(request.orderId) ||
        !['ENTRY', 'CLOSE'].includes(request.action)
      )
        throw new RuntimeOrderAdmissionError();
      const state = rows(
        await database.query(
          "SELECT generation::text,provider_kind FROM trading.account_runtime_ownership WHERE broker_connection_id=$1 AND owner_instance=$2 AND phase IN ('ACTIVE','PREPARED')",
          [request.connectionId, this.worker],
        ),
      );
      generation = Number(state[0]?.generation);
      if (state.length !== 1 || !Number.isSafeInteger(generation) || generation < 1)
        throw new RuntimeOrderAdmissionError();
      if (state[0].provider_kind !== 'PAPER' && state[0].provider_kind !== 'CTRADER')
        throw new RuntimeOrderAdmissionError();
      paper = state[0].provider_kind === 'PAPER';
      if (paper && this.requireCurrentAccountWork(request.connectionId).generation !== generation)
        throw new RuntimeOrderAdmissionError();
      if (
        !confirmed(
          await database.query(
            paper
              ? 'SELECT trading.reserve_paper_order_runtime_operation($1,$2,$3,$4,$5) AS result'
              : 'SELECT trading.reserve_order_runtime_operation($1,$2,$3,$4,$5) AS result',
            [request.connectionId, this.worker, generation, request.orderId, request.action],
          ),
        )
      )
        throw new RuntimeOrderAdmissionError();
    } catch {
      this.notifyHold();
      throw new RuntimeOrderAdmissionError();
    }
    return Object.freeze({
      connectionId: request.connectionId,
      generation,
      operationId: request.orderId,
      ...(paper ? { providerKind: 'PAPER' as const } : {}),
    });
  }

  async withOrderOperation<T>(request: OrderRuntimeRequest, run: () => Promise<T>): Promise<T> {
    const permit = await this.reserveWithinTransaction(this.db, request);
    return this.runReservedOperation(permit, run);
  }

  /** Only after the order-insert plus reservation transaction committed. */
  async runReservedOperation<T>(permit: RuntimeOperationPermit, run: () => Promise<T>): Promise<T> {
    const { connectionId, generation, operationId: orderId } = permit;
    try {
      return await this.guard.withPermit(permit, run);
    } finally {
      // The ambient permit is invalidated before leaving the operation slot.
      // Try durable settlement first. Otherwise only a recorded terminal or
      // ambiguous order outcome can detach the slot; the receipt still
      // fences handover. Do not mask a broker/ledger error or retry the call.
      if (!(await this.trySettle(connectionId, orderId, generation, permit.providerKind))) {
        try {
          if (
            !confirmed(
              await this.db.query(
                'SELECT trading.defer_order_runtime_settlement($1,$2,$3,$4) AS result',
                [connectionId, this.worker, generation, orderId],
              ),
            )
          )
            this.notifyHold();
        } catch {
          this.notifyHold();
        }
      }
    }
  }
  /** Managed repair is limited to the existing trade authority and an
   * exact cTrader-native read-before/compare-before-send/read-after chain.
   * No generic permit, no pending-order amendment, no retry on an ACK alone. */
  async restoreProtection(
    request: RestoreProtectionRequest,
    adapter: IBrokerAdapter,
  ): Promise<BrokerOrderResult> {
    const { identity, tradeId, positionId, desiredStop, desiredTarget } = request;
    const read = adapter.readNativeProtectionPosition?.bind(adapter);
    if (!read || !UUID.test(tradeId) || !positionId) throw new RuntimeOrderAdmissionError();
    return this.withAccountWork(identity.connectionId, async () => {
      const generation = await this.ownedGeneration(this.db, identity.connectionId);
      const before = await read(identity, positionId);
      if (!before) throw new RuntimeOrderAdmissionError();
      if (request.onlyMissing) {
        const stop = ExactDecimal.tryParse(before.stopLoss),
          target = ExactDecimal.tryParse(before.takeProfit);
        const desiredSl = ExactDecimal.tryParse(desiredStop),
          desiredTp = ExactDecimal.tryParse(desiredTarget);
        if (
          !stop ||
          !target ||
          !desiredSl?.isPositive() ||
          !desiredTp?.isPositive() ||
          (stop.isPositive() && !stop.eq(desiredSl)) ||
          (target.isPositive() && !target.eq(desiredTp))
        )
          throw new RuntimeOrderAdmissionError();
        if (stop.eq(desiredSl) && target.eq(desiredTp))
          return {
            success: true,
            status: 'FILLED',
            externalOrderId: positionId,
            brokerMessage: 'Current native protection already matches',
          };
      }
      const operationId = randomUUID();
      try {
        if (
          !confirmed(
            await this.db.query(
              'SELECT trading.reserve_protection_runtime_repair($1,$2,$3,$4,$5,$6,$7,$8::jsonb) AS result',
              [
                identity.connectionId,
                this.worker,
                generation,
                operationId,
                tradeId,
                desiredStop,
                desiredTarget,
                JSON.stringify(before),
              ],
            ),
          )
        )
          throw new RuntimeOrderAdmissionError();
      } catch {
        this.notifyHold();
        throw new RuntimeOrderAdmissionError();
      }
      let settled = false;
      let result: BrokerOrderResult;
      try {
        result = await this.guard.withPermit(
          { connectionId: identity.connectionId, generation, operationId },
          () =>
            adapter.modifyOrder(
              positionId,
              { newStopLoss: desiredStop, newTakeProfit: desiredTarget },
              before,
            ),
        );
      } finally {
        // The claimed scope has finished, including when the broker threw.
        // A new independently observed position is required after dispatch.
        // Missing/mismatched evidence stays durable and blocks handover while
        // the unrelated protection path remains operable.
        try {
          const after = await read(identity, positionId);
          if (after)
            settled = await this.trySettleProtection(
              identity.connectionId,
              operationId,
              generation,
              after,
            );
        } catch {
          // A later read-only reconciliation can prove the outcome.
        }
        if (!settled) {
          try {
            await this.db.query(
              'SELECT trading.defer_protection_runtime_repair($1,$2,$3,$4) AS result',
              [identity.connectionId, this.worker, generation, operationId],
            );
          } catch {
            // Lost DB ACK leaves the original dispatch slot as a barrier.
          }
          this.notifyHold();
        }
      }
      if (!settled) throw new RuntimeOrderAdmissionError();
      return result;
    });
  }

  /** Existing positive-stop ledger is the operation identity. The outer
   * owner-scoped profit cycle remains pinned through ACK and authority sync.
   * Release the dispatch slot only after the gateway callback completes,
   * retaining the receipt until separate authority + native readback proof. */
  async withDemoPositiveStopOperation<T>(
    request: {
      identity: NativeExposureIdentity;
      ledgerId: string;
      credentialGeneration: number;
      positionId: string;
      desiredStop: string;
      desiredTarget: string;
    },
    adapter: IBrokerAdapter,
    complete: (send: () => Promise<BrokerOrderResult>) => Promise<T>,
  ): Promise<T> {
    const { identity, ledgerId, credentialGeneration, positionId, desiredStop, desiredTarget } =
      request;
    const scope = this.requireCurrentAccountWork(identity.connectionId);
    const read = adapter.readNativeProtectionPosition?.bind(adapter);
    if (
      !read ||
      identity.accountMode !== 'DEMO' ||
      !UUID.test(ledgerId) ||
      !Number.isSafeInteger(credentialGeneration) ||
      credentialGeneration < 0
    )
      throw new RuntimeOrderAdmissionError();
    const before = await read(identity, positionId);
    if (!before) throw new RuntimeOrderAdmissionError();
    try {
      if (
        !confirmed(
          await this.db.query(
            'SELECT trading.reserve_demo_positive_stop_runtime($1,$2,$3,$4,$5,$6,$7::jsonb) AS result',
            [
              identity.connectionId,
              this.worker,
              scope.generation,
              scope.workId,
              ledgerId,
              credentialGeneration,
              JSON.stringify(before),
            ],
          ),
        )
      )
        throw new RuntimeOrderAdmissionError();
    } catch {
      this.notifyHold();
      throw new RuntimeOrderAdmissionError();
    }
    try {
      return await this.guard.withPermit(
        {
          connectionId: identity.connectionId,
          generation: scope.generation,
          operationId: ledgerId,
          positiveStop: true,
        },
        () =>
          complete(() =>
            adapter.modifyOrder(
              positionId,
              { newStopLoss: desiredStop, newTakeProfit: desiredTarget },
              before,
            ),
          ),
      );
    } finally {
      try {
        if (
          !confirmed(
            await this.db.query(
              'SELECT trading.defer_protection_runtime_repair($1,$2,$3,$4) AS result',
              [identity.connectionId, this.worker, scope.generation, ledgerId],
            ),
          )
        )
          this.notifyHold();
      } catch {
        this.notifyHold();
      }
    }
  }

  /** Only the exact intent, now independently authority-committed, can settle. */
  async settleDemoPositiveStop(
    identity: NativeExposureIdentity,
    ledgerId: string,
    positionId: string,
    adapter: IBrokerAdapter,
  ): Promise<boolean> {
    const scope = this.requireCurrentAccountWork(identity.connectionId);
    const read = adapter.readNativeProtectionPosition?.bind(adapter);
    if (!read || identity.accountMode !== 'DEMO' || !UUID.test(ledgerId)) return false;
    try {
      const after = await read(identity, positionId);
      if (!after) return false;
      return this.trySettleProtection(identity.connectionId, ledgerId, scope.generation, after);
    } catch {
      this.notifyHold();
      return false;
    }
  }

  private async trySettleProtection(
    connectionId: string,
    operationId: string,
    generation: number,
    observation: NativeProtectionPosition,
  ): Promise<boolean> {
    try {
      return confirmed(
        await this.db.query(
          'SELECT trading.settle_protection_runtime_repair($1,$2,$3,$4,$5::jsonb) AS result',
          [connectionId, this.worker, generation, operationId, JSON.stringify(observation)],
        ),
      );
    } catch {
      return false;
    }
  }

  /** Resolve only detached repairs from fresh raw broker evidence. Never
   * repeat an uncertain write or treat an absent position as verification. */
  async settleDeferredProtectionForAccount(
    identity: NativeExposureIdentity,
    adapter: IBrokerAdapter,
  ): Promise<number> {
    const read = adapter.readNativeProtectionPosition?.bind(adapter);
    if (!read) return 0;
    try {
      return await this.withAccountWork(identity.connectionId, async () => {
        const found = rows(
          await this.db.query(
            "SELECT p.operation_id,p.position_id,r.generation::text FROM trading.account_runtime_protection_repairs p JOIN trading.account_runtime_operation_receipts r USING(broker_connection_id,operation_id) JOIN trading.account_runtime_ownership o ON o.broker_connection_id=r.broker_connection_id AND o.owner_instance=r.owner_instance AND o.generation=r.generation WHERE p.broker_connection_id=$1 AND r.owner_instance=$2 AND r.status='UNRESOLVED' AND p.provider_account_id=$3 AND p.account_mode=$4 ORDER BY r.reserved_at LIMIT 50",
            [identity.connectionId, this.worker, identity.providerAccountId, identity.accountMode],
          ),
        );
        let settled = 0;
        for (const row of found) {
          const generation = Number(row.generation);
          if (
            typeof row.operation_id !== 'string' ||
            typeof row.position_id !== 'string' ||
            !Number.isSafeInteger(generation) ||
            generation < 1
          )
            continue;
          try {
            const observation = await read(identity, row.position_id);
            if (
              observation &&
              (await this.trySettleProtection(
                identity.connectionId,
                row.operation_id,
                generation,
                observation,
              ))
            )
              settled++;
          } catch {
            this.notifyHold();
          }
        }
        return settled;
      });
    } catch {
      this.notifyHold();
      return 0;
    }
  }

  private async trySettle(
    connectionId: string,
    orderId: string,
    generation: number,
    providerKind?: 'PAPER',
  ): Promise<boolean> {
    try {
      return confirmed(
        await this.db.query(
          providerKind === 'PAPER'
            ? 'SELECT trading.settle_paper_order_runtime_operation($1,$2,$3,$4) AS result'
            : 'SELECT trading.settle_order_runtime_operation($1,$2,$3,$4) AS result',
          [connectionId, this.worker, generation, orderId],
        ),
      );
    } catch {
      return false;
    }
  }
  /** Revisit one completed calling scope's exact receipt after trade/ledger booking. */
  async settleAfterBooking(connectionId: string, orderId: string): Promise<boolean> {
    try {
      if (!UUID.test(connectionId) || !UUID.test(orderId)) return false;
      const found = rows(
        await this.db.query(
          "SELECT r.generation::text,r.resource_kind FROM trading.account_runtime_operation_receipts r JOIN trading.account_runtime_ownership o ON o.broker_connection_id=r.broker_connection_id AND o.owner_instance=r.owner_instance AND o.generation=r.generation WHERE r.broker_connection_id=$1 AND r.bound_order_id=$2 AND r.owner_instance=$3 AND r.status='UNRESOLVED'",
          [connectionId, orderId, this.worker],
        ),
      );
      if (found.length !== 1) return false;
      const generation = Number(found[0].generation);
      if (!Number.isSafeInteger(generation) || generation < 1) return false;
      const kind = found[0].resource_kind;
      if (!['ORDER_ENTRY', 'ORDER_CLOSE', 'PAPER_ENTRY', 'PAPER_CLOSE'].includes(String(kind)))
        return false;
      return await this.trySettle(
        connectionId,
        orderId,
        generation,
        kind === 'PAPER_ENTRY' || kind === 'PAPER_CLOSE' ? 'PAPER' : undefined,
      );
    } catch {
      this.notifyHold();
      return false;
    }
  }
  /** Reconcile handover obligations only from durable no-send or exact
   * provider-deal evidence. This path never reads/writes an adapter. */
  async settleDemoStopObligationsForAccount(connectionId: string): Promise<number> {
    try {
      const scope = this.requireCurrentAccountWork(connectionId);
      const source = rows(
        await this.db.query(
          'SELECT owner_source_sha FROM trading.account_runtime_ownership WHERE broker_connection_id=$1 AND owner_instance=$2 AND generation=$3',
          [connectionId, this.worker, scope.generation],
        ),
      );
      if (
        source.length !== 1 ||
        typeof source[0].owner_source_sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(source[0].owner_source_sha)
      )
        return 0;
      const candidates = rows(
        await this.db.query('SELECT ledger_id FROM trading.runtime_demo_stop_obligation_ids($1)', [
          connectionId,
        ]),
      );
      let resolved = 0;
      for (const candidate of candidates) {
        if (typeof candidate.ledger_id !== 'string' || !UUID.test(candidate.ledger_id)) continue;
        try {
          if (
            confirmed(
              await this.db.query(
                'SELECT trading.reconcile_runtime_demo_stop_obligation($1,$2,$3,$4,$5,$6,$7,$8) AS result',
                [
                  connectionId,
                  this.worker,
                  source[0].owner_source_sha,
                  scope.generation,
                  scope.workId,
                  candidate.ledger_id,
                  null,
                  null,
                ],
              ),
            )
          )
            resolved++;
        } catch (error) {
          if ((error as { code?: string })?.code !== 'PHO01') this.notifyHold();
        }
      }
      return resolved;
    } catch {
      this.notifyHold();
      return 0;
    }
  }

  /** Called after a real native reconciliation cycle. Do not touch active
   * dispatch scopes; only detached receipts can be considered. */
  async settleDeferredForAccount(connectionId: string): Promise<number> {
    try {
      if (!UUID.test(connectionId)) return 0;
      const found = rows(
        await this.db.query(
          "SELECT r.bound_order_id FROM trading.account_runtime_operation_receipts r JOIN trading.account_runtime_ownership o ON o.broker_connection_id=r.broker_connection_id AND o.owner_instance=r.owner_instance AND o.generation=r.generation WHERE r.broker_connection_id=$1 AND r.owner_instance=$2 AND r.status='UNRESOLVED' AND r.bound_order_id IS NOT NULL ORDER BY r.reserved_at LIMIT 50",
          [connectionId, this.worker],
        ),
      );
      let settled = 0;
      for (const row of found) {
        if (
          typeof row.bound_order_id === 'string' &&
          (await this.settleAfterBooking(connectionId, row.bound_order_id))
        )
          settled++;
      }
      return settled;
    } catch {
      this.notifyHold();
      return 0;
    }
  }
}
