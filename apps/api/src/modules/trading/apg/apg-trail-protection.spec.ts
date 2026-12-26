/**
 * IREX-APG-004 — C15 trail protection unit tests (§5 operational integration).
 *
 * Verifies the qualified replay semantics in runtime form: trail math for
 * BUY/SELL, decision-time candle selection (closed post-entry buckets only),
 * warmup gating, restart determinism, config fail-closed parsing, DEMO/LIVE
 * independent modes, structural LIVE non-execution, broker reconciliation
 * (never-widen), SHADOW evidence-only proposals, DEMO_ACTIVE dispatch through
 * the safety adapter, and M1-bucket decisionId idempotency.
 */
import {
  ApgTrailProtectionService,
  ApgTrailProtectionSettings,
  computeApgTrailStop,
  parseApgTrailSettings,
} from './trail-protection';
import { ApgDecisionEvidenceService } from './decision-evidence.service';
import { ApgExecutionDelegate } from './execution-safety';
import { candle, facts, makeM1Series, mark, telemetry } from './apg-test-helpers';
import { ApgM1Candle } from './apg-contracts';

const MIN = 60_000;

class RecordingEvidenceService {
  readonly rows: Array<Record<string, unknown>> = [];
  async record(input: Record<string, unknown>): Promise<void> {
    this.rows.push(input);
  }
}

function delegateWithStop(stop: number | null, calls: string[]): ApgExecutionDelegate {
  return {
    closeTrade: async (tradeId: string, _userId: string, reason: string) => {
      calls.push(`close:${tradeId}:${reason}`);
      return { ok: true };
    },
    modifyProtectiveStop: async (input: { newStopLoss: number }) => {
      calls.push(`modify:${input.newStopLoss}`);
      return { confirmed: true, stopLoss: input.newStopLoss };
    },
    getCurrentStop: async () => stop,
    getCurrentLots: async () => 0.05,
  };
}

const SETTINGS: ApgTrailProtectionSettings = {
  demoMode: 'DEMO_ACTIVE',
  liveMode: 'DISABLED',
  k: 1.5,
  atrBars: 15,
  activationBar: 14,
};

describe('computeApgTrailStop (pure C15 semantics)', () => {
  const openedAt = new Date('2026-12-22T08:00:00Z');

  test('BUY: trail = post-entry peak − k×ATR over closed buckets', () => {
    const observedAt = new Date(openedAt.getTime() + 21 * MIN);
    const candles: ApgM1Candle[] = [];
    let price = 1.1;
    for (let i = 0; i < 20; i++) {
      const o = price;
      const c = o + 0.00005; // steady rise
      const h = c + 0.00002;
      const l = o - 0.00002;
      candles.push(candle(new Date(openedAt.getTime() + (i + 1) * MIN), o, h, l, c));
      price = c;
    }
    const trail = computeApgTrailStop({
      facts: { ...facts(), openedAt },
      m1Candles: candles,
      observedAt,
      settings: SETTINGS,
    });
    expect(trail.ready).toBe(true);
    expect(trail.barsSinceEntry).toBe(20);
    // ATR = mean(h − l) = 0.00009 for every bar (rise 0.00005 + wick 0.00004)
    expect(trail.atr).toBeCloseTo(0.00009, 8);
    // peak = highest high = last bar's high
    const peak = Math.max(...candles.map((c) => c.high));
    expect(trail.peakPrice).toBeCloseTo(peak, 8);
    expect(trail.trailStop).toBeCloseTo(peak - 1.5 * 0.00009, 8);
  });

  test('SELL: trail = post-entry low + k×ATR', () => {
    const observedAt = new Date(openedAt.getTime() + 21 * MIN);
    const candles: ApgM1Candle[] = [];
    let price = 1.1;
    for (let i = 0; i < 20; i++) {
      const o = price;
      const c = o - 0.00005; // steady fall
      const h = o + 0.00002;
      const l = c - 0.00002;
      candles.push(candle(new Date(openedAt.getTime() + (i + 1) * MIN), o, h, l, c));
      price = c;
    }
    const trail = computeApgTrailStop({
      facts: { ...facts(), direction: 'SELL' as const, openedAt },
      m1Candles: candles,
      observedAt,
      settings: SETTINGS,
    });
    expect(trail.ready).toBe(true);
    const low = Math.min(...candles.map((c) => c.low));
    expect(trail.peakPrice).toBeCloseTo(low, 8);
    expect(trail.trailStop).toBeCloseTo(low + 1.5 * 0.00009, 8);
  });

  test('warmup: not ready before activationBar+1 closed post-entry bars', () => {
    const observedAt = new Date(openedAt.getTime() + 11 * MIN);
    const candles = makeM1Series({
      from: new Date(openedAt.getTime() + MIN),
      bars: 10,
      start: 1.1,
      drift: 0.00001,
      noise: 0.00002,
    });
    const trail = computeApgTrailStop({
      facts: { ...facts(), openedAt },
      m1Candles: candles,
      observedAt,
      settings: SETTINGS,
    });
    expect(trail.ready).toBe(false);
    expect(trail.barsSinceEntry).toBe(10);
  });

  test('decision-time only: the forming bucket and pre-entry buckets are excluded', () => {
    const observedAt = new Date(openedAt.getTime() + 16 * MIN);
    // 20 pre-entry bars, 15 closed post-entry bars, 1 forming bar
    const candles: ApgM1Candle[] = [];
    for (let i = 0; i < 20; i++) {
      candles.push(candle(new Date(openedAt.getTime() + (i - 20) * MIN), 1.5, 1.5, 1.5, 1.5));
    }
    for (let i = 0; i < 15; i++) {
      const t = new Date(openedAt.getTime() + (i + 1) * MIN);
      candles.push(candle(t, 1.1, 1.1001, 1.0999, 1.10005));
    }
    // forming bucket: bucket_time = observedAt − 30s ⇒ closes at +30s > observedAt
    candles.push(candle(new Date(observedAt.getTime() - 30_000), 9, 9, 9, 9));
    const trail = computeApgTrailStop({
      facts: { ...facts(), openedAt },
      m1Candles: candles,
      observedAt,
      settings: SETTINGS,
    });
    expect(trail.barsSinceEntry).toBe(15);
    expect(trail.ready).toBe(true);
    expect(trail.peakPrice).toBeCloseTo(1.1001, 8); // the 9.0 forming bar excluded
  });

  test('restart determinism: candle order does not matter', () => {
    const observedAt = new Date(openedAt.getTime() + 20 * MIN);
    const candles = makeM1Series({
      from: new Date(openedAt.getTime() + MIN),
      bars: 20,
      start: 1.1,
      drift: 0.00003,
      noise: 0.00004,
      seed: 7,
    });
    const a = computeApgTrailStop({
      facts: { ...facts(), openedAt },
      m1Candles: candles,
      observedAt,
      settings: SETTINGS,
    });
    const shuffled = [...candles].reverse(); // deployed order is newest-first anyway
    const b = computeApgTrailStop({
      facts: { ...facts(), openedAt },
      m1Candles: shuffled,
      observedAt,
      settings: SETTINGS,
    });
    expect(a.trailStop).toBe(b.trailStop);
    expect(a.peakPrice).toBe(b.peakPrice);
    expect(a.atr).toBe(b.atr);
  });
});

describe('parseApgTrailSettings (fail-closed config)', () => {
  test('defaults: DEMO SHADOW, LIVE DISABLED, k=1.5, ATR 15, activation 14', () => {
    const s = parseApgTrailSettings({});
    expect(s).toEqual({
      demoMode: 'SHADOW',
      liveMode: 'DISABLED',
      k: 1.5,
      atrBars: 15,
      activationBar: 14,
    });
  });

  test('invalid values fail closed', () => {
    const s = parseApgTrailSettings({
      IREXPRO_APG_TRAIL_DEMO_MODE: 'DEMO_ACTIVE',
      IREXPRO_APG_TRAIL_LIVE_MODE: 'DEMO_ACTIVE', // executing value on LIVE — rejected
      IREXPRO_APG_TRAIL_K: 'not-a-number',
      IREXPRO_APG_TRAIL_ATR_BARS: '3',
    });
    expect(s.demoMode).toBe('DEMO_ACTIVE');
    expect(s.liveMode).toBe('DISABLED'); // fail-closed
    expect(s.k).toBe(1.5);
    expect(s.atrBars).toBe(15);
  });

  test('LIVE mode space has no executing value', () => {
    expect(parseApgTrailSettings({ IREXPRO_APG_TRAIL_LIVE_MODE: 'SHADOW' }).liveMode).toBe(
      'SHADOW',
    );
    expect(parseApgTrailSettings({ IREXPRO_APG_TRAIL_LIVE_MODE: 'LIVE' }).liveMode).toBe(
      'DISABLED',
    );
    expect(parseApgTrailSettings({ IREXPRO_APG_TRAIL_LIVE_MODE: 'ACTIVE' }).liveMode).toBe(
      'DISABLED',
    );
  });
});

describe('ApgTrailProtectionService (runtime behavior)', () => {
  const openedAt = new Date('2026-12-22T08:00:00Z');

  function risingCandles(bars: number): ApgM1Candle[] {
    const candles: ApgM1Candle[] = [];
    let price = 1.1;
    for (let i = 0; i < bars; i++) {
      const o = price;
      const c = o + 0.00006;
      candles.push(
        candle(new Date(openedAt.getTime() + (i + 1) * MIN), o, c + 0.00002, o - 0.00002, c),
      );
      price = c;
    }
    return candles; // oldest first
  }

  function input(bars = 20, overrides: Record<string, unknown> = {}) {
    const candles = risingCandles(bars);
    const observedAt = new Date(openedAt.getTime() + bars * MIN + 5_000);
    const lastClose = candles[candles.length - 1].close;
    return {
      facts: { ...facts(), openedAt },
      mark: mark({ currentPrice: lastClose, observedAt, markObservedAt: observedAt }),
      telemetry: telemetry({ maxFavorablePnl: 3, observationCount: bars }),
      m1Candles: candles.reverse(), // newest-first (deployed ordering)
      observedAt,
      ...overrides,
    };
  }

  test('DEMO_ACTIVE: dispatches the tighten through the safety adapter', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      SETTINGS,
    );
    const result = await service.observe(input());
    expect(result.action).toBe('TIGHTEN_STOP');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^modify:/);
    const proposed = Number(calls[0].split(':')[1]);
    expect(proposed).toBeGreaterThan(1.099); // tightened
    expect(proposed).toBeLessThan(result.trail?.peakPrice ?? 0);
    expect(evidence.rows).toHaveLength(1);
  });

  test('idempotency: the same M1 bucket never dispatches twice', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      SETTINGS,
    );
    const first = await service.observe(input());
    expect(first.action).toBe('TIGHTEN_STOP');
    // Same bucket again (the 5s loop re-evaluates within the minute): the
    // adapter's decisionId idempotency refuses the duplicate — the broker
    // sees exactly one modification.
    const second = await service.observe(input());
    expect(second.action).toBe('TIGHTEN_STOP');
    expect(second.outcome?.status).toBe('REFUSED');
    expect(calls).toHaveLength(1); // exactly one broker modification
  });

  test('SHADOW mode: proposal recorded, nothing dispatched', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      { ...SETTINGS, demoMode: 'SHADOW' },
    );
    const result = await service.observe(input());
    expect(result.action).toBe('SHADOW_PROPOSAL');
    expect(calls).toHaveLength(0);
    expect(evidence.rows).toHaveLength(1);
    const decision = evidence.rows[0].decision as { reasonCodes: string[] };
    expect(decision.reasonCodes).toContain('SHADOW_PROPOSAL');
  });

  test('never-widen: broker stop tighter than trail ⇒ HOLD, no dispatch', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.2, calls), // far above any trail proposal
      undefined,
      SETTINGS,
    );
    const result = await service.observe(input());
    expect(result.action).toBe('HOLD');
    expect(calls).toHaveLength(0);
  });

  test('missing broker stop ⇒ REFUSED_UNPROVABLE_STATE (fail-closed)', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(null, calls),
      undefined,
      SETTINGS,
    );
    const result = await service.observe(input());
    expect(result.action).toBe('REFUSED');
    expect(result.reason).toBe('REFUSED_UNPROVABLE_STATE');
    expect(calls).toHaveLength(0);
  });

  test('LIVE accounts never execute: default DISABLED ⇒ NOOP; SHADOW ⇒ evidence only', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      { ...SETTINGS, liveMode: 'DISABLED' },
    );
    const liveInput = input(20, { facts: { ...facts(), openedAt, accountType: 'LIVE' as const } });
    expect(await service.observe(liveInput)).toMatchObject({
      action: 'NOOP',
      reason: 'TRAIL_DISABLED',
    });

    const shadowLive = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      { ...SETTINGS, demoMode: 'DEMO_ACTIVE', liveMode: 'SHADOW' },
    );
    const r2 = await shadowLive.observe(liveInput);
    expect(r2.action).toBe('SHADOW_PROPOSAL'); // evidence only
    expect(calls).toHaveLength(0); // NEVER a broker modification on LIVE
  });

  test('warmup: no proposal before 15 closed post-entry bars', async () => {
    const calls: string[] = [];
    const evidence = new RecordingEvidenceService();
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, calls),
      undefined,
      SETTINGS,
    );
    const result = await service.observe(input(10));
    expect(result.action).toBe('NOOP');
    expect(result.reason).toBe('TRAIL_WARMUP');
    expect(calls).toHaveLength(0);
  });

  test('restart recovery: a fresh service instance reaches the same proposal', async () => {
    const callsA: string[] = [];
    const callsB: string[] = [];
    const serviceA = new ApgTrailProtectionService(
      new RecordingEvidenceService() as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, callsA),
      undefined,
      SETTINGS,
    );
    const observed = input();
    const a = await serviceA.observe(observed);
    // "Restart": brand-new instance, same persisted inputs (candles + broker).
    const serviceB = new ApgTrailProtectionService(
      new RecordingEvidenceService() as unknown as ApgDecisionEvidenceService,
      delegateWithStop(1.099, callsB),
      undefined,
      SETTINGS,
    );
    const b = await serviceB.observe(observed);
    expect(a.proposedStop).toBe(b.proposedStop);
    expect(b.proposedStop).toBeGreaterThan(1.099);
  });

  test('broker reconciliation: after a confirmed tighten the next tick holds', async () => {
    const calls: string[] = [];
    let brokerStop = 1.099;
    const evidence = new RecordingEvidenceService();
    const delegate: ApgExecutionDelegate = {
      closeTrade: async () => ({}),
      modifyProtectiveStop: async (input: { newStopLoss: number }) => {
        calls.push(`modify:${input.newStopLoss}`);
        brokerStop = input.newStopLoss;
        return { confirmed: true, stopLoss: input.newStopLoss };
      },
      getCurrentStop: async () => brokerStop,
      getCurrentLots: async () => 0.05,
    };
    const service = new ApgTrailProtectionService(
      evidence as unknown as ApgDecisionEvidenceService,
      delegate,
      undefined,
      SETTINGS,
    );
    const first = await service.observe(input());
    expect(first.action).toBe('TIGHTEN_STOP');
    const second = await service.observe(input());
    expect(second.action).toBe('HOLD'); // broker stop now at the trail ⇒ nothing to do
    expect(calls).toHaveLength(1);
  });
});
