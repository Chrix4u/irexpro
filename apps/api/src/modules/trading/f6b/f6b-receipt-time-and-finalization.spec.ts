/**
 * IREX telemetry recovery (2026-12-30) — F6B observation/receipt-time
 * semantics, bounded same-minute reevaluation and priced-vs-unpriced
 * diagnostics (architect review of PR #1105, P0 finding 3).
 *
 * THE DEFECT THIS FILE FREEZES:
 *  1. The deployed 5s loop captured `observedAt` BEFORE the asynchronous
 *     broker snapshot; `position.markObservedAt` (receipt time of the
 *     snapshot) could therefore EXCEED observedAt, and f6bMarkProxy rejected
 *     the perfectly valid, in-window mark as "future-dated".
 *  2. The observer's minute-bucket cache blocked any reevaluation after a
 *     WAIT for the rest of the minute, so evidence that finalized mid-minute
 *     could not produce a priced terminal inside the frozen 20-second window.
 *
 * THE CORRECTION (pinned here):
 *  - the decision clock is max(observedAt, snapshot receipt time) plus a
 *    bounded 5s provider-clock tolerance — never the pre-snapshot tick clock;
 *  - a WAIT no longer blocks the rest of the minute (bounded at 12 attempts,
 *    the 5s-loop cadence);
 *  - every trail terminal records WHY its mark was accepted or rejected
 *    (markRejectReason / pricingBasis / decidedAtMs), recorded once with the
 *    immutable terminal — never retroactively;
 *  - the frozen 20-second rule, barrier-first semantics and append-only
 *    evidence ledger are unchanged: a late decision still prices nothing and
 *    nothing is ever backfilled.
 */
import type { DataSource } from 'typeorm';
import { F6bObserveInput, F6bShadowObserverService } from './f6b-shadow-observer.service';
import {
  F6B_MARK_MAX_DELAY_MS,
  F6B_MINUTE_MS,
  F6B_PROVIDER_CLOCK_TOLERANCE_MS,
  f6bMarkProxy,
  f6bMarkRejectionReason,
} from './f6b-shadow-policy';

const start = Date.parse('2026-12-29T09:00:00Z');

const admission = {
  openedAtMs: start,
  direction: 'BUY' as const,
  entry: 100,
  originalStop: 80,
  originalTarget: 140,
  riskPnl: 20,
  lotSize: 1,
  instrument: 'AUDUSD',
  currency: 'USD',
};

function input(
  atMs: number,
  markMs: number,
  overrides: Partial<F6bObserveInput> = {},
): F6bObserveInput {
  return {
    tradeId: 'trade',
    userId: 'owner',
    brokerConnectionId: 'broker',
    accountType: 'LIVE',
    admission,
    observedAt: new Date(atMs),
    mark: { observedAtMs: markMs, stale: false, price: 98, netPnl: -3 },
    ...overrides,
  };
}

/** Bars 0..13 warm (no breach); bars 14..16 breach ⇒ C15 signal at bar 14's
 *  close (start+15min), F6B (3 closes) at bar 16's close (start+17min). */
function barRow(i: number, breach: boolean) {
  return {
    bucket_time: new Date(start + i * F6B_MINUTE_MS),
    open: breach ? 100 : 110,
    high: breach ? 104 : 112,
    low: breach ? 99 : 108,
    close: breach ? 100 : 110,
  };
}

function store(options: { bars?: number; provisionalBars?: number } = {}) {
  const rows = new Map<string, { phase: string; payload: Record<string, unknown> }>();
  const state = { bars: options.bars ?? 17, provisional: options.provisionalBars ?? 0 };
  const query = jest.fn(async (sql: string, args: unknown[]) => {
    if (sql.startsWith('SELECT phase')) return [...rows.values()];
    if (sql.includes('INSERT INTO trading.f6b_shadow_evidence')) {
      const phase = args[4] as string;
      if (!rows.has(phase)) rows.set(phase, { phase, payload: JSON.parse(args[5] as string) });
      return [];
    }
    if (sql.includes('provider_quote_candles')) {
      // The bars query must request FINALIZED rows only: pin the SQL shape.
      expect(sql).toContain('historical_finalized_at IS NOT NULL');
      return Array.from({ length: state.bars }, (_, i) => barRow(i, i >= 14));
    }
    throw new Error('unrecognized query');
  });
  return {
    rows,
    query,
    state,
    source: { query } as unknown as DataSource,
    setBars: (n: number) => {
      state.bars = n;
    },
  };
}

const C15_SIGNAL_AT = start + 15 * F6B_MINUTE_MS;

describe('F6B observation/receipt-time semantics (P0 finding 3)', () => {
  const originalMode = process.env.IREXPRO_F6B_SHADOW_MODE;
  beforeEach(() => {
    delete process.env.IREXPRO_F6B_SHADOW_MODE;
  });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.IREXPRO_F6B_SHADOW_MODE;
    else process.env.IREXPRO_F6B_SHADOW_MODE = originalMode;
  });

  it('prices a mark received AFTER the loop tick (asynchronous snapshot) instead of rejecting it as future-dated', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start));
    // Loop tick captured at +5.0s past the signal close; the snapshot resolved
    // at +6.4s; the mark inside it was observed at +6.4s. OLD behaviour: the
    // mark (6.4s > observedAt 5.0s) was rejected as future-dated. NEW: the
    // decision clock is the snapshot receipt time ⇒ PRICED.
    const tickAt = C15_SIGNAL_AT + 5_000;
    const snapshotReceivedAt = new Date(C15_SIGNAL_AT + 6_400);
    await observer.observePosition(
      input(tickAt, C15_SIGNAL_AT + 6_400, { receivedAt: snapshotReceivedAt }),
    );
    const c15 = db.rows.get('C15_REF')?.payload;
    expect(c15?.mark).not.toBeNull();
    expect(c15?.mark).toMatchObject({ price: 98, netR: -0.15 });
    expect(c15?.pricingBasis).toBe('BROKER_NET_UNREALISED_MARK_PROXY');
    expect(c15?.decidedAtMs).toBe(C15_SIGNAL_AT + 6_400);
  });

  it('still rejects marks genuinely beyond the provider-clock tolerance', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start));
    const tickAt = C15_SIGNAL_AT + 5_000;
    const receivedAt = new Date(C15_SIGNAL_AT + 6_000);
    // Mark observed 60s after receipt — impossible without a broken clock.
    await observer.observePosition(input(tickAt, C15_SIGNAL_AT + 66_000, { receivedAt }));
    // Within the 20s window the observer RETRIES (no terminal yet)…
    expect(db.rows.has('C15_REF')).toBe(false);
    // …and the pure proxy names the reason.
    const reason = f6bMarkRejectionReason(
      admission,
      {
        kind: 'SIGNAL',
        reason: 'ATR_TRAIL_CONF_1',
        signalAtMs: C15_SIGNAL_AT,
        stop: 105,
        close: 100,
        breachBars: 1,
      },
      { observedAtMs: C15_SIGNAL_AT + 66_000, stale: false, price: 98, netPnl: -3 },
      C15_SIGNAL_AT + 6_000,
    );
    expect(reason).toBe('MARK_FUTURE_DATED');
    // A mark within the 5s provider-clock tolerance of the receipt clock is
    // accepted (bounded tolerance, same convention as the quote collector).
    const withinTolerance = f6bMarkRejectionReason(
      admission,
      {
        kind: 'SIGNAL',
        reason: 'ATR_TRAIL_CONF_1',
        signalAtMs: C15_SIGNAL_AT,
        stop: 105,
        close: 100,
        breachBars: 1,
      },
      { observedAtMs: C15_SIGNAL_AT + 10_500, stale: false, price: 98, netPnl: -3 },
      C15_SIGNAL_AT + 6_000,
    );
    expect(withinTolerance).toBeNull();
    expect(F6B_PROVIDER_CLOCK_TOLERANCE_MS).toBe(5_000);
  });

  it('distinguishes every reject reason (stale, pre-signal, window-closed, non-trail signal)', () => {
    const signal = {
      kind: 'SIGNAL' as const,
      reason: 'ATR_TRAIL_CONF_3' as const,
      signalAtMs: C15_SIGNAL_AT,
      stop: 105,
      close: 100,
      breachBars: 3,
    };
    const good = { observedAtMs: C15_SIGNAL_AT + 3_000, stale: false, price: 98, netPnl: -3 };
    expect(f6bMarkRejectionReason(admission, signal, good, C15_SIGNAL_AT + 5_000)).toBeNull();
    expect(f6bMarkProxy(admission, signal, good, C15_SIGNAL_AT + 5_000)).not.toBeNull();
    expect(
      f6bMarkRejectionReason(admission, signal, { ...good, stale: true }, C15_SIGNAL_AT + 5_000),
    ).toBe('MARK_STALE');
    expect(
      f6bMarkRejectionReason(
        admission,
        signal,
        { ...good, observedAtMs: C15_SIGNAL_AT - 1 },
        C15_SIGNAL_AT + 5_000,
      ),
    ).toBe('MARK_OBSERVED_BEFORE_SIGNAL');
    expect(
      f6bMarkRejectionReason(admission, signal, good, C15_SIGNAL_AT + F6B_MARK_MAX_DELAY_MS + 1),
    ).toBe('MARK_WINDOW_CLOSED');
    expect(
      f6bMarkRejectionReason(
        admission,
        { ...signal, reason: 'ORIGINAL_SL' as never },
        good,
        C15_SIGNAL_AT + 5_000,
      ),
    ).toBe('SIGNAL_NOT_TRAIL_CONF');
    expect(
      f6bMarkRejectionReason(
        admission,
        signal,
        { ...good, price: null as never },
        C15_SIGNAL_AT + 5_000,
      ),
    ).toBe('MARK_PRICE_MISSING');
    expect(
      f6bMarkRejectionReason(
        admission,
        signal,
        { ...good, netPnl: null as never },
        C15_SIGNAL_AT + 5_000,
      ),
    ).toBe('MARK_NET_PNL_MISSING');
    // Equivalence: the proxy prices exactly when the reason is null.
    for (const bad of [
      { ...good, stale: true },
      { ...good, observedAtMs: C15_SIGNAL_AT - 1 },
    ]) {
      expect(f6bMarkProxy(admission, signal, bad, C15_SIGNAL_AT + 5_000)).toBeNull();
    }
  });

  it('never extends the frozen 20-second mark window through clock tolerance', () => {
    const signal = {
      kind: 'SIGNAL' as const,
      reason: 'ATR_TRAIL_CONF_3' as const,
      signalAtMs: C15_SIGNAL_AT,
      stop: 105,
      close: 100,
      breachBars: 3,
    };
    const now = C15_SIGNAL_AT + F6B_MARK_MAX_DELAY_MS;
    const mark = { observedAtMs: now + 1, stale: false, price: 98, netPnl: -3 };
    expect(f6bMarkRejectionReason(admission, signal, mark, now)).toBe('MARK_WINDOW_CLOSED');
    expect(f6bMarkProxy(admission, signal, mark, now)).toBeNull();
    expect(f6bMarkProxy(admission, signal, { ...mark, observedAtMs: now }, now)).not.toBeNull();
  });

  it('records barrier terminals as UNPRICED with an explicit reason (frozen barrier-first semantics)', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    // Tight target the warm bar's high (112) touches: ORIGINAL_TP on bar 0.
    // Barrier terminals take no broker mark by design — the barrier price is
    // carried by the signal itself (doc 23).
    const barrierAdmission = { ...admission, originalTarget: 111 };
    const at = (ms: number, markMs: number): F6bObserveInput => ({
      ...input(ms, markMs),
      admission: barrierAdmission,
    });
    await observer.observePosition(at(start, start));
    await observer.observePosition(
      at(start + F6B_MINUTE_MS + 5_000, start + F6B_MINUTE_MS + 5_000),
    );
    const f6b = db.rows.get('F6B')?.payload;
    expect(f6b?.reason).toBe('ORIGINAL_TP');
    expect(f6b?.mark).toBeNull();
    expect(f6b?.markRejectReason).toBe('SIGNAL_NOT_TRAIL_CONF');
    expect(f6b?.pricingBasis).toBe('UNPRICED');
    expect(f6b?.signal).toMatchObject({ stop: 111 });
  });

  it('counts RETRY outcomes toward the same-minute attempt cap and resets next minute', async () => {
    const db = store({ bars: 0 });
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start));
    const tick = C15_SIGNAL_AT + 5_000;
    for (let attempt = 0; attempt < 20; attempt++) {
      await observer.observePosition(input(tick, tick));
    }
    const count = () =>
      db.query.mock.calls.filter(([sql]) => sql.includes('provider_quote_candles')).length;
    expect(count()).toBe(12);
    await observer.observePosition(input(tick + F6B_MINUTE_MS, tick + F6B_MINUTE_MS));
    expect(count()).toBe(13);
  });

  it('late native finalization: a mid-minute finalized bar still prices the terminal within the frozen 20s window', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start));
    // At +4s past the C15 signal close the finalized bar has NOT landed yet
    // (only 14 finalized bars): the evaluation is a WAIT/RETRY — no terminal.
    db.setBars(14);
    await observer.observePosition(
      input(C15_SIGNAL_AT + 4_000, C15_SIGNAL_AT + 4_000, {
        receivedAt: new Date(C15_SIGNAL_AT + 4_500),
      }),
    );
    expect(db.rows.has('C15_REF')).toBe(false);
    // The minute-aligned pass finalizes the bar at +9s; the NEXT 5s tick
    // (same minute) reevaluates — previously the minute-bucket cache blocked
    // exactly this — and prices the terminal at +12s, inside the 20s window.
    db.setBars(15);
    await observer.observePosition(
      input(C15_SIGNAL_AT + 12_000, C15_SIGNAL_AT + 11_800, {
        receivedAt: new Date(C15_SIGNAL_AT + 12_200),
      }),
    );
    const c15 = db.rows.get('C15_REF')?.payload;
    expect(c15?.mark).not.toBeNull();
    expect(c15?.mark).toMatchObject({ netR: -0.15 });
  });

  it('the frozen 20-second rule is NOT relaxed: a decision after the window stays unpriced and immutable', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start));
    // First evaluation after the window: bar present, mark available, but the
    // decision clock is +25s past the signal — unpriced, with the reason.
    await observer.observePosition(
      input(C15_SIGNAL_AT + 25_000, C15_SIGNAL_AT + 24_000, {
        receivedAt: new Date(C15_SIGNAL_AT + 25_100),
      }),
    );
    const c15 = db.rows.get('C15_REF')?.payload;
    expect(c15?.mark).toBeNull();
    expect(c15?.markRejectReason).toBe('MARK_WINDOW_CLOSED');
    expect(c15?.pricingBasis).toBe('UNPRICED');
    // No later tick may reprice an immutable terminal.
    await observer.observePosition(
      input(C15_SIGNAL_AT + 40_000, C15_SIGNAL_AT + 39_000, {
        receivedAt: new Date(C15_SIGNAL_AT + 40_100),
      }),
    );
    expect(db.rows.get('C15_REF')?.payload?.mark).toBeNull();
    // No later tick may reprice an immutable terminal: exactly one INSERT
    // per evidence row, ever.
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO')).length).toBe(
      db.rows.size,
    );
  });

  it('bounds same-minute reevaluation at 12 attempts (the 5s-loop cadence), lifted next minute', async () => {
    const db = store({ bars: 14 }); // all expected bars present, no signal ⇒ WAIT
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start, start)); // enrolment minute: early WAIT, no bar query
    const minute = start + 14 * F6B_MINUTE_MS;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await observer.observePosition(input(minute + attempt * 4_000, minute + attempt * 4_000));
    }
    const barQueries = () =>
      db.query.mock.calls.filter(([sql]) => sql.includes('provider_quote_candles')).length;
    // 12 allowed attempts in the minute; the 13th–15th same-minute ticks are
    // blocked by the attempts cap (bounded reevaluation, not unbounded I/O).
    expect(barQueries()).toBe(12);
    // The next minute lifts the block (bounded per minute, never forever).
    await observer.observePosition(input(minute + 61_000, minute + 61_000));
    expect(barQueries()).toBe(13);
  });
});
