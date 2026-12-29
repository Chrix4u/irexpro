import type { DataSource } from 'typeorm';
import { F6bObserveInput, F6bShadowObserverService } from './f6b-shadow-observer.service';
import { F6B_MINUTE_MS } from './f6b-shadow-policy';

const start = Date.parse('2026-12-01T09:00:00Z');
const input = (minutes: number, delay = 5_000): F6bObserveInput => ({
  tradeId: 'trade',
  userId: 'owner',
  brokerConnectionId: 'broker',
  accountType: 'LIVE',
  admission: {
    openedAtMs: start,
    direction: 'BUY',
    entry: 100,
    originalStop: 80,
    originalTarget: 140,
    riskPnl: 20,
    lotSize: 1,
    instrument: 'EURUSD',
    currency: 'USD',
  },
  observedAt: new Date(start + minutes * F6B_MINUTE_MS + delay),
  mark: {
    observedAtMs: start + minutes * F6B_MINUTE_MS + delay,
    price: 98,
    netPnl: -3,
    stale: false,
  },
});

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
      return Array.from({ length: 17 }, (_, i) => ({
        bucket_time: new Date(start + i * F6B_MINUTE_MS),
        open: i < 14 ? 110 : 100,
        high: i < 14 ? 112 : 105,
        low: i < 14 ? 108 : 99,
        close: i < 14 ? 110 : 100,
      }));
    throw new Error('unrecognized query');
  });
  return { rows, query, source: { query } as unknown as DataSource };
}

describe('F6B independent forward ledger', () => {
  const originalMode = process.env.IREXPRO_F6B_SHADOW_MODE;
  beforeEach(() => {
    delete process.env.IREXPRO_F6B_SHADOW_MODE;
  });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.IREXPRO_F6B_SHADOW_MODE;
    else process.env.IREXPRO_F6B_SHADOW_MODE = originalMode;
  });

  it('enrols forward, records first matched C15 and F6B marks once, survives restart', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(0));
    await observer.observePosition(input(15));
    await observer.observePosition(input(16));
    await Promise.all([observer.observePosition(input(17)), observer.observePosition(input(17))]);
    const restarted = new F6bShadowObserverService(db.source);
    await restarted.observePosition(input(18));
    expect(db.rows.size).toBe(3);
    expect(db.rows.get('C15_REF')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_1',
      mark: { netR: -0.15 },
    });
    expect(db.rows.get('F6B')?.payload).toMatchObject({
      reason: 'ATR_TRAIL_CONF_3',
      mark: { netR: -0.15 },
    });
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO')).length).toBe(3);
  });

  it('never enrols a pre-existing position and never backprices a late decision', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(15));
    expect(db.rows.size).toBe(0);
    const forward = new F6bShadowObserverService(db.source);
    await forward.observePosition(input(0));
    await forward.observePosition(input(18));
    expect(db.rows.get('F6B')?.payload).toMatchObject({ reason: 'ATR_TRAIL_CONF_3', mark: null });
  });

  it('retries a not-yet-observed broker mark in the decision window and refuses admission drift', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    await observer.observePosition(input(0));
    const bad = input(15);
    bad.mark.stale = true;
    await observer.observePosition(bad);
    expect(db.rows.has('C15_REF')).toBe(false);
    await observer.observePosition(input(15, 10_000));
    expect(db.rows.get('C15_REF')?.payload.mark).not.toBeNull();
    const changed = input(16);
    changed.admission.lotSize = 2;
    await observer.observePosition(changed);
    expect(db.rows.get('F6B')?.payload).toMatchObject({ reason: 'ADMISSION_CHANGED', mark: null });
  });

  it('disabled or invalid modes perform no I/O; database errors never propagate', async () => {
    const db = store();
    const observer = new F6bShadowObserverService(db.source);
    process.env.IREXPRO_F6B_SHADOW_MODE = 'DEMO_ACTIVE';
    await observer.observePosition(input(0));
    expect(db.query).not.toHaveBeenCalled();
    delete process.env.IREXPRO_F6B_SHADOW_MODE;
    db.query.mockRejectedValueOnce(new Error('test outage'));
    await expect(observer.observePosition(input(0))).resolves.toBeUndefined();
  });
});
