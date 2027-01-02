/**
 * Exit-arbitration service — the SINGLE durable close coordinator (§6.4,
 * architect-review P0-5 + re-review P0 "close coordination").
 *
 * Guarantees:
 *   - exactly ONE decision row per (trade, second): the decision id is
 *     SOURCE-FREE (see exit-arbitration-core.ts), so a repeat insert by any
 *     source in the same bucket is an idempotent no-op — never a second
 *     authoritative close.
 *   - ONE authoritative close intent per trade (trading.engine_close_intents,
 *     unique trade_id). Competing sources raise candidates; the fixed
 *     priority decides, upgrades are allowed ONLY toward more protective
 *     sources, and equal-or-lower-priority raises against an in-flight
 *     dispatch are suppressed.
 *   - ATOMIC CLAIM: the transition to DISPATCHED (attempts+1, dispatchedAt)
 *     happens INSIDE the pessimistically locked transaction that read the
 *     intent. The previous implementation released the lock and then saved
 *     an unconditional DISPATCHED, so two overlapping callers could both
 *     observe RAISED and both claim the dispatch. Now exactly one caller
 *     per intent can hold a fresh dispatch lease; every other caller sees
 *     DISPATCHED-in-flight and is suppressed (no retry storm).
 *   - the coordinator — not the engines — dispatches the winning close
 *     through the standard risk-reducing closeTrade path, using the
 *     PERSISTED winner source and close reason of the intent (never the
 *     losing caller's reason). Engines never touch ExecutionService for exits.
 *   - DURABLE AUTHORITY at the dispatch boundary: the trade's durable
 *     owner (user_id), its broker connection's account type and the engine
 *     ownership (I4) must all match the coordinating context, or the
 *     arbitration fails closed.
 *   - CONFIRMED is broker-confirmed only: closeTrade returns a trade whose
 *     status is CLOSED, or the trade is observed CLOSED on re-read, or the
 *     trade.closed reconciliation event fires. A NULL closeTrade result or a
 *     RECONCILIATION_PENDING outcome never confirms. A REJECTED/CANCELLED
 *     trade (nothing left to close) converges the intent to ABANDONED —
 *     never CONFIRMED.
 *   - restart recovery: a DISPATCHED intent whose trade is still open after
 *     the retry grace becomes re-dispatchable (safe retry; closeTrade
 *     attempts are idempotent per attempt id).
 *   - partial closes stay owned by the existing reconciliation services;
 *     the intent converges to CONFIRMED only when the trade reaches the
 *     terminal CLOSED state.
 */
import {
  ConflictException,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { DomainEventBus } from '../../events/event-bus.service';
import { DomainEventType } from '../../events/enums/domain-event-type.enum';
import { ExecutionService } from '../../execution/execution.service';
import { Trade, TradeCloseReason, TradeStatus } from '../../execution/entities/trade.entity';
import { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import {
  EngineCloseIntentEntity,
  type EngineCloseIntentRaise,
  type EngineCloseIntentState,
} from './entities/engine-close-intent.entity';
import {
  arbitrateExits,
  sourcePriority,
  type ExitArbitrationResult,
  type ExitCandidate,
} from './exit-arbitration-core';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import { isEngineCode, type EngineCode } from './engine-contracts';

/** A fresh DISPATCHED intent younger than this is left in flight (no retry storm). */
export const ENGINE_CLOSE_RETRY_GRACE_MS = 15_000;
/** Bounded raise history per intent (append-only, capped). */
const MAX_RAISE_HISTORY = 50;

const OPEN_LIKE_STATUSES: readonly string[] = [
  TradeStatus.PENDING,
  TradeStatus.OPEN,
  TradeStatus.RECONCILIATION_PENDING,
];
const NOTHING_TO_CLOSE_STATUSES: readonly string[] = [TradeStatus.REJECTED, TradeStatus.CANCELLED];

export interface PersistedArbitration extends ExitArbitrationResult {
  /** true when this call created the decision row; false when it already existed (idempotent re-raise). */
  newlyRecorded: boolean;
}

export interface ExitDispatchRequest {
  /** false in SHADOW mode: record evidence + intent, never dispatch a close. */
  dispatchEnabled: boolean;
  closeReason: TradeCloseReason;
  /** Opaque close-trigger context forwarded to closeTrade (reason codes, decision ids). */
  trigger?: Record<string, unknown>;
  nowMs?: number;
}

export interface CoordinatedArbitration extends ExitArbitrationResult {
  newlyRecorded: boolean;
  closeIntent: {
    state: EngineCloseIntentState;
    winnerSource: string;
    attempts: number;
    /** true when THIS call claimed the dispatch lease and dispatched the close. */
    dispatched: boolean;
    /** true when an equal-or-more-protective authority already owns this close. */
    suppressedByPriority: boolean;
    /** true when the trade is already terminal — nothing to close. */
    tradeTerminal: boolean;
  };
}

/** Internal: the claimed lease carries the persisted winner facts into dispatch. */
interface ClaimedIntent {
  intent: EngineCloseIntentEntity;
  claimed: boolean;
  suppressedByPriority: boolean;
}

export type ArbitrationContext = {
  tradeId: string;
  userId: string;
  accountType: 'DEMO' | 'LIVE';
  engineCode: string;
};

@Injectable()
export class ExitArbitrationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExitArbitrationService.name);
  private unsubscribeClosed: (() => void) | null = null;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(ExitArbitrationDecisionEntity)
    private readonly decisions: Repository<ExitArbitrationDecisionEntity>,
    @InjectRepository(EngineCloseIntentEntity)
    private readonly closeIntents: Repository<EngineCloseIntentEntity>,
    private readonly execution: ExecutionService,
    private readonly ownership: EngineOwnershipGuard,
    private readonly eventBus: DomainEventBus,
  ) {}

  onModuleInit(): void {
    // Broker-confirmed terminal state from ANY path (reconciliation resolves
    // a provider-observed close) converges the intent to CONFIRMED.
    this.unsubscribeClosed = this.eventBus.subscribe(DomainEventType.TRADE_CLOSED, (event) => {
      const tradeId = (event.payload as { tradeId?: unknown } | undefined)?.tradeId;
      if (typeof tradeId === 'string' && tradeId.length > 0) {
        void this.markConfirmed(tradeId).catch((error) => {
          this.logger.warn(`close-intent confirm on trade.closed contained: ${String(error)}`);
        });
      }
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeClosed?.();
    this.unsubscribeClosed = null;
  }

  /**
   * Arbitrate + durably record + (when enabled) dispatch the single winning
   * close. Safe to call repeatedly (tick loops, restarts, overlapping
   * sources): same-second re-raises return the existing decision, and the
   * dispatch lease is claimed atomically so exactly one caller dispatches.
   */
  async arbitrateAndClose(
    context: ArbitrationContext,
    candidates: ExitCandidate[],
    request: ExitDispatchRequest,
  ): Promise<CoordinatedArbitration> {
    const result = arbitrateExits(context.tradeId, candidates);
    const winnerPriority = sourcePriority(result.winner.source);
    const now = new Date(request.nowMs ?? result.winner.raisedAtMs);

    // 1. Trade truth — fail-closed: arbitration never invents a trade.
    const trade = await this.execution.findTradeById(context.tradeId);
    if (!trade) {
      throw new ConflictException(
        `exit arbitration for trade ${context.tradeId}: trade not found (fail-closed)`,
      );
    }

    // 2. Durable authority at the dispatch boundary: owner + account type
    //    read from durable trade/connection truth, never from the caller's
    //    say-so (a DEMO coordinator can never close a LIVE trade).
    await this.assertTradeAuthority(context, trade);

    // 3. Engine ownership (I4).
    const tradeEngineCode = (trade as { engineCode?: string | null }).engineCode ?? null;
    this.ownership.assertEngineOwnsTrade(this.asEngineCode(context.engineCode), {
      id: trade.id,
      engineCode: tradeEngineCode,
    });

    const tradeTerminal = !OPEN_LIKE_STATUSES.includes(trade.status);

    // 4. Append-only decision evidence — idempotent per (trade, second).
    const newlyRecorded = await this.recordDecision(context, result);

    // 5. One authoritative close intent per trade + ATOMIC dispatch claim.
    const outcome = await this.coordinateIntent(
      context,
      result,
      winnerPriority,
      trade,
      request,
      now,
    );

    // 6. Coordinator-owned close dispatch — only by the caller that won the
    //    lease, with the PERSISTED winner facts (never a losing caller's).
    let closeIntent = this.publicIntent(outcome, tradeTerminal);
    if (outcome.claimed) {
      closeIntent = await this.dispatchWinningClose(
        context,
        trade,
        outcome.intent,
        request,
        tradeTerminal,
      );
    }
    return { ...result, newlyRecorded, closeIntent };
  }

  /**
   * Converge a close intent from an OBSERVED terminal trade state (restart
   * safety: independent of trade.closed event delivery). CONFIRMED only when
   * the trade is broker-confirmed CLOSED; ABANDONED when nothing was ever
   * open; any other state leaves the intent untouched.
   */
  async observeTerminalAndConverge(
    tradeId: string,
  ): Promise<'CONFIRMED' | 'ABANDONED' | 'UNCHANGED'> {
    const trade = await this.execution.findTradeById(tradeId).catch(() => null);
    if (!trade) return 'UNCHANGED';
    if (trade.status === TradeStatus.CLOSED) {
      await this.markConfirmed(tradeId);
      return 'CONFIRMED';
    }
    if (NOTHING_TO_CLOSE_STATUSES.includes(trade.status)) {
      await this.markAbandoned(tradeId);
      return 'ABANDONED';
    }
    return 'UNCHANGED';
  }

  /**
   * Evidence-only arbitration (SHADOW paths / diagnostics). Same decision-id
   * semantics; never touches the close intent, never dispatches.
   */
  async arbitrateAndRecord(
    context: ArbitrationContext,
    candidates: ExitCandidate[],
  ): Promise<PersistedArbitration> {
    const result = arbitrateExits(context.tradeId, candidates);
    const newlyRecorded = await this.recordDecision(context, result);
    return { ...result, newlyRecorded };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private asEngineCode(code: string): EngineCode {
    // Fail-closed: unknown codes are rejected by the ownership guard anyway.
    return isEngineCode(code) ? code : 'STANDARD_AI';
  }

  /**
   * Durable authority (re-review P0): the trade belongs to the coordinating
   * user, and the trade's broker connection has the coordinating account
   * type. Read from the database, never from the request context alone.
   */
  private async assertTradeAuthority(context: ArbitrationContext, trade: Trade): Promise<void> {
    if (trade.userId !== context.userId) {
      throw new ConflictException(
        `exit arbitration for trade ${context.tradeId}: trade owner ${trade.userId} does not match coordinating user ${context.userId} (fail-closed)`,
      );
    }
    const rows: Array<{ account_type: string }> = await this.dataSource.query(
      `SELECT account_type FROM broker.broker_connections WHERE id = $1`,
      [trade.brokerConnectionId],
    );
    const durableAccountType = rows[0]?.account_type;
    if (durableAccountType !== context.accountType) {
      throw new ConflictException(
        `exit arbitration for trade ${context.tradeId}: durable account type ${String(durableAccountType)} does not match coordinating account type ${context.accountType} (DEMO/LIVE isolation, fail-closed)`,
      );
    }
  }

  private async recordDecision(
    context: ArbitrationContext,
    result: ExitArbitrationResult,
  ): Promise<boolean> {
    const basis = result.winner.netProfitBasis ?? result.suppressed[0]?.netProfitBasis ?? {};
    try {
      const saved = await this.decisions.save(
        this.decisions.create({
          decisionId: result.decisionId,
          tradeId: context.tradeId,
          userId: context.userId,
          accountType: context.accountType,
          engineCode: context.engineCode,
          winnerSource: result.winner.source,
          suppressedSources: result.suppressed.map((c) => c.source),
          netProfitBasis: {
            winnerRationale: result.winner.rationale,
            ...basis,
          },
          decidedAt: new Date(result.winner.raisedAtMs),
          // Durable recording time is set explicitly — never dependent on
          // an implicit database default (re-review: real-schema contract).
          recordedAt: new Date(),
        }),
      );
      return Boolean(saved);
    } catch (error) {
      // Unique violation (same-second re-raise by any source) → idempotent no-op.
      if (this.isUniqueViolation(error)) {
        return false;
      }
      // Unknown persistence failure must NOT silently swallow arbitration:
      // re-raise so the caller fails closed instead of double-dispatching.
      throw new ConflictException(
        `exit arbitration for trade ${context.tradeId} could not be recorded: ${String(error)}`,
      );
    }
  }

  /**
   * Locked coordination: read the intent under pessimistic_write, apply the
   * priority rules, and — when this caller may dispatch — transition the
   * intent to DISPATCHED inside the SAME transaction. The lease is therefore
   * atomic: a second overlapping caller blocks on the row lock, then observes
   * a fresh DISPATCHED intent and is suppressed.
   */
  private async coordinateIntent(
    context: ArbitrationContext,
    result: ExitArbitrationResult,
    winnerPriority: number,
    trade: Trade,
    request: ExitDispatchRequest,
    now: Date,
  ): Promise<ClaimedIntent> {
    const raise: EngineCloseIntentRaise = {
      source: result.winner.source,
      priority: winnerPriority,
      raisedAtMs: result.winner.raisedAtMs,
      rationale: result.winner.rationale,
      decisionId: result.decisionId,
    };
    const nothingToClose = NOTHING_TO_CLOSE_STATUSES.includes(trade.status);

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EngineCloseIntentEntity);
      // Serialize concurrent FIRST raisers too: a row lock cannot protect a
      // row that does not exist yet, so the trade-scoped advisory transaction
      // lock (engine-concurrency precedent) makes every raiser for this trade
      // wait its turn. The first creates + claims; the rest then observe the
      // fresh DISPATCHED intent under the row lock and are suppressed — no
      // spurious conflicts, no duplicate dispatch.
      await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `engine-close-intent:${context.tradeId}`,
      ]);
      const intent = await repo
        .createQueryBuilder('i')
        .setLock('pessimistic_write')
        .where('i.tradeId = :tradeId', { tradeId: context.tradeId })
        .getOne();

      if (!intent) {
        const created = repo.create({
          tradeId: context.tradeId,
          userId: context.userId,
          accountType: context.accountType,
          engineCode: context.engineCode,
          winnerSource: result.winner.source,
          winnerPriority,
          decisionId: result.decisionId,
          state:
            trade.status === TradeStatus.CLOSED
              ? 'CONFIRMED'
              : nothingToClose
                ? 'ABANDONED'
                : 'RAISED',
          attempts: 0,
          raiseHistory: [raise],
          lastRaisedAt: now,
          dispatchedAt: null,
          confirmedAt: trade.status === TradeStatus.CLOSED ? now : null,
          closeReason: request.closeReason,
          createdAt: now,
          updatedAt: now,
        });
        try {
          await repo.save(created);
          // A brand-new RAISED intent may be claimed immediately by its
          // creator when dispatch is enabled and the trade is still open.
          const claimed = this.claimLeaseIfPermitted(created, request, now);
          if (claimed) await repo.save(created);
          return { intent: created, claimed, suppressedByPriority: false };
        } catch (error) {
          if (this.isUniqueViolation(error)) {
            // Concurrent first-raise won the insert race: fail closed for
            // this pass; the next monitoring pass re-coordinates.
            throw new ConflictException(
              `close intent for trade ${context.tradeId}: concurrent first raise (retry next pass)`,
            );
          }
          throw error;
        }
      }

      intent.raiseHistory = [...intent.raiseHistory, raise].slice(-MAX_RAISE_HISTORY);
      intent.lastRaisedAt = now;
      intent.decisionId = result.decisionId;

      if (trade.status === TradeStatus.CLOSED && intent.state !== 'CONFIRMED') {
        // Broker-confirmed terminal state observed on a later pass.
        intent.state = 'CONFIRMED';
        intent.confirmedAt = now;
        intent.updatedAt = now;
        await repo.save(intent);
        return { intent, claimed: false, suppressedByPriority: false };
      }
      if (nothingToClose && intent.state !== 'ABANDONED') {
        // Rejected/cancelled trade: there is nothing to close — never CONFIRMED.
        intent.state = 'ABANDONED';
        intent.updatedAt = now;
        await repo.save(intent);
        return { intent, claimed: false, suppressedByPriority: false };
      }

      let suppressedByPriority = false;
      if (intent.state !== 'CONFIRMED' && intent.state !== 'ABANDONED') {
        const inFlight = this.isInFlight(intent, now);
        if (inFlight && intent.winnerPriority <= winnerPriority) {
          // A FRESH in-flight dispatch already owned by an equal-or-more-
          // protective authority — this raise is suppressed (no retry storm,
          // no duplicate dispatch).
          suppressedByPriority = true;
        } else if (intent.winnerPriority > winnerPriority) {
          // Upgrade toward a MORE protective source (e.g. protective stop
          // raised after a harvest intent) — the persisted winner/reason
          // become what the coordinator dispatches.
          intent.winnerSource = result.winner.source;
          intent.winnerPriority = winnerPriority;
          intent.closeReason = request.closeReason;
        } else if (intent.state === 'RAISED' && !inFlight) {
          // Equal-priority re-raise on a never-dispatched intent (SHADOW
          // raise, or dispatch was disabled at the time): the current
          // raise's reason is the persisted one.
          intent.closeReason = request.closeReason;
        }
      }

      const claimed = suppressedByPriority
        ? false
        : this.claimLeaseIfPermitted(intent, request, now);
      intent.updatedAt = now;
      await repo.save(intent);
      return { intent, claimed, suppressedByPriority };
    });
  }

  private isInFlight(intent: EngineCloseIntentEntity, now: Date): boolean {
    return (
      intent.state === 'DISPATCHED' &&
      intent.dispatchedAt !== null &&
      now.getTime() - intent.dispatchedAt.getTime() < ENGINE_CLOSE_RETRY_GRACE_MS
    );
  }

  /**
   * ATOMIC LEASE CLAIM — must be called while the intent row is locked.
   * Returns true when this caller transitioned the intent to DISPATCHED.
   */
  private claimLeaseIfPermitted(
    intent: EngineCloseIntentEntity,
    request: ExitDispatchRequest,
    now: Date,
  ): boolean {
    if (!request.dispatchEnabled) return false;
    if (intent.state === 'CONFIRMED' || intent.state === 'ABANDONED') return false;
    if (this.isInFlight(intent, now)) return false;
    // RAISED, or a STALE DISPATCHED intent (crash / failed attempt beyond the
    // grace window): the coordinated RETRY path.
    intent.state = 'DISPATCHED';
    intent.attempts += 1;
    intent.dispatchedAt = now;
    intent.updatedAt = now;
    return true;
  }

  private publicIntent(
    outcome: ClaimedIntent,
    tradeTerminal: boolean,
  ): CoordinatedArbitration['closeIntent'] {
    return {
      state: outcome.intent.state,
      winnerSource: outcome.intent.winnerSource,
      attempts: outcome.intent.attempts,
      dispatched: outcome.claimed,
      suppressedByPriority: outcome.suppressedByPriority,
      tradeTerminal,
    };
  }

  /**
   * Coordinator-owned dispatch of the winning close (outside any DB tx —
   * never hold a transaction across a broker call). Uses the PERSISTED
   * winner source and close reason of the claimed intent.
   */
  private async dispatchWinningClose(
    context: ArbitrationContext,
    trade: Trade,
    intent: EngineCloseIntentEntity,
    request: ExitDispatchRequest,
    tradeTerminal: boolean,
  ): Promise<CoordinatedArbitration['closeIntent']> {
    const closeReason = (intent.closeReason ?? request.closeReason) as TradeCloseReason;
    const trigger = {
      ...(request.trigger ?? {}),
      decisionSignalId: intent.decisionId,
      winnerSource: intent.winnerSource,
    } as unknown as Parameters<ExecutionService['closeTrade']>[3];

    const asIntent = (state: EngineCloseIntentState): CoordinatedArbitration['closeIntent'] => ({
      state,
      winnerSource: intent.winnerSource,
      attempts: intent.attempts,
      dispatched: true,
      suppressedByPriority: false,
      tradeTerminal,
    });

    try {
      const closed = await this.execution.closeTrade(
        trade.id,
        context.userId,
        closeReason,
        trigger,
      );
      // CONFIRMED only from an observed CLOSED terminal state. A null
      // result, an OPEN/RECONCILIATION_PENDING trade or any non-terminal
      // outcome keeps the intent DISPATCHED (uncertain — next pass re-checks).
      if (closed && closed.status === TradeStatus.CLOSED) {
        await this.markConfirmed(context.tradeId);
        return asIntent('CONFIRMED');
      }
      if (closed && NOTHING_TO_CLOSE_STATUSES.includes(closed.status)) {
        await this.markAbandoned(context.tradeId);
        return asIntent('ABANDONED');
      }
      return asIntent('DISPATCHED');
    } catch (error) {
      // Contained: re-read durable trade truth before converging. A competing
      // path may have closed the trade (→ CONFIRMED) or proven nothing was
      // ever open (→ ABANDONED); anything else stays DISPATCHED and the next
      // monitoring pass retries safely after the grace window.
      const current = await this.execution.findTradeById(context.tradeId).catch(() => null);
      if (current && current.status === TradeStatus.CLOSED) {
        await this.markConfirmed(context.tradeId);
        return asIntent('CONFIRMED');
      }
      if (current && NOTHING_TO_CLOSE_STATUSES.includes(current.status)) {
        await this.markAbandoned(context.tradeId);
        return asIntent('ABANDONED');
      }
      this.logger.warn(
        `coordinated close for trade ${context.tradeId} contained (state stays DISPATCHED): ${String(error)}`,
      );
      return asIntent('DISPATCHED');
    }
  }

  private async markConfirmed(tradeId: string): Promise<void> {
    await this.closeIntents
      .createQueryBuilder()
      .update(EngineCloseIntentEntity)
      .set({ state: 'CONFIRMED', confirmedAt: new Date(), updatedAt: new Date() })
      .where('trade_id = :tradeId AND state <> :confirmed', {
        tradeId,
        confirmed: 'CONFIRMED',
      })
      .execute();
  }

  private async markAbandoned(tradeId: string): Promise<void> {
    await this.closeIntents
      .createQueryBuilder()
      .update(EngineCloseIntentEntity)
      .set({ state: 'ABANDONED', updatedAt: new Date() })
      .where('trade_id = :tradeId AND state NOT IN (:...terminal)', {
        tradeId,
        terminal: ['CONFIRMED', 'ABANDONED'],
      })
      .execute();
  }

  private isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string; detail?: string };
    return e?.code === '23505' || e?.code === '23P01' || String(error).includes('duplicate key');
  }

  /** Diagnostic: count of decisions per engine for an owner scope (status endpoint). */
  async decisionCounts(
    userId: string,
    accountType: 'DEMO' | 'LIVE',
  ): Promise<Record<string, number>> {
    const rows = await this.decisions
      .createQueryBuilder('d')
      .select('d.engineCode', 'engineCode')
      .addSelect('COUNT(*)', 'count')
      .where('d.userId = :userId AND d.accountType = :accountType', { userId, accountType })
      .groupBy('d.engineCode')
      .getRawMany();
    const out: Record<string, number> = {};
    for (const row of rows) out[row.engineCode] = Number(row.count);
    return out;
  }

  /** Diagnostic: close-intent coordination state counts for an owner scope. */
  async closeIntentCounts(
    userId: string,
    accountType: 'DEMO' | 'LIVE',
  ): Promise<Record<string, number>> {
    const rows = await this.closeIntents
      .createQueryBuilder('i')
      .select('i.state', 'state')
      .addSelect('COUNT(*)', 'count')
      .where('i.userId = :userId AND i.accountType = :accountType', { userId, accountType })
      .groupBy('i.state')
      .getRawMany();
    const out: Record<string, number> = {};
    for (const row of rows) out[row.state] = Number(row.count);
    return out;
  }
}
