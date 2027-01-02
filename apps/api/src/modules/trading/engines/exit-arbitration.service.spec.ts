/**
 * Exit arbitration coordinator (P0-5) — unit matrix over the durable
 * trade-level close coordination:
 *   - one authoritative intent per trade, coordinator-owned dispatch
 *   - source-free decision ids: same-second competing raises are idempotent
 *   - priority upgrades ONLY toward more protective sources; equal/lower suppressed
 *   - ownership enforced at the dispatch boundary
 *   - CONFIRMED only on broker-confirmed terminal state; SHADOW never dispatches
 *   - restart/in-flight retry grace
 */
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ExitArbitrationService } from './exit-arbitration.service';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import type { EngineCloseIntentEntity } from './entities/engine-close-intent.entity';
import type { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import { TradeCloseReason, TradeStatus } from '../../execution/entities/trade.entity';

class MemoryDb {
  readonly intents = new Map<string, EngineCloseIntentEntity>();
  readonly decisions = new Map<string, ExitArbitrationDecisionEntity>();
  private seq = 0;

  private uniqueIfDuplicate(): void {
    const err = new Error('duplicate key value violates unique constraint') as Error & {
      code?: string;
    };
    err.code = '23505';
    throw err;
  }

  manager() {
    return { getRepository: () => this.intentRepo(), query: async () => [] };
  }

  intentRepo() {
    return {
      create: (x: Partial<EngineCloseIntentEntity>) => x as EngineCloseIntentEntity,
      createQueryBuilder: () => {
        const b = {
          lockedTradeId: null as string | null,
          setLock: () => b,
          where: (_frag: string, params: { tradeId: string }) => {
            b.lockedTradeId = params.tradeId;
            return b;
          },
          getOne: async () =>
            b.lockedTradeId ? (this.intents.get(b.lockedTradeId) ?? null) : null,
        };
        return b;
      },
      save: async (e: Partial<EngineCloseIntentEntity>) => {
        if (!e.id) {
          if (this.intents.has(e.tradeId as string)) this.uniqueIfDuplicate();
          e.id = 'intent-' + ++this.seq;
          e.createdAt = new Date();
        }
        e.updatedAt = new Date();
        this.intents.set(e.tradeId as string, e as EngineCloseIntentEntity);
        return e as EngineCloseIntentEntity;
      },
    };
  }

  decisionsRepo() {
    return {
      create: (x: Partial<ExitArbitrationDecisionEntity>) => x as ExitArbitrationDecisionEntity,
      save: async (e: Partial<ExitArbitrationDecisionEntity>) => {
        for (const d of this.decisions.values()) {
          if (d.decisionId === e.decisionId) this.uniqueIfDuplicate();
        }
        e.id = 'decision-' + ++this.seq;
        this.decisions.set(e.id, e as ExitArbitrationDecisionEntity);
        return e as ExitArbitrationDecisionEntity;
      },
      createQueryBuilder: () => {
        const b = {
          select: () => b,
          addSelect: () => b,
          where: () => b,
          groupBy: () => b,
          getRawMany: async () => [] as Array<{ engineCode: string; count: string }>,
        };
        return b;
      },
    };
  }

  closeIntentsRepo() {
    return {
      save: async (e: Partial<EngineCloseIntentEntity>) => {
        this.intents.set(e.tradeId as string, e as EngineCloseIntentEntity);
        return e as EngineCloseIntentEntity;
      },
      createQueryBuilder: () => {
        const b = {
          patch: null as Record<string, unknown> | null,
          params: null as { tradeId?: string; confirmed?: string } | null,
          update: () => b,
          set: (patch: Record<string, unknown>) => {
            b.patch = patch;
            return b;
          },
          where: (_frag: string, params: { tradeId?: string; confirmed?: string }) => {
            b.params = params;
            return b;
          },
          execute: async () => {
            const row = b.params?.tradeId ? this.intents.get(b.params.tradeId) : undefined;
            if (!row || row.state === 'CONFIRMED') return { affected: 0 };
            Object.assign(row, b.patch);
            return { affected: 1 };
          },
        };
        return b;
      },
    };
  }
}

function makeService(db: MemoryDb, trade: Record<string, unknown>, closeBehavior?: () => unknown) {
  const execution = {
    findTradeById: jest.fn(async () => trade),
    closeTrade: jest.fn(closeBehavior ?? (async () => ({ status: TradeStatus.CLOSED }))),
  };
  const eventBus = { subscribe: jest.fn(() => () => undefined) };
  const dataSource = {
    transaction: async (cb: (m: unknown) => unknown) => cb(db.manager()),
    // Durable account-type truth for the trade's broker connection.
    query: jest.fn(async () => [{ account_type: 'DEMO' }]),
  };
  const service = new ExitArbitrationService(
    dataSource as never,
    db.decisionsRepo() as never,
    db.closeIntentsRepo() as never,
    execution as never,
    new EngineOwnershipGuard(),
    eventBus as never,
  );
  return { service, execution, dataSource };
}

const CTX = {
  tradeId: 'trade-1',
  userId: 'user-1',
  accountType: 'DEMO' as const,
  engineCode: 'RAPID_SCALPING',
};
const OPEN_RSE_TRADE = {
  id: 'trade-1',
  userId: 'user-1',
  brokerConnectionId: 'conn-1',
  status: TradeStatus.OPEN,
  engineCode: 'RAPID_SCALPING',
};
const BASE_REQUEST = {
  dispatchEnabled: true,
  closeReason: TradeCloseReason.AI_CLOSE_SIGNAL,
};

describe('exit arbitration coordinator (durable trade-level close coordination, P0-5)', () => {
  it('first raise creates the intent, dispatches ONCE (coordinator-owned), confirms on broker CLOSED', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE);
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'net target reached' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(out.closeIntent.dispatched).toBe(true);
    expect(out.closeIntent.state).toBe('CONFIRMED');
    expect(out.closeIntent.attempts).toBe(1);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
    expect(execution.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      expect.objectContaining({
        decisionSignalId: expect.any(String),
        winnerSource: 'ENGINE_HARVEST',
      }),
    );
    // Exactly one decision row for the (trade, second) bucket.
    expect(db.decisions.size).toBe(1);
  });

  it('same-second competing raise is idempotent: ONE decision row, no second dispatch, no second order', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE);
    await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'harvest' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    const second = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_400, rationale: 'harvest re-raise' }],
      { ...BASE_REQUEST, nowMs: 10_400 },
    );
    // Source-free decision ids: the same (trade, second) bucket is ONE row.
    expect(db.decisions.size).toBe(1);
    expect(second.newlyRecorded).toBe(false);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
    expect(second.closeIntent.state).toBe('CONFIRMED');
  });

  it('a MORE protective source upgrades the winner; an equal-or-lower source is suppressed', async () => {
    const db = new MemoryDb();
    // First dispatch does NOT close (reconciliation pending) — the in-flight
    // grace must hold the line for a fresh DISPATCHED intent.
    const { service, execution } = makeService(db, OPEN_RSE_TRADE, async () => ({
      status: TradeStatus.RECONCILIATION_PENDING,
    }));
    const first = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'harvest' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(first.closeIntent.state).toBe('DISPATCHED');
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);

    // Higher-priority APG_PROTECTIVE raise in the same second: the intent
    // winner upgrades, but the fresh in-flight dispatch is NOT retried.
    const upgraded = await service.arbitrateAndClose(
      CTX,
      [{ source: 'APG_PROTECTIVE', raisedAtMs: 10_300, rationale: 'protective' }],
      { ...BASE_REQUEST, nowMs: 10_300 },
    );
    expect(upgraded.closeIntent.winnerSource).toBe('APG_PROTECTIVE');
    expect(upgraded.closeIntent.dispatched).toBe(false);
    expect(upgraded.closeIntent.suppressedByPriority).toBe(false);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);

    // Lower-priority harvest re-raise is suppressed by the protective winner.
    const suppressed = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_600, rationale: 'harvest again' }],
      { ...BASE_REQUEST, nowMs: 10_600 },
    );
    expect(suppressed.closeIntent.suppressedByPriority).toBe(true);
    expect(suppressed.closeIntent.dispatched).toBe(false);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
  });

  it('ownership is enforced at the dispatch boundary (I4): another engine never closes the trade', async () => {
    const db = new MemoryDb();
    const eseTrade = { ...OPEN_RSE_TRADE, engineCode: 'EXTENDED_SCALPING' };
    const { service, execution } = makeService(db, eseTrade);
    await expect(
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
        BASE_REQUEST,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(execution.closeTrade).not.toHaveBeenCalled();
    // STANDARD_AI may manage legacy NULL rows.
    const legacyTrade = { ...OPEN_RSE_TRADE, engineCode: null };
    const { service: stdService, execution: stdExecution } = makeService(db, legacyTrade);
    const out = await stdService.arbitrateAndClose(
      { ...CTX, engineCode: 'STANDARD_AI' },
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      BASE_REQUEST,
    );
    expect(out.closeIntent.dispatched).toBe(true);
    expect(stdExecution.closeTrade).toHaveBeenCalledTimes(1);
  });

  it('a terminal trade converges the intent to CONFIRMED without dispatching', async () => {
    const db = new MemoryDb();
    const closedTrade = { ...OPEN_RSE_TRADE, status: TradeStatus.CLOSED };
    const { service, execution } = makeService(db, closedTrade);
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      BASE_REQUEST,
    );
    expect(out.closeIntent.tradeTerminal).toBe(true);
    expect(out.closeIntent.dispatched).toBe(false);
    expect(out.closeIntent.state).toBe('CONFIRMED');
    expect(execution.closeTrade).not.toHaveBeenCalled();
  });

  it('SHADOW (dispatchEnabled=false) records evidence + intent but never dispatches', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE);
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'shadow' }],
      { ...BASE_REQUEST, dispatchEnabled: false, nowMs: 10_000 },
    );
    expect(out.closeIntent.dispatched).toBe(false);
    expect(out.closeIntent.state).toBe('RAISED');
    expect(execution.closeTrade).not.toHaveBeenCalled();
    expect(db.decisions.size).toBe(1);
  });

  it('a competing close observed via ConflictException converges to CONFIRMED only when the trade is terminal', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE, async () => {
      throw new ConflictException('Trade is not in OPEN state');
    });
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    // The conflicting trade is still OPEN (reconciliation pending) — the
    // intent stays DISPATCHED, never falsely CONFIRMED.
    expect(out.closeIntent.state).toBe('DISPATCHED');
    const closedNow = { ...OPEN_RSE_TRADE, status: TradeStatus.CLOSED };
    execution.findTradeById.mockResolvedValue(closedNow);
    const retry = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 20_000, rationale: 'retry next second' }],
      { ...BASE_REQUEST, nowMs: 20_000 },
    );
    expect(retry.closeIntent.tradeTerminal).toBe(true);
    expect(retry.closeIntent.state).toBe('CONFIRMED');
  });

  it('a stale DISPATCHED intent (older than the retry grace) becomes safely re-dispatchable (restart recovery)', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE, async () => ({
      status: TradeStatus.RECONCILIATION_PENDING,
    }));
    await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
    // Far-future pass: the intent is DISPATCHED + stale → safe retry allowed.
    const retry = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 60_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 60_000 },
    );
    expect(retry.closeIntent.dispatched).toBe(true);
    expect(retry.closeIntent.attempts).toBe(2);
    expect(execution.closeTrade).toHaveBeenCalledTimes(2);
  });

  it('missing trade fails closed', async () => {
    const db = new MemoryDb();
    const { service } = makeService(db, null as unknown as Record<string, unknown>);
    await expect(
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
        BASE_REQUEST,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // ── re-review P0 "close coordination" ────────────────────────────────────

  it('OVERLAPPING claimers: two concurrent arbitrateAndClose calls dispatch EXACTLY ONE close (atomic in-lock lease)', async () => {
    const db = new MemoryDb();
    // Simulate two callers racing on the same trade: the in-memory repo has
    // no real row lock, so serialize the two transactions through a mutex to
    // model the pessimistic lock the real database provides.
    let chain: Promise<unknown> = Promise.resolve();
    const serializedTransaction = async (cb: (m: unknown) => unknown) => {
      const run = chain.then(() => cb(db.manager()));
      chain = run.catch(() => undefined);
      return run;
    };
    const { service, execution, dataSource } = makeService(db, OPEN_RSE_TRADE);
    (dataSource as unknown as { transaction: unknown }).transaction = serializedTransaction;
    const [a, b] = await Promise.all([
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'a' }],
        { ...BASE_REQUEST, nowMs: 10_000 },
      ),
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'b' }],
        { ...BASE_REQUEST, nowMs: 10_000 },
      ),
    ]);
    const dispatched = [a, b].filter((r) => r.closeIntent.dispatched);
    expect(dispatched).toHaveLength(1);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
    const intent = db.intents.get('trade-1')!;
    expect(intent.attempts).toBe(1);
    expect(intent.state).toBe('CONFIRMED'); // the single dispatch closed the trade
  });

  it('a NULL closeTrade result NEVER confirms the intent (stays DISPATCHED, retried after grace)', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, OPEN_RSE_TRADE, async () => null);
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(out.closeIntent.dispatched).toBe(true);
    expect(out.closeIntent.state).toBe('DISPATCHED');
    expect(db.intents.get('trade-1')!.state).toBe('DISPATCHED');
    expect(db.intents.get('trade-1')!.confirmedAt).toBeNull();
    // Fresh in-flight intent: the next pass does not retry-storm.
    const next = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 12_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 12_000 },
    );
    expect(next.closeIntent.dispatched).toBe(false);
    expect(execution.closeTrade).toHaveBeenCalledTimes(1);
  });

  it('a REJECTED trade is ABANDONED — never CONFIRMED, never dispatched', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, {
      ...OPEN_RSE_TRADE,
      status: TradeStatus.REJECTED,
    });
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(out.closeIntent.dispatched).toBe(false);
    expect(out.closeIntent.state).toBe('ABANDONED');
    expect(execution.closeTrade).not.toHaveBeenCalled();
    expect(db.intents.get('trade-1')!.confirmedAt).toBeNull();
  });

  it('a closeTrade outcome that leaves the trade REJECTED converges to ABANDONED', async () => {
    const db = new MemoryDb();
    const { service } = makeService(db, OPEN_RSE_TRADE, async () => ({
      status: TradeStatus.REJECTED,
    }));
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      { ...BASE_REQUEST, nowMs: 10_000 },
    );
    expect(out.closeIntent.state).toBe('ABANDONED');
    expect(db.intents.get('trade-1')!.confirmedAt).toBeNull();
  });

  it('durable authority: a DEMO coordinator can NEVER close a LIVE trade (account mismatch fails closed)', async () => {
    const db = new MemoryDb();
    const { service, execution, dataSource } = makeService(db, OPEN_RSE_TRADE);
    (dataSource as unknown as { query: jest.Mock }).query.mockResolvedValue([
      { account_type: 'LIVE' },
    ]);
    await expect(
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
        { ...BASE_REQUEST, nowMs: 10_000 },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(execution.closeTrade).not.toHaveBeenCalled();
    expect(db.intents.size).toBe(0);
  });

  it('durable authority: a trade owned by ANOTHER user fails closed', async () => {
    const db = new MemoryDb();
    const { service, execution } = makeService(db, {
      ...OPEN_RSE_TRADE,
      userId: 'someone-else',
    });
    await expect(
      service.arbitrateAndClose(
        CTX,
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
        { ...BASE_REQUEST, nowMs: 10_000 },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(execution.closeTrade).not.toHaveBeenCalled();
  });

  it('an upgraded (more protective) winner is the PERSISTED source/reason the coordinator dispatches', async () => {
    const db = new MemoryDb();
    // First raise: SHADOW (no dispatch) with the harvest reason.
    const { service, execution } = makeService(db, OPEN_RSE_TRADE);
    await service.arbitrateAndClose(
      CTX,
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'harvest' }],
      { ...BASE_REQUEST, dispatchEnabled: false, nowMs: 10_000 },
    );
    const out = await service.arbitrateAndClose(
      CTX,
      [{ source: 'PROTECTIVE_STOP_BREACH', raisedAtMs: 11_000, rationale: 'stop' }],
      {
        dispatchEnabled: true,
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
        nowMs: 11_000,
      },
    );
    expect(out.closeIntent.dispatched).toBe(true);
    expect(out.closeIntent.winnerSource).toBe('PROTECTIVE_STOP_BREACH');
    expect(execution.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
      expect.objectContaining({ winnerSource: 'PROTECTIVE_STOP_BREACH' }),
    );
    expect(db.intents.get('trade-1')!.winnerSource).toBe('PROTECTIVE_STOP_BREACH');
  });
});
