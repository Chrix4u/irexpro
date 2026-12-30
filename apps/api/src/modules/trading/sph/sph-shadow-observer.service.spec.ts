/**
 * IREX-SPH-001 — SHADOW observer ledger regression.
 *
 * Covers: forward-only enrolment, one ADMISSION row, bounded DECISION rows
 * (activation, harvest recommendation, break-even/partial feasibility),
 * restart determinism (a fresh instance recomputes the same earliest
 * decision and never duplicates rows), admission-drift terminal, mode
 * gating and error containment — mirroring the f6b observer discipline.
 */
import type { DataSource } from 'typeorm';
import { SphObserveInput, SphShadowObserverService } from './sph-shadow-observer.service';
import { SPH_MINUTE_MS } from './sph-shadow-policy';

const start = Date.parse('2026-12-29T09:00:00Z');

function input(minutes: number, delay = 5_000, netPnl = 3): SphObserveInput {
  return {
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
    observedAt: new Date(start + minutes * SPH_MINUTE_MS + delay),
    mark: {
      observedAtMs: start + minutes * SPH_MINUTE_MS + delay,
      stale: false,
      price: 104,
      netPnl,
    },
  };
}

/**
 * A causal path that activates SPH (peak net of costs) and then breaches the
 * retention floor: bars 0..13 warm up around 100; bars 14..17 run to a 112
 * high; bars 18+ give the whole move back.
 */
function store() {
  const rows = new Map<
    string,
    { phase: string; decision_at: Date; payload: Record<string, unknown> }
  >();
  const query = jest.fn(async (sql: string, args: unknown[]) => {
    if (sql.startsWith('SELECT phase'))
      return [...rows.entries()].map(([k, v]) => ({
        phase: v.phase,
        decision_at: v.decision_at,
        payload: v.payload,
        key: k,
      }));
    if (sql.includes('INSERT INTO trading.sph_shadow_evidence')) {
      const phase = args[4] as string;
      const decisionAt = args[5] as Date;
      const key = `${phase}:${decisionAt.toISOString()}`;
      if (!rows.has(key))
        rows.set(key, {
          phase,
          decision_at: decisionAt,
          payload: JSON.parse(args[6] as string),
        });
      return [];
    }
    if (sql.includes('provider_quote_candles')) {
      // A provisional quote row has the native source string as well.
      // SPH must consume only genuine historical-finalized trendbars.
      expect(sql).toContain('historical_finalized_at IS NOT NULL');
      return Array.from({ length: 24 }, (_, i) => ({
        bucket_time: new Date(start + i * SPH_MINUTE_MS),
        open: i < 14 ? 100 : i < 18 ? 104 + (i - 14) : 106,
        high: i < 14 ? 100.6 : i < 18 ? 105 + (i - 14) * 2 : 106.2,
        low: i < 14 ? 99.4 : i < 18 ? 103.8 : 99,
        close: i < 14 ? 100 : i < 18 ? 104.5 + (i - 14) * 1.8 : 100,
      }));
    }
    throw new Error('unrecognized query');
  });
  return { rows, query, source: { query } as unknown as DataSource };
}

describe('SPH independent forward ledger', () => {
  const originalMode = process.env.IREXPRO_SPH_SHADOW_MODE;
  beforeEach(() => {
    delete process.env.IREXPRO_SPH_SHADOW_MODE;
    delete process.env.IREXPRO_SPH_CONFIG;
  });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.IREXPRO_SPH_SHADOW_MODE;
    else process.env.IREXPRO_SPH_SHADOW_MODE = originalMode;
  });

  it('enrols forward, records the first harvest recommendation once, and survives a restart', async () => {
    const db = store();
    const observer = new SphShadowObserverService(db.source);
    await observer.observePosition(input(0));
    await observer.observePosition(input(15));
    await observer.observePosition(input(20));
    await observer.observePosition(input(21));
    const restarted = new SphShadowObserverService(db.source);
    await restarted.observePosition(input(22));
    const decisions = [...db.rows.values()].filter((r) => r.phase === 'DECISION');
    expect(
      [...db.rows.values()].some((r) => r.phase === 'ADMISSION' && r.decision_at.getTime() === 0),
    ).toBe(true);
    expect(decisions.length).toBeGreaterThan(0);
    const harvests = decisions.filter(
      (r) =>
        typeof r.payload.reason === 'string' && String(r.payload.reason).startsWith('HARVEST_'),
    );
    expect(harvests.length).toBeGreaterThanOrEqual(1);
    expect(harvests[0]?.payload).toMatchObject({
      basis: 'SHADOW_RECOMMENDATION_NOT_AN_ORDER',
      mark: expect.objectContaining({ netPnl: expect.any(Number) }),
    });
    const insertCalls = db.query.mock.calls.filter(([sql]) =>
      (sql as string).includes('INSERT INTO'),
    ).length;
    expect(insertCalls).toBeGreaterThanOrEqual(2);
    expect(insertCalls).toBeLessThanOrEqual(6);
  });

  it('never enrols a pre-existing position (forward cohort only)', async () => {
    const db = store();
    const observer = new SphShadowObserverService(db.source);
    await observer.observePosition(input(15));
    expect(db.rows.size).toBe(0);
    const forward = new SphShadowObserverService(db.source);
    await forward.observePosition(input(0));
    await forward.observePosition(input(21));
    expect(db.rows.size).toBeGreaterThan(0);
  });

  it('terminates on admission drift and writes nothing further', async () => {
    const db = store();
    const observer = new SphShadowObserverService(db.source);
    await observer.observePosition(input(0));
    const changed = input(20);
    changed.admission.lotSize = 2;
    await observer.observePosition(changed);
    const terminals = [...db.rows.values()].filter((r) => r.phase === 'TERMINAL');
    expect(terminals.length).toBe(1);
    expect(terminals[0]?.payload).toMatchObject({ reason: 'ADMISSION_CHANGED' });
    const after = db.query.mock.calls.length;
    await observer.observePosition(input(21));
    expect(db.query.mock.calls.length).toBe(after);
  });

  it('disabled or invalid modes perform no I/O; database errors never propagate', async () => {
    const db = store();
    const observer = new SphShadowObserverService(db.source);
    process.env.IREXPRO_SPH_SHADOW_MODE = 'DEMO_ACTIVE';
    await observer.observePosition(input(0));
    expect(db.query).not.toHaveBeenCalled();
    delete process.env.IREXPRO_SPH_SHADOW_MODE;
    db.query.mockRejectedValueOnce(new Error('test outage'));
    await expect(observer.observePosition(input(0))).resolves.toBeUndefined();
  });

  it('clamps an unparseable config to the pre-registered defaults and still observes', async () => {
    process.env.IREXPRO_SPH_CONFIG = '{not json';
    const db = store();
    const observer = new SphShadowObserverService(db.source);
    await observer.observePosition(input(0));
    await observer.observePosition(input(21));
    expect(db.rows.size).toBeGreaterThan(0);
    const admissionRow = [...db.rows.values()].find((r) => r.phase === 'ADMISSION');
    expect(admissionRow?.payload.config).toMatchObject({ actR: 0.4, ret0: 0.65 });
  });
});
