/**
 * Exit arbitration coordinator — REAL PostgreSQL pessimistic-lock proof
 * (architect re-review P0 "close coordination": "Two callers can observe
 * RAISED and both claim dispatch. Atomically claim/lease in the locked
 * transaction or CAS ... Test overlapping claimers at real PostgreSQL,
 * crash/retry/uncertain/partial outcomes; do not rely on mock repository
 * saves or later executor idempotency alone").
 */
import { ConflictException } from '@nestjs/common';
import { createEnginePgHarness, type EnginePgHarness } from './testing/engine-pg-harness';
import { ExitArbitrationService } from './exit-arbitration.service';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import { ExitArbitrationDecisionEntity } from './entities/exit-arbitration-decision.entity';
import { EngineCloseIntentEntity } from './entities/engine-close-intent.entity';
import { TradeCloseReason } from '../../execution/entities/trade.entity';

describe('exit arbitration coordinator (real PostgreSQL, atomic dispatch lease)', () => {
  let h: EnginePgHarness;
  let service: ExitArbitrationService;

  const CTX = (tradeId: string, userId: string) => ({
    tradeId,
    userId,
    accountType: 'DEMO' as const,
    engineCode: 'RAPID_SCALPING',
  });
  const REQUEST = (nowMs: number, reason = TradeCloseReason.AI_CLOSE_SIGNAL) => ({
    dispatchEnabled: true,
    closeReason: reason,
    nowMs,
  });

  beforeAll(async () => {
    h = await createEnginePgHarness();
  });

  afterAll(async () => {
    await h.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'trading.engine_close_intents',
      'trading.exit_arbitration_decisions',
      'trading.trades',
    ]) {
      await h.db.query(`DELETE FROM ${table}`);
    }
    h.broker.closeCalls.length = 0;
    h.broker.closeOutcome = { mode: 'CLOSED' };
    h.broker.setQuote('EURUSD', '1.08500', '1.08510', new Date());
    service = buildService(h);
  });

  function buildService(harness: EnginePgHarness): ExitArbitrationService {
    return new ExitArbitrationService(
      harness.db,
      harness.db.getRepository(ExitArbitrationDecisionEntity),
      harness.db.getRepository(EngineCloseIntentEntity),
      harness.broker.asExecutionService() as never,
      new EngineOwnershipGuard(),
      { subscribe: jest.fn(() => () => undefined) } as never,
    );
  }

  const intentFor = (tradeId: string) =>
    h.db.getRepository(EngineCloseIntentEntity).findOne({ where: { tradeId } });

  it('OVERLAPPING CLAIMERS under the real row lock: five concurrent sources dispatch EXACTLY ONE close', async () => {
    const trade = await h.insertTrade({});
    h.broker.closeOutcome = { mode: 'CLOSED', latencyMs: 40 }; // hold the dispatch open while others race
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        service.arbitrateAndClose(
          CTX(trade.id, h.userId),
          [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000 + i, rationale: `raiser ${i}` }],
          REQUEST(10_000 + i),
        ),
      ),
    );
    const dispatched = results.filter((r) => r.closeIntent.dispatched);
    expect(dispatched).toHaveLength(1);
    expect(h.broker.closeCalls).toHaveLength(1);
    const intent = await intentFor(trade.id);
    expect(intent!.attempts).toBe(1);
    expect(intent!.state).toBe('CONFIRMED');
    // Every other caller observed the in-flight intent and was suppressed —
    // no spurious conflicts, never a second order.
    const suppressed = results.filter((r) => r.closeIntent.suppressedByPriority);
    expect(suppressed).toHaveLength(4);
    // Exactly one decision row per (trade, second) bucket.
    const decisions = await h.db.getRepository(ExitArbitrationDecisionEntity).find();
    expect(decisions.length).toBe(1);
  });

  it('concurrent FIRST raises (no intent yet): the insert race yields one lease winner, never two dispatches', async () => {
    const trade = await h.insertTrade({});
    h.broker.closeOutcome = { mode: 'CLOSED', latencyMs: 40 };
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        service.arbitrateAndClose(
          CTX(trade.id, h.userId),
          [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: `raiser ${i}` }],
          REQUEST(10_000),
        ),
      ),
    );
    expect(results.filter((r) => r.closeIntent.dispatched)).toHaveLength(1);
    expect(results.filter((r) => r.closeIntent.suppressedByPriority)).toHaveLength(3);
    expect(h.broker.closeCalls).toHaveLength(1);
    const intent = await intentFor(trade.id);
    expect(intent!.attempts).toBe(1);
  });

  it('crash/retry: a DISPATCHED intent with no result is re-dispatched ONCE after the grace window', async () => {
    const trade = await h.insertTrade({});
    h.broker.closeOutcome = { mode: 'NULL' };
    const first = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      REQUEST(10_000),
    );
    expect(first.closeIntent.state).toBe('DISPATCHED');
    expect(h.broker.closeCalls).toHaveLength(1);

    // Within the grace window: no retry (no storm).
    const within = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 20_000, rationale: 'x' }],
      REQUEST(20_000),
    );
    expect(within.closeIntent.dispatched).toBe(false);
    expect(h.broker.closeCalls).toHaveLength(1);

    // "Restart" (new coordinator instance) after the grace: one safe retry.
    const restarted = buildService(h);
    h.broker.closeOutcome = { mode: 'CLOSED' };
    const retry = await restarted.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 40_000, rationale: 'x' }],
      REQUEST(40_000),
    );
    expect(retry.closeIntent.dispatched).toBe(true);
    expect(retry.closeIntent.attempts).toBe(2);
    expect(h.broker.closeCalls).toHaveLength(2);
    expect((await intentFor(trade.id))!.state).toBe('CONFIRMED');
  });

  it('uncertain/partial outcome (RECONCILIATION_PENDING) never confirms; the observed terminal state converges it without another order', async () => {
    const trade = await h.insertTrade({});
    h.broker.closeOutcome = { mode: 'RECONCILIATION_PENDING' };
    const out = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      REQUEST(10_000),
    );
    expect(out.closeIntent.state).toBe('DISPATCHED');
    expect((await intentFor(trade.id))!.confirmedAt).toBeNull();

    // Reconciliation proves the partial close completed (trade CLOSED).
    await h.db.query(
      `UPDATE trading.trades SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [trade.id],
    );
    expect(await service.observeTerminalAndConverge(trade.id)).toBe('CONFIRMED');
    expect((await intentFor(trade.id))!.state).toBe('CONFIRMED');

    // A later raise on the terminal trade never dispatches again.
    const later = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 60_000, rationale: 'x' }],
      REQUEST(60_000),
    );
    expect(later.closeIntent.dispatched).toBe(false);
    expect(later.closeIntent.tradeTerminal).toBe(true);
    expect(h.broker.closeCalls).toHaveLength(1);
  });

  it('a REJECTED trade (nothing ever open) converges the intent to ABANDONED — never CONFIRMED', async () => {
    const trade = await h.insertTrade({ status: 'REJECTED' as never });
    const out = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
      REQUEST(10_000),
    );
    expect(out.closeIntent.state).toBe('ABANDONED');
    expect(h.broker.closeCalls).toHaveLength(0);
    const intent = await intentFor(trade.id);
    expect(intent!.state).toBe('ABANDONED');
    expect(intent!.confirmedAt).toBeNull();
  });

  it('durable DEMO/LIVE isolation: a LIVE trade can never be closed by a DEMO coordinator', async () => {
    const liveConnection = '99999999-9999-4999-8999-999999999999';
    await h.db.query(
      `INSERT INTO broker.broker_connections (id, user_id, account_type, status, logical_account_key, broker_id, account_currency, authorization_status, live_trading_enabled)
       VALUES ($1, $2, 'LIVE', 'CONNECTED', 'broker::live::x', 'cTrader', 'USD', 'ACTIVE', true)`,
      [liveConnection, h.userId],
    );
    const trade = await h.insertTrade({ brokerConnectionId: liveConnection });
    await expect(
      service.arbitrateAndClose(
        CTX(trade.id, h.userId),
        [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'x' }],
        REQUEST(10_000),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.broker.closeCalls).toHaveLength(0);
    expect(await h.db.getRepository(EngineCloseIntentEntity).count()).toBe(0);
  });

  it('the PERSISTED winner source/reason is what the coordinator dispatches after a priority upgrade', async () => {
    const trade = await h.insertTrade({});
    // SHADOW harvest raise first (RAISED, no dispatch).
    await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 10_000, rationale: 'harvest' }],
      { dispatchEnabled: false, closeReason: TradeCloseReason.AI_CLOSE_SIGNAL, nowMs: 10_000 },
    );
    // More protective source takes over and dispatches.
    const out = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'PROTECTIVE_STOP_BREACH', raisedAtMs: 11_000, rationale: 'stop breached' }],
      REQUEST(11_000, TradeCloseReason.PROFIT_PROTECTION),
    );
    expect(out.closeIntent.dispatched).toBe(true);
    expect(out.closeIntent.winnerSource).toBe('PROTECTIVE_STOP_BREACH');
    expect(h.broker.closeCalls).toHaveLength(1);
    expect(h.broker.closeCalls[0]!.reason).toBe('PROFIT_PROTECTION');
    expect((h.broker.closeCalls[0]!.trigger as { winnerSource: string }).winnerSource).toBe(
      'PROTECTIVE_STOP_BREACH',
    );
    const intent = await intentFor(trade.id);
    expect(intent!.winnerSource).toBe('PROTECTIVE_STOP_BREACH');
    expect(intent!.raiseHistory.map((r) => r.source)).toEqual([
      'ENGINE_HARVEST',
      'PROTECTIVE_STOP_BREACH',
    ]);
  });

  it('a LOWER-priority raise after a more protective in-flight dispatch is suppressed and never re-dispatches', async () => {
    const trade = await h.insertTrade({});
    h.broker.closeOutcome = { mode: 'RECONCILIATION_PENDING' };
    await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'PROTECTIVE_STOP_BREACH', raisedAtMs: 10_000, rationale: 'stop' }],
      REQUEST(10_000, TradeCloseReason.PROFIT_PROTECTION),
    );
    const lower = await service.arbitrateAndClose(
      CTX(trade.id, h.userId),
      [{ source: 'ENGINE_HARVEST', raisedAtMs: 12_000, rationale: 'harvest' }],
      REQUEST(12_000),
    );
    expect(lower.closeIntent.dispatched).toBe(false);
    expect(lower.closeIntent.suppressedByPriority).toBe(true);
    expect(h.broker.closeCalls).toHaveLength(1);
    expect((await intentFor(trade.id))!.winnerSource).toBe('PROTECTIVE_STOP_BREACH');
  });
});
