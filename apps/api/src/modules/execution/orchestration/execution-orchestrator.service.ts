import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { BrokerService } from '../../broker/broker.service';
import { BrokerAdapterRegistry } from '../../broker/adapters/broker-adapter.registry';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { BrokerCredentialLifecycle } from '../../broker/authorization/broker-credential-status';
import {
  BrokerMode,
  BrokerOrderRequest,
  BrokerOrderResult,
} from '../../broker/interfaces/broker-adapter.interface';
import { BrokerAdapterError, BrokerErrorCode } from '../../broker/interfaces/broker-adapter.errors';
import { ProviderDispatchCertainty } from '../../broker/interfaces/provider-dispatch-certainty';
import { ExecutionControlService } from '../../execution-control/execution-control.service';
import { AuditService } from '../../audit/audit.service';
import { AuditAction } from '../../../common/enums/audit-action.enum';
import { AuditSeverity } from '../../audit/entities/audit-log.entity';
import { DomainEventBus } from '../../events/event-bus.service';
import { DomainEventType } from '../../events/enums/domain-event-type.enum';
import { OrderEventPayload } from '../../events/interfaces/domain-event.interface';
import { Order } from '../orders/order.entity';
import { OrderService } from '../orders/order.service';
import { OrderStatus } from '../orders/order.enums';
import { ExecutionIntent, ProviderDispatchOutcome } from './execution-intent.interface';
import { MarketSafetyGateService } from './market-safety-gate.service';
// Round 6 live-execution completion (§14): the per-account dispatch lease.
import { AccountDispatchLeaseService } from './account-dispatch-lease.service';
// Round 6 live-execution completion (§7): the order capability contract.
import {
  assertOrderWithinCapabilities,
  OrderCapabilityError,
} from '../../broker/interfaces/order-capability';
import { FinalDispatchBoundary, FinalDispatchBlockedException } from './final-dispatch-boundary';
// Second independent review (PR #917, 2026-12-02): the strategy-to-order
// execution contract gate — the persisted cross-strategy intent binding is
// re-verified at the ACTUAL final broker dispatch boundary, immediately
// before the provider-dispatch commitment (zero provider calls on failure).
import {
  StrategyExecutionContractService,
  type StrategyExecutionContractVerification,
  type VerifiedStrategyExecutionContract,
} from './strategy-execution-contract.service';
// Round 7 (P1 metrics — audit R7-audit-C A6): dependency-free in-process
// counters (lazy ModuleRef seam — see the metrics getter below).
import { MetricsService } from '../../metrics/metrics.service';
import { METRIC_NAMES } from '../../metrics/metric-names';
import { mapProviderOrderResponse } from './provider-response.mapper';
import { classifyIntentOperation, isExposureIncreasingOperation } from './provider-operation-class';
import { ProviderOperationClass } from '../interfaces/execution-authority';

const EXECUTION_TIMEOUT_MS = 10_000;
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [1_000, 3_000, 9_000];

/** Secret-like token runs (same heuristic as the admin live-ops sanitizer). */
const SECRET_LIKE_RUN = /[A-Za-z0-9]{16,}/g;
const PROVIDER_REASON_MAX_LENGTH = 500;

/**
 * Redact secret-like material from provider messages BEFORE they enter
 * order reject reasons, audit metadata, or realtime event payloads
 * (architect review Phase D: no credential material or secret-bearing
 * provider errors in logs/audits/events).
 */
function sanitizeProviderReason(reason: string | null | undefined): string {
  const bounded = (reason ?? 'Unknown provider reason').slice(0, PROVIDER_REASON_MAX_LENGTH);
  return bounded.replace(SECRET_LIKE_RUN, '[redacted]');
}

/**
 * ExecutionOrchestrator — Directive PHASE D "execution foundation".
 *
 * Owns the provider-dispatch slice of the execution pipeline:
 *
 *   1. VALIDATION PIPELINE (assertDispatchable) — fail-closed pre-dispatch
 *      gates, defense-in-depth against TOCTOU between risk approval and
 *      dispatch:
 *        a. Emergency control plane (GLOBAL → PROVIDER → USER → CONNECTION)
 *        b. LIVE authorization state machine (only ACTIVE is executable)
 *   2. IDEMPOTENCY (dispatchOrder) — every dispatch is preceded by an
 *      idempotent order reservation (OrderService.submitOrder). A duplicate
 *      clientOrderId NEVER re-dispatches to the provider.
 *   3. PROVIDER DISPATCH — retry/timeout-wrapped adapter call with
 *      credentials zeroed from memory immediately after connect.
 *   4. RESPONSE HANDLING — the pure mapProviderOrderResponse() decides the
 *      order-domain action (ack / fill / reject / reconcile).
 *   5. STATE TRANSITIONS — every order mutation passes through
 *      OrderStateMachine-guarded OrderService methods; order.* events and
 *      ORDER_* audit entries are emitted at each transition.
 *
 * The Risk Engine APPROVED gate lives UPSTREAM (ExecutionService.executeTrade)
 * and is never bypassed: dispatchOrder is only reachable with an approved,
 * reserved trade slot.
 *
 * See: docs/orders/order-domain.md, docs/architecture/12-execution-engine-architecture.md
 */
@Injectable()
export class ExecutionOrchestrator {
  private readonly logger = new Logger(ExecutionOrchestrator.name);

  constructor(
    private readonly orderService: OrderService,
    private readonly brokerService: BrokerService,
    private readonly executionControlService: ExecutionControlService,
    private readonly adapterRegistry: BrokerAdapterRegistry,
    private readonly encryptionService: CredentialEncryptionService,
    private readonly auditService: AuditService,
    private readonly eventBus: DomainEventBus,
    // Round 6 (#365): the provider-dispatch commitment boundary — invoked
    // INSIDE dispatchOrder immediately before the provider state-changing
    // call, with NOTHING awaited in between.
    private readonly finalDispatchBoundary: FinalDispatchBoundary,
    // Round 6 live-execution completion (§5/§18): the final market-safety
    // gate — proven fresh quote + spread sanity + entry deviation, BEFORE
    // the commitment (zero provider calls on failure).
    private readonly marketSafetyGate: MarketSafetyGateService,
    // Round 6 live-execution completion (§14): the per-account dispatch
    // lease — the FULL dispatch critical section (reservation → gates →
    // commitment → provider call → outcome) runs strictly serialized per
    // broker account, in-process (entries, §10 exits, confirmations).
    private readonly accountDispatchLease: AccountDispatchLeaseService,
    /** Round 7 (P1 metrics): lazy MetricsService seam (never a constructor
     * injection — see the metrics getter for the DI decision). */
    private readonly moduleRef: ModuleRef,
    // Second independent review (PR #917, 2026-12-02): the strategy-to-order
    // execution contract verification at the ACTUAL final broker dispatch
    // boundary — the persisted cross-strategy intent binding is re-verified
    // here (restart/retry/queued-safe; forged/expired/revoked evidence fails
    // closed with ZERO provider calls). Optional so the pre-existing direct
    // constructions stay untouched; a runtime that cannot resolve it fails
    // CLOSED for intents claiming the cross-strategy authority (legacy
    // paths — protective exits included — are unaffected).
    @Optional()
    private readonly strategyExecutionContractService?: StrategyExecutionContractService,
  ) {}

  /**
   * Round 7 (P1 metrics — audit R7-audit-C A6): lazy metrics seam. Resolved
   * at CALL time via ModuleRef.get(..., { strict: false }) — the app-wide
   * lookup finds the MetricsModule singleton (registered once in AppModule).
   * Direct constructor injection was rejected: it would demand a
   * MetricsService provider in EVERY spec constructing this orchestrator
   * (incl. out-of-scope suites) plus module-file imports outside the approved
   * file scope. In isolated test contexts the lookup fails → null → the
   * `this.metrics?.increment(...)` call sites no-op. Never affects control
   * flow (MetricsService methods never throw).
   */
  private get metrics(): MetricsService | null {
    try {
      return this.moduleRef.get(MetricsService, { strict: false });
    } catch {
      return null;
    }
  }

  // ─── 1. Validation pipeline (fail-closed) ───────────────────────────────

  /**
   * Assert that a dispatch is permitted for this user + connection.
   * Throws ForbiddenException when any gate blocks — BEFORE any order is
   * persisted or any provider is contacted.
   *
   * Gate A — emergency control plane (OPERATION-AWARE, round 5 issue #303):
   * matches the Risk Engine's step 1a-pre check, closing the TOCTOU window
   * between risk approval and dispatch. The gate blocks EXPOSURE-INCREASING
   * operations (NEW_EXPOSURE / INCREASE_EXPOSURE / RISK_INCREASING_MODIFY)
   * while a kill-switch / emergency-stop control is active, while
   * CLOSE_POSITION / CANCEL_PENDING / RECONCILE_READ / risk-reducing
   * operations remain available (an active emergency must never prevent the
   * platform from REDUCING exposure or reading provider truth).
   * Gate B — LIVE authorization: a LIVE connection must be ACTIVE in the
   * BrokerAuthorizationStateMachine (fail-closed via isConnectionExecutable).
   * DEMO/PAPER connections pass Gate B (mirrors RiskService step 1c).
   */
  async assertDispatchable(ctx: {
    userId: string;
    connection: BrokerConnection;
    /** Operation class of the dispatch (default NEW_EXPOSURE — fail-closed). */
    operationClass?: ProviderOperationClass;
  }): Promise<void> {
    const operationClass = ctx.operationClass ?? ProviderOperationClass.NEW_EXPOSURE;

    // ── Gate A: emergency control plane (fail-closed on store errors) ──────
    const permission = await this.executionControlService.checkExecutionPermission({
      userId: ctx.userId,
      brokerId: ctx.connection.brokerId,
      brokerConnectionId: ctx.connection.id,
    });
    if (!permission.allowed && isExposureIncreasingOperation(operationClass)) {
      const blocked = permission.blockedBy;
      this.logger.warn(
        `Dispatch blocked by execution control plane for user ${ctx.userId} ` +
          `(scope: ${blocked?.scope ?? 'UNKNOWN'}, reason: ${blocked?.reason ?? 'UNKNOWN'})`,
      );
      await this.auditService.log({
        actorUserId: ctx.userId,
        action: AuditAction.ORDER_REJECTED,
        resourceType: 'Order',
        resourceId: 'not-dispatched',
        metadata: {
          reason: 'EXECUTION_CONTROL_BLOCKED',
          controlScope: blocked?.scope ?? 'UNKNOWN',
          controlScopeKey: blocked?.scopeKey ?? null,
          brokerConnectionId: ctx.connection.id,
          operationClass,
        },
        severity: AuditSeverity.WARNING,
      });
      this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
        gate: 'EXECUTION_CONTROL',
      });
      throw new ForbiddenException(
        `Execution blocked by platform control plane (${blocked?.scope ?? 'UNKNOWN'} scope).`,
      );
    }
    // ── Re-load the PERSISTED connection (architect correction, Phase D):
    // the caller's snapshot can be stale — a concurrent revoke/suspend
    // between the caller's load and this boundary must NOT be bypassed.
    // Fail-closed when the row is gone or the store is unreadable.
    let connection: BrokerConnection;
    try {
      connection = await this.brokerService.findConnectionById(ctx.connection.id, ctx.userId);
    } catch (err) {
      this.logger.warn(
        `Dispatch blocked: connection ${ctx.connection.id} could not be re-loaded ` +
          `for user ${ctx.userId} (${(err as Error).message}) — fail-closed`,
      );
      throw new ForbiddenException(
        'Broker connection is no longer available for dispatch (fail-closed).',
      );
    }

    // ── Gate B: LIVE authorization state machine (fail-closed, checked
    // against the PERSISTED state — not the caller's snapshot).
    // Round 7 (§10 — OPERATION-AWARE): the authorization-state requirement
    // binds EXPOSURE-INCREASING operations only. Risk-REDUCING dispatches
    // (CLOSE_POSITION / CANCEL_PENDING / RISK_REDUCING_MODIFY /
    // REDUCE_EXPOSURE / RECONCILE_READ) deliberately bypass this gate:
    // de-risking must remain possible exactly when the connection's
    // authorization has degraded (health suspension, admin suspension) —
    // previously a suspended connection could not even be flattened. The
    // credential gate (Gate C) still applies to every operation (the
    // provider requires valid credentials for ANY call); a genuinely
    // inaccessible provider/account surfaces as an honest typed dispatch
    // failure + reconciliation — never a silently skipped de-risking. ─────
    if (
      connection.accountType === BrokerMode.LIVE &&
      !this.brokerService.isConnectionExecutable(connection) &&
      isExposureIncreasingOperation(operationClass)
    ) {
      this.logger.warn(
        `Dispatch blocked: LIVE connection ${ctx.connection.id} is not executable ` +
          `(authorizationStatus: ${connection.authorizationStatus ?? 'UNKNOWN'})`,
      );
      await this.auditService.log({
        actorUserId: ctx.userId,
        action: AuditAction.ORDER_REJECTED,
        resourceType: 'Order',
        resourceId: 'not-dispatched',
        metadata: {
          reason: 'LIVE_AUTHORIZATION_REQUIRED',
          authorizationStatus: connection.authorizationStatus ?? 'UNKNOWN',
          brokerConnectionId: ctx.connection.id,
        },
        severity: AuditSeverity.WARNING,
      });
      this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
        gate: 'LIVE_AUTHORIZATION',
      });
      throw new ForbiddenException(
        'Live account is not authorized for execution (authorization state is not ACTIVE).',
      );
    }

    // ── Gate C: credential lifecycle (architect correction A3 enforced at
    // the downstream boundary): persisted credentials may only be decrypted
    // when the lifecycle state is usable AND the ciphertext is present.
    // INVALID / EXPIRED / REVOKED / missing states never reach the provider. ─
    const directMt5Terminal = connection.brokerId === 'direct-mt5';
    if (!directMt5Terminal && !BrokerCredentialLifecycle.isUsable(connection.credentialStatus)) {
      this.logger.warn(
        `Dispatch blocked: connection ${ctx.connection.id} credential status is ` +
          `${connection.credentialStatus ?? 'MISSING'} — refusing to decrypt (fail-closed)`,
      );
      await this.auditService.log({
        actorUserId: ctx.userId,
        action: AuditAction.ORDER_REJECTED,
        resourceType: 'Order',
        resourceId: 'not-dispatched',
        metadata: {
          reason: 'CREDENTIAL_LIFECYCLE_BLOCKED',
          credentialStatus: connection.credentialStatus ?? 'MISSING',
          brokerConnectionId: ctx.connection.id,
        },
        severity: AuditSeverity.WARNING,
      });
      this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
        gate: 'CREDENTIAL_LIFECYCLE',
      });
      throw new ForbiddenException(
        'Broker credentials are not usable for execution (credential lifecycle is not active).',
      );
    }
    if (
      !directMt5Terminal &&
      (!connection.encryptedCredentials || !connection.credentialIv || !connection.credentialTag)
    ) {
      this.logger.warn(
        `Dispatch blocked: connection ${ctx.connection.id} has no stored credential ` +
          'ciphertext — refusing provider dispatch (fail-closed)',
      );
      throw new ForbiddenException('Broker connection credentials unavailable (fail-closed).');
    }
  }

  // ─── 2-5. Idempotent dispatch + response handling + transitions ─────────

  /**
   * Orchestrate ONE provider dispatch for the given intent:
   * reserve (idempotent) → submit → dispatch → map response → transition.
   *
   * Guarantees:
   * - exactly-once dispatch per clientOrderId (duplicates return DUPLICATE)
   * - every outcome is durably recorded on the order before returning
   * - UNKNOWN outcomes leave the order RECONCILIATION_PENDING (fail-closed)
   *
   * Round 6 §14: the FULL critical section runs under the per-account
   * dispatch lease — dispatches against one broker account are strictly
   * serialized in-process (an entry, a §10 exit, a SEMI_AUTO confirmation
   * dispatch, or a reconciliation repair can never interleave on the same
   * account). Different accounts proceed concurrently. The lease is the
   * in-process complement of the durable exactly-once surfaces
   * (advisory locks, clientOrderId idempotency, CAS transitions).
   */
  async dispatchOrder(
    intent: ExecutionIntent,
    connection: BrokerConnection,
    commitment?: {
      /** The RiskGrant authorizing this dispatch (consumed AT the commitment). */
      grantId: string;
      /** The SEMI_AUTO one-time confirmation driving this dispatch, if any. */
      confirmationId?: string | null;
      origin?: 'PIPELINE' | 'USER_CONFIRMATION';
    },
  ): Promise<ProviderDispatchOutcome> {
    return this.accountDispatchLease.withAccountDispatchLease(intent.brokerConnectionId, () =>
      this.dispatchOrderUnderLease(intent, connection, commitment),
    );
  }

  /**
   * The STRATEGY EXECUTION CONTRACT GATE (second + third independent
   * reviews of PR #917, 2026-12-02) — the downstream persisted-intent
   * binding verification at the ACTUAL final broker dispatch boundary.
   * Fail-closed on every unprovable fact: a typed terminal rejection with
   * ZERO provider calls and NOTHING consumed.
   *
   * THIRD-REVIEW CORRECTION — applicability is derived from the EXACT
   * DURABLE INTENT whenever the verifier is wired: the gate runs for every
   * NEW-EXPOSURE PLACE intent that carries scheduler identity (signal id
   * and/or trade-intent id) and the verifier resolves the durable intent
   * row for the exact owner+connection and proves — from durable state —
   * that the dispatch is either legacy (no claim anywhere AND no authorized
   * decision) or a fully verified cross-strategy contract. A dispatch that
   * CLAIMS the authority anywhere (in-memory hint, durable metadata or
   * authorized decision) can never be downgraded to legacy: a missing
   * durable row, a stripped claim, a conflicting identifier or a
   * revoked/expired/mismatched authorization is a typed rejection. When the
   * verifier is NOT wired into the orchestration graph, only UNCLAIMED
   * dispatches keep their exact legacy behavior (no derivation mechanism
   * exists to prove anything stronger); a CLAIMING dispatch fails closed.
   * Legacy PAPER/LIVE paths and protective exits keep their exact existing
   * behavior (risk-reducing dispatches never enter this gate).
   */
  private async assertStrategyExecutionContract(
    intent: ExecutionIntent,
    connection: BrokerConnection,
    orderId: string,
    grantId: string | null,
  ): Promise<VerifiedStrategyExecutionContract | null> {
    // Without scheduler identity there is no durable strategy linkage a
    // contract could bind (manual orders) — the verifier itself derives
    // applicability from durable state for every identity-carrying intent.
    const claimHint = !!intent.strategyExecutionContractClaim;
    if (!intent.signalId && !intent.tradeIntentId && !claimHint) return null;
    let verification: StrategyExecutionContractVerification;
    if (!this.strategyExecutionContractService) {
      if (!claimHint) {
        // The verifier is not wired into this orchestration graph and
        // nothing claims the cross-strategy authority: there is no durable
        // derivation mechanism to run, so legacy dispatches keep their
        // exact existing boundary behavior (the original route is
        // preserved — the gate never becomes a legacy-pipeline dependency).
        return null;
      }
      // The verifier itself is unavailable: a dispatch CLAIMING the
      // cross-strategy authority can never be verified at this boundary
      // → fail closed (manual no-identity orders never reach this branch).
      verification = {
        applies: true,
        ok: false,
        reason: 'CONTRACT_SERVICE_UNAVAILABLE',
        detail:
          'the strategy execution contract verifier is unavailable — a dispatch claiming the cross-strategy authority cannot be verified at the dispatch boundary (fail closed)',
      };
    } else {
      verification = await this.strategyExecutionContractService.verifyAtFinalDispatch({
        userId: intent.userId,
        brokerConnectionId: connection.id,
        signalId: intent.signalId ?? null,
        tradeIntentId: intent.tradeIntentId ?? null,
        instrument: intent.instrument,
        direction: intent.direction,
        grantId,
        claimHint,
      });
    }
    // Defense in depth: a claiming caller is never proven legacy by a
    // missing verifier result, even if a future verifier implementation drifts.
    if (claimHint && !verification.applies) {
      verification = {
        applies: true,
        ok: false,
        reason: 'CLAIM_HINT_UNPROVEN_BY_DURABLE_INTENT',
        detail: 'A claimed cross-strategy authority cannot fall back to legacy execution.',
      };
    }
    if (verification.applies && !verification.ok) {
      const reason = `STRATEGY_EXECUTION_CONTRACT_${verification.reason}: ${verification.detail}`;
      this.logger.warn(
        `Strategy execution contract blocked order ${orderId} ` +
          `(${intent.instrument} ${intent.direction}, signal=${intent.signalId ?? 'n/a'}): ` +
          `${verification.reason}`,
      );
      await this.applyStrategyContractOrderRejection(intent, orderId, reason, verification.reason);
      // The typed FinalDispatchBlockedException proves ZERO provider calls —
      // executeTrade applies the DEFINITELY_NOT_SENT trade outcome (CAS
      // PENDING → REJECTED) and terminally rejects the intent, exactly like
      // the other pre-commitment boundary blocks.
      throw new FinalDispatchBlockedException(
        'STRATEGY_EXECUTION_CONTRACT_INVALID',
        `the strategy-to-order execution contract is not verifiable [${verification.reason}] — ${verification.detail}`,
        { gate: 'STRATEGY_EXECUTION_CONTRACT', blockedReason: verification.reason },
      );
    }
    // Legacy (proven from durable state) or verified contract — the
    // verified contract is carried to the final freshness fences below.
    return verification.applies && verification.ok ? verification.contract : null;
  }

  /** Order convergence shared by every strategy-contract boundary block. */
  private async applyStrategyContractOrderRejection(
    intent: ExecutionIntent,
    orderId: string,
    reason: string,
    blockedReason: string,
  ): Promise<void> {
    await this.orderService
      .rejectOrder(orderId, reason)
      .catch((rejectErr) =>
        this.logger.error(
          `Order ${orderId} could not be marked REJECTED after the strategy ` +
            `execution contract block (${(rejectErr as Error).message}) — reconciliation will converge it`,
        ),
      );
    await this.emitOrderEvent(DomainEventType.ORDER_REJECTED, intent, { id: orderId } as Order, {
      status: OrderStatus.REJECTED,
      reason: `${reason} [${blockedReason}]`,
    });
    await this.auditService.log({
      actorUserId: intent.userId,
      action: AuditAction.ORDER_REJECTED,
      resourceType: 'Order',
      resourceId: orderId,
      metadata: {
        clientOrderId: intent.clientOrderId,
        reason,
        blockedReason,
        gate: 'STRATEGY_EXECUTION_CONTRACT',
        orderStatus: OrderStatus.REJECTED,
        dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        signalId: intent.signalId ?? null,
        tradeIntentId: intent.tradeIntentId ?? null,
        instrument: intent.instrument,
        direction: intent.direction,
      },
      severity: AuditSeverity.WARNING,
    });
    this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
      gate: 'STRATEGY_EXECUTION_CONTRACT',
    });
  }

  /**
   * THIRD REVIEW FINDING 3 — final-dispatch freshness enforcement: the
   * one-slot authorization freshness is RE-CHECKED against the real clock
   * after every awaited operation between the contract verification and the
   * provider state-changing call (the market-safety gate's quote fetch and
   * the provider-dispatch commitment are both awaited I/O). A typed
   * FinalDispatchBlockedException proves zero provider calls — the expiry
   * can never be outrun by queueing, market-check latency or commitment
   * latency. The caller decides how a blocked fence propagates (the
   * pre-commitment stages reject the order; the provider-retry stage
   * rethrows the ORIGINAL provider error so no new provider call is made).
   */
  private checkContractFreshness(
    contract: VerifiedStrategyExecutionContract | null,
  ): { ok: true } | { ok: false; reason: 'AUTHORIZATION_EXPIRED'; detail: string } {
    if (!contract || !this.strategyExecutionContractService) return { ok: true };
    return this.strategyExecutionContractService.assertFinalFreshness(contract);
  }

  /**
   * The pre-commitment freshness fences (POST_MARKET_SAFETY and
   * POST_COMMITMENT): reject the order and throw the typed zero-provider-
   * call block.
   */
  private async assertContractFreshnessAtCommitment(
    intent: ExecutionIntent,
    contract: VerifiedStrategyExecutionContract | null,
    orderId: string,
    stage: 'POST_MARKET_SAFETY' | 'POST_COMMITMENT',
  ): Promise<void> {
    const freshness = this.checkContractFreshness(contract);
    if (freshness.ok) return;
    this.logger.warn(
      `Strategy execution contract blocked order ${orderId} at ${stage}: ` + `${freshness.reason}`,
    );
    await this.applyStrategyContractOrderRejection(
      intent,
      orderId,
      `STRATEGY_EXECUTION_CONTRACT_${freshness.reason}: ${freshness.detail}`,
      freshness.reason,
    );
    throw new FinalDispatchBlockedException(
      'STRATEGY_EXECUTION_CONTRACT_INVALID',
      `the strategy-to-order execution contract expired before the provider dispatch [${freshness.reason}] — ${freshness.detail}`,
      { gate: 'STRATEGY_EXECUTION_CONTRACT', blockedReason: freshness.reason, stage },
    );
  }

  /** The dispatch critical section (§14: ALWAYS under the account lease). */
  private async dispatchOrderUnderLease(
    intent: ExecutionIntent,
    connection: BrokerConnection,
    commitment?: {
      grantId: string;
      confirmationId?: string | null;
      origin?: 'PIPELINE' | 'USER_CONFIRMATION';
    },
  ): Promise<ProviderDispatchOutcome> {
    // Round 5 (#303): the operation class of THIS provider-bound dispatch —
    // classified from the intent, audited on every submission, and used by
    // the operation-aware control gate.
    const operationClass = classifyIntentOperation(intent);

    // Round 7 (P1 metrics): every dispatch entering the critical section
    // (the outcome-specific counters below sub-classify how it resolved).
    this.metrics?.increment(METRIC_NAMES.DISPATCH_ATTEMPTS, { operationClass });

    // ── Idempotent reservation ────────────────────────────────────────────
    const submission = await this.orderService.submitOrder({
      userId: intent.userId,
      brokerConnectionId: intent.brokerConnectionId,
      clientOrderId: intent.clientOrderId,
      orderKind: intent.orderKind,
      timeInForce: intent.timeInForce,
      instrument: intent.instrument,
      direction: intent.direction,
      requestedQuantity: intent.requestedQuantity,
      requestedPrice: intent.requestedPrice ?? null,
      stopPrice: intent.stopPrice ?? null,
      signalId: intent.signalId ?? null,
      tradeId: intent.tradeId ?? null,
    });

    if (submission.status === 'DUPLICATE_EXISTING') {
      // Exactly-once dispatch guarantee: NEVER re-dispatch a duplicate.
      this.logger.warn(
        `Duplicate order submission suppressed (clientOrderId=${intent.clientOrderId}) — ` +
          `no provider dispatch for existing order ${submission.order.id}`,
      );
      await this.auditService.log({
        actorUserId: intent.userId,
        action: AuditAction.ORDER_DUPLICATE_SUPPRESSED,
        resourceType: 'Order',
        resourceId: submission.order.id,
        metadata: {
          clientOrderId: intent.clientOrderId,
          existingStatus: submission.order.status,
          tradeId: intent.tradeId ?? null,
          signalId: intent.signalId ?? null,
        },
        severity: AuditSeverity.WARNING,
      });
      this.metrics?.increment(METRIC_NAMES.DUPLICATE_SUPPRESSIONS);
      return { outcome: 'DUPLICATE', order: submission.order, orderId: submission.order.id };
    }

    let order = submission.order;
    // The verified strategy execution contract (null for durable-proven
    // legacy dispatches) — carried to the final freshness fences below.
    let verifiedContract: VerifiedStrategyExecutionContract | null = null;

    // ── SUBMITTED: we are about to contact the provider ───────────────────
    order = await this.orderService.markSubmitted(order.id);
    await this.emitOrderEvent(DomainEventType.ORDER_SUBMITTED, intent, order, {
      status: OrderStatus.SUBMITTED,
    });
    await this.auditService.log({
      actorUserId: intent.userId,
      action: AuditAction.ORDER_SUBMITTED,
      resourceType: 'Order',
      resourceId: order.id,
      metadata: {
        clientOrderId: intent.clientOrderId,
        providerAction: intent.providerAction,
        operationClass,
        instrument: intent.instrument,
        direction: intent.direction,
        orderKind: intent.orderKind,
        timeInForce: intent.timeInForce,
        requestedQuantity: intent.requestedQuantity,
        tradeId: intent.tradeId ?? null,
        signalId: intent.signalId ?? null,
      },
    });

    // ── ROUND 6 live-execution completion (§7): the ORDER CAPABILITY
    // CONTRACT — enforced BEFORE the market-safety gate and BEFORE the
    // commitment: an intent the connection's adapter can NEVER fulfill
    // (unsupported order kind / missing required price) is a typed terminal
    // REJECTION with ZERO provider calls and NOTHING consumed. The check is
    // against the adapter's DECLARED capability matrix (in-memory registry
    // lookup — no provider I/O).
    if (intent.providerAction === 'PLACE') {
      try {
        const capabilityAdapter = this.adapterRegistry.getAdapterForConnection(
          connection.id,
          connection.brokerId,
        );
        assertOrderWithinCapabilities(
          {
            orderKind: intent.orderKind,
            limitPrice: intent.requestedPrice ?? undefined,
            stopPrice: intent.stopPrice ?? undefined,
          },
          capabilityAdapter.getOrderCapabilities(),
        );
      } catch (err) {
        if (err instanceof OrderCapabilityError) {
          this.logger.warn(
            `Order capability contract rejected order ${order.id} ` +
              `(${intent.instrument} ${intent.orderKind}): ${err.message}`,
          );
          await this.orderService
            .rejectOrder(order.id, `ORDER_CAPABILITY_${err.code}: ${err.message}`)
            .catch((rejectErr) =>
              this.logger.error(
                `Order ${order.id} could not be marked REJECTED after the capability ` +
                  `violation (${(rejectErr as Error).message}) — reconciliation will converge it`,
              ),
            );
          await this.auditService.log({
            actorUserId: intent.userId,
            action: AuditAction.ORDER_REJECTED,
            resourceType: 'Order',
            resourceId: order.id,
            severity: AuditSeverity.WARNING,
            metadata: {
              blockedReason: err.code,
              gate: 'ORDER_CAPABILITY',
              brokerId: err.brokerId,
              clientOrderId: intent.clientOrderId,
              instrument: intent.instrument,
              orderKind: intent.orderKind,
              tradeId: intent.tradeId ?? null,
              signalId: intent.signalId ?? null,
              message: err.message,
            },
          });
          this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
            gate: 'ORDER_CAPABILITY',
          });
        }
        throw err;
      }
    }

    // ── SECOND INDEPENDENT REVIEW (PR #917, 2026-12-02): the STRATEGY
    // EXECUTION CONTRACT GATE — enforced at the ACTUAL final broker dispatch
    // boundary, inside the per-account dispatch critical section, immediately
    // before the market-safety gate and the provider-dispatch commitment.
    // Scope: NEW-EXPOSURE PLACE intents ONLY (risk-reducing dispatches —
    // protective exits, CLOSE/CANCEL/RECONCILE — are preserved untouched).
    // When the durable trade intent claims the CROSS_STRATEGY_ARBITRATION
    // authority, the claim is re-verified from CURRENT DURABLE STATE: the
    // persisted decision record (anti-forgery anchor), the exact
    // binding↔intent match, the one-slot freshness against the REAL clock
    // (a queued/retried/restarted intent never dispatches stale), and the
    // CURRENT broker connection scope (DEMO, CONNECTED, unchanged credential
    // generation). A forged, expired, revoked or mismatched claim is a typed
    // terminal REJECTION with ZERO provider calls and NOTHING consumed.
    // Intents that do not claim the new authority (legacy PAPER/LIVE paths)
    // pass through — their existing gates are unchanged.
    if (
      operationClass === ProviderOperationClass.NEW_EXPOSURE &&
      intent.providerAction === 'PLACE'
    ) {
      // Third review (PR #917): the gate runs for every identity-carrying
      // NEW-EXPOSURE dispatch and returns the VERIFIED contract (or null
      // for durable-proven legacy) — the grant id is part of the contract
      // (grant payload verification happens inside the verifier).
      verifiedContract = await this.assertStrategyExecutionContract(
        intent,
        connection,
        order.id,
        commitment?.grantId ?? null,
      );
    }

    // ── ROUND 6 live-execution completion (§5/§18): the FINAL MARKET-SAFETY
    // GATE — runs between the SUBMITTED mark and the PROVIDER-DISPATCH
    // COMMITMENT. Scope: NEW-EXPOSURE PLACE intents only (risk-REDUCING
    // dispatches stay possible during market anomalies — §10/§17). A typed
    // failure terminally REJECTS the order with ZERO provider calls and
    // NOTHING consumed (no grant, no confirmation). The gate proves CURRENT
    // market facts (fresh quote, sane spread, bounded deviation from the
    // risk-validated reference) — when market state cannot be proven it
    // NEVER invents one (§18).
    if (
      operationClass === ProviderOperationClass.NEW_EXPOSURE &&
      intent.providerAction === 'PLACE'
    ) {
      await this.marketSafetyGate.assertMarketSafeForDispatch(intent, connection, order.id);
      // THIRD REVIEW FINDING 3 — re-check the one-slot freshness AFTER the
      // awaited market-safety operations (quote fetches are awaited I/O): an
      // authorization that expires during the market check never reaches the
      // commitment or the provider.
      await this.assertContractFreshnessAtCommitment(
        intent,
        verifiedContract,
        order.id,
        'POST_MARKET_SAFETY',
      );
    }

    // ── ROUND 6 (#365): the PROVIDER-DISPATCH COMMITMENT ─────────────────
    // ONE short DB transaction re-verifying the CURRENT unified authority
    // chain (user TradingAuthorityGeneration, shared cross-replica revisions,
    // risk-profile revision, session, connection, credential generation) and
    // ATOMICALLY consuming the RiskGrant (+ the SEMI_AUTO confirmation)
    // while transitioning this order to DISPATCH_COMMITTED. NOTHING is
    // awaited between this commitment and the provider state-changing call
    // below — that gap is the honest boundary between zero-provider-calls
    // (any authority change before it blocks with ZERO provider calls) and
    // in-flight (resolved through ProviderDispatchCertainty + reconciliation,
    // never replayed).
    if (commitment?.grantId) {
      try {
        await this.finalDispatchBoundary.commitProviderDispatch({
          userId: intent.userId,
          grantId: commitment.grantId,
          confirmationId: commitment.confirmationId ?? null,
          orderId: order.id,
          origin: commitment.origin ?? 'PIPELINE',
        });
      } catch (err) {
        // Round 7 (P1 — commitment-block outcome separation): a
        // FinalDispatchBlockedException PROVES zero provider calls (the
        // boundary threw BEFORE dispatchToProvider with nothing consumed).
        // The reserved order must converge to a TERMINAL REJECTED state —
        // never be left SUBMITTED to be mistaken for an uncertain dispatch.
        // The typed exception still propagates so executeTrade can apply the
        // DEFINITELY_NOT_SENT trade outcome (CAS-protected, newer truth
        // preserved). Non-boundary errors propagate untouched.
        if (err instanceof FinalDispatchBlockedException) {
          const reason = `DISPATCH_BOUNDARY_${err.code}: ${err.message}`;
          await this.orderService
            .rejectOrder(order.id, reason)
            .catch((rejectErr) =>
              this.logger.error(
                `Order ${order.id} could not be marked REJECTED after the dispatch ` +
                  `boundary block [${err.code}] (${(rejectErr as Error).message}) — ` +
                  'reconciliation will converge it',
              ),
            );
          await this.emitOrderEvent(DomainEventType.ORDER_REJECTED, intent, order, {
            status: OrderStatus.REJECTED,
            reason: `${reason} [${err.code}]`,
          });
          await this.auditService.log({
            actorUserId: intent.userId,
            action: AuditAction.ORDER_REJECTED,
            resourceType: 'Order',
            resourceId: order.id,
            metadata: {
              clientOrderId: intent.clientOrderId,
              reason,
              blockedReason: err.code,
              orderStatus: OrderStatus.REJECTED,
              dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
              gate: 'FINAL_DISPATCH_BOUNDARY',
            },
            severity: AuditSeverity.WARNING,
          });
          this.metrics?.increment(METRIC_NAMES.DISPATCH_BLOCKS, {
            gate: 'FINAL_DISPATCH_BOUNDARY',
          });
        }
        throw err;
      }
    }

    // THIRD REVIEW FINDING 3 — final freshness fence at the ACTUAL dispatch
    // boundary: the commitment above is awaited I/O (a DB transaction); the
    // one-slot authorization freshness is re-checked against the real clock
    // immediately before the provider state-changing call. Nothing further
    // is awaited between this fence and the provider call.
    await this.assertContractFreshnessAtCommitment(
      intent,
      verifiedContract,
      order.id,
      'POST_COMMITMENT',
    );

    // ── Provider dispatch (retry/timeout-wrapped) ─────────────────────────
    // Premise for the dispatch-response fill below: the internal filled
    // quantity as observed immediately BEFORE the provider call. The
    // BrokerOrderResult surface carries no native deal id, so the response
    // fill is UNIDENTIFIED evidence — it is fenced on this premise: if a
    // concurrent writer (a reconciliation sweep converging the same order)
    // moves the accounting while the dispatch is in flight, the response
    // fill is treated as a duplicate of state and no-ops instead of
    // double-booking. No identifier is fabricated to dedup on.
    const filledQuantityPremise = order.filledQuantity ?? '0';
    try {
      const result = await this.dispatchToProvider(intent, connection, {
        contract: verifiedContract,
        orderId: order.id,
      });
      const action = mapProviderOrderResponse(result);

      switch (action.action) {
        case 'ACKNOWLEDGE_AND_FILL': {
          if (action.providerOrderId) {
            // Keep the legacy two-argument contract when no native position id
            // surfaced; extend it only when the identity separation applies.
            order =
              action.providerPositionId != null
                ? await this.orderService.markAcknowledged(order.id, action.providerOrderId, {
                    providerPositionId: action.providerPositionId,
                  })
                : await this.orderService.markAcknowledged(order.id, action.providerOrderId);
            await this.emitAcknowledged(intent, order, action.providerOrderId);
          }
          const filled = await this.orderService.applyFill(
            order.id,
            {
              quantity: action.fillQuantity ?? intent.requestedQuantity,
              price: action.fillPrice,
              providerOrderId: action.providerOrderId ?? null,
              ...(action.providerPositionId != null
                ? { providerPositionId: action.providerPositionId }
                : {}),
            },
            { expectedFilledQuantity: filledQuantityPremise },
          );
          // Observational receipt only, scoped to a committed full LIVE entry.
          // If evidence cannot be persisted, keep the ordinary fill and leave
          // relative-barrier proof unavailable. Never log the private receipt.
          if (
            connection.accountType === 'LIVE' &&
            intent.providerAction === 'PLACE' &&
            commitment?.grantId &&
            result.liveRelativeProtectionReceipt
          ) {
            try {
              await this.orderService.recordLiveRelativeProtectionReceipt(
                filled,
                connection.credentialGeneration,
                result.liveRelativeProtectionReceipt,
              );
            } catch {
              this.logger.warn(
                'LIVE protection receipt unavailable; existing conservative protection verification retained',
              );
            }
          }
          await this.emitOrderEvent(DomainEventType.ORDER_FILLED, intent, filled, {
            status: filled.status,
            filledQuantity: filled.filledQuantity,
            avgFillPrice: filled.avgFillPrice ?? action.fillPrice,
          });
          await this.auditService.log({
            actorUserId: intent.userId,
            action: AuditAction.ORDER_FILLED,
            resourceType: 'Order',
            resourceId: filled.id,
            metadata: {
              clientOrderId: intent.clientOrderId,
              providerOrderId: filled.providerOrderId ?? null,
              filledQuantity: filled.filledQuantity,
              avgFillPrice: filled.avgFillPrice,
              orderStatus: filled.status,
            },
          });
          this.metrics?.increment(METRIC_NAMES.PROVIDER_ACKNOWLEDGEMENTS, {
            outcome: 'FILLED',
          });
          return {
            outcome: 'FILLED',
            order: filled,
            orderId: filled.id,
            providerOrderId: filled.providerOrderId ?? action.providerOrderId ?? '',
            filledQuantity: filled.filledQuantity,
            avgFillPrice: filled.avgFillPrice ?? action.fillPrice,
            realisedPnl: action.realisedPnl,
            commission: action.commission,
            swap: action.swap,
          };
        }

        case 'ACKNOWLEDGE': {
          order = await this.orderService.markAcknowledged(order.id, action.providerOrderId);
          await this.emitAcknowledged(intent, order, action.providerOrderId);
          this.metrics?.increment(METRIC_NAMES.PROVIDER_ACKNOWLEDGEMENTS, {
            outcome: 'WORKING',
          });
          return {
            outcome: 'WORKING',
            order,
            orderId: order.id,
            providerOrderId: action.providerOrderId,
          };
        }

        case 'REJECT': {
          // Provider messages are sanitized BEFORE persisting/ordering —
          // no secret-bearing material in reject reasons (Phase D).
          const sanitizedReason = sanitizeProviderReason(action.reason);
          order = await this.orderService.rejectOrder(order.id, sanitizedReason);
          await this.emitOrderEvent(DomainEventType.ORDER_REJECTED, intent, order, {
            status: OrderStatus.REJECTED,
            reason: sanitizedReason,
          });
          await this.auditService.log({
            actorUserId: intent.userId,
            action: AuditAction.ORDER_REJECTED,
            resourceType: 'Order',
            resourceId: order.id,
            metadata: {
              clientOrderId: intent.clientOrderId,
              reason: sanitizedReason,
              orderStatus: OrderStatus.REJECTED,
            },
            severity: AuditSeverity.WARNING,
          });
          this.metrics?.increment(METRIC_NAMES.PROVIDER_REJECTS);
          return { outcome: 'REJECTED', order, orderId: order.id, reason: sanitizedReason };
        }

        case 'RECONCILIATION_PENDING': {
          order = await this.orderService.markReconciliationPending(order.id);
          await this.emitOrderEvent(DomainEventType.ORDER_RECONCILIATION_PENDING, intent, order, {
            status: OrderStatus.RECONCILIATION_PENDING,
            reason: action.reason,
          });
          await this.auditService.log({
            actorUserId: intent.userId,
            action: AuditAction.ORDER_RECONCILIATION_PENDING,
            resourceType: 'Order',
            resourceId: order.id,
            metadata: {
              clientOrderId: intent.clientOrderId,
              reason: action.reason,
              dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
              operationClass,
              orderStatus: OrderStatus.RECONCILIATION_PENDING,
            },
            severity: AuditSeverity.CRITICAL,
          });
          this.metrics?.increment(METRIC_NAMES.AMBIGUOUS_PROVIDER_OUTCOMES, {
            source: 'PROVIDER_RESPONSE',
          });
          return {
            outcome: 'UNKNOWN',
            order,
            orderId: order.id,
            reason: action.reason,
            // A provider-ANSWERED but malformed/ambiguous response cannot
            // prove non-execution — conservatively uncertain (#314).
            certainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
          };
        }
      }
    } catch (err) {
      // ── UNKNOWN outcome: provider outcome cannot be determined ─────────
      // CORRECTION ROUND 4 (finding 7): an uncertain write is NOT failure and
      // is NOT permission to resend — it is an UNRESOLVED PROVIDER OUTCOME.
      // The certainty classification is persisted with the reason and
      // emitted in the sanitized audit/event evidence.
      const message = (err as Error).message ?? 'Unknown dispatch error';
      const certainty = this.certaintyOf(err);
      const reason = this.uncertaintyReason(message, certainty);
      this.logger.error(
        `Provider dispatch error for order ${order.id} (clientOrderId=${intent.clientOrderId}): ${message}`,
        (err as Error).stack,
      );
      try {
        order = await this.orderService.markReconciliationPending(order.id);
        await this.emitOrderEvent(DomainEventType.ORDER_RECONCILIATION_PENDING, intent, order, {
          status: OrderStatus.RECONCILIATION_PENDING,
          reason,
        });
        await this.auditService.log({
          actorUserId: intent.userId,
          action: AuditAction.ORDER_RECONCILIATION_PENDING,
          resourceType: 'Order',
          resourceId: order.id,
          metadata: {
            clientOrderId: intent.clientOrderId,
            reason,
            dispatchCertainty: certainty,
            operationClass,
            orderStatus: OrderStatus.RECONCILIATION_PENDING,
          },
          severity: AuditSeverity.CRITICAL,
        });
        this.metrics?.increment(METRIC_NAMES.AMBIGUOUS_PROVIDER_OUTCOMES, {
          source: 'DISPATCH_ERROR',
        });
      } catch (transitionErr) {
        // The order row may already have moved (e.g. a terminal state won in a
        // concurrent race) — the error is logged, never swallowed silently.
        this.logger.error(
          `Could not move order ${order.id} to RECONCILIATION_PENDING: ${(transitionErr as Error).message}`,
        );
      }
      return { outcome: 'UNKNOWN', order, orderId: order.id, reason, certainty };
    }
  }

  /** Sanitized certainty classification of a dispatch error (never UNKNOWN-certainty). */
  private certaintyOf(err: unknown): ProviderDispatchCertainty {
    if (err instanceof BrokerAdapterError && err.dispatchCertainty) {
      return err.dispatchCertainty;
    }
    // Unclassified — conservatively uncertain: the request MAY have reached
    // the provider (never auto-resent; reconciliation resolves it).
    return ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER;
  }

  /** Reconciliation reason carrying the certainty classification. */
  private uncertaintyReason(message: string, certainty: ProviderDispatchCertainty): string {
    const bounded = message.slice(0, PROVIDER_REASON_MAX_LENGTH);
    return `Dispatch error (${certainty}): ${sanitizeProviderReason(bounded)}`;
  }

  // ─── Provider dispatch mechanics ────────────────────────────────────────

  /**
   * Connect the provider adapter and perform the intent's provider action
   * with retry + timeout. Credentials are decrypted in-memory, used for the
   * connect handshake, and zeroed immediately afterwards.
   *
   * Third review (PR #917): when a verified strategy execution contract
   * rides this dispatch, EVERY provider retry is fenced on the contract's
   * one-slot freshness — no provider call is ever made past expiry.
   */
  private async dispatchToProvider(
    intent: ExecutionIntent,
    connection: BrokerConnection,
    execution?: {
      contract: VerifiedStrategyExecutionContract | null;
      orderId: string;
    },
  ): Promise<BrokerOrderResult> {
    const credentials =
      connection.brokerId === 'direct-mt5'
        ? { accountId: connection.accountId ?? connection.id }
        : this.encryptionService.decrypt({
            ciphertext: connection.encryptedCredentials!,
            iv: connection.credentialIv!,
            tag: connection.credentialTag!,
            keyId: connection.encryptionKeyId!,
          });

    // #291 / correction round 3: dispatch uses the connection-scoped adapter
    // context — the same mutable context connectBroker/healthCheck operate on,
    // never a process-global singleton's setMode/current-account state.
    const adapter = this.adapterRegistry.getAdapterForConnection(
      connection.id,
      connection.brokerId,
    );
    adapter.setMode(connection.accountType);
    const connectResult = await adapter.connect(credentials);
    const connectionReference = credentials.accountId;

    // Zero credentials from memory immediately after connection — BEFORE the
    // environment fence below, so the hygiene guarantee is exception-safe: a
    // fence rejection (or any later failure) can never leave plaintext
    // credential material alive on the stack.
    (Object.keys(credentials) as (keyof typeof credentials)[]).forEach((k) => {
      (credentials as unknown as Record<string, unknown>)[k] = null;
    });

    // Round 7.1 (P0-1 — pre-dispatch environment fence): the dispatch
    // connection's provider-observed environment must MATCH the declared one
    // BEFORE any state-changing provider call. A provider-side relabel
    // (LIVE→DEMO or DEMO→LIVE) must never execute an order under the other
    // environment's authority semantics. The fence throws BEFORE
    // placeOrder/closeOrder — provably DEFINITELY_NOT_SENT — so the order
    // fails closed into reconciliation (never resent; the health check or
    // next observation performs the suspension + authority invalidation on
    // its own cadence, and every subsequent dispatch re-fences).
    if (connectResult.success && connectResult.accountType !== connection.accountType) {
      throw new BrokerAdapterError(
        BrokerErrorCode.ENVIRONMENT_MISMATCH,
        `Environment mismatch at dispatch: the provider reports a ` +
          `${connectResult.accountType} account, but this connection was declared ` +
          `${connection.accountType} — refusing to dispatch (fail-closed).`,
        undefined,
        false,
        ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
      );
    }

    const contractFence = execution?.contract ?? null;
    if (contractFence && adapter.supportsWireGuard !== true) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        'Claimed strategy requires an adapter with a synchronous wire authorization fence.',
        undefined,
        false,
        ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
      );
    }

    // FOURTH REVIEW (finding 2) — the connect above is AWAITED I/O that runs
    // AFTER the POST_COMMITMENT freshness fence, and the retry fence below
    // previously ran only BEFORE RETRIES — so the FIRST placeOrder could be
    // invoked past expiry, past a failed connect, or against a credential
    // that authenticated a DIFFERENT native account than the one the
    // contract verified. For a contract-claiming dispatch, re-verify NOW,
    // immediately after the authenticated connect and BEFORE any provider
    // state-changing call:
    //   1. the connect must have SUCCEEDED;
    //   2. the AUTHENTICATED native account id (connectResult.accountId —
    //      what the credential actually proved at the broker) must equal the
    //      contract's verified native account, the authenticated session
    //      must be the DEMO environment, and the DECRYPTED CREDENTIAL's own
    //      account reference must carry the same identity — never merely the
    //      stored row or the environment label;
    //   3. the one-slot authorization freshness is re-checked against the
    //      real clock (an authorization that expires DURING the connect
    //      never places).
    // Every fence throws with DEFINITELY_NOT_SENT: nothing reached the
    // provider, and the already-committed order converges through the
    // existing proven-unsent machinery (honest committed-but-unsent
    // accounting — rejected, allocation released, never resent).
    if (contractFence) {
      if (!connectResult.success) {
        throw new BrokerAdapterError(
          BrokerErrorCode.AUTHENTICATION_FAILED,
          `Strategy execution contract: the authenticated broker connect failed at ` +
            `the dispatch boundary (${connectResult.error ?? 'no error reported'}) — ` +
            `refusing to place the contract-claiming order (DEFINITELY_NOT_SENT)`,
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
      if (
        connectResult.accountType !== BrokerMode.DEMO ||
        !contractFence.nativeAccountId ||
        connectResult.accountId !== contractFence.nativeAccountId ||
        connectionReference !== contractFence.nativeAccountId
      ) {
        throw new BrokerAdapterError(
          BrokerErrorCode.ENVIRONMENT_MISMATCH,
          `Strategy execution contract: the credential authenticated native broker ` +
            `account ${connectResult.accountId ?? 'null'} in a ${connectResult.accountType} ` +
            `session, but the verified contract authorizes the DEMO native account ` +
            `${contractFence.nativeAccountId ?? 'null'} — a rotated, repointed or foreign ` +
            `credential never places a contract-claiming order (DEFINITELY_NOT_SENT)`,
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
    }

    const assertWireFreshness = (): void => {
      const freshness = this.checkContractFreshness(contractFence);
      if (!freshness.ok) {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          'STRATEGY_EXECUTION_CONTRACT_' + freshness.reason + ': ' + freshness.detail,
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
    };
    // POST_CONNECT freshness fence (fourth review finding 2): the connect is
    // awaited I/O — an authorization that expired DURING it never places.
    if (contractFence) {
      const postConnectFreshness = this.checkContractFreshness(contractFence);
      if (!postConnectFreshness.ok) {
        this.logger.warn(
          `Strategy execution contract blocked order ${execution?.orderId ?? 'unknown'} at POST_CONNECT: ` +
            `${postConnectFreshness.reason} (the authorization expired during the ` +
            'authenticated connect — no provider call is made)',
        );
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          `Strategy execution contract expired during the authenticated broker connect ` +
            `[${postConnectFreshness.reason}] — ${postConnectFreshness.detail} ` +
            '(DEFINITELY_NOT_SENT)',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
    }

    const execute = async (): Promise<BrokerOrderResult> => {
      // FOURTH REVIEW (finding 2) reconciliation: the first attempt and every
      // retry are fenced by withRetry's loop-top fence (BEFORE call() — so a
      // suppressed retry propagates the ORIGINAL provider error); the cTrader
      // transport ADDITIONALLY invokes assertWireFreshness at its wire
      // boundary (beforeWireSend) for synchronous enforcement at the
      // outermost send site.
      if (intent.providerAction === 'CLOSE_POSITION') {
        if (!intent.providerReferenceId) {
          throw new Error('CLOSE_POSITION intent requires providerReferenceId');
        }
        return adapter.closeOrder(intent.providerReferenceId, intent.requestedQuantity);
      }
      // Round 7.1 (P0-4 — fail-closed action router): the only entry action
      // that reaches the provider as an OPEN is PLACE. Any other/unknown
      // providerAction previously fell through to placeOrder below — a
      // future caller minting e.g. a CANCEL_PENDING intent here would have
      // OPENED exposure under an exit label. Fail closed BEFORE any provider
      // call (provably DEFINITELY_NOT_SENT) instead.
      if (intent.providerAction !== 'PLACE') {
        throw new BrokerAdapterError(
          BrokerErrorCode.INVALID_REQUEST,
          `Unsupported providerAction '${intent.providerAction}' at the dispatch ` +
            'boundary — refusing to dispatch (fail-closed action router)',
          undefined,
          false,
          ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        );
      }
      const request: BrokerOrderRequest = {
        idempotencyKey: this.orderIdempotencyKey(intent),
        instrument: intent.instrument,
        direction: intent.direction,
        lotSize: intent.requestedQuantity,
        stopLoss: intent.stopLoss,
        takeProfit: intent.takeProfit,
        comment: intent.comment,
        connectionReference,
        ...(contractFence ? { beforeWireSend: assertWireFreshness } : {}),
        orderKind: intent.orderKind,
        timeInForce: intent.timeInForce,
        limitPrice: intent.requestedPrice ?? undefined,
        stopPrice: intent.stopPrice ?? undefined,
        clientOrderId: intent.clientOrderId,
        strategyTimeframe: intent.strategyTimeframe,
      };
      return adapter.placeOrder(request);
    };

    // THIRD REVIEW FINDING 3 — every provider retry is fenced on the
    // verified strategy execution contract's one-slot freshness: no
    // provider call is ever made past expiry.
    return this.withRetry(
      execute,
      contractFence ? () => this.checkContractFreshness(contractFence) : undefined,
    );
  }

  /**
   * Retry/timeout wrapper for STATE-CHANGING provider dispatches (PLACE,
   * CLOSE_POSITION — every dispatchToProvider action is state-changing).
   *
   * CORRECTION ROUND 4 (architect findings 5 + 6) — PROVIDER-DISPATCH
   * CERTAINTY: automatic retry of a state-changing provider operation is
   * allowed ONLY when the failure PROVABLY never left iRexPro
   * (dispatchCertainty === DEFINITELY_NOT_SENT — local validation/control
   * rejection, pre-send rate-limit, queue-overflow before enqueue,
   * known-closed connection before write). Everything else — a provider
   * response timeout AFTER write, a connection loss after an attempted
   * write, an ambiguous WebSocket write, an UNCLASSIFIED error, or a plain
   * race-timeout while the provider call is still in flight — surfaces
   * IMMEDIATELY so the order transitions RECONCILIATION_PENDING: an
   * uncertain write is an unresolved provider outcome, NEVER permission to
   * resend. (A lost PLACE response may mean the broker EXECUTED the order;
   * resending could double a live position. cTrader clientOrderId/label and
   * MetaTrader/OANDA request ids are NOT assumed to be broker-side
   * exactly-once guarantees — no provider documentation evidence exists.)
   *
   * Read-only operations never pass through this wrapper — they keep their
   * own transport-level retry policy (duplicate reads create no financial
   * side effects).
   *
   * `call` is a FACTORY — each attempt invokes it afresh (never re-await a
   * settled promise).
   */
  private async withRetry(
    call: () => Promise<BrokerOrderResult>,
    /** Optional pre-retry freshness fence (strategy execution contract). */
    retryFreshnessFence?: () => { ok: true } | { ok: false; reason: string; detail: string },
  ): Promise<BrokerOrderResult> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
      // FOURTH REVIEW (finding 2): the freshness fence runs BEFORE EVERY
      // provider call — including the FIRST — not only before retries. A
      // contract that expired between the POST_CONNECT fence and this call
      // (or during a retry delay) never places.
      if (retryFreshnessFence && !retryFreshnessFence().ok) {
        if (attempt === 0) {
          throw new BrokerAdapterError(
            BrokerErrorCode.INVALID_REQUEST,
            'Strategy execution contract expired before the first provider call ' +
              '(no provider call is ever made past expiry) — DEFINITELY_NOT_SENT',
            undefined,
            false,
            ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          );
        }
        this.logger.warn(
          'Broker order retry suppressed — the strategy execution contract ' +
            'expired during the retry delay (no provider call past expiry)',
        );
        // The ORIGINAL provider error propagates (its own certainty
        // classification stands — never resent, never fabricated).
        throw lastError ?? new Error('retry suppressed past contract expiry');
      }
      try {
        const result = await Promise.race([
          call(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Broker order timeout')), EXECUTION_TIMEOUT_MS),
          ),
        ]);
        return result;
      } catch (err) {
        lastError = err as Error;

        // CERTAINTY AND RETRYABILITY GATE: only transient failures the adapter PROVED never reached the
        // provider may be retried. Unclassified errors are conservatively
        // uncertain — surfaced, never resent.
        if (
          !this.isDefinitelyNotSent(err) ||
          !(err instanceof BrokerAdapterError && err.isRetryable) ||
          attempt === MAX_RETRY_ATTEMPTS - 1
        ) {
          throw err;
        }

        const delay = RETRY_DELAYS_MS[attempt] ?? 9_000;
        this.logger.warn(
          `Broker order attempt ${attempt + 1} failed (${lastError.message}) — the request ` +
            'provably never reached the provider (DEFINITELY_NOT_SENT); retrying in ' +
            `${delay}ms`,
        );
        await new Promise((r) => setTimeout(r, delay));
        // THIRD REVIEW FINDING 3 / FOURTH REVIEW (finding 2) — no retries
        // past expiry: the retry delay is awaited time. The loop-top fence
        // re-checks freshness before the next provider call; if it blocks,
        // this ORIGINAL provider error propagates (its own certainty
        // classification stands — never resent, never fabricated).
      }
    }

    throw lastError ?? new Error('All retry attempts exhausted');
  }

  /** True only for adapter failures PROVEN to have never left iRexPro. */
  private isDefinitelyNotSent(err: unknown): boolean {
    return (
      err instanceof BrokerAdapterError &&
      err.dispatchCertainty === ProviderDispatchCertainty.DEFINITELY_NOT_SENT
    );
  }

  // ─── Event + audit helpers ──────────────────────────────────────────────

  private orderIdempotencyKey(intent: ExecutionIntent): string {
    const key = this.orderService.generateIdempotencyKey(intent.userId, intent.clientOrderId);
    return key;
  }

  private async emitAcknowledged(
    intent: ExecutionIntent,
    order: Order,
    providerOrderId: string,
  ): Promise<void> {
    await this.emitOrderEvent(DomainEventType.ORDER_ACKNOWLEDGED, intent, order, {
      status: OrderStatus.ACKNOWLEDGED,
      providerOrderId,
    });
    await this.auditService.log({
      actorUserId: intent.userId,
      action: AuditAction.ORDER_ACKNOWLEDGED,
      resourceType: 'Order',
      resourceId: order.id,
      metadata: {
        clientOrderId: intent.clientOrderId,
        providerOrderId,
        orderStatus: OrderStatus.ACKNOWLEDGED,
      },
    });
  }

  private async emitOrderEvent(
    type: DomainEventType,
    intent: ExecutionIntent,
    order: Order,
    extras: {
      status: string;
      filledQuantity?: string;
      avgFillPrice?: string;
      providerOrderId?: string | null;
      reason?: string;
    },
  ): Promise<void> {
    const payload: OrderEventPayload = {
      orderId: order.id,
      userId: intent.userId,
      clientOrderId: intent.clientOrderId,
      tradeId: intent.tradeId ?? null,
      signalId: intent.signalId ?? null,
      instrument: intent.instrument,
      direction: intent.direction,
      orderKind: intent.orderKind,
      status: extras.status,
      requestedQuantity: intent.requestedQuantity,
      filledQuantity: extras.filledQuantity,
      avgFillPrice: extras.avgFillPrice,
      providerOrderId: extras.providerOrderId ?? null,
      reason: extras.reason,
    };
    this.eventBus.publish(type, intent.userId, payload as unknown as Record<string, unknown>);
  }
}
