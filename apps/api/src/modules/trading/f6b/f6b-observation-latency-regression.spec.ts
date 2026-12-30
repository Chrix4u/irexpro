/**
 * IREX telemetry recovery (2026-12-30) — F6B/C15 observation-latency
 * regression.
 *
 * THE DEFECT THIS FILE FREEZES (2026-12-29 LIVE incidents, two verified LIVE
 * positions — an AUDUSD BUY and an EURUSD BUY): the terminal F6B/C15_REF
 * signals were evaluated 20-64 seconds after the confirming bar close because
 * the just-closed M1 bar only reached `provider_quote_candles` on the next 15s
 * rotation slot (3 of 6 instruments per cycle). By then the frozen 20-second
 * decision-mark window (F6B_MARK_MAX_DELAY_MS) had elapsed, so f6bMarkProxy()
 * correctly returned null and the terminals were recorded UNPRICED — matching
 * production exactly ("execution-price proxies were null, with observation
 * delays ... 20 to 64 seconds").
 *
 * These specs pin BOTH sides of the correction:
 *   (a) when the just-closed bar is stored within the window (the
 *       minute-aligned collector pass lands it ~2s after close), the SAME
 *       signal is PRICED — the data-collection fix works through the
 *       unchanged observer;
 *   (b) the 20-second freshness rule itself is NOT relaxed: a bar that
 *       arrives late still yields an unpriced terminal, and no mark is ever
 *       backfilled or manufactured.
 */
import type { DataSource } from 'typeorm';
import { F6bObserveInput, F6bShadowObserverService } from './f6b-shadow-observer.service';
import { F6B_MARK_MAX_DELAY_MS, F6B_MINUTE_MS } from './f6b-shadow-policy';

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

function input(atMs: number, markPnl: number): F6bObserveInput {
  return {
    tradeId: 'trade',
    userId: 'owner',
    brokerConnectionId: 'broker',
    accountType: 'LIVE',
    admission,
    observedAt: new Date(atMs),
    mark: {
      observedAtMs: atMs,
      stale: false,
      price: 101,
      netPnl: markPnl,
    },
  };
}

function store() {
  const rows = new Map<string, { phase: string; payload: Record<string, unknown> }>();
  const query = jest.fn(async (sql: string, args: unknown[]) => {
    if (sql.startsWith('SELECT phase')) return [...rows.values()];
    if (sql.includes('INSERT INTO trading.f6b_shadow_evidence')) {
      const phase = args[4] as string;
      if (!rows.has(phase)) rows.set(phase, { phase, payload: JSON.parse(args[5] as string) });
      return [];
    }
    if (sql.includes('provider_quote_candles'))
      return Array.from({ length: 18 }, (_, i) => ({
        bucket_time: new Date(start + i * F6B_MINUTE_MS),
        open: i < 14 ? 110 : 103,
        high: i < 14 ? 112 : 104,
        low: i < 14 ? 108 : 99,
        close: i < 14 ? 110 : 100,
      }));
    throw new Error('unrecognized query');
  });
  return { rows, query, source: { query } as unknown as DataSource };
}

// Bar m=14 (close 100 vs trail ~105.9) is the first breaching close: the
// C15_REF signal fires at its close (start + 15 min); the third consecutive
// breaching close is bar 16, so the F6B signal fires at start + 17 min.
const C15_SIGNAL_AT = start + 15 * F6B_MINUTE_MS;
const F6B_SIGNAL_AT = start + 17 * F6B_MINUTE_MS;

describe('F6B/C15 observation latency — the 2026-12-29 incident mechanism', () => {
  const originalMode = process.env.IREXPRO_F6B_SHADOW_MODE;
  beforeEach(() => {
    delete process.env.IREXPRO_F6B_SHADOW_MODE;
  });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.IREXPRO_F6B_SHADOW_MODE;
    else process.env.IREXPRO_F6B_SHADOW_MODE = originalMode;
  });

  it('enrols, then prices the terminals when each bar lands inside the 20s window (the minute-aligned fixed path)', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start + 30_000, 5));
    await observer.observePosition(input(C15_SIGNAL_AT + 11_000, 2.2));
    await observer.observePosition(input(F6B_SIGNAL_AT + 11_000, 2.2));
    expect(db.rows.get('F6B')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_3',
      mark: expect.objectContaining({ netPnl: 2.2 }),
    });
    expect(db.rows.get('C15_REF')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_1',
      mark: expect.objectContaining({ netPnl: 2.2 }),
    });
  });

  it('keeps the terminals UNPRICED when the bar lands late (the incident posture) — the 20s rule is not relaxed', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start + 30_000, 5));
    await observer.observePosition(input(F6B_SIGNAL_AT + 30_000, 2.2));
    expect(db.rows.get('F6B')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_3',
      mark: null,
    });
    expect(db.rows.get('C15_REF')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_1',
      mark: null,
    });
  });

  it('a 64s delay (the worst observed incident delay) still records unpriced terminals exactly once', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(start + 30_000, 5));
    await observer.observePosition(input(F6B_SIGNAL_AT + 64_000, 1.1));
    await observer.observePosition(input(F6B_SIGNAL_AT + 70_000, 1.0));
    const inserts = db.query.mock.calls.filter(([sql]) =>
      (sql as string).includes('INSERT INTO'),
    ).length;
    expect(db.rows.get('F6B')?.payload.mark).toBeNull();
    expect(db.rows.get('C15_REF')?.payload.mark).toBeNull();
    expect(inserts).toBe(3);
  });

  it('the freshness cap is exactly the frozen 20 seconds — unchanged by this correction', () => {
    expect(F6B_MARK_MAX_DELAY_MS).toBe(20_000);
  });
});
