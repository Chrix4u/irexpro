import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from './runtime-handover/order-runtime-operation.service';
import * as crypto from 'crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, Not, QueryDeepPartialEntity, Repository } from 'typeorm';
import { Trade, TradeCloseReason, TradeDirection, TradeStatus } from './entities/trade.entity';
import { TradingSession, TradingSessionStatus } from './entities/trading-session.entity';
import { TradingSessionStateMachine } from './entities/trading-session-state-machine';
import { RiskGrant } from './entities/risk-grant.entity';
import { ExecutionConfirmation } from './entities/execution-confirmation.entity';
import {
  ExecutionMode,
  ExecutionConfirmationStatus,
  ProviderOperationClass,
  RiskGrantStatus,
} from './interfaces/execution-authority';
import {
  ActiveSessionConflictException,
  BrokerConnectionNotConnectedException,
  BrokerConnectionNotExecutableException,
  BrokerConnectionOwnershipException,
  ExecutionSessionResolutionService,
  SessionAuthorityGenerationConflictException,
  SessionAuthorityNotActiveException,
  TradingSessionSuspendedException,
} from './execution-session.resolution';
import { RiskDecision, ValidatedOrder } from '../risk/interfaces/risk.interface';
import { BrokerService } from '../broker/broker.service';
import { BrokerConnectionStatus } from '../broker/interfaces/broker-adapter.interface';
import { ProviderDispatchCertainty } from '../broker/interfaces/provider-dispatch-certainty';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../../common/enums/audit-action.enum';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import { DomainEventBus } from '../events/event-bus.service';
import { DomainEventType } from '../events/enums/domain-event-type.enum';
import { TradeLifecycleCasService } from './orders/trade-lifecycle-cas.service';
import { OrderKind, OrderTimeInForce } from './orders/order.enums';
import { ExecutionOrchestrator } from './orchestration/execution-orchestrator.service';
import {
  FinalDispatchBoundary,
  FinalDispatchBlockedException,
} from './orchestration/final-dispatch-boundary';
import { ExecutionIntent } from './orchestration/execution-intent.interface';
import { TradeIntentNotUsableError, TradeIntentService } from './services/trade-intent.service';
import { MarketSafetyError } from './orchestration/market-safety-gate.service';
import { EmergencyFlattenProducer } from './jobs/emergency-flatten.producer';
import { finalizeFreshUnsentEntry } from './reconciliation/proven-unsent-entry';
import {
  engineProvenanceFromIntentMetadata,
  type EngineProvenance,
} from '../trading/engines/engine-provenance';

/** Invalidation reason stamped on RiskGrants when the session authority
 *  generation advances (mode change / end / suspension — issue #298). */
export const SESSION_AUTHORITY_GENERATION_CHANGED = 'SESSION_AUTHORITY_GENERATION_CHANGED';

export type AiPositionCloseRouter = (
  tradeId: string,
  userId: string,
) => Promise<{ status: TradeStatus }>;

export interface AiPositionCloseResult {
  tradeId: string;
  closed: boolean;
  status: TradeStatus;
  detail?: string;
}

interface AiCloseTrigger {
  source:
    | 'AI_EXIT_ORCHESTRATOR'
    | 'BROKER_ADVERSE_PROTECTION'
    | 'BROKER_THESIS_PROTECTION'
    | 'DEMO_DRAWDOWN_GUARD'
    | 'M1_CONFIRMED_DIRECTION_FLIP';
  reasonCode?: string;
  /** Optional producer evidence. Never use these fields to authorize a close. */
  decisionSignalId?: string;
  strategyCode?: string;
  modelVersion?: string;
  confidenceScore?: number;
  decisionAt?: string;
}

/**
 * ExecutionService — Live trade execution engine (position aggregate owner).
 *
 * ═══════════════════════════════════════════════════════════════════════
 * CRITICAL RULE — NEVER BYPASS:
 *   executeTrade() only accepts RiskDecision with decision === 'APPROVED'.
 *   Any non-APPROVED decision throws ForbiddenException immediately.
 *   This gate cannot be removed or weakened.
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Pipeline (Sprint 50 PR-3 — provider dispatch now flows through the
 * normalized order domain):
 *   1. Enforce Risk Engine APPROVED gate
 *   1b. FINAL DISPATCH BOUNDARY (Round 5, task 50-c): a server-issued
 *       RiskGrant is REQUIRED (RiskApprovalResult.grantId) and consumed
 *       atomically at the boundary — grant/session/connection/mode/
 *       confirmation/control re-verified from CURRENT durable state, ZERO
 *       provider calls on any drift (#361/#301/#294/#298/#299/#303)
 *   2. Idempotent trade-slot reservation (advisory lock + daily limit)
 *   3. ExecutionOrchestrator.assertDispatchable() — control-plane +
 *      LIVE-authorization gates (fail-closed, TOCTOU defense in depth,
 *      operation-aware)
 *   4. Create PENDING Trade record (atomic reservation)
 *   5. ExecutionOrchestrator.dispatchOrder() — idempotent order reservation,
 *      provider dispatch with retry/timeout, response handling, and
 *      OrderStateMachine-guarded order transitions
 *   6. Map ProviderDispatchOutcome → Trade transitions (EVERY provider-bound
 *      Trade mutation is a compare-and-swap via TradeLifecycleCasService —
 *      issue #315: 0-affected → reload authoritative, preserve newer
 *      terminal truth, never regress a proved-CLOSED trade)
 *   7. Emit audit + domain events
 *
 * See: docs/architecture/12-execution-engine-architecture.md,
 *      docs/orders/order-domain.md
 */
@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);

  constructor(
    @InjectRepository(Trade)
    private tradeRepo: Repository<Trade>,
    @InjectRepository(TradingSession)
    private sessionRepo: Repository<TradingSession>,
    private brokerService: BrokerService,
    private orchestrator: ExecutionOrchestrator,
    private auditService: AuditService,
    private dataSource: DataSource,
    // Round 7 (P1 — durable kill-switch flatten): enqueue-only dependency
    // (the worker job lives in its own provider) — no cycle.
    private readonly emergencyFlattenProducer: EmergencyFlattenProducer,
    private readonly eventBus: DomainEventBus,
    @InjectRepository(RiskGrant)
    private readonly riskGrantRepo: Repository<RiskGrant>,
    @InjectRepository(ExecutionConfirmation)
    private readonly confirmationRepo: Repository<ExecutionConfirmation>,
    private readonly sessionResolution: ExecutionSessionResolutionService,
    private readonly finalDispatchBoundary: FinalDispatchBoundary,
    private readonly tradeCas: TradeLifecycleCasService,
    private readonly tradeIntents: TradeIntentService,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly runtimeOrderOperations?: OrderRuntimeOperationService,
  ) {}

  // ─── Main entry point ────────────────────────────────────────────────────

  /**
   * Execute a trade that has been APPROVED by the Risk Engine.
   *
   * ROUND 6 (#365): the grant is NO LONGER consumed at pipeline entry — the
   * provider-dispatch COMMITMENT now runs inside
   * ExecutionOrchestrator.dispatchOrder immediately before the provider
   * state-changing call. Everything below is pre-commitment work (risk
   * evaluation already happened; trade reservation, order reservation,
   * audits/events follow) during which any authority change still yields
   * ZERO provider calls.
   *
   * @param confirmationId — the SEMI_AUTO one-time confirmation driving this
   *        dispatch (USER_CONFIRMATION origin; consumed AT the commitment).
   *
   * @throws ForbiddenException if riskDecision is not APPROVED — ALWAYS.
   * @throws ForbiddenException if the approval carries no server-issued
   *         RiskGrant (grantId) — a caller-constructed approval object can
   *         NEVER satisfy the dispatch commitment (fail-closed).
   */
  async executeTrade(
    userId: string,
    riskDecision: RiskDecision,
    confirmationId?: string,
  ): Promise<Trade> {
    // ── Non-bypassable Risk Engine gate ────────────────────────────────────
    if (riskDecision.decision !== 'APPROVED') {
      const code =
        riskDecision.decision === 'REJECTED' || riskDecision.decision === 'SUSPENDED'
          ? riskDecision.rejectionCode
          : 'UNKNOWN';

      this.logger.warn(
        `executeTrade() blocked non-APPROVED decision for user ${userId}. ` +
          `Decision: ${riskDecision.decision}, Code: ${code}`,
      );

      throw new ForbiddenException(
        `Trade blocked: Risk Engine decision was ${riskDecision.decision} [${code}]. ` +
          `Execution requires APPROVED status.`,
      );
    }

    const signalId = riskDecision.signalId;

    // ── Step 1b (PRE-COMMITMENT, read-only): the exact execution authority ─
    // The grant must exist, be ACTIVE/unexpired, owned by this user — but it
    // is NOT consumed here. Consumption (plus every CURRENT authority
    // re-check: generation, kill-switch, shared revisions, snapshot
    // supersession, connection/credential state) happens at THE COMMITMENT
    // inside dispatchOrder, immediately before the provider call (issue
    // #365: the honest boundary between zero-provider-calls and in-flight).
    const grantId = riskDecision.grantId;
    if (!grantId) {
      this.logger.warn(
        `executeTrade() blocked APPROVED decision without a RiskGrant for user ${userId} ` +
          `(signal ${signalId}) — fail-closed`,
      );
      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.EXECUTION_AUTHORITY_BLOCKED,
        resourceType: 'RiskGrant',
        resourceId: 'not-issued',
        severity: AuditSeverity.WARNING,
        metadata: {
          blockedReason: 'GRANT_REQUIRED',
          signalId,
          message:
            'Risk approval carried no grantId — a server-issued RiskGrant is required for dispatch.',
        },
      });
      throw new ForbiddenException(
        'Risk approval carried no server-issued grant — execution requires a durable RiskGrant.',
      );
    }
    const preCommitmentGrant = await this.riskGrantRepo.findOne({
      where: { id: grantId, userId },
    });
    if (
      !preCommitmentGrant ||
      preCommitmentGrant.status !== RiskGrantStatus.ACTIVE ||
      preCommitmentGrant.expiresAt.getTime() <= Date.now()
    ) {
      // Read-only pre-flight: the commitment re-verifies authoritatively;
      // failing early here simply avoids useless reservations.
      throw new ForbiddenException(
        `The risk grant for signal ${signalId} is not currently usable ` +
          `(${preCommitmentGrant?.status ?? 'NOT_FOUND'}) — a fresh risk evaluation is required.`,
      );
    }

    // In managed mode pin the account's current worker before touching any
    // durable signal intent or reserving a trade slot. A handover cannot
    // drain this account while the high-level work scope is in flight.
    const run = () =>
      this.executeApprovedTradeUnderWork(userId, riskDecision, preCommitmentGrant, confirmationId);
    return this.runtimeOrderOperations
      ? this.runtimeOrderOperations.withAccountWork(preCommitmentGrant.brokerConnectionId, run)
      : run();
  }

  private async executeApprovedTradeUnderWork(
    userId: string,
    riskDecision: RiskDecision & { decision: 'APPROVED' },
    preCommitmentGrant: RiskGrant,
    confirmationId?: string,
  ): Promise<Trade> {
    const order = riskDecision.validatedOrder;
    const signalId = riskDecision.signalId;
    const grantId = preCommitmentGrant.id;

    // ── Step 1c (Round 6 §2): durable TradeIntent guard ───────────────────
    // The AI decision's normalized intent must exist (recorded at signal
    // intake, before risk evaluation) and still be USABLE: a stale, expired,
    // superseded, already-executed or previously-rejected decision can NEVER
    // create new exposure — fail-closed BEFORE any reservation or provider
    // call. Both production callers (automated pipeline + SEMI_AUTO
    // confirmation) route through the intent-recording orchestrator, so a
    // missing intent means an off-pipeline path is attempting exposure.
    let tradeIntent;
    try {
      tradeIntent = await this.tradeIntents.resolveIntentForExecutionBySignal(userId, signalId);
    } catch (err) {
      if (err instanceof TradeIntentNotUsableError) {
        this.logger.warn(
          `executeTrade() blocked by the trade-intent guard for user ${userId} ` +
            `(signal ${signalId}): ${err.reason}`,
        );
        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.EXECUTION_AUTHORITY_BLOCKED,
          resourceType: 'TradeIntent',
          resourceId: err.intentId,
          severity: AuditSeverity.WARNING,
          metadata: {
            blockedReason: 'TRADE_INTENT_NOT_USABLE',
            intentStatus: err.status,
            signalId,
            message: err.reason,
          },
        });
        throw new ForbiddenException(
          `Trade blocked: the AI decision for signal ${signalId} is not usable ` +
            `(${err.status}) — ${err.reason}`,
        );
      }
      throw err;
    }

    // ── Step 1b-continued (Round 6 #365): READ-ONLY boundary authorization.
    // The boundary re-verifies the ENTIRE authority chain against CURRENT
    // durable state and resolves the EXACT grant-bound connection — WITHOUT
    // consuming anything. The RiskGrant (+ the SEMI_AUTO confirmation, when
    // one drives this dispatch) is consumed at the PROVIDER-DISPATCH
    // COMMITMENT inside orchestrator.dispatchOrder, immediately before the
    // provider state-changing call (the honest zero-calls/in-flight boundary).
    const authorization = await this.finalDispatchBoundary.authorizeNewExposureDispatch({
      userId,
      grantId,
      confirmationId,
      origin: confirmationId ? 'USER_CONFIRMATION' : 'PIPELINE',
    });
    const connection = authorization.connection;
    if (this.runtimeOrderOperations && connection.id !== preCommitmentGrant.brokerConnectionId)
      throw new ForbiddenException('Managed runtime account authority changed');

    // ── Step 3: Pre-dispatch gates (fail-closed; BEFORE the trade-slot
    // reservation so blocked attempts never persist a PENDING trade).
    // Defense in depth against TOCTOU between risk approval and dispatch:
    // an emergency control activated in that window blocks here (the boundary
    // already checked the CURRENT control state — this is the SAME-store
    // defense-in-depth gate).
    await this.orchestrator.assertDispatchable({
      userId,
      connection,
      operationClass: ProviderOperationClass.NEW_EXPOSURE,
    });

    // ── Step 4: ATOMIC reservation (per-decision advisory lock + idempotency + PENDING INSERT)
    //
    // Different qualified signals may reserve concurrently. Only the SAME
    // idempotent trade decision serializes, preserving exactly-once execution
    // without imposing a day-wide throughput throttle.
    //
    // The broker network request happens AFTER this method returns — never
    // inside the transaction.
    const reservation = await this.atomicallyReserveTradeSlot(
      userId,
      riskDecision as RiskDecision & { decision: 'APPROVED' },
      connection.id,
      tradeIntent.id,
      // Multi-engine runtime: durable engine ownership stamped at creation,
      // derived from the SERVER-SIDE intent metadata (never transport alone).
      engineProvenanceFromIntentMetadata(
        (tradeIntent.metadata ?? {}) as Record<string, unknown>,
      ),
    );

    // Handle the three possible outcomes:
    if (reservation.status === 'DUPLICATE_EXISTING') {
      // Same signalId already processed — return existing trade
      this.logger.log(
        `Duplicate signal suppressed (idempotency) — returning existing trade ${reservation.trade.id}`,
      );
      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.TRADE_DUPLICATE_SUPPRESSED,
        resourceType: 'Trade',
        resourceId: reservation.trade.id,
        metadata: {
          signalId,
          instrument: order.instrument,
          direction: order.direction,
          existingTradeId: reservation.trade.id,
          existingTradeStatus: reservation.trade.status,
        },
        severity: AuditSeverity.WARNING,
      });
      // §2: bind the intent to the EXISTING trade (idempotent CAS — an
      // already-EXECUTED intent stays bound to its original trade).
      await this.tradeIntents.markExecuted(tradeIntent.id, reservation.trade.id);
      return reservation.trade;
    }

    // RESERVED_NEW: PENDING trade is persisted (reservation is durable).
    // The advisory lock has been released (transaction committed).
    // Now proceed to broker submission.
    const trade = reservation.trade;
    // §2: the intent is CONSUMED by this reservation — binding it to the
    // trade id makes any later replay of the same AI decision fail closed
    // at the intent guard (already executed) before reaching the provider.
    await this.tradeIntents.markExecuted(tradeIntent.id, trade.id);
    const idempotencyKey = this.generateIdempotencyKey(
      userId,
      order.instrument,
      order.direction,
      signalId,
    );

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.TRADE_PREPARED,
      resourceType: 'Trade',
      resourceId: trade.id,
      metadata: {
        instrument: order.instrument,
        direction: order.direction,
        lotSize: order.lotSize,
        stopLoss: order.stopLoss,
        takeProfit: order.takeProfit,
        idempotencyKey,
        signalId,
        sessionId: preCommitmentGrant.sessionId,
        sessionGeneration: preCommitmentGrant.sessionGeneration,
        executionMode: preCommitmentGrant.executionMode,
        brokerConnectionId: preCommitmentGrant.brokerConnectionId,
        riskGrantId: preCommitmentGrant.id,
        logicalAccountKey: riskDecision.logicalAccountKey ?? null,
        accountCurrency: riskDecision.accountCurrency ?? null,
        riskPeriodId: riskDecision.riskPeriodId ?? null,
      },
    });

    this.eventBus.publish(DomainEventType.TRADE_PENDING, userId, {
      tradeId: trade.id,
      userId,
      instrument: order.instrument,
      direction: order.direction,
      volume: order.lotSize,
      status: 'PENDING',
    });

    // ── Step 5: Orchestrate the provider dispatch through the normalized
    // order domain (Sprint 50 PR-3): execution intent → idempotent order
    // reservation → provider dispatch (retry/timeout) → response handling →
    // machine-guarded order transitions. The signal path is always MARKET.
    const intent: ExecutionIntent = {
      userId,
      brokerConnectionId: connection.id,
      clientOrderId: `sig-${signalId}`,
      tradeId: trade.id,
      signalId,
      orderKind: OrderKind.MARKET,
      timeInForce: OrderTimeInForce.GTC,
      instrument: order.instrument,
      direction: order.direction,
      requestedQuantity: order.lotSize,
      requestedPrice: null,
      stopPrice: null,
      stopLoss: order.stopLoss,
      takeProfit: order.takeProfit,
      // §5/§18: the risk-validated reference for the final deviation check.
      // Round 7 (P1): for MARKET entries the validated entry price is the
      // '0' sentinel — the risk-validated reference the final deviation
      // check needs is the GEOMETRY QUOTE bound to the durable grant
      // (quoteRef.price, the executable ASK for BUY / BID for SELL). Without
      // it PRICE_DEVIATION_EXCESSIVE was structurally inert for MARKET
      // orders (the gate skips non-positive references) — the 1% final-
      // horizon deviation control only ever fired for LIMIT signals, which
      // this pipeline never produces for MARKET AI signals.
      referencePrice: this.resolveMarketReferencePrice(order, preCommitmentGrant),
      comment: order.idempotencyKey,
      strategyTimeframe: order.strategyTimeframe,
      providerAction: 'PLACE',
    };

    let dispatch;
    try {
      dispatch = await this.orchestrator.dispatchOrder(intent, connection, {
        grantId: preCommitmentGrant.id,
        confirmationId,
        origin: confirmationId ? 'USER_CONFIRMATION' : 'PIPELINE',
      });

      // ── Round 6 §20: complete the audit chain — link the executed trade
      // to the ORDER row that carried its provider lifecycle. Best-effort
      // provenance enrichment (the dispatch already happened; a link-write
      // failure is logged + audited, NEVER a state change — the chain is
      // also reconstructible via clientOrderId).
      if (dispatch.orderId) {
        trade.orderId = dispatch.orderId;
        await this.tradeRepo
          .update(trade.id, { orderId: dispatch.orderId })
          .catch((linkErr) =>
            this.logger.warn(
              `Trade ${trade.id} order-linkage write failed (${(linkErr as Error).message}) — ` +
                'the audit chain remains reconstructible via clientOrderId',
            ),
          );
      }
    } catch (err) {
      if (err instanceof MarketSafetyError) {
        // §5/§18 carve-out: the market-safety gate runs BEFORE the
        // commitment and BEFORE any provider call — the dispatch is
        // PROVABLY not sent. The order is terminally REJECTED by the gate
        // itself; the trade follows (PENDING → REJECTED, DEFINITELY_NOT_SENT
        // releases the daily-capacity reservation) and the decision's intent
        // is terminally rejected (a replay of the same AI decision can never
        // re-enter exposure — §2).
        this.logger.warn(
          `Market-safety rejection for trade ${trade.id} [${err.code}]: ${err.message}`,
        );
        const outcome = await this.tradeCas.applyCasTransition({
          tradeId: trade.id,
          expectedFrom: TradeStatus.PENDING,
          target: TradeStatus.REJECTED,
          patch: {
            status: TradeStatus.REJECTED,
            brokerRejectionReason: `MARKET_SAFETY_${err.code}: ${err.message}`,
            dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          },
          context: {
            userId,
            source: 'executeTrade:market-safety-rejection',
            reason: err.message,
          },
        });
        trade.status = outcome.trade?.status ?? TradeStatus.REJECTED;
        await this.tradeIntents
          .markRejected(tradeIntent.id)
          .catch((intentErr) =>
            this.logger.warn(
              `Intent ${tradeIntent.id} could not be marked REJECTED after the ` +
                `market-safety failure (${(intentErr as Error).message})`,
            ),
          );
        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.TRADE_REJECTED,
          resourceType: 'Trade',
          resourceId: trade.id,
          severity: AuditSeverity.WARNING,
          metadata: {
            blockedReason: err.code,
            signalId,
            instrument: order.instrument,
            dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
            casOutcome: outcome.outcome,
          },
        });
        return trade;
      }

      // ── Round 7 (P1): FinalDispatchBlockedException PROVES zero provider
      // calls — the commitment threw BEFORE dispatchToProvider with NOTHING
      // consumed (the orchestrator already terminally REJECTED the order).
      // The trade follows as a DEFINITE non-exposure (PENDING → REJECTED,
      // DEFINITELY_NOT_SENT releases the daily-capacity reservation) and the
      // intent is terminally rejected — never a wedged RECONCILIATION_PENDING
      // trade stamped MAY_HAVE_REACHED_PROVIDER for a dispatch that provably
      // never happened.
      if (err instanceof FinalDispatchBlockedException) {
        this.logger.warn(
          `Final dispatch boundary blocked trade ${trade.id} [${err.code}]: ${err.message}`,
        );
        const outcome = await this.tradeCas.applyCasTransition({
          tradeId: trade.id,
          expectedFrom: TradeStatus.PENDING,
          target: TradeStatus.REJECTED,
          patch: {
            status: TradeStatus.REJECTED,
            brokerRejectionReason: `DISPATCH_BOUNDARY_${err.code}: ${err.message}`,
            dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
          },
          context: {
            userId,
            source: 'executeTrade:final-dispatch-boundary-blocked',
            reason: err.message,
          },
        });
        trade.status = outcome.trade?.status ?? TradeStatus.REJECTED;
        await this.tradeIntents
          .markRejected(tradeIntent.id)
          .catch((intentErr) =>
            this.logger.warn(
              `Intent ${tradeIntent.id} could not be marked REJECTED after the ` +
                `dispatch boundary block (${(intentErr as Error).message})`,
            ),
          );
        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.TRADE_REJECTED,
          resourceType: 'Trade',
          resourceId: trade.id,
          severity: AuditSeverity.WARNING,
          metadata: {
            blockedReason: err.code,
            signalId,
            instrument: order.instrument,
            dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
            casOutcome: outcome.outcome,
            gate: 'FINAL_DISPATCH_BOUNDARY',
          },
        });
        return trade;
      }

      // Orchestrator-level infrastructure failure (order store unavailable
      // before reservation, etc.) — the provider outcome is UNKNOWN.
      // Fail closed: flag for reconciliation, never silently drop.
      this.logger.error(
        `Execution orchestration error for trade ${trade.id}: ${(err as Error).message}`,
        (err as Error).stack,
      );

      // Issue #315: CAS transition — a concurrent winner (e.g. the
      // reconciliation path) is never overwritten; newer terminal truth is
      // preserved. The certainty of an orchestration-level failure is
      // conservatively uncertain: the provider call MAY have been attempted
      // (the capacity reservation is RETAINED — issue #314).
      const outcome = await this.tradeCas.applyCasTransition({
        tradeId: trade.id,
        expectedFrom: TradeStatus.PENDING,
        target: TradeStatus.RECONCILIATION_PENDING,
        patch: {
          status: TradeStatus.RECONCILIATION_PENDING,
          brokerRejectionReason: `Execution error: ${(err as Error).message}`,
          dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
        },
        context: {
          userId,
          source: 'executeTrade:orchestration-error',
          reason: (err as Error).message,
        },
      });
      trade.status = outcome.trade?.status ?? TradeStatus.RECONCILIATION_PENDING;

      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.TRADE_SUBMITTED,
        resourceType: 'Trade',
        resourceId: trade.id,
        metadata: {
          error: (err as Error).message,
          status: 'RECONCILIATION_PENDING',
          casOutcome: outcome.outcome,
          dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
        },
        severity: AuditSeverity.CRITICAL,
      });

      this.eventBus.publish(DomainEventType.TRADE_RECONCILIATION_PENDING, userId, {
        tradeId: trade.id,
        userId,
        instrument: order.instrument,
        direction: order.direction,
        volume: order.lotSize,
        status: 'RECONCILIATION_PENDING',
        reason: (err as Error).message,
      });

      return trade;
    }

    // ── Step 6: Map the dispatch outcome onto the position aggregate ───────
    // Issue #315: EVERY provider-bound trade transition below is a
    // compare-and-swap (expected status + affected-rows check). A 0-affected
    // outcome reloads the AUTHORITATIVE row: newer terminal truth is
    // PRESERVED (never regressed), an already-reached target is idempotent,
    // and an illegal convergence records a discrepancy.
    switch (dispatch.outcome) {
      case 'FILLED': {
        // Provider executed the order — the position is OPEN.
        const outcome = await this.tradeCas.applyCasTransition({
          tradeId: trade.id,
          expectedFrom: TradeStatus.PENDING,
          target: TradeStatus.OPEN,
          patch: {
            status: TradeStatus.OPEN,
            externalOrderId: dispatch.providerOrderId,
            ...(dispatch.order.providerPositionId
              ? { externalPositionId: dispatch.order.providerPositionId }
              : {}),
            fillPrice: dispatch.avgFillPrice,
            openedAt: new Date(),
          },
          context: {
            userId,
            source: 'executeTrade:FILLED',
            reason: `order ${dispatch.orderId} FILLED`,
          },
        });
        Object.assign(trade, outcome.trade ?? {});

        if (outcome.outcome === 'APPLIED' || outcome.outcome === 'ALREADY_AT_TARGET') {
          await this.auditService.log({
            actorUserId: userId,
            action: AuditAction.TRADE_OPENED,
            resourceType: 'Trade',
            resourceId: trade.id,
            metadata: {
              externalOrderId: dispatch.providerOrderId,
              fillPrice: dispatch.avgFillPrice,
              instrument: order.instrument,
              direction: order.direction,
              lotSize: order.lotSize,
              signalId,
              orderId: dispatch.orderId,
              casOutcome: outcome.outcome,
            },
          });

          this.logger.log(
            `Trade OPENED: id=${trade.id} externalId=${dispatch.providerOrderId} ` +
              `${order.direction} ${order.instrument} ${order.lotSize} lots ` +
              `(order ${dispatch.orderId} FILLED)`,
          );

          this.eventBus.publish(DomainEventType.TRADE_OPENED, userId, {
            tradeId: trade.id,
            userId,
            instrument: order.instrument,
            direction: order.direction,
            volume: order.lotSize,
            entryPrice: dispatch.avgFillPrice,
            status: 'OPEN',
          });
        } else {
          // PRESERVED_NEWER_TRUTH / STATE_CONFLICT: the authoritative trade
          // state already advanced past OPEN (e.g. reconciliation proved it
          // CLOSED) — the late FILLED mapping must not regress it.
          this.logger.warn(
            `Trade ${trade.id} FILLED mapping deferred to authoritative state ` +
              `(${outcome.outcome}, status ${outcome.trade?.status ?? 'UNKNOWN'}) — never regressed`,
          );
        }
        break;
      }

      case 'WORKING': {
        // Provider accepted the order (e.g. a resting market order); the fill
        // arrives asynchronously. The trade REMAINS PENDING with the provider
        // identifier recorded so reconciliation can track it to completion.
        await this.tradeRepo.update(trade.id, {
          externalOrderId: dispatch.providerOrderId,
        });
        trade.externalOrderId = dispatch.providerOrderId;

        this.logger.log(
          `Trade PENDING (order WORKING at provider): id=${trade.id} ` +
            `externalId=${dispatch.providerOrderId} order=${dispatch.orderId}`,
        );
        break;
      }

      case 'REJECTED': {
        const outcome = await this.tradeCas.applyCasTransition({
          tradeId: trade.id,
          expectedFrom: TradeStatus.PENDING,
          target: TradeStatus.REJECTED,
          patch: {
            status: TradeStatus.REJECTED,
            brokerRejectionReason: dispatch.reason,
          },
          context: {
            userId,
            source: 'executeTrade:REJECTED',
            reason: dispatch.reason,
          },
        });
        Object.assign(trade, outcome.trade ?? {});

        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.TRADE_REJECTED,
          resourceType: 'Trade',
          resourceId: trade.id,
          metadata: {
            brokerMessage: dispatch.reason,
            signalId,
            orderId: dispatch.orderId,
            casOutcome: outcome.outcome,
          },
          severity: AuditSeverity.WARNING,
        });

        this.eventBus.publish(DomainEventType.TRADE_REJECTED, userId, {
          tradeId: trade.id,
          userId,
          instrument: order.instrument,
          direction: order.direction,
          volume: order.lotSize,
          status: 'REJECTED',
          reason: dispatch.reason,
        });
        break;
      }

      case 'UNKNOWN':
      case 'DUPLICATE': {
        // UNKNOWN — provider outcome could not be determined (dispatch
        // error/timeout): the order is RECONCILIATION_PENDING and the trade
        // must be too (fail-closed, never silently dropped).
        // DUPLICATE — defensive: the order existed while the trade slot was
        // new (inconsistent store state). Reconciliation resolves both.
        const reason =
          dispatch.outcome === 'UNKNOWN'
            ? dispatch.reason
            : 'Order already existed for a newly reserved trade slot — inconsistent state';
        // Issue #314: the round-4 write-certainty of the uncertain dispatch
        // is PERSISTED on the trade so uncertain-exposure accounting retains
        // the capacity reservation (MAY_HAVE_REACHED_PROVIDER) or releases it
        // once (DEFINITELY_NOT_SENT). A DUPLICATE outcome is conservatively
        // uncertain (the pre-existing order's provider state is unknown).
        const certainty =
          dispatch.outcome === 'UNKNOWN'
            ? dispatch.certainty
            : ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER;
        const outcome = await this.tradeCas.applyCasTransition({
          tradeId: trade.id,
          expectedFrom: TradeStatus.PENDING,
          target: TradeStatus.RECONCILIATION_PENDING,
          patch: {
            status: TradeStatus.RECONCILIATION_PENDING,
            brokerRejectionReason: `Execution error: ${reason}`,
            dispatchCertainty: certainty,
          },
          context: {
            userId,
            source: `executeTrade:${dispatch.outcome}`,
            reason,
          },
        });
        Object.assign(trade, outcome.trade ?? {});

        // Resolve a fresh definitive local refusal immediately, using the
        // same locked entry proof and atomic allocation release as the
        // scheduled recovery. Ambiguous sends and closes never enter here.
        if (
          dispatch.outcome === 'UNKNOWN' &&
          certainty === ProviderDispatchCertainty.DEFINITELY_NOT_SENT &&
          outcome.outcome === 'APPLIED' &&
          trade.status === TradeStatus.RECONCILIATION_PENDING
        ) {
          const finalizedOrderId = await finalizeFreshUnsentEntry(
            this.tradeRepo.manager,
            trade.id,
            userId,
            connection.id,
            dispatch,
          ).catch((err: unknown) => {
            this.logger.warn(
              'Immediate proven-unsent convergence deferred to scheduled reconciliation: ' +
                (err instanceof Error ? err.name : 'unknown error'),
            );
            return null;
          });
          if (finalizedOrderId) {
            trade.status = TradeStatus.REJECTED;
            await this.auditService.log({
              actorUserId: userId,
              action: AuditAction.TRADE_REJECTED,
              resourceType: 'Trade',
              resourceId: trade.id,
              metadata: {
                reason,
                orderId: finalizedOrderId,
                signalId,
                dispatchCertainty: certainty,
                convergence: 'PROVEN_UNSENT_ENTRY',
              },
              severity: AuditSeverity.WARNING,
            });
            this.eventBus.publish(DomainEventType.TRADE_REJECTED, userId, {
              tradeId: trade.id,
              userId,
              instrument: order.instrument,
              direction: order.direction,
              volume: order.lotSize,
              status: 'REJECTED',
              reason,
            });
            break;
          }
        }

        await this.auditService.log({
          actorUserId: userId,
          action: AuditAction.TRADE_SUBMITTED,
          resourceType: 'Trade',
          resourceId: trade.id,
          metadata: {
            error: reason,
            status: 'RECONCILIATION_PENDING',
            orderId: dispatch.orderId,
            casOutcome: outcome.outcome,
            dispatchCertainty: certainty,
          },
          severity: AuditSeverity.CRITICAL,
        });

        this.eventBus.publish(DomainEventType.TRADE_RECONCILIATION_PENDING, userId, {
          tradeId: trade.id,
          userId,
          instrument: order.instrument,
          direction: order.direction,
          volume: order.lotSize,
          status: 'RECONCILIATION_PENDING',
          reason,
        });
        break;
      }
    }

    if (this.runtimeOrderOperations && dispatch.orderId)
      await this.runtimeOrderOperations.settleAfterBooking(connection.id, dispatch.orderId);
    return trade;
  }

  // ─── Trade close ──────────────────────────────────────────────────────────

  /**
   * User-requested AI-stop flatten.
   *
   * Stopping AI Trading is a user control action, not a kill-switch incident.
   * Only OPEN trades with durable AI provenance are eligible (session, intent,
   * or signal lineage), so broker/manual positions that were not opened by
   * iRexPro are never swept merely because they share the same broker account.
   *
   * Each close still flows through closeTrade(), preserving provider
   * idempotency, CLOSE_POSITION authorization, CAS lifecycle transitions, and
   * reconciliation semantics. One failed or unresolved close never prevents
   * attempts on the remaining AI positions.
   */
  async closeAllAiOpenPositions(
    userId: string,
    reason: TradeCloseReason = TradeCloseReason.MANUAL_CLOSE,
    scope?: { brokerConnectionId?: string; sessionId?: string },
    routeClose?: AiPositionCloseRouter,
  ): Promise<AiPositionCloseResult[]> {
    // CONCURRENT ACCOUNT AUTHORITY: a Stop request for one account must never
    // close the other account's positions. When a scope is supplied, only
    // trades opened on that exact connection (and, when given, that exact
    // session) are eligible.
    const openTrades = await this.tradeRepo.find({
      where: {
        userId,
        status: TradeStatus.OPEN,
        ...(scope?.brokerConnectionId ? { brokerConnectionId: scope.brokerConnectionId } : {}),
        ...(scope?.sessionId ? { tradingSessionId: scope.sessionId } : {}),
      },
      order: { openedAt: 'ASC' },
    });

    const aiOpenTrades = openTrades.filter((trade) =>
      Boolean(trade.tradingSessionId || trade.tradeIntentId || trade.signalId),
    );

    // The Stop request applies to every AI-opened position visible at this
    // moment, including any leftover position from an older AI session. Mark
    // each linked session BEFORE issuing provider closes so a refused or
    // uncertain close remains eligible for durable reconciliation retry.
    const linkedSessionIds = [
      ...new Set(
        aiOpenTrades
          .map((trade) => trade.tradingSessionId)
          .filter((sessionId): sessionId is string => Boolean(sessionId))
          .filter((sessionId) => !scope?.sessionId || sessionId === scope.sessionId),
      ),
    ];
    await Promise.all(
      linkedSessionIds.map((sessionId) =>
        this.sessionRepo.update({ id: sessionId, userId }, { closeAiPositionsOnStop: true }),
      ),
    );

    return this.closeAiTrades(userId, aiOpenTrades, reason, 'AI-stop flatten', routeClose);
  }

  /**
   * Reconciliation continuation for an explicit user Stop AI Trading request.
   *
   * The durable session marker prevents this sweep from changing historical
   * ENDED-session behavior. It exists specifically for the final-dispatch
   * race: an entry order may already have crossed the provider commitment when
   * Stop revokes authority, then surface as OPEN on a later reconciliation
   * cycle. That late AI position must still be flattened automatically.
   */
  async closeStopRequestedAiPositions(
    userId: string,
    brokerConnectionId: string,
  ): Promise<AiPositionCloseResult[]> {
    const stopRequestedSessions = await this.sessionRepo.find({
      where: {
        userId,
        brokerConnectionId,
        closeAiPositionsOnStop: true,
      },
      order: { endedAt: 'DESC' },
    });

    if (stopRequestedSessions.length === 0) return [];

    const stopRequestedSessionIds = new Set(stopRequestedSessions.map((session) => session.id));
    const openTrades = await this.tradeRepo.find({
      where: {
        userId,
        brokerConnectionId,
        status: TradeStatus.OPEN,
      },
      order: { openedAt: 'ASC' },
    });

    const lateAiPositions = openTrades.filter(
      (trade) =>
        Boolean(trade.tradingSessionId || trade.tradeIntentId || trade.signalId) &&
        Boolean(trade.tradingSessionId && stopRequestedSessionIds.has(trade.tradingSessionId)),
    );

    return this.closeAiTrades(
      userId,
      lateAiPositions,
      TradeCloseReason.MANUAL_CLOSE,
      'AI-stop reconciliation flatten',
    );
  }

  private async closeAiTrades(
    userId: string,
    trades: Trade[],
    reason: TradeCloseReason,
    logPrefix: string,
    routeClose?: AiPositionCloseRouter,
  ): Promise<AiPositionCloseResult[]> {
    if (trades.length === 0) {
      this.logger.log(logPrefix + ' for user ' + userId + ': no OPEN positions');
      return [];
    }

    this.logger.log(
      logPrefix +
        ' for user ' +
        userId +
        ': closing ' +
        trades.length +
        ' AI-proven OPEN position(s)',
    );

    const results: AiPositionCloseResult[] = [];
    for (const trade of trades) {
      try {
        const closed = routeClose
          ? await routeClose(trade.id, userId)
          : await this.closeTrade(trade.id, userId, reason);
        results.push({
          tradeId: trade.id,
          closed: closed.status === TradeStatus.CLOSED,
          status: closed.status,
          detail:
            closed.status === TradeStatus.CLOSED
              ? undefined
              : 'close dispatched — trade now ' + closed.status,
        });
      } catch (err) {
        const detail = (err as Error).message;
        const current = await this.tradeRepo
          .findOne({ where: { id: trade.id, userId } })
          .catch(() => null);

        if (current?.status === TradeStatus.CLOSED) {
          results.push({
            tradeId: trade.id,
            closed: true,
            status: TradeStatus.CLOSED,
          });
          continue;
        }

        results.push({
          tradeId: trade.id,
          closed: false,
          status: current?.status ?? trade.status,
          detail,
        });
        this.logger.error(
          logPrefix +
            ': close of trade ' +
            trade.id +
            ' failed — ' +
            detail +
            '; remaining AI positions will still be attempted',
        );
      }
    }

    return results;
  }

  /**
   * Round 6 live-execution completion (§17) — the FOURTH STOP LEVEL: the
   * kill-switch EMERGENCY FLATTEN. Every OPEN trade of the user is closed
   * through the SAME fail-closed close path as §10 exits (idempotent close
   * attempts, CAS transitions, §14 account-lease serialization,
   * control-plane-exempt + market-safety-exempt CLOSE_POSITION operations —
   * de-risking must remain possible precisely when everything else is
   * blocked).
   *
   * Isolation: one refused close NEVER aborts the flatten (the remaining
   * positions still de-risk); an unknown close outcome leaves the trade
   * RECONCILIATION_PENDING for the convergence machinery. The summary audit
   * records the honest per-trade results.
   */
  /**
   * Round 7 (P1 — durable kill-switch flatten): the emergency entry point
   * the kill switch calls AFTER its durable authority write. Guarantees the
   * flatten SURVIVES a process crash:
   *
   *   1. Enqueue the DURABLE flatten job FIRST (BullMQ persists it in Redis;
   *      attempts + exponential backoff redeliver after a crash).
   *   2. Run the in-process fast path immediately (idempotent with the job —
   *      per-trade close CAS + clientOrderId idempotency mean the two paths
   *      can never double-close a position).
   *
   * A Redis/enqueue failure never blocks the flatten: the in-process path
   * still runs and reconciliation + the operator remain the fallbacks.
   */
  async requestDurableEmergencyFlatten(userId: string, reason: string): Promise<void> {
    try {
      await this.emergencyFlattenProducer.enqueueDurableFlatten(userId, reason);
    } catch (err) {
      this.logger.error(
        `Durable flatten enqueue failed for user ${userId} ` +
          `(${(err as Error).message}) — the in-process flatten still runs; ` +
          'reconciliation + operator action are the crash fallbacks',
      );
    }
    await this.emergencyCloseAllOpenPositions(userId).catch((err) =>
      this.logger.error(
        `In-process emergency flatten failed for user ${userId} (the durable job ` +
          `retries): ${(err as Error).message}`,
      ),
    );
  }

  async emergencyCloseAllOpenPositions(
    userId: string,
    reason: TradeCloseReason = TradeCloseReason.KILL_SWITCH_FORCE_CLOSE,
  ): Promise<{ tradeId: string; closed: boolean; status: TradeStatus; detail?: string }[]> {
    const openTrades = await this.tradeRepo.find({
      where: { userId, status: TradeStatus.OPEN },
      order: { openedAt: 'ASC' },
    });

    if (openTrades.length === 0) {
      this.logger.log(`Kill-switch flatten for user ${userId}: no OPEN positions`);
      return [];
    }

    this.logger.warn(
      `Kill-switch flatten for user ${userId}: closing ${openTrades.length} OPEN position(s) ` +
        `(${reason})`,
    );

    const results: { tradeId: string; closed: boolean; status: TradeStatus; detail?: string }[] =
      [];
    for (const trade of openTrades) {
      try {
        const closed = await this.closeTrade(trade.id, userId, reason);
        results.push({
          tradeId: trade.id,
          closed: closed.status === TradeStatus.CLOSED,
          status: closed.status,
          detail:
            closed.status === TradeStatus.CLOSED
              ? undefined
              : `close dispatched — trade now ${closed.status}`,
        });
      } catch (err) {
        // closeTrade is fail-closed per trade: a refused/unknown close
        // leaves the trade OPEN or RECONCILIATION_PENDING — never a silent
        // drop. The flatten continues with the remaining positions.
        const detail = (err as Error).message;
        results.push({ tradeId: trade.id, closed: false, status: trade.status, detail });
        this.logger.error(
          `Kill-switch flatten: close of trade ${trade.id} failed — ${detail} ` +
            '(reconciliation will converge it)',
        );
      }
    }

    const closedCount = results.filter((r) => r.closed).length;
    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.RISK_KILL_SWITCH_ACTIVATED,
      resourceType: 'Trade',
      resourceId: userId,
      severity: closedCount === results.length ? AuditSeverity.WARNING : AuditSeverity.CRITICAL,
      metadata: {
        emergencyFlatten: true,
        closeReason: reason,
        targetCount: results.length,
        closedCount,
        failedCount: results.length - closedCount,
        trades: results.map((r) => ({ tradeId: r.tradeId, closed: r.closed })),
      },
    });

    return results;
  }

  /**
   * Close an open trade. Called by AI signal, kill switch, or user action.
   * The Risk Engine must validate the CLOSE action before calling this.
   *
   * Sprint 50 PR-3: the close now flows through the normalized order domain
   * (a MARKET order with providerAction CLOSE_POSITION), so every close has
   * an auditable order lifecycle. Close attempts are idempotent per attempt
   * sequence — a definitively failed close (REJECTED) may be retried with a
   * fresh attempt id, while concurrent duplicate closes never double-dispatch.
   *
   * FAIL-CLOSED behavior (improvement over the legacy direct adapter call):
   * - Provider refuses the close → ConflictException, the trade REMAINS OPEN
   *   (previously a failed close still marked the trade CLOSED).
   * - Provider outcome unknown → trade moves to RECONCILIATION_PENDING for
   *   the reconciliation job to resolve (previously the error propagated and
   *   the trade silently stayed OPEN with a possibly-closed provider side).
   */
  async closeTrade(
    tradeId: string,
    userId: string,
    reason: TradeCloseReason,
    aiCloseTrigger?: AiCloseTrigger,
  ): Promise<Trade> {
    const trade = await this.tradeRepo.findOne({ where: { id: tradeId, userId } });
    if (!trade) {
      throw new ForbiddenException(`Trade ${tradeId} not found or does not belong to user`);
    }
    if (trade.status !== TradeStatus.OPEN) {
      throw new ForbiddenException(`Trade ${tradeId} is not OPEN (status: ${trade.status})`);
    }
    const providerReferenceId = trade.externalPositionId ?? trade.externalOrderId;
    if (!providerReferenceId) {
      throw new ForbiddenException(
        `Trade ${tradeId} has no provider position reference — cannot close`,
      );
    }

    const run = () =>
      this.closeTradeUnderWork(trade, userId, reason, providerReferenceId, aiCloseTrigger);
    return this.runtimeOrderOperations
      ? this.runtimeOrderOperations.withAccountWork(trade.brokerConnectionId, run)
      : run();
  }

  private async closeTradeUnderWork(
    trade: Trade,
    userId: string,
    reason: TradeCloseReason,
    providerReferenceId: string,
    aiCloseTrigger?: AiCloseTrigger,
  ): Promise<Trade> {
    // findConnectionById requires userId for ownership check
    const connection = await this.brokerService.findConnectionById(
      trade.brokerConnectionId,
      userId,
    );

    // Pre-dispatch gates (control plane + LIVE authorization) — fail-closed.
    // Round 5 (#303): the close is a CLOSE_POSITION operation — the control
    // plane does NOT block it while an emergency control is active (risk-
    // reducing operations remain available); the authorization/credential
    // gates still apply (the provider must be reachable with valid creds).
    await this.orchestrator.assertDispatchable({
      userId,
      connection,
      operationClass: ProviderOperationClass.CLOSE_POSITION,
    });

    // Idempotent close-attempt id: concurrent closes of the same trade race
    // for the SAME attempt id (one wins, the loser returns idempotently);
    // a definitively failed attempt mints the next sequence on retry.
    const attempt = (await this.countCloseAttempts(trade.id)) + 1;
    const closeIntent: ExecutionIntent = {
      userId,
      brokerConnectionId: connection.id,
      clientOrderId: `close-${trade.id}${attempt > 1 ? `-${attempt}` : ''}`,
      tradeId: trade.id,
      signalId: trade.signalId ?? null,
      orderKind: OrderKind.MARKET,
      timeInForce: OrderTimeInForce.GTC,
      instrument: trade.instrument,
      direction: trade.direction === TradeDirection.BUY ? 'SELL' : 'BUY',
      requestedQuantity: trade.lotSize,
      requestedPrice: null,
      stopPrice: null,
      stopLoss: '0',
      takeProfit: '0',
      providerAction: 'CLOSE_POSITION',
      providerReferenceId,
    };

    // Begin durable request-side provenance before broker dispatch. Crucially
    // do NOT await the audit DB before sending a risk-reducing CLOSE_POSITION:
    // slow audit storage must not delay a protective close. The request event
    // remains queryable if reconciliation later records only AI_CLOSE_SIGNAL.
    // When producer evidence is missing, record UNVERIFIED rather than guessing.
    const closeRequestAudit = this.auditService
      .log({
        actorUserId: userId,
        action: AuditAction.TRADE_CLOSE_REQUESTED,
        resourceType: 'Trade',
        resourceId: trade.id,
        metadata: {
          closeReason: reason,
          instrument: trade.instrument,
          direction: trade.direction,
          closeOrderClientId: closeIntent.clientOrderId,
          attempt,
          aiCloseTrigger:
            reason === TradeCloseReason.AI_CLOSE_SIGNAL
              ? (aiCloseTrigger ?? { source: 'UNVERIFIED' })
              : null,
          executionOutcome: 'NOT_YET_DISPATCHED',
        },
      })
      .catch(() => {
        // AuditService already catches storage failures; tolerate a defensive
        // mock/alternative implementation rejection without blocking broker CLOSE.
        this.logger.warn('Trade close provenance audit unavailable');
      });

    const dispatch = await this.orchestrator.dispatchOrder(closeIntent, connection);
    // Wait only after the broker dispatch attempt, before processing its result.
    await closeRequestAudit;
    const triggerMetadata =
      reason === TradeCloseReason.AI_CLOSE_SIGNAL && aiCloseTrigger ? { aiCloseTrigger } : {};

    if (dispatch.outcome === 'FILLED') {
      // Keep broker execution time distinct from our observation. A native
      // timestamp is eligible only when it falls inside the trade lifetime.
      // Invalid/missing chronology does not undo a proven full economic fill.
      const observedAt = new Date();
      const nativeAt = dispatch.nativeExecutedAt;
      const openedAtMs = trade.openedAt?.getTime();
      const nativeTimeValid =
        nativeAt instanceof Date &&
        Number.isFinite(nativeAt.getTime()) &&
        nativeAt.getTime() > 0 &&
        openedAtMs != null &&
        Number.isFinite(openedAtMs) &&
        nativeAt.getTime() >= openedAtMs &&
        nativeAt.getTime() <= observedAt.getTime();
      const closedAt = nativeTimeValid ? nativeAt : observedAt;
      // Persist every close economic the provider can prove AT the CLOSED
      // transition. Providers that cannot report P&L synchronously leave the
      // optional fields absent for the reconciliation enrichment path.
      // Issue #315: CAS OPEN → CLOSED — a concurrent reconciliation close is
      // never double-applied; a reload already showing CLOSED is idempotent.
      const outcome = await this.tradeCas.applyCasTransition({
        tradeId: trade.id,
        expectedFrom: TradeStatus.OPEN,
        target: TradeStatus.CLOSED,
        patch: {
          status: TradeStatus.CLOSED,
          exitPrice: dispatch.avgFillPrice,
          ...(dispatch.realisedPnl !== undefined ? { realisedPnl: dispatch.realisedPnl } : {}),
          ...(dispatch.commission !== undefined ? { commission: dispatch.commission } : {}),
          ...(dispatch.swap !== undefined ? { swap: dispatch.swap } : {}),
          closedAt,
          closeReason: reason,
        },
        context: {
          userId,
          source: 'closeTrade:FILLED',
          reason: `close order ${dispatch.orderId} FILLED`,
        },
      });
      Object.assign(trade, outcome.trade ?? {});

      await this.auditService.log({
        actorUserId: userId,
        action: AuditAction.TRADE_CLOSED,
        resourceType: 'Trade',
        resourceId: trade.id,
        metadata: {
          exitPrice: dispatch.avgFillPrice,
          realisedPnl: dispatch.realisedPnl ?? null,
          commission: dispatch.commission ?? null,
          swap: dispatch.swap ?? null,
          closeReason: reason,
          externalOrderId: trade.externalOrderId,
          closeOrderId: dispatch.orderId,
          providerClosedAt: nativeTimeValid ? nativeAt.toISOString() : null,
          localCloseObservedAt: observedAt.toISOString(),
          closeTimeSource: nativeTimeValid ? 'PROVIDER_DEAL' : 'LOCAL_CLOSE_OBSERVATION',
          nativeTimeRejected: nativeAt != null && !nativeTimeValid,
          casOutcome: outcome.outcome,
          ...triggerMetadata,
        },
      });

      this.logger.log(
        `Trade CLOSED: id=${trade.id} reason=${reason} exitPrice=${dispatch.avgFillPrice}`,
      );
      if (this.runtimeOrderOperations && dispatch.orderId)
        await this.runtimeOrderOperations.settleAfterBooking(connection.id, dispatch.orderId);

      return trade;
    }

    if (dispatch.outcome === 'REJECTED') {
      // FAIL-CLOSED: the provider definitively refused the close — the
      // position remains OPEN and the caller sees an explicit conflict.
      this.logger.warn(`Close refused by provider for trade ${trade.id}: ${dispatch.reason}`);
      throw new ConflictException(
        `Broker refused to close position: ${dispatch.reason}. The trade remains OPEN.`,
      );
    }

    if (dispatch.outcome === 'DUPLICATE') {
      // A concurrent close request won the idempotency race for this attempt
      // — its dispatch is already closing the position. Idempotent semantics:
      // return the current trade state unchanged.
      this.logger.log(
        `Concurrent close suppressed (idempotent) for trade ${trade.id} — ` +
          `in-flight close order ${dispatch.orderId}`,
      );
      return trade;
    }

    // WORKING / UNKNOWN — the provider-side close outcome is unresolved.
    // Flag the trade for reconciliation instead of guessing (fail-closed).
    const reasonText =
      dispatch.outcome === 'UNKNOWN' ? dispatch.reason : 'Close order resting at provider';
    // Issue #314: an AMBIGUOUS CLOSE keeps the underlying exposure — the
    // trade's uncertain-exposure classification retains the capacity
    // reservation until closure is PROVEN (terminal CLOSED / reconciliation).
    const closeCertainty =
      dispatch.outcome === 'UNKNOWN'
        ? dispatch.certainty
        : ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER;
    const outcome = await this.tradeCas.applyCasTransition({
      tradeId: trade.id,
      expectedFrom: TradeStatus.OPEN,
      target: TradeStatus.RECONCILIATION_PENDING,
      patch: {
        status: TradeStatus.RECONCILIATION_PENDING,
        // Durable provenance for an app-initiated close whose provider result
        // is not yet provable. Reconciliation may use this ONLY as a fallback
        // when the provider later reports a generic/unknown close reason.
        // If the position is still open, recoverTradeToOpen clears it.
        closeReason: reason,
        brokerRejectionReason: `Close outcome unresolved: ${reasonText}`,
        dispatchCertainty: closeCertainty,
      },
      context: {
        userId,
        source: `closeTrade:${dispatch.outcome}`,
        reason: reasonText,
      },
    });
    Object.assign(trade, outcome.trade ?? {});

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.TRADE_SUBMITTED,
      resourceType: 'Trade',
      resourceId: trade.id,
      metadata: {
        error: `Close outcome unresolved: ${reasonText}`,
        status: 'RECONCILIATION_PENDING',
        closeOrderId: dispatch.orderId,
        requestedCloseReason: reason,
        casOutcome: outcome.outcome,
        dispatchCertainty: closeCertainty,
        ...triggerMetadata,
      },
      severity: AuditSeverity.CRITICAL,
    });

    this.eventBus.publish(DomainEventType.TRADE_RECONCILIATION_PENDING, userId, {
      tradeId: trade.id,
      userId,
      instrument: trade.instrument,
      direction: trade.direction,
      volume: trade.lotSize,
      status: 'RECONCILIATION_PENDING',
      reason: reasonText,
    });

    return trade;
  }

  // ─── Query helpers (used by Risk Engine) ─────────────────────────────────

  /**
   * Count of currently OPEN-LIKE trades for a user. Used for Risk Engine
   * Step 4a (max concurrent positions).
   *
   * UNCERTAIN-EXPOSURE ACCOUNTING (Round 5, issue #314): a trade left
   * RECONCILIATION_PENDING by an ambiguous PLACE **RETAINS its NEW-exposure
   * capacity reservation** when its dispatch MAY have reached the provider
   * (dispatchCertainty = MAY_HAVE_REACHED_PROVIDER) — or when the certainty
   * is unknown (NULL — legacy rows, conservatively uncertain). A
   * DEFINITELY_NOT_SENT dispatch (provably never left iRexPro) or a
   * reconciliation-proved non-execution (terminal REJECTED/CANCELLED)
   **releases** the reservation once — never counted here. An AMBIGUOUS CLOSE
   * keeps the same uncertain classification, so the underlying exposure is
   * NOT released until closure is proven (terminal CLOSED).
   */
  async countOpenTrades(userId: string): Promise<number> {
    return this.tradeRepo
      .createQueryBuilder('trade')
      .where('trade.userId = :userId', { userId })
      .andWhere(
        new Brackets((qb) =>
          qb.where('trade.status = :open', { open: TradeStatus.OPEN }).orWhere(
            new Brackets((qb2) =>
              qb2
                .where('trade.status = :rp', { rp: TradeStatus.RECONCILIATION_PENDING })
                // NULL certainty (legacy rows) is conservatively uncertain:
                // COALESCE to the uncertain classification — fail closed.
                .andWhere('COALESCE(trade.dispatchCertainty, :uncertain) <> :released', {
                  uncertain: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
                  released: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
                }),
            ),
          ),
        ),
      )
      .getCount();
  }

  /**
   * Count of trades opened today (UTC day boundary) for a user.
   * Used for Risk Engine Step 4b (max daily trades enforcement).
   *
   * Sprint 32: counts trades that were actually OPENED today (have an
   * opened_at timestamp), excluding PENDING (not yet submitted to broker)
   * and REJECTED (broker refused). This avoids double-counting retries and
   * avoids counting risk-rejected attempts as executed trades.
   *
   * Round 5 (issue #314): RECONCILIATION_PENDING trades whose dispatch MAY
   * have reached the provider (or NULL — conservatively uncertain) count as
   * today's executed capacity: the reservation is retained until the provider
   * truth is proven. DEFINITELY_NOT_SENT ambiguous placements are excluded
   * (released once).
   *
   * The trading-day boundary is UTC midnight — consistent with the existing
   * getTodayRealisedLoss() day boundary.
   */
  async countTodayTrades(userId: string): Promise<number> {
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    return this.tradeRepo
      .createQueryBuilder('trade')
      .where('trade.userId = :userId', { userId })
      .andWhere(
        new Brackets((qb) =>
          qb
            .where(
              new Brackets((qb2) =>
                qb2
                  .where('trade.openedAt >= :today', { today: todayStart })
                  .andWhere('trade.status IN (:...openOrClosed)', {
                    openOrClosed: [TradeStatus.OPEN, TradeStatus.CLOSED],
                  }),
              ),
            )
            .orWhere(
              new Brackets((qb2) =>
                qb2
                  .where('trade.status = :pending', { pending: TradeStatus.PENDING })
                  .andWhere('trade.createdAt >= :today', { today: todayStart }),
              ),
            )
            .orWhere(
              new Brackets((qb2) =>
                qb2
                  .where('trade.status = :rp', { rp: TradeStatus.RECONCILIATION_PENDING })
                  .andWhere('COALESCE(trade.dispatchCertainty, :uncertain) <> :released', {
                    uncertain: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
                    released: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
                  })
                  .andWhere('(trade.createdAt >= :today OR trade.openedAt >= :today)', {
                    today: todayStart,
                  }),
              ),
            ),
        ),
      )
      .getCount();
  }

  /**
   * Atomic trade reservation.
   *
   * A short advisory lock is scoped to the idempotent decision, NOT to the
   * user/day. This keeps same-signal retries exactly-once while allowing
   * independent qualified AI signals to reserve concurrently.
   *
   * Returns:
   *   - RESERVED_NEW: new PENDING trade persisted (broker submission follows)
   *   - DUPLICATE_EXISTING: same idempotency_key already exists (return existing)
   */
  async atomicallyReserveTradeSlot(
    userId: string,
    riskDecision: RiskDecision & { decision: 'APPROVED' },
    connectionId: string,
    tradeIntentId?: string,
    engineProvenance?: EngineProvenance | null,
  ): Promise<
    { status: 'RESERVED_NEW'; trade: Trade } | { status: 'DUPLICATE_EXISTING'; trade: Trade }
  > {
    const order = riskDecision.validatedOrder;
    const signalId = riskDecision.signalId;

    const idempotencyKey = this.generateIdempotencyKey(
      userId,
      order.instrument,
      order.direction,
      signalId,
    );

    const lockKey = this.computeTradeReservationLockKey(userId, idempotencyKey);

    return this.dataSource.transaction(async (manager) => {
      // 1. Serialize only this idempotent decision. Different signals for the
      // same user are intentionally free to reserve concurrently.
      await manager.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

      // 2. Idempotency check: if a trade with this idempotency_key already
      //    exists, return it as DUPLICATE_EXISTING. This check is inside the
      //    transaction so the unique constraint + advisory lock together
      //    guarantee exactly-once persistence.
      const existingRows = await manager.query(
        `SELECT * FROM trading.trades WHERE idempotency_key = $1 LIMIT 1`,
        [idempotencyKey],
      );
      if (existingRows.length > 0) {
        const existing = this.hydrateTradeRow(existingRows[0] as Record<string, unknown>);
        return { status: 'DUPLICATE_EXISTING' as const, trade: existing };
      }

      // 3. INSERT the PENDING trade INSIDE this transaction.
      // There is deliberately no daily trade-count gate here. Exposure and
      // loss safety are enforced by RiskService and the final dispatch gates.
      //    The unique constraint on idempotency_key is the final safety net
      //    for same-signalId duplicates — if two concurrent transactions
      //    somehow both reach this point (impossible due to advisory lock),
      //    the DB rejects the second INSERT with SQLSTATE 23505.
      //    Round 6 (#362): the immutable daily-risk provenance columns
      //    (trading_session_id, logical_account_key, account_currency,
      //    risk_period_id) are persisted at creation — NEVER re-derived later
      //    from the connection (the account may have changed).
      let insertResult: Record<string, unknown>[];
      try {
        insertResult = await manager.query(
          `INSERT INTO trading.trades
            (id, user_id, broker_connection_id, signal_id, idempotency_key,
             instrument, direction, lot_size, requested_entry_price,
             stop_loss, take_profit, trailing_stop_pips, status,
             trading_session_id, logical_account_key, account_currency, risk_period_id,
             trade_intent_id, risk_grant_id,
             engine_code, engine_version, strategy_version, entry_decision_id,
             created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PENDING', $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, NOW(), NOW())
           RETURNING *`,
          [
            userId,
            connectionId,
            signalId,
            idempotencyKey,
            order.instrument,
            order.direction,
            order.lotSize,
            order.entryPrice,
            order.stopLoss,
            order.takeProfit,
            order.trailingStopPips ?? null,
            riskDecision.sessionId ?? null,
            riskDecision.logicalAccountKey ?? null,
            riskDecision.accountCurrency ?? null,
            riskDecision.riskPeriodId ?? null,
            tradeIntentId ?? null,
            // Round 6 §20: immutable authority provenance — the grant whose
            // atomic consumption at the commitment authorized this exposure.
            riskDecision.grantId ?? null,
            // Multi-engine runtime: durable engine ownership (§7). Additive,
            // nullable — legacy pipeline trades carry NULL and stay
            // attributable read-time via trade_intents.
            engineProvenance?.engineCode ?? null,
            engineProvenance?.engineVersion ?? null,
            engineProvenance?.strategyVersion ?? null,
            engineProvenance?.entryDecisionId ?? null,
          ],
        );
      } catch (err) {
        if (this.isUniqueConstraintViolation(err)) {
          const duplicateRows = await manager.query(
            `SELECT * FROM trading.trades WHERE idempotency_key = $1 LIMIT 1`,
            [idempotencyKey],
          );
          if (duplicateRows.length > 0) {
            return {
              status: 'DUPLICATE_EXISTING' as const,
              trade: this.hydrateTradeRow(duplicateRows[0] as Record<string, unknown>),
            };
          }
        }
        throw err;
      }

      const trade = this.hydrateTradeRow(insertResult[0]);
      return { status: 'RESERVED_NEW' as const, trade };
    });
  }

  /**
   * Sum of today's realised losses (negative P&L only) for daily loss limit check.
   * Returns a negative number (e.g., -250.00) or 0 if no losses today.
   * Used for Risk Engine Step 3a.
   */
  async getTodayRealisedLoss(userId: string): Promise<number> {
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const result = await this.dataSource.query<{ total: string }[]>(
      `SELECT COALESCE(SUM(realised_pnl), 0) AS total
       FROM trading.trades
       WHERE user_id = $1
         AND status = 'CLOSED'
         AND closed_at >= $2
         AND realised_pnl < 0`,
      [userId, todayStart.toISOString()],
    );

    return parseFloat(result[0]?.total ?? '0');
  }

  async getOpenTrades(userId: string): Promise<Trade[]> {
    return this.tradeRepo.find({ where: { userId, status: TradeStatus.OPEN } });
  }

  async findTradeById(tradeId: string): Promise<Trade | null> {
    return this.tradeRepo.findOne({ where: { id: tradeId } });
  }

  /**
   * Find a trade by its signalId for a given user.
   *
   * Sprint 32: used by the Risk Engine's idempotency check (Step 7) to detect
   * duplicate signal processing. If a trade already exists for this signalId,
   * the signal is a duplicate and the Risk Engine rejects with DUPLICATE_SIGNAL.
   *
   * Scoped by userId so a signalId from one user doesn't collide with another.
   */
  async findTradeBySignalId(signalId: string, userId: string): Promise<Trade | null> {
    return this.tradeRepo.findOne({ where: { signalId, userId } });
  }

  // ─── Session management (Round 5 — session is the authoritative target) ───

  /**
   * Start (or idempotently return) the user's ACTIVE TradingSession bound to
   * the EXACT requested broker connection (architect issue #295).
   *
   * Round 5 invariants enforced here (single writer for session rows):
   *   1. The EXACT connection is resolved by id and must be OWNED by the user
   *      (typed rejection otherwise). NEVER findActiveConnectionForUser.
   *   2. The connection must be CONNECTED and LIVE-authorization-executable
   *      (brokerService.isConnectionExecutable — fail-closed state machine).
   *   3. Same ACTIVE session + same connection + same mode → return existing.
   *   4. ACTIVE session on ANOTHER connection (or another mode) → typed domain
   *      conflict — switching accounts requires an explicit audited end+start.
   *   5. Creation is protected by the DB partial unique index
   *      uq_trading_sessions_one_active_per_user: a unique-violation on INSERT
   *      re-reads the winner (not find-then-insert alone).
   *   6. executionMode (default PAPER_ONLY) + authorityGeneration: 1 persist.
   */
  async startSession(
    userId: string,
    brokerConnectionId: string,
    openingBalance: string,
    riskProfileSnapshot?: Record<string, unknown> | null,
    executionMode: ExecutionMode = ExecutionMode.PAPER_ONLY,
    openingFinancialBinding?: {
      /** Round 6 (#297/#312): the coherent account currency from the opening snapshot. */
      accountCurrency: string;
      /** The accepted snapshot the session opened from (provenance). */
      openingSnapshotId: string;
      openingSnapshotGeneration: number;
      /** Peak equity from the SAME coherent snapshot. */
      initialPeakEquity: string;
    },
  ): Promise<TradingSession> {
    // ── 1+2: exact-connection ownership + eligibility ─────────────────────
    const [connection] = await this.brokerService.findConnectionsByIds([brokerConnectionId]);
    if (!connection) {
      throw new NotFoundException('Broker connection not found');
    }
    if (connection.userId !== userId) {
      throw new BrokerConnectionOwnershipException();
    }
    if (connection.status !== BrokerConnectionStatus.CONNECTED) {
      throw new BrokerConnectionNotConnectedException(connection.status);
    }
    if (!this.brokerService.isConnectionExecutable(connection)) {
      throw new BrokerConnectionNotExecutableException(
        connection.authorizationStatus,
        connection.accountType,
      );
    }

    // ── 3+4: idempotency / typed conflict against an existing session FOR
    // THIS EXACT ACCOUNT. A session on another account (DEMO vs LIVE) is not
    // a conflict and must never be ended or reused here.
    const existing = await this.findOpenSessionForConnection(userId, brokerConnectionId);
    if (existing) {
      if (existing.status !== TradingSessionStatus.ACTIVE) {
        throw new TradingSessionSuspendedException(existing);
      }
      this.assertStartMatchesExistingAuthority(existing, brokerConnectionId, executionMode);
      return existing;
    }

    // ── 5+6: create, protected by the partial unique (one ACTIVE per user) ──
    // A plain INSERT (no transaction) so the DB partial unique index is the
    // arbiter under concurrency: a unique-violation re-reads the winner.
    const sessionId = crypto.randomUUID();
    const sessionEntity = this.sessionRepo.create({
      id: sessionId,
      userId,
      brokerConnectionId,
      // Server-derived only: copied from the exact connection resolved above.
      logicalAccountKey: connection.logicalAccountKey ?? null,
      executionMode,
      authorityGeneration: 1,
      status: TradingSessionStatus.ACTIVE,
      openingBalance,
      peakEquity: openingFinancialBinding?.initialPeakEquity ?? openingBalance,
      // Round 6 (#297/#312): coherent financial binding — the session's
      // opening state traces to the accepted versioned snapshot.
      accountCurrency: openingFinancialBinding?.accountCurrency ?? null,
      openingSnapshotId: openingFinancialBinding?.openingSnapshotId ?? null,
      openingSnapshotGeneration: openingFinancialBinding?.openingSnapshotGeneration ?? null,
      startedAt: new Date(),
      // Sprint 32: snapshot the risk profile at session start so future
      // edits don't rewrite history. The snapshot is a deterministic JSON
      // object of risk-relevant fields (no credentials/secrets/PII).
      riskProfileSnapshot: riskProfileSnapshot ?? null,
    });
    try {
      await this.sessionRepo.insert(sessionEntity as QueryDeepPartialEntity<TradingSession>);
      const created = await this.sessionRepo.findOne({ where: { id: sessionId } });
      if (!created) {
        throw new Error(`Trading session ${sessionId} vanished right after insertion`);
      }
      return created;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'PMA01') {
        throw new ServiceUnavailableException('Trading is temporarily closed for maintenance.');
      }
      if (this.isUniqueConstraintViolation(err)) {
        // A concurrent start won the partial-unique race — re-read the winner
        // (bounded retry: the winner's commit can trail the violation by a
        // few milliseconds on some drivers) and apply the same
        // idempotency/conflict decision against it.
        const winner = await this.findOpenSessionForConnectionWithRetry(userId, brokerConnectionId);
        if (winner) {
          if (winner.status !== TradingSessionStatus.ACTIVE) {
            throw new TradingSessionSuspendedException(winner);
          }
          this.assertStartMatchesExistingAuthority(winner, brokerConnectionId, executionMode);
          return winner;
        }
        // The logical-account index can fire across two connection rows that
        // reach the SAME account. Surface a typed conflict naming that account's
        // existing session instead of leaking a raw constraint error.
        if (connection.logicalAccountKey) {
          const accountWinner = await this.findOpenSessionByLogicalAccount(
            userId,
            connection.logicalAccountKey,
          );
          if (accountWinner) {
            throw new ActiveSessionConflictException({
              existingSessionId: accountWinner.id,
              existingBrokerConnectionId: accountWinner.brokerConnectionId,
              existingExecutionMode: accountWinner.executionMode,
              requestedBrokerConnectionId: brokerConnectionId,
              requestedExecutionMode: executionMode,
            });
          }
        }
      }
      throw err;
    }
  }

  /**
   * Explicit + audited execution-mode change (architect issue #298).
   *
   * CAS bump: authority_generation = authority_generation + 1 guarded by
   * (id, status='ACTIVE', authority_generation = observed). Zero affected
   * rows → reload + typed conflict (never a blind retry). Outstanding ACTIVE
   * RiskGrants bound to the observed generation are INVALIDATED (reason
   * SESSION_AUTHORITY_GENERATION_CHANGED — never revived when switching back);
   * PENDING SEMI_AUTO confirmations are REVOKED. New risk evaluation is
   * required for any further NEW exposure.
   */
  async changeExecutionMode(
    userId: string,
    sessionId: string,
    newMode: ExecutionMode,
  ): Promise<TradingSession> {
    const session = await this.sessionRepo.findOne({ where: { id: sessionId, userId } });
    if (!session) {
      throw new NotFoundException(`Trading session ${sessionId} not found`);
    }
    if (session.status !== TradingSessionStatus.ACTIVE) {
      throw new SessionAuthorityNotActiveException(userId);
    }

    const observed = session.authorityGeneration;
    const bump = await this.sessionRepo
      .createQueryBuilder()
      .update()
      .set({
        executionMode: newMode,
        authorityGeneration: () => 'authority_generation + 1',
        updatedAt: new Date(),
      })
      .where(
        'id = :id AND user_id = :userId AND status = :status AND authority_generation = :observed',
        {
          id: sessionId,
          userId,
          status: TradingSessionStatus.ACTIVE,
          observed,
        },
      )
      .execute();
    if (!bump.affected) {
      const current = await this.sessionRepo.findOne({ where: { id: sessionId, userId } });
      throw new SessionAuthorityGenerationConflictException({
        sessionId,
        observedGeneration: observed,
        currentGeneration: current?.authorityGeneration ?? null,
        currentExecutionMode: current?.executionMode ?? null,
        currentStatus: current?.status ?? null,
      });
    }

    // Invalidate outstanding authority bound to the observed generation
    // (CAS: only rows still ACTIVE/PENDING with that generation).
    const invalidated = await this.invalidateOutstandingAuthority(
      sessionId,
      observed,
      SESSION_AUTHORITY_GENERATION_CHANGED,
    );

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.TRADING_SESSION_MODE_CHANGED,
      severity: AuditSeverity.WARNING,
      resourceType: 'TradingSession',
      resourceId: sessionId,
      metadata: {
        previousExecutionMode: session.executionMode,
        newExecutionMode: newMode,
        previousAuthorityGeneration: observed,
        newAuthorityGeneration: observed + 1,
        invalidationReason: SESSION_AUTHORITY_GENERATION_CHANGED,
        invalidatedRiskGrants: invalidated.invalidatedGrants,
        revokedExecutionConfirmations: invalidated.revokedConfirmations,
      },
    });

    const reloaded = await this.sessionRepo.findOne({ where: { id: sessionId } });
    if (!reloaded) {
      throw new NotFoundException(`Trading session ${sessionId} not found after mode change`);
    }
    return reloaded;
  }

  /**
   * Explicitly reactivate a session suspended by the risk engine after the
   * higher-level TradingService has durably recorded the user's DAILY-loss
   * reset. This method does not decide whether an override is allowed; it owns
   * only the session-authority transition and generation fencing.
   */
  async resumeRiskSuspendedSession(
    userId: string,
    sessionId: string,
    options: { resetPeakEquityTo?: string; expectedGeneration?: number } = {},
  ): Promise<TradingSession> {
    const session = await this.sessionRepo.findOne({ where: { id: sessionId, userId } });
    if (!session) {
      throw new NotFoundException(`Trading session ${sessionId} not found`);
    }
    if (session.status !== TradingSessionStatus.SUSPENDED_RISK_LIMIT) {
      throw new ConflictException(
        `Trading session ${sessionId} is ${session.status}; only SUSPENDED_RISK_LIMIT may be resumed by this action.`,
      );
    }

    TradingSessionStateMachine.assertTransition(session.status, TradingSessionStatus.ACTIVE);
    const observedGeneration = options.expectedGeneration ?? session.authorityGeneration;
    if (session.authorityGeneration !== observedGeneration) {
      throw new SessionAuthorityGenerationConflictException({
        sessionId,
        observedGeneration,
        currentGeneration: session.authorityGeneration,
        currentExecutionMode: session.executionMode,
        currentStatus: session.status,
      });
    }
    const resumed = await this.sessionRepo
      .createQueryBuilder()
      .update()
      .set({
        status: TradingSessionStatus.ACTIVE,
        authorityGeneration: () => 'authority_generation + 1',
        ...(options.resetPeakEquityTo ? { peakEquity: options.resetPeakEquityTo } : {}),
        updatedAt: new Date(),
      })
      .where(
        'id = :id AND user_id = :userId AND status = :status AND authority_generation = :observed',
        {
          id: sessionId,
          userId,
          status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
          observed: observedGeneration,
        },
      )
      .execute();

    if (!resumed.affected) {
      const current = await this.sessionRepo.findOne({ where: { id: sessionId, userId } });
      throw new SessionAuthorityGenerationConflictException({
        sessionId,
        observedGeneration,
        currentGeneration: current?.authorityGeneration ?? null,
        currentExecutionMode: current?.executionMode ?? null,
        currentStatus: current?.status ?? null,
      });
    }

    // The suspension path already invalidates the prior ACTIVE generation.
    // Repeat the bounded invalidation at the suspended generation so no
    // authority created by an unexpected concurrent path can survive resume.
    await this.invalidateOutstandingAuthority(
      sessionId,
      observedGeneration,
      SESSION_AUTHORITY_GENERATION_CHANGED,
    );

    const reloaded = await this.sessionRepo.findOne({ where: { id: sessionId, userId } });
    if (!reloaded)
      throw new NotFoundException(`Trading session ${sessionId} not found after resume`);
    return reloaded;
  }

  /**
   * Legacy call sites that do not name a session may only proceed when the
   * user holds exactly ONE non-ended session. With concurrent DEMO/LIVE
   * accounts a user-wide "current session" is ambiguous and fails closed.
   */
  private async resolveSoleOpenSession(userId: string): Promise<TradingSession | null> {
    const open = await this.listOpenSessions(userId);
    if (open.length === 0) return null;
    if (open.length > 1) {
      throw new ConflictException(
        'Multiple trading sessions are open. Name the exact session (account) to stop, pause or resume.',
      );
    }
    return open[0]!;
  }

  /**
   * Pause ONE session (its account only). New exposure for that account stops;
   * the other account's session is untouched. Authority generation advances so
   * outstanding grants and confirmations for this session fail closed.
   */
  async pauseSession(userId: string, sessionId: string): Promise<TradingSession> {
    return this.transitionSessionStatus(userId, sessionId, TradingSessionStatus.PAUSED);
  }

  /** Resume ONE paused session (its account only). */
  async resumeSession(userId: string, sessionId: string): Promise<TradingSession> {
    return this.transitionSessionStatus(userId, sessionId, TradingSessionStatus.ACTIVE);
  }

  private async transitionSessionStatus(
    userId: string,
    sessionId: string,
    target: TradingSessionStatus,
  ): Promise<TradingSession> {
    const session = await this.getSessionByIdForUser(userId, sessionId);
    if (!session) throw new NotFoundException(`Trading session ${sessionId} not found`);
    TradingSessionStateMachine.assertTransition(session.status, target);
    const observed = session.authorityGeneration;
    const result = await this.sessionRepo
      .createQueryBuilder()
      .update()
      .set({
        status: target,
        authorityGeneration: () => 'authority_generation + 1',
        updatedAt: new Date(),
      })
      .where(
        'id = :id AND user_id = :userId AND status = :status AND authority_generation = :observed',
        { id: sessionId, userId, status: session.status, observed },
      )
      .execute();
    if (!result.affected) {
      const current = await this.getSessionByIdForUser(userId, sessionId);
      throw new SessionAuthorityGenerationConflictException({
        sessionId,
        observedGeneration: observed,
        currentGeneration: current?.authorityGeneration ?? null,
        currentExecutionMode: current?.executionMode ?? null,
        currentStatus: current?.status ?? null,
      });
    }
    await this.invalidateOutstandingAuthority(
      sessionId,
      observed,
      SESSION_AUTHORITY_GENERATION_CHANGED,
    );
    const reloaded = await this.getSessionByIdForUser(userId, sessionId);
    if (!reloaded) throw new NotFoundException(`Trading session ${sessionId} not found`);
    return reloaded;
  }

  /**
   * End the user's current non-ended session. A risk/broker suspension is
   * still a live control-plane session and may be explicitly ended by the user.
   * The transition is CAS-guarded on the exact observed status + authority
   * generation, and every successful transition bumps generation before
   * invalidating outstanding authority.
   */
  async endSession(
    userId: string,
    status = TradingSessionStatus.ENDED,
    options: {
      closeAiPositionsOnStop?: boolean;
      expectedSessionId?: string;
    } = {},
  ): Promise<void> {
    const maxAttempts = 4;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // CONCURRENT ACCOUNT AUTHORITY: resolve the EXACT session being stopped.
      // A user-wide lookup could end the other account's session.
      const session = options.expectedSessionId
        ? await this.getSessionByIdForUser(userId, options.expectedSessionId)
        : await this.resolveSoleOpenSession(userId);
      if (!session) {
        // A concurrent end can win after TradingService has already read the
        // exact session the user confirmed stopping. Preserve the durable
        // flatten intent on that exact owned session even though no non-ended
        // row remains.
        if (options.closeAiPositionsOnStop === true && options.expectedSessionId) {
          await this.sessionRepo.update(
            { id: options.expectedSessionId, userId },
            { closeAiPositionsOnStop: true },
          );
        }
        return;
      }

      if (options.expectedSessionId && session.id !== options.expectedSessionId) {
        throw new ConflictException(
          'Trading session changed while stopping. Refresh the page and retry Stop AI Trading.',
        );
      }

      TradingSessionStateMachine.assertTransition(session.status, status);
      const observedGeneration = session.authorityGeneration;
      const observedStatus = session.status;
      const ended = await this.sessionRepo
        .createQueryBuilder()
        .update()
        .set({
          status,
          endedAt: status === TradingSessionStatus.ENDED ? new Date() : session.endedAt,
          ...(options.closeAiPositionsOnStop === true ? { closeAiPositionsOnStop: true } : {}),
          authorityGeneration: () => 'authority_generation + 1',
          updatedAt: new Date(),
        })
        .where(
          'id = :id AND user_id = :userId AND status = :observedStatus AND authority_generation = :observedGeneration',
          {
            id: session.id,
            userId,
            observedStatus,
            observedGeneration,
          },
        )
        .execute();

      if (ended.affected) {
        await this.invalidateOutstandingAuthority(
          session.id,
          observedGeneration,
          SESSION_AUTHORITY_GENERATION_CHANGED,
        );
        return;
      }

      // A concurrent mode/status change may have won. Re-read and retry only
      // while the same session remains non-ended; never silently target a new
      // session that appeared after the user's confirmation.
      const current = await this.sessionRepo.findOne({
        where: { id: session.id, userId },
      });
      if (!current || current.status === TradingSessionStatus.ENDED) {
        if (options.closeAiPositionsOnStop === true && current) {
          await this.sessionRepo.update(
            { id: current.id, userId },
            { closeAiPositionsOnStop: true },
          );
        }
        return;
      }

      if (attempt === maxAttempts) {
        throw new ConflictException(
          'Trading session authority changed repeatedly while stopping. Retry Stop AI Trading.',
        );
      }
    }
  }

  /**
   * CONCURRENT ACCOUNT AUTHORITY (2026-12-03).
   *
   * A user may hold one NON-ENDED session per logical broker account (DEMO and
   * LIVE independently). "The active session for a user" is therefore
   * ambiguous and is no longer resolved anywhere in this service. Callers must
   * name the exact account (connection) or the exact session id.
   */
  async getActiveSessionForConnection(
    userId: string,
    brokerConnectionId: string,
  ): Promise<TradingSession | null> {
    return this.findActiveSessionForConnection(userId, brokerConnectionId);
  }

  /** The non-ended session owning this exact connection (any open status). */
  async getOpenSessionForConnection(
    userId: string,
    brokerConnectionId: string,
  ): Promise<TradingSession | null> {
    return this.findOpenSessionForConnection(userId, brokerConnectionId);
  }

  /** Every non-ended session for the user, newest authority first. */
  async listOpenSessions(userId: string): Promise<TradingSession[]> {
    return this.sessionRepo.find({
      where: { userId, status: Not(TradingSessionStatus.ENDED) },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  /** Every ACTIVE session for the user, newest authority first. */
  async listActiveSessions(userId: string): Promise<TradingSession[]> {
    return this.sessionRepo.find({
      where: { userId, status: TradingSessionStatus.ACTIVE },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  /**
   * Exact-session read scoped to the owner. Callers that already carry a
   * session id (signals, exits, confirmations, grants) MUST use this instead of
   * a user-wide lookup, so a second account's session can never satisfy a
   * stale reference.
   */
  async getSessionByIdForUser(userId: string, sessionId: string): Promise<TradingSession | null> {
    if (!sessionId) return null;
    return this.sessionRepo.findOne({ where: { id: sessionId, userId } });
  }

  /**
   * Browser/control-plane active-session read.
   *
   * Select only the fields exposed by TradingSessionResponseDto. This keeps
   * Start/Stop status verification independent from unrelated financial,
   * reconciliation, or newly-added session columns: a drift in one of those
   * columns must not make the browser lose authoritative session state.
   */
  async getActiveSessionForClient(userId: string): Promise<TradingSession | null> {
    // CONCURRENT ACCOUNT AUTHORITY: a single-session projection is only
    // truthful when the user holds exactly ONE open session. With DEMO and
    // LIVE running together this returns null; callers must use
    // listOpenSessions / getOpenSessionForConnection instead.
    const open = await this.sessionRepo.find({
      where: { userId, status: Not(TradingSessionStatus.ENDED) },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
    return open.length === 1 ? open[0]! : null;
  }

  /**
   * Historical, owner-scoped broker identity for ended-session risk UI.
   * Only project the public session fields; never expose balances, risk
   * snapshots or broker credentials. This read has no execution authority.
   */
  async getLatestEndedSessionForClient(userId: string): Promise<TradingSession | null> {
    return this.sessionRepo
      .createQueryBuilder('session')
      .select([
        'session.id',
        'session.brokerConnectionId',
        'session.executionMode',
        'session.authorityGeneration',
        'session.status',
        'session.startedAt',
        'session.endedAt',
        'session.createdAt',
        'session.updatedAt',
      ])
      .where('session.userId = :userId', { userId })
      .andWhere('session.status = :ended', { ended: TradingSessionStatus.ENDED })
      .orderBy('session.endedAt', 'DESC')
      .addOrderBy('session.startedAt', 'DESC')
      .getOne();
  }

  async findSessionById(sessionId: string): Promise<TradingSession | null> {
    return this.sessionRepo.findOne({ where: { id: sessionId } });
  }

  // ─── Internal helpers (session authority) ───────────────────────────────

  /** Latest non-ended control session. A suspended/paused session remains visible
   * to the browser and blocks creation of a fresh authority baseline. */
  private async findOpenSessionForConnection(
    userId: string,
    brokerConnectionId: string,
  ): Promise<TradingSession | null> {
    return this.sessionRepo.findOne({
      where: [
        { userId, brokerConnectionId, status: TradingSessionStatus.ACTIVE },
        { userId, brokerConnectionId, status: TradingSessionStatus.PAUSED },
        { userId, brokerConnectionId, status: TradingSessionStatus.SUSPENDED_RISK_LIMIT },
        { userId, brokerConnectionId, status: TradingSessionStatus.SUSPENDED_BROKER },
      ],
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  /** The open session owning a logical account, across connection rows. */
  private async findOpenSessionByLogicalAccount(
    userId: string,
    logicalAccountKey: string,
  ): Promise<TradingSession | null> {
    return this.sessionRepo.findOne({
      where: { userId, logicalAccountKey, status: Not(TradingSessionStatus.ENDED) },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  private async findActiveSessionForConnection(
    userId: string,
    brokerConnectionId: string,
  ): Promise<TradingSession | null> {
    return this.sessionRepo.findOne({
      where: { userId, brokerConnectionId, status: TradingSessionStatus.ACTIVE },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  /**
   * Bounded re-read of the OPEN session for one connection after a
   * unique-violation on INSERT: the winning concurrent start can commit a few
   * milliseconds after the loser's violation surfaces on some drivers.
   */
  private async findOpenSessionForConnectionWithRetry(
    userId: string,
    brokerConnectionId: string,
    attempts = 3,
    delayMs = 10,
  ): Promise<TradingSession | null> {
    let session = await this.findOpenSessionForConnection(userId, brokerConnectionId);
    for (let attempt = 1; attempt < attempts && !session; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      session = await this.findOpenSessionForConnection(userId, brokerConnectionId);
    }
    return session;
  }

  /**
   * The user's ACTIVE session ordered by authorityGeneration/startedAt desc
   * (single row) — deterministic even for legacy multi-ACTIVE data.
   */
  private async findActiveSessionOrdered(userId: string): Promise<TradingSession | null> {
    return this.sessionRepo.findOne({
      where: { userId, status: TradingSessionStatus.ACTIVE },
      order: { authorityGeneration: 'DESC', startedAt: 'DESC' },
    });
  }

  /**
   * Bounded re-read of the ACTIVE session after a unique-violation on INSERT:
   * the winning concurrent start can commit a few milliseconds after the
   * loser's violation surfaces on some drivers.
   */
  private async findActiveSessionOrderedWithRetry(
    userId: string,
    attempts = 3,
    delayMs = 10,
  ): Promise<TradingSession | null> {
    let session = await this.findActiveSessionOrdered(userId);
    for (let attempt = 1; attempt < attempts && !session; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      session = await this.findActiveSessionOrdered(userId);
    }
    return session;
  }

  /**
   * A start request must match the existing ACTIVE session's exact execution
   * target (connection + mode); anything else is a typed domain conflict —
   * never a silent substitution.
   */
  private assertStartMatchesExistingAuthority(
    existing: TradingSession,
    requestedConnectionId: string,
    requestedMode: ExecutionMode,
  ): void {
    if (
      existing.brokerConnectionId !== requestedConnectionId ||
      existing.executionMode !== requestedMode
    ) {
      throw new ActiveSessionConflictException({
        existingSessionId: existing.id,
        existingBrokerConnectionId: existing.brokerConnectionId,
        existingExecutionMode: existing.executionMode,
        requestedBrokerConnectionId: requestedConnectionId,
        requestedExecutionMode: requestedMode,
      });
    }
  }

  /**
   * Invalidate outstanding authority bound to a session generation (CAS):
   * ACTIVE RiskGrants → INVALIDATED with the given reason; PENDING
   * ExecutionConfirmations → REVOKED. Grants are NEVER revived — a new risk
   * evaluation is always required after an authority change.
   */
  private async invalidateOutstandingAuthority(
    sessionId: string,
    observedGeneration: number,
    reason: string,
  ): Promise<{ invalidatedGrants: number; revokedConfirmations: number }> {
    const grants = await this.riskGrantRepo
      .createQueryBuilder()
      .update()
      .set({
        status: RiskGrantStatus.INVALIDATED,
        invalidatedAt: new Date(),
        invalidationReason: reason,
      })
      .where('session_id = :sessionId AND status = :active AND session_generation = :observed', {
        sessionId,
        active: RiskGrantStatus.ACTIVE,
        observed: observedGeneration,
      })
      .execute();

    const confirmations = await this.confirmationRepo
      .createQueryBuilder()
      .update()
      .set({
        status: ExecutionConfirmationStatus.REVOKED,
        revokedAt: new Date(),
      })
      .where('session_id = :sessionId AND status = :pending AND session_generation = :observed', {
        sessionId,
        pending: ExecutionConfirmationStatus.PENDING,
        observed: observedGeneration,
      })
      .execute();

    return {
      invalidatedGrants: grants.affected ?? 0,
      revokedConfirmations: confirmations.affected ?? 0,
    };
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────

  /**
   * Round 7 (P1 — MARKET reference propagation): the risk-validated
   * reference price for the final deviation check. LIMIT entries carry the
   * validated limit price; MARKET entries carry the '0' sentinel on the
   * validated order, so the REAL reference is the executable-side geometry
   * quote the risk engine validated — persisted on the durable grant as
   * quoteRef.price.
   * When the grant carries no provable quote, the sentinel flows through
   * unchanged and the market-safety gate skips the deviation check exactly
   * as before (fail-open ONLY on unprovable reference, never on a fabricated
   * one).
   */
  private resolveMarketReferencePrice(order: ValidatedOrder, grant: RiskGrant | null): string {
    const entry = order.entryPrice?.trim?.() ?? '';
    const isMarketSentinel = entry === '' || entry === '0';
    if (!isMarketSentinel) {
      return order.entryPrice;
    }
    const quotePrice = grant?.quoteRef?.['price'];
    if (typeof quotePrice === 'string' && quotePrice.trim() !== '' && quotePrice !== '0') {
      return quotePrice;
    }
    return order.entryPrice;
  }

  private generateIdempotencyKey(
    userId: string,
    instrument: string,
    direction: string,
    signalId: string,
  ): string {
    return crypto
      .createHash('sha256')
      .update(`${userId}:${instrument}:${direction}:${signalId}`)
      .digest('hex');
  }

  /**
   * Count prior close attempts for a trade (Sprint 50 PR-3 close idempotency:
   * each retry after a definitive failure mints the next attempt sequence).
   */
  private async countCloseAttempts(tradeId: string): Promise<number> {
    const result = await this.dataSource.query<{ count: string }[]>(
      `SELECT COUNT(*) AS count
       FROM trading.orders
       WHERE trade_id = $1
         AND client_order_id LIKE 'close-%'`,
      [tradeId],
    );
    return parseInt(result[0]?.count ?? '0', 10);
  }

  /**
   * Detect a PostgreSQL unique-constraint violation (SQLSTATE 23505).
   *
   * Sprint 32: used by the atomic idempotency check. When two concurrent
   * executeTrade() calls race to INSERT a trade with the same idempotency_key,
   * the DB unique constraint rejects one of the INSERTs. This helper reliably
   * detects that condition so we can return the existing trade instead of
   * surfacing an unhandled QueryFailedError.
   *
   * TypeORM wraps the pg error in a QueryFailedError; the original pg error's
   * `code` property is '23505'. We check both the `code` property and the error
   * message for the SQLSTATE to be defensive across driver versions.
   */
  private isUniqueConstraintViolation(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const code = (err as { code?: string }).code;
    if (code === '23505') return true;
    // sqlite (test harness): SQLITE_CONSTRAINT unique violations.
    if (code === 'SQLITE_CONSTRAINT') return true;
    // Fallback: check the message for the SQLSTATE or the constraint text
    // (PostgreSQL 'duplicate key value' / SQLite 'UNIQUE constraint failed').
    const msg = err.message ?? '';
    return (
      msg.includes('23505') ||
      msg.includes('duplicate key value') ||
      msg.includes('UNIQUE constraint failed')
    );
  }

  /** Convert a raw PostgreSQL snake_case row into the Trade entity shape. */
  private hydrateTradeRow(row: Record<string, unknown>): Trade {
    const trade = new Trade();
    const target = trade as unknown as Record<string, unknown>;
    const mappings: Array<[string, string]> = [
      ['id', 'id'],
      ['user_id', 'userId'],
      ['broker_connection_id', 'brokerConnectionId'],
      ['signal_id', 'signalId'],
      ['idempotency_key', 'idempotencyKey'],
      // Round 6 (#362) provenance + §2 intent link: hydrate the full
      // immutable-provenance block so the in-memory Trade carries the §20
      // reconstruction chain (session, logical account, currency, risk
      // period, originating TradeIntent).
      ['trading_session_id', 'tradingSessionId'],
      ['logical_account_key', 'logicalAccountKey'],
      ['account_currency', 'accountCurrency'],
      ['risk_period_id', 'riskPeriodId'],
      ['trade_intent_id', 'tradeIntentId'],
      ['instrument', 'instrument'],
      ['direction', 'direction'],
      ['lot_size', 'lotSize'],
      ['requested_entry_price', 'requestedEntryPrice'],
      ['fill_price', 'fillPrice'],
      ['stop_loss', 'stopLoss'],
      ['take_profit', 'takeProfit'],
      ['trailing_stop_pips', 'trailingStopPips'],
      ['engine_code', 'engineCode'],
      ['engine_version', 'engineVersion'],
      ['strategy_version', 'strategyVersion'],
      ['entry_decision_id', 'entryDecisionId'],
      ['exit_decision_id', 'exitDecisionId'],
      ['external_order_id', 'externalOrderId'],
      ['external_position_id', 'externalPositionId'],
      ['commission', 'commission'],
      ['swap', 'swap'],
      ['dispatch_certainty', 'dispatchCertainty'],
      ['status', 'status'],
      ['exit_price', 'exitPrice'],
      ['realised_pnl', 'realisedPnl'],
      ['close_reason', 'closeReason'],
      ['broker_rejection_reason', 'brokerRejectionReason'],
      ['opened_at', 'openedAt'],
      ['closed_at', 'closedAt'],
      ['created_at', 'createdAt'],
      ['updated_at', 'updatedAt'],
    ];
    for (const [dbKey, entityKey] of mappings) {
      if (Object.prototype.hasOwnProperty.call(row, dbKey)) target[entityKey] = row[dbKey];
    }
    if (target.direction !== undefined) target.direction = target.direction as TradeDirection;
    if (target.status !== undefined) target.status = target.status as TradeStatus;
    return trade;
  }

  /**
   * Compute a stable advisory-lock key for one idempotent trade decision.
   * Different signals for the same user intentionally receive different keys
   * so valid opportunities are not serialized behind a day-wide lock.
   */
  private computeTradeReservationLockKey(userId: string, idempotencyKey: string): number {
    const digest = crypto.createHash('sha256').update(`${userId}:${idempotencyKey}`).digest();
    return digest.readUInt32BE(0) & 0x7fffffff;
  }
}
