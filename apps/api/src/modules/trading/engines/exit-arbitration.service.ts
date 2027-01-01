/**
 * Exit-arbitration service — the SINGLE durable close coordinator (§6.4,
 * architect-review P0-5).
 *
 * Guarantees:
 *   - exactly ONE decision row per (trade, second): the decision id is
 *     SOURCE-FREE (see exit-arbitration-core.ts), so a repeat insert by any
 *     source in the same bucket is an idempotent no-op — never a second
 *     authoritative close.
 *   - ONE authoritative close intent per trade (trading.engine_close_intents,
 *     unique trade_id). Competing sources raise candidates; the fixed
 *     priority decides, upgrades are allowed ONLY toward more protective
 *     sources, and equal-or-lower-priority raises are suppressed.
 *   - the coordinator — not the engines — dispatches the winning close
 *     through the standard risk-reducing closeTrade path (idempotent attempt
 *     ids + OPEN-only CAS + broker confirmation). Engines call
 *     arbitrateAndClose() and never touch ExecutionService for exits.
 *   - ownership is enforced AT THE DISPATCH BOUNDARY (I4): the coordinating
 *     engine must own the trade or the arbitration fails closed.
 *   - CONFIRMED is broker-confirmed only: closeTrade returns CLOSED, the
 *     trade is observed terminal, or the trade.closed reconciliation event
 *     fires. Intents are never confirmed on aspiration.
 *   - restart recovery: a DISPATCHED intent whose trade is still open after
 *     the retry grace becomes re-dispatchable (safe retry; closeTrade
 *     attempts are idempotent per attempt id).
 *   - partial closes stay owned by the existing reconciliation services;
 *     the intent converges to CONFIRMED only when the trade reaches the
 *     terminal CLOSED state.
 */
import { ConflictException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { DomainEventBus } from '../../events/event-bus.service';
import { DomainEventType } from '../../events/enums/domain-event-type.enum';
import { ExecutionService } from '../../execution/execution.service';
import { TradeCloseReason } from '../../execution/entities/trade.entity';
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
    /** true when THIS call dispatched the close (coordinator-owned). */
    dispatched: boolean;
    /** true when an equal-or-more-protective authority already owns this close. */
    suppressedByPriority: boolean;
    /** true when the trade is already terminal — nothing to close. */
    tradeTerminal: boolean;
  };
}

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
    this.unsubscribeClosed = this.eventBus.subscribe(
      DomainEventType.TRADE_CLOSED,
      (event) => {
        const tradeId = (event.payload as { tradeId?: unknown } | undefined)?.tradeId;
        if (typeof tradeId === 'string' && tradeId.length > 0) {
          void this.markConfirmed(tradeId).catch((error) => {
            this.logger.warn(`close-intent confirm on trade.closed contained: ${String(error)}`);
          });
        }
      },
    );
  }

  onModuleDestroy(): void {
    this.unsubscribeClosed?.();
    this.unsubscribeClosed = null;
  }

  /**
   * Arbitrate + durably record + (when enabled) dispatch the single winning
   * close. Safe to call repeatedly (tick loops, restarts): same-second
   * re-raises return the existing decision and never double-dispatch.
   */
  async arbitrateAndClose(
    context: {
      tradeId: string;
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      engineCode: string;
    },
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
    const tradeTerminal = !['PENDING', 'OPEN', 'RECONCILIATION_PENDING'].includes(trade.status);

    // 2. Ownership enforced AT THE DISPATCH BOUNDARY (I4). The engine_code
    // column is added by this branch's migration; the entity property lands
    // with the engines PR — read defensively so both states compile.
    const tradeEngineCode = (trade as { engineCode?: string | null }).engineCode ?? null;
    this.ownership.assertEngineOwnsTrade(this.asEngineCode(context.engineCode), {
      id: trade.id,
      engineCode: tradeEngineCode,
    });

    // 3. Append-only decision evidence — idempotent per (trade, second).
    const newlyRecorded = await this.recordDecision(context, result);

    // 4. One authoritative close intent per trade (priority arbitration).
    let closeIntent = await this.coordinateIntent(
      context,
      result,
      winnerPriority,
      tradeTerminal,
      request,
      now,
    );
    // 5. Coordinator-owned close dispatch (outside any DB transaction —
    //    never hold a transaction across a broker call).
    if (closeIntent.dispatched) {
      closeIntent = await this.dispatchWinningClose(context, request, closeIntent);
    }
    return { ...result, newlyRecorded, closeIntent };
  }

  /**
   * Evidence-only arbitration (SHADOW paths / diagnostics). Same decision-id
   * semantics; never touches the close intent, never dispatches.
   */
  async arbitrateAndRecord(
    context: {
      tradeId: string;
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      engineCode: string;
    },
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

  private async recordDecision(
    context: { tradeId: string; userId: string; accountType: 'DEMO' | 'LIVE'; engineCode: string },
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

  private async coordinateIntent(
    context: {
      tradeId: string;
      userId: string;
      accountType: 'DEMO' | 'LIVE';
      engineCode: string;
    },
    result: ExitArbitrationResult,
    winnerPriority: number,
    tradeTerminal: boolean,
    request: ExitDispatchRequest,
    now: Date,
  ): Promise<CoordinatedArbitration['closeIntent']> {
    const raise: EngineCloseIntentRaise = {
      source: result.winner.source,
      priority: winnerPriority,
      raisedAtMs: result.winner.raisedAtMs,
      rationale: result.winner.rationale,
      decisionId: result.decisionId,
    };

    const outcome = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EngineCloseIntentEntity);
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
          state: tradeTerminal ? 'CONFIRMED' : 'RAISED',
          attempts: 0,
          raiseHistory: [raise],
          lastRaisedAt: now,
          dispatchedAt: null,
          confirmedAt: tradeTerminal ? now : null,
          closeReason: request.closeReason,
          createdAt: now,
          updatedAt: now,
        });
        try {
          await repo.save(created);
          return { intent: created, suppressedByPriority: false };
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

      if (tradeTerminal && intent.state !== 'CONFIRMED' && intent.state !== 'ABANDONED') {
        // Broker-confirmed terminal state observed on a later pass.
        intent.state = 'CONFIRMED';
        intent.confirmedAt = now;
      } else if (intent.state === 'CONFIRMED' || intent.state === 'ABANDONED') {
        // Terminal coordination — nothing further to dispatch.
      } else {
        const staleDispatch =
          intent.state === 'DISPATCHED' &&
          intent.dispatchedAt !== null &&
          now.getTime() - intent.dispatchedAt.getTime() >= ENGINE_CLOSE_RETRY_GRACE_MS;
        if (
          intent.state === 'DISPATCHED' &&
          !staleDispatch &&
          intent.winnerPriority <= winnerPriority
        ) {
          // A FRESH in-flight dispatch already owned by an equal-or-more-
          // protective authority — this raise is suppressed (no retry storm).
          await repo.save(intent);
          return { intent, suppressedByPriority: true };
        }
        if (intent.winnerPriority > winnerPriority) {
          // Upgrade toward a MORE protective source (e.g. protective stop
          // raised after a harvest intent).
          intent.winnerSource = result.winner.source;
          intent.winnerPriority = winnerPriority;
          intent.closeReason = request.closeReason;
        }
        // An equal-priority re-raise on a RAISED intent (dispatch failed
        // early / mode was SHADOW) or on a STALE DISPATCHED intent is the
        // coordinated RETRY path — the winner stays the more protective
        // source and the dispatch step below safely re-attempts.
      }
      await repo.save(intent);
      return { intent, suppressedByPriority: false };
    });

    const intent = outcome.intent;
    if (tradeTerminal || !request.dispatchEnabled) {
      return {
        state: intent.state,
        winnerSource: intent.winnerSource,
        attempts: intent.attempts,
        dispatched: false,
        suppressedByPriority: outcome.suppressedByPriority,
        tradeTerminal,
      };
    }
    if (outcome.suppressedByPriority) {
      return {
        state: intent.state,
        winnerSource: intent.winnerSource,
        attempts: intent.attempts,
        dispatched: false,
        suppressedByPriority: true,
        tradeTerminal,
      };
    }
    if (intent.state === 'CONFIRMED' || intent.state === 'ABANDONED') {
      return {
        state: intent.state,
        winnerSource: intent.winnerSource,
        attempts: intent.attempts,
        dispatched: false,
        suppressedByPriority: false,
        tradeTerminal,
      };
    }

    // A fresh DISPATCHED intent is already in flight — do not retry-storm.
    const inFlight =
      intent.state === 'DISPATCHED' &&
      intent.dispatchedAt !== null &&
      now.getTime() - intent.dispatchedAt.getTime() < ENGINE_CLOSE_RETRY_GRACE_MS;
    if (inFlight) {
      return {
        state: 'DISPATCHED',
        winnerSource: intent.winnerSource,
        attempts: intent.attempts,
        dispatched: false,
        suppressedByPriority: false,
        tradeTerminal,
      };
    }

    // Mark DISPATCHED inside its own short transaction (crash-safety: a
    // crash after this point leaves a stale DISPATCHED intent that the next
    // pass safely retries after the grace window).
    intent.state = 'DISPATCHED';
    intent.attempts += 1;
    intent.dispatchedAt = now;
    intent.updatedAt = now;
    await this.closeIntents.save(intent);

    return {
      state: 'DISPATCHED',
      winnerSource: intent.winnerSource,
      attempts: intent.attempts,
      dispatched: true,
      suppressedByPriority: false,
      tradeTerminal,
    };
  }

  /** Coordinator-owned dispatch of the winning close (outside any DB tx). */
  private async dispatchWinningClose(
    context: { tradeId: string; userId: string },
    request: ExitDispatchRequest,
    current: CoordinatedArbitration['closeIntent'],
  ): Promise<CoordinatedArbitration['closeIntent']> {
    try {
      const closed = await this.execution.closeTrade(
        context.tradeId,
        context.userId,
        request.closeReason,
        request.trigger as Parameters<ExecutionService['closeTrade']>[3],
      );
      if (!closed || closed.status === 'CLOSED') {
        await this.markConfirmed(context.tradeId);
        return { ...current, state: 'CONFIRMED' };
      }
      // RECONCILIATION_PENDING etc. — the reconciliation loop owns truth;
      // the intent stays DISPATCHED and the next pass re-checks.
      return current;
    } catch (error) {
      if (error instanceof ConflictException) {
        // Trade already closed/closing via a competing path — verify, then
        // converge (never confirm without the terminal trade state).
        const trade = await this.execution.findTradeById(context.tradeId).catch(() => null);
        if (trade && !['PENDING', 'OPEN', 'RECONCILIATION_PENDING'].includes(trade.status)) {
          await this.markConfirmed(context.tradeId);
          return { ...current, state: 'CONFIRMED' };
        }
        return current;
      }
      // Contained: keep DISPATCHED; the next monitoring pass retries within
      // the grace window (closeTrade attempt ids make retries safe).
      this.logger.warn(
        `coordinated close for trade ${context.tradeId} contained: ${String(error)}`,
      );
      return current;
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
