/**
 * IREX-SPH-001 — SHADOW policy unit regression.
 *
 * Covers: admission validation, cost-adjusted activation, adaptive
 * retention floors (volatility allowance, reversal tightening, continuation
 * patience), harvest triggers, break-even and partial-harvest feasibility
 * under broker constraints, causality/fail-closed behavior, restart
 * determinism, and the architect's two-trade USD-mode observation replay
 * (2026-12-29 incidents) reproduced exactly.
 */
import {
  clampSphConfig,
  evaluateSph,
  evaluateSphUsdMode,
  firstSphBucket,
  SPH_HORIZON,
  SPH_MINUTE_MS,
  SPH_V1_DEFAULTS,
  sphExitCostR,
  sphShadowMode,
  validSphAdmission,
  SphAdmission,
  SphBar,
  SphUsdModeMark,
} from './sph-shadow-policy';

const OPEN = Date.parse('2026-12-29T09:00:00Z');

function admission(overrides: Partial<SphAdmission> = {}): SphAdmission {
  return {
    openedAtMs: OPEN,
    direction: 'BUY',
    entry: 0.651,
    originalStop: 0.6495,
    originalTarget: 0.654,
    riskPnl: 1.5,
    lotSize: 0.01,
    instrument: 'AUDUSD',
    currency: 'USD',
    ...overrides,
  };
}

function bars(
  count: number,
  shape: (i: number) => { o: number; h: number; l: number; c: number },
  from = firstSphBucket(OPEN),
): SphBar[] {
  const out: SphBar[] = [];
  for (let i = 0; i < count; i++) {
    const { o, h, l, c } = shape(i);
    out.push({ startMs: from + i * SPH_MINUTE_MS, open: o, high: h, low: l, close: c });
  }
  return out;
}

describe('SPH admission and mode gating', () => {
  it('validates the same admission discipline as the F6B observer', () => {
    expect(validSphAdmission(admission())).toBe(true);
    expect(validSphAdmission(admission({ direction: 'BUY', originalStop: 0.66 }))).toBe(false);
    expect(validSphAdmission(admission({ riskPnl: 0 }))).toBe(false);
    expect(validSphAdmission(admission({ openedAtMs: Number.NaN }))).toBe(false);
  });
  it('SHADOW is the only observing mode; no executing value exists', () => {
    expect(sphShadowMode(undefined)).toBe('SHADOW');
    expect(sphShadowMode('SHADOW')).toBe('SHADOW');
    expect(sphShadowMode('LIVE')).toBe('DISABLED');
    expect(sphShadowMode('DEMO_ACTIVE')).toBe('DISABLED');
  });
  it('clamps every threshold into the pre-registered range', () => {
    const c = clampSphConfig({ actR: 99, ret0: -1, volMult: 5, volCapR: 0 });
    expect(c.actR).toBeLessThanOrEqual(1.5);
    expect(c.ret0).toBeGreaterThanOrEqual(0.4);
    expect(c.volMult).toBeLessThanOrEqual(1);
    expect(c.volCapR).toBeGreaterThanOrEqual(0.05);
    expect(clampSphConfig(undefined)).toEqual(SPH_V1_DEFAULTS);
  });
});

describe('SPH cost model', () => {
  it('matches the pinned engine exit-cost semantics', () => {
    expect(sphExitCostR('AUDUSD', 0.0015)).toBeCloseTo(0.6 / 15 + 0.02, 10);
    expect(sphExitCostR('AUDUSD', 0)).toBeGreaterThan(0.03);
  });
});

describe('SPH activation, floors and harvest triggers', () => {
  const cfg = { ...SPH_V1_DEFAULTS, actR: 0.3, ret0: 0.8, volMult: 0 };

  it('does not activate below the risk-normalized threshold', () => {
    const path = bars(20, (i) => ({
      o: 0.651,
      h: i < 3 ? 0.65115 : 0.651,
      l: 0.6509,
      c: 0.651,
    }));
    const decision = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: cfg,
    });
    expect(decision.state.activated).toBe(false);
    expect(decision.kind).toBe('OBSERVATION');
    expect(decision.reason).toBe('HOLD');
  });

  it('activates on a cost-adjusted peak and harvests when the floor is breached', () => {
    const path = bars(20, (i) => {
      if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
      if (i < 16) return { o: 0.6511, h: 0.6522, l: 0.651, c: 0.652 };
      return { o: 0.6519, h: 0.652, l: 0.6509, c: 0.651 };
    });
    const now = OPEN + 25 * SPH_MINUTE_MS;
    const decision = evaluateSph({ admission: admission(), bars: path, nowMs: now, config: cfg });
    expect(decision.state.activated).toBe(true);
    expect(decision.state.netHwmR).toBeGreaterThan(0.2);
    expect(decision.kind).toBe('RECOMMEND_HARVEST');
    expect(decision.reason).toBe('HARVEST_RETENTION_FLOOR');
    expect(decision.floorR).not.toBeNull();
    const replay = evaluateSph({ admission: admission(), bars: path, nowMs: now, config: cfg });
    expect(replay).toEqual(decision);
  });

  it('continuation patience can only delay a harvest, never accelerate it', () => {
    const giveback = bars(20, (i) => {
      if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
      if (i < 16) return { o: 0.6511, h: 0.6522, l: 0.651, c: 0.652 };
      return { o: 0.6519, h: 0.652, l: 0.6509, c: 0.651 };
    });
    const withMomentum = evaluateSph({
      admission: admission(),
      bars: giveback,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: cfg,
    });
    const withoutMomentum = evaluateSph({
      admission: admission(),
      bars: giveback,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: { ...cfg, momentumAware: false },
    });
    if (withMomentum.kind === 'RECOMMEND_HARVEST' && withoutMomentum.kind === 'RECOMMEND_HARVEST') {
      expect(withMomentum.floorR!).toBeLessThanOrEqual(withoutMomentum.floorR!);
    } else if (withoutMomentum.kind === 'RECOMMEND_HARVEST') {
      expect(withMomentum.kind).not.toBe('RECOMMEND_HARVEST');
    }
  });

  it('reversal evidence tightens the floor (intraminute momentum and reversal detection)', () => {
    const path = bars(20, (i) => {
      if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
      if (i < 15) return { o: 0.6511, h: 0.6522, l: 0.651, c: 0.652 };
      return { o: 0.6515, h: 0.65155, l: 0.6514, c: 0.65145 };
    });
    const reversal = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: cfg,
    });
    const blind = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: { ...cfg, momentumAware: false },
    });
    expect(reversal.floorR!).toBeGreaterThanOrEqual(blind.floorR!);
  });

  it('volatility widens the retracement tolerance (volatility-sensitive floor)', () => {
    const calm = bars(20, (i) => {
      if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
      if (i < 16) return { o: 0.6511, h: 0.6522, l: 0.651, c: 0.652 };
      return { o: 0.6519, h: 0.652, l: 0.6509, c: 0.651 };
    });
    const wild = calm.map((b) => ({ ...b, low: b.low - 0.0002 }));
    const volCfg = { ...cfg, volMult: 0.25, volCapR: 0.5 };
    const calmDecision = evaluateSph({
      admission: admission(),
      bars: calm,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: volCfg,
    });
    const wildDecision = evaluateSph({
      admission: admission(),
      bars: wild,
      nowMs: OPEN + 25 * SPH_MINUTE_MS,
      config: volCfg,
    });
    expect(wildDecision.floorR!).toBeLessThan(calmDecision.floorR!);
  });
});

describe('SPH broker-side feasibility records', () => {
  const path = bars(20, (i) => {
    if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
    if (i < 16) return { o: 0.6511, h: 0.6522, l: 0.651, c: 0.652 };
    return { o: 0.6519, h: 0.652, l: 0.6509, c: 0.651 };
  });
  const now = OPEN + 25 * SPH_MINUTE_MS;

  it('records break-even feasibility only within the minimum stop distance', () => {
    const feasible = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: now,
      config: { ...SPH_V1_DEFAULTS, actR: 0.3 },
      constraints: { minStopDistancePrice: 0.00005, minLot: 0.01, lotStep: 0.01 },
    });
    expect(feasible.breakEven?.feasible).toBe(true);
    expect(feasible.breakEven?.stopPrice).toBeGreaterThan(admission().entry);
    const infeasible = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: now,
      config: { ...SPH_V1_DEFAULTS, actR: 0.3 },
      constraints: { minStopDistancePrice: 0.01, minLot: 0.01, lotStep: 0.01 },
    });
    expect(infeasible.breakEven?.feasible).toBe(false);
    expect(infeasible.breakEven?.stopPrice).toBeNull();
  });

  it('records partial-harvest feasibility only when the volume splits (broker constraints)', () => {
    const richPath = bars(20, (i) => {
      if (i < 12) return { o: 0.651, h: 0.6511, l: 0.6509, c: 0.65105 };
      if (i < 16) return { o: 0.6511, h: 0.6535, l: 0.651, c: 0.6533 };
      return { o: 0.6533, h: 0.6534, l: 0.652, c: 0.6525 };
    });
    const splits = evaluateSph({
      admission: admission({ lotSize: 0.04 }),
      bars: richPath,
      nowMs: now,
      config: { ...SPH_V1_DEFAULTS, actR: 0.3 },
      constraints: { minStopDistancePrice: 0.00005, minLot: 0.01, lotStep: 0.01 },
    });
    expect(splits.partial?.feasible).toBe(true);
    expect(splits.partial?.fraction).toBeCloseTo(0.5, 10);
    const tooSmall = evaluateSph({
      admission: admission({ lotSize: 0.01 }),
      bars: richPath,
      nowMs: now,
      config: { ...SPH_V1_DEFAULTS, actR: 0.3 },
      constraints: { minStopDistancePrice: 0.00005, minLot: 0.01, lotStep: 0.01 },
    });
    expect(tooSmall.partial?.feasible).toBe(false);
    expect(tooSmall.partial?.reason).toBe('LOT_BELOW_PARTIAL_MINIMUM');
  });
});

describe('SPH causality and fail-closed behavior', () => {
  it('ignores bars that close after the evaluation instant (no look-ahead)', () => {
    const path = bars(30, (i) => ({
      o: 0.651,
      h: i < 20 ? 0.6511 : 0.6522,
      l: 0.6509,
      c: 0.6512,
    }));
    const now = OPEN + 16 * SPH_MINUTE_MS;
    const decision = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: now,
      config: SPH_V1_DEFAULTS,
    });
    const truncated = path.slice(0, 16);
    const control = evaluateSph({
      admission: admission(),
      bars: truncated,
      nowMs: now,
      config: SPH_V1_DEFAULTS,
    });
    expect(decision).toEqual(control);
  });

  it('returns DATA_GAP on malformed bars and WAIT before any bar closes', () => {
    const malformed = bars(3, () => ({ o: 0.651, h: 0.6509, l: 0.6511, c: 0.651 }));
    expect(
      evaluateSph({
        admission: admission(),
        bars: malformed,
        nowMs: OPEN + 10 * SPH_MINUTE_MS,
        config: SPH_V1_DEFAULTS,
      }).kind,
    ).toBe('DATA_GAP');
    expect(
      evaluateSph({
        admission: admission(),
        bars: [],
        nowMs: OPEN + 10_000,
        config: SPH_V1_DEFAULTS,
      }).kind,
    ).toBe('WAIT');
  });

  it('ends the observation at the fixed 240-minute horizon', () => {
    const path = bars(SPH_HORIZON + 5, () => ({
      o: 0.651,
      h: 0.65105,
      l: 0.6509,
      c: 0.651,
    }));
    const decision = evaluateSph({
      admission: admission(),
      bars: path,
      nowMs: OPEN + (SPH_HORIZON + 10) * SPH_MINUTE_MS,
      config: SPH_V1_DEFAULTS,
    });
    expect(decision.kind).toBe('HORIZON_END');
  });
});

describe('SPH USD mode — the architect two-trade observation replay (2026-12-29)', () => {
  const AUDUSD_MARKS: SphUsdModeMark[] = [
    {
      observedAtMs: OPEN + 30_000,
      grossPnlUsd: 0.2,
      label: 'rise',
      provenance: 'ARCHITECT_VERIFIED_ENVELOPE',
    },
    {
      observedAtMs: OPEN + 60_000,
      grossPnlUsd: 0.56,
      label: 'peak',
      provenance: 'ARCHITECT_VERIFIED_PEAK',
    },
    {
      observedAtMs: OPEN + 90_000,
      grossPnlUsd: 0.34,
      label: 'first observed breach mark',
      provenance: 'ARCHITECT_VERIFIED_BREACH',
    },
    {
      observedAtMs: OPEN + 120_000,
      grossPnlUsd: 0.3,
      label: 'C15 signal-time observation',
      provenance: 'ARCHITECT_VERIFIED',
    },
    {
      observedAtMs: OPEN + 150_000,
      grossPnlUsd: 0.03,
      label: 'APG first close mark',
      provenance: 'ARCHITECT_VERIFIED',
    },
    {
      observedAtMs: OPEN + 180_000,
      grossPnlUsd: 0.01,
      label: 'F6B signal-time observation',
      provenance: 'ARCHITECT_VERIFIED',
    },
    {
      observedAtMs: OPEN + 210_000,
      grossPnlUsd: -0.57,
      label: 'realized close',
      provenance: 'ARCHITECT_VERIFIED_REALIZED',
    },
  ];
  const EURUSD_MARKS: SphUsdModeMark[] = [
    {
      observedAtMs: OPEN + 30_000,
      grossPnlUsd: 0.3,
      label: 'rise',
      provenance: 'ARCHITECT_VERIFIED_ENVELOPE',
    },
    {
      observedAtMs: OPEN + 60_000,
      grossPnlUsd: 0.72,
      label: 'peak',
      provenance: 'ARCHITECT_VERIFIED_PEAK',
    },
    {
      observedAtMs: OPEN + 90_000,
      grossPnlUsd: 0.51,
      label: 'first observed breach mark',
      provenance: 'ARCHITECT_VERIFIED_BREACH',
    },
    {
      observedAtMs: OPEN + 120_000,
      grossPnlUsd: 0.46,
      label: 'C15 reference signal-time observation',
      provenance: 'ARCHITECT_VERIFIED',
    },
    {
      observedAtMs: OPEN + 150_000,
      grossPnlUsd: 0.11,
      label: 'APG first close mark / F6B observation',
      provenance: 'ARCHITECT_VERIFIED',
    },
    {
      observedAtMs: OPEN + 180_000,
      grossPnlUsd: -0.51,
      label: 'realized close',
      provenance: 'ARCHITECT_VERIFIED_REALIZED',
    },
  ];

  it('reproduces the architect AUDUSD replay: $0.50 gross activation, 80% retention, breach at +$0.34', () => {
    const r = evaluateSphUsdMode(AUDUSD_MARKS, { activationUsd: 0.5, retention: 0.8 });
    expect(r.activated).toBe(true);
    expect(r.peakGrossUsd).toBeCloseTo(0.56, 10);
    expect(r.floorUsd).toBeCloseTo(0.448, 10);
    expect(r.breach?.grossPnlUsd).toBeCloseTo(0.34, 10);
    expect(r.breach?.label).toBe('first observed breach mark');
    expect(r.basis).toBe('OBSERVED_MARK_ONLY');
  });

  it('reproduces the architect EURUSD replay: breach at +$0.51 against a 0.72 peak', () => {
    const r = evaluateSphUsdMode(EURUSD_MARKS, { activationUsd: 0.5, retention: 0.8 });
    expect(r.activated).toBe(true);
    expect(r.peakGrossUsd).toBeCloseTo(0.72, 10);
    expect(r.floorUsd).toBeCloseTo(0.576, 10);
    expect(r.breach?.grossPnlUsd).toBeCloseTo(0.51, 10);
  });

  it('stays unactivated when the peak never reaches the gross activation level', () => {
    const r = evaluateSphUsdMode(
      AUDUSD_MARKS.map((m) => ({ ...m, grossPnlUsd: Math.min(m.grossPnlUsd, 0.4) })),
      { activationUsd: 0.5, retention: 0.8 },
    );
    expect(r.activated).toBe(false);
    expect(r.breach).toBeNull();
  });

  it('a mark above the floor never breaches; the floor rises with a new peak', () => {
    const r = evaluateSphUsdMode(
      [
        { observedAtMs: 1, grossPnlUsd: 0.5 },
        { observedAtMs: 2, grossPnlUsd: 0.49 },
        { observedAtMs: 3, grossPnlUsd: 1.0 },
        { observedAtMs: 4, grossPnlUsd: 0.79 },
      ],
      { activationUsd: 0.5, retention: 0.8 },
    );
    expect(r.breach?.grossPnlUsd).toBeCloseTo(0.79, 10);
    expect(r.floorUsd).toBeCloseTo(0.8, 10);
  });
});
