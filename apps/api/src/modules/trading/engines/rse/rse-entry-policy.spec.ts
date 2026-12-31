import { RseTickWindow } from './rse-tick-window';
import { computeRseFeatures } from './rse-features';
import { evaluateRseEntry, RSE_NEUTRAL_HTF } from './rse-entry-policy';

function trendingTicks(
  startTs: number,
  n: number,
  startMid: number,
  step: number,
  spread = 0.0002,
  intervalMs = 500,
  jitter = 0.00001,
  secondHalfStep?: number,
): Array<{ bid: number; ask: number; tsMs: number }> {
  const out: Array<{ bid: number; ask: number; tsMs: number }> = [];
  const half = Math.floor(n / 2);
  for (let i = 0; i < n; i += 1) {
    // Period-4 jitter: cancels at every 4-tick boundary so half-split
    // arithmetic is deterministic; keeps per-tick variance non-zero.
    const noise = [jitter, -jitter, -jitter, jitter][i % 4];
    const effectiveStep = secondHalfStep !== undefined && i >= half ? secondHalfStep : step;
    const mid =
      startMid + step * Math.min(i, half) + (i > half ? effectiveStep * (i - half) : 0) + noise;
    out.push({ bid: mid - spread / 2, ask: mid + spread / 2, tsMs: startTs + i * intervalMs });
  }
  return out;
}

describe('RSE tick window', () => {
  it('accumulates in order and caps capacity', () => {
    const w = new RseTickWindow(5, 5_000);
    for (let i = 0; i < 12; i += 1) w.push(1 + i * 0.0001, 1.0002 + i * 0.0001, i * 100);
    expect(w.size).toBe(5);
    const snap = w.snapshot();
    expect(snap[0].tsMs).toBe(700); // oldest retained
    expect(snap[snap.length - 1].tsMs).toBe(1100);
  });

  it('rejects crossed/malformed quotes', () => {
    const w = new RseTickWindow(5, 5_000);
    w.push(1.1, 1.0, 0); // crossed (ask < bid)
    w.push(Number.NaN, 1.0, 0);
    expect(w.size).toBe(0);
  });

  it('detects stale feeds', () => {
    const w = new RseTickWindow(5, 2_000);
    w.push(1.0, 1.0002, 10_000);
    expect(w.isStale(11_500)).toBe(false);
    expect(w.isStale(13_000)).toBe(true);
  });
});

describe('RSE features + entry policy (sub-minute, cost-aware)', () => {
  const now = 1_700_000_000_000;

  it('rising, ACCELERATING window → BUY qualification with momentum + acceleration evidence', () => {
    // First half +0.00004/tick, second half +0.00007/tick → positive acceleration.
    const ticks = trendingTicks(now - 12_000, 24, 1.1, 0.00004, 0.0002, 500, 0.00001, 0.00007);
    const features = computeRseFeatures(ticks, 20_000)!;
    expect(features).not.toBeNull();
    expect(features.momentum).toBeGreaterThan(0);
    expect(features.acceleration).toBeGreaterThan(0);
    const decision = evaluateRseEntry(features);
    expect(decision.outcome).toBe('QUALIFIED');
    if (decision.outcome === 'QUALIFIED') {
      expect(decision.direction).toBe('BUY');
      expect(decision.confidence).toBeGreaterThanOrEqual(0.62);
      expect(Number.isFinite(decision.confidence)).toBe(true);
    }
  });

  it('falling window → SELL qualification', () => {
    const ticks = trendingTicks(now - 12_000, 24, 1.1, -0.00004);
    const features = computeRseFeatures(ticks, 20_000)!;
    const decision = evaluateRseEntry(features);
    expect(decision.outcome).toBe('QUALIFIED');
    if (decision.outcome === 'QUALIFIED') expect(decision.direction).toBe('SELL');
  });

  it('flat window → explicit NO_TRADE (no blind slot filling)', () => {
    const ticks = trendingTicks(now - 12_000, 24, 1.1, 0);
    const features = computeRseFeatures(ticks, 20_000)!;
    const decision = evaluateRseEntry(features);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('NO_DIRECTIONAL_EDGE');
  });

  it('spread expansion blocks entries (cost awareness)', () => {
    // First 20 ticks normal spread, last 4 ticks spread 4x.
    const ticks = [
      ...trendingTicks(now - 12_000, 20, 1.1, 0.00003, 0.0002),
      ...trendingTicks(now - 2_000, 4, 1.1006, 0.00003, 0.0008),
    ];
    const features = computeRseFeatures(ticks, 20_000)!;
    expect(features.spreadRatio).toBeGreaterThan(1.8);
    const decision = evaluateRseEntry(features);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('SPREAD_EXPANDED');
  });

  it('false-breakout rejection traps are NOT chased', () => {
    // Early window trends DOWN (earlyLow 1.1000); a deep push below the
    // early low is then REJECTED — price snaps back above it. Momentum is
    // still negative (SELL-bait) but the downside breakout was rejected.
    const mids = [
      1.101,
      1.1008,
      1.1006,
      1.1004,
      1.1002,
      1.1, // early trend, earlyLow = 1.1000
      1.0994,
      1.099, // push BELOW the early low
      1.0996,
      1.0999,
      1.1001, // snap back ABOVE the early low (rejection)
    ];
    const ticks = mids.map((mid, i) => ({
      bid: mid - 0.0001,
      ask: mid + 0.0001,
      tsMs: now - (mids.length - i) * 1000,
    }));
    const features = computeRseFeatures(ticks, 60_000)!;
    expect(features.downsideRejected).toBe(true);
    // A looser momentum floor exercises the trap branch directly (the trap
    // check runs AFTER the momentum gate in the policy).
    const decision = evaluateRseEntry(features, {
      minSamples: 10,
      maxSpreadRatio: 2,
      minTickRate: 0.01,
      minMomentum: 0.05,
      minAcceleration: 0,
      minConfidence: 0.62,
    });
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') {
      expect(decision.reason).toBe('FALSE_BREAKOUT_TRAP');
    }
  });

  it('HTF context can only VETO (M1 strongly against blocks, neutral allows)', () => {
    const ticks = trendingTicks(now - 12_000, 24, 1.1, 0.00004);
    const features = computeRseFeatures(ticks, 20_000)!;
    const veto = evaluateRseEntry(features, undefined, {
      m1Trend: 'DOWN',
      m5Trend: 'NEUTRAL',
      available: true,
    });
    expect(veto.outcome).toBe('NO_TRADE');
    if (veto.outcome === 'NO_TRADE') expect(veto.reason).toBe('HTF_CONTEXT_VETO');
    const neutral = evaluateRseEntry(features, undefined, RSE_NEUTRAL_HTF);
    expect(neutral.outcome).toBe('QUALIFIED');
  });

  it('insufficient samples → NO_TRADE', () => {
    const features = computeRseFeatures(trendingTicks(now - 2_000, 2, 1.1, 0.00004), 20_000);
    expect(features).toBeNull();
    const four = computeRseFeatures(trendingTicks(now - 2_000, 4, 1.1, 0.00004), 20_000)!;
    const decision = evaluateRseEntry(four);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('INSUFFICIENT_SAMPLES');
  });
});

function decidenceUndefined(v: number): boolean {
  return !Number.isFinite(v);
}
void decidenceUndefined;
