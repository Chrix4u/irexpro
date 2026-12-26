/**
 * IREX-APG-001 — Execution Safety Adapter unit tests (Phase 21).
 *
 * Verifies every safety invariant: idempotency, per-position locking, LIVE
 * refusal, never-widen stops, partial-lot feasibility, terminal refusal, and
 * broker-unconfirmed honesty.
 */
import { ApgDecision } from './apg-contracts';
import {
  ApgExecutionSafetyAdapter,
  ApgExecutionDelegate,
  ApgExecutionOutcome,
} from './execution-safety';
import { facts } from './apg-test-helpers';

function decision(overrides: Partial<ApgDecision> = {}): ApgDecision {
  return {
    decisionId: 'dec-1',
    positionId: 'pos-test-1',
    tradeId: '00000000-0000-4000-8000-0000000000aa',
    tickObservedAt: new Date('2026-12-22T09:00:00Z').toISOString(),
    featureSchemaVersion: 'apg-features-v1',
    mode: 'DEMO_ACTIVE',
    situationClass: 'MOMENTUM_EXHAUSTION',
    detectorConfidence: 0.8,
    recoveryProbabilities: [],
    expectedExitValue: null,
    givebackFloorR: 0.5,
    selectedAction: 'CLOSE_FULL',
    reasonCodes: ['ACTION_CLOSE_MOMENTUM_EXHAUSTION'],
    executionStatus: 'NOT_DISPATCHED_SHADOW',
    hysteresisState: { consecutiveSignalTicks: 2, requiredSignalTicks: 2 },
    ...overrides,
  };
}

function recordingDelegate(calls: string[]): ApgExecutionDelegate {
  return {
    closeTrade: async (tradeId: string, _userId: string, reason: string) => {
      calls.push(`close:${tradeId}:${reason}`);
      return { ok: true };
    },
    modifyProtectiveStop: async (input: { newStopLoss: number }) => {
      calls.push(`modify:${input.newStopLoss}`);
      return { confirmed: true, stopLoss: input.newStopLoss };
    },
    getCurrentStop: async () => 1.099,
    getCurrentLots: async () => 0.05,
  };
}

describe('ApgExecutionSafetyAdapter (IREX-APG-001)', () => {
  test('SHADOW mode decisions are refused (REFUSED_MODE)', async () => {
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate([]));
    const outcome = await adapter.execute(decision({ mode: 'SHADOW' }), facts(), null);
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_MODE');
  });

  test('LIVE accounts are structurally refused regardless of mode', async () => {
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate([]));
    const outcome = await adapter.execute(decision(), facts({ accountType: 'LIVE' }), null);
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_ACCOUNT_TYPE');
  });

  test('decisionId idempotency: a replayed decision never re-executes', async () => {
    const calls: string[] = [];
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate(calls));
    const first = await adapter.execute(decision(), facts(), null);
    expect(first.status).toBe('DISPATCHED');
    const second = await adapter.execute(decision(), facts(), null);
    expect(second.status).toBe('REFUSED');
    if (second.status === 'REFUSED') expect(second.code).toBe('REFUSED_IDEMPOTENT_DUPLICATE');
    expect(calls).toHaveLength(1);
  });

  test('terminal positions refuse further actions', async () => {
    const calls: string[] = [];
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate(calls));
    adapter.markTerminal('pos-test-1');
    const outcome = await adapter.execute(decision({ decisionId: 'dec-2' }), facts(), null);
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_TERMINAL');
  });

  test('TIGHTEN_STOP never widens the stop (BUY: proposed must exceed current)', async () => {
    const calls: string[] = [];
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate(calls));
    // BUY entry 1.1, current broker stop 1.0990 — a proposed 1.0985 would WIDEN risk.
    const outcome = await adapter.execute(
      decision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'dec-t1' }),
      facts(),
      1.0985,
    );
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_STOP_WOULD_WIDEN');
    expect(calls).toHaveLength(0);
    // A genuinely tighter stop (1.1005) is accepted.
    const ok = await adapter.execute(
      decision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'dec-t2' }),
      facts(),
      1.1005,
    );
    expect(ok.status).toBe('CONFIRMED');
    expect(calls).toEqual(['modify:1.1005']);
  });

  test('TIGHTEN_STOP for SELL never widens (proposed must be below current)', async () => {
    const calls: string[] = [];
    const adapter = new ApgExecutionSafetyAdapter(recordingDelegate(calls));
    const sellFacts = facts({
      direction: 'SELL',
      entryPrice: 1.1,
      originalStopLoss: 1.101,
      originalTakeProfit: 1.097,
    });
    const outcome = await adapter.execute(
      decision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'dec-s1' }),
      sellFacts,
      1.1015, // ABOVE current stop 1.0990 → widening risk for a SELL
    );
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_STOP_WOULD_WIDEN');
  });

  test('CLOSE_HALF below the min-lot split floor is refused (no silent full close)', async () => {
    const calls: string[] = [];
    let brokerLots = 0.05;
    const delegate: ApgExecutionDelegate = {
      closeTrade: async (tradeId: string, _userId: string, reason: string) => {
        calls.push(`close:${tradeId}:${reason}`);
        return { ok: true };
      },
      modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
      getCurrentStop: async () => 1.099,
      getCurrentLots: async () => brokerLots,
    };
    const adapter = new ApgExecutionSafetyAdapter(delegate);
    // 0.05 lots: half = 0.02 (>= 0.01 min) and remainder 0.03 — feasible.
    const feasible = await adapter.execute(
      decision({ selectedAction: 'CLOSE_HALF', decisionId: 'dec-h1' }),
      facts({ lotSize: 0.05 }),
      null,
    );
    expect(feasible.status).toBe('DISPATCHED');
    // 0.01 lots: half = 0.00 — infeasible; refused (never silently full-closed).
    brokerLots = 0.01;
    const infeasible = await adapter.execute(
      decision({ selectedAction: 'CLOSE_HALF', decisionId: 'dec-h2' }),
      facts({ lotSize: 0.01 }),
      null,
    );
    expect(infeasible.status).toBe('REFUSED');
    if (infeasible.status === 'REFUSED')
      expect(infeasible.code).toBe('REFUSED_PARTIAL_BELOW_MIN_LOT');
  });

  test('concurrent decisions for the SAME position serialize (per-position lock)', async () => {
    const order: string[] = [];
    const slowDelegate: ApgExecutionDelegate = {
      closeTrade: async () => {
        order.push('close-start');
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push('close-end');
        return {};
      },
      modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
      getCurrentStop: async () => null,
      getCurrentLots: async () => null,
    };
    const adapter = new ApgExecutionSafetyAdapter(slowDelegate);
    const f = facts();
    const results = await Promise.all([
      adapter.execute(decision({ decisionId: 'd-a' }), f, null),
      adapter.execute(decision({ decisionId: 'd-b' }), f, null),
    ]);
    // Second execution refused (terminal after first close) — serialized, not interleaved.
    expect(order).toEqual(['close-start', 'close-end']);
    expect(results.some((r) => r.status === 'DISPATCHED')).toBe(true);
    expect(results.some((r) => r.status === 'REFUSED')).toBe(true);
  });

  test('different positions do NOT serialize each other', async () => {
    const order: string[] = [];
    const delegate: ApgExecutionDelegate = {
      closeTrade: async (tradeId: string) => {
        order.push(`start:${tradeId}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(`end:${tradeId}`);
        return {};
      },
      modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
      getCurrentStop: async () => null,
      getCurrentLots: async () => null,
    };
    const adapter = new ApgExecutionSafetyAdapter(delegate);
    await Promise.all([
      adapter.execute(
        decision({
          decisionId: 'd-1',
          positionId: 'pos-1',
          tradeId: '00000000-0000-4000-8000-0000000000a1',
        }),
        facts({ positionId: 'pos-1', tradeId: '00000000-0000-4000-8000-0000000000a1' }),
        null,
      ),
      adapter.execute(
        decision({
          decisionId: 'd-2',
          positionId: 'pos-2',
          tradeId: '00000000-0000-4000-8000-0000000000a2',
        }),
        facts({ positionId: 'pos-2', tradeId: '00000000-0000-4000-8000-0000000000a2' }),
        null,
      ),
    ]);
    // Interleaved start-start-end-end proves parallel locks per position.
    expect(order[0]).toMatch(/^start:/);
    expect(order[1]).toMatch(/^start:/);
    expect(order[2]).toMatch(/^end:/);
    expect(order[3]).toMatch(/^end:/);
  });

  test('broker refusal (exception) leaves the decision unmarked and the position untouched', async () => {
    const delegate: ApgExecutionDelegate = {
      closeTrade: async () => {
        throw new Error('BROKER_REJECTED');
      },
      modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
      getCurrentStop: async () => null,
      getCurrentLots: async () => null,
    };
    const adapter = new ApgExecutionSafetyAdapter(delegate);
    const outcome: ApgExecutionOutcome = await adapter.execute(decision(), facts(), null);
    expect(outcome.status).toBe('REFUSED');
    if (outcome.status === 'REFUSED') expect(outcome.code).toBe('REFUSED_UNPROVABLE_STATE');
    // The same decisionId was NOT marked executed — a retry with the same id
    // remains possible after re-evaluation.
    expect(adapter.hasExecuted(decision().decisionId)).toBe(false);
  });
});
