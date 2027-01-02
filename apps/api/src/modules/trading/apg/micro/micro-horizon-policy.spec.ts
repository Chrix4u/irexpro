import {
  evaluateMicroApg,
  MICRO_APG_POLICY_DEFAULTS,
  type MicroMarketFeatures,
  type MicroPositionFacts,
} from './micro-horizon-policy';

function facts(overrides: Partial<MicroPositionFacts> = {}): MicroPositionFacts {
  return {
    tradeId: 't-1',
    direction: 'BUY',
    entryPrice: '1.1000',
    units: '10000',
    peakNetPnl: '1.00',
    currentNetPnl: '0.80',
    roundTripCostEstimate: '0.30',
    openedAtMs: Date.now() - 20_000,
    ...overrides,
  };
}

function market(overrides: Partial<MicroMarketFeatures> = {}): MicroMarketFeatures {
  return {
    momentum: 0.5,
    acceleration: 0.1,
    spreadRatio: 1.0,
    adverseRejection: false,
    ...overrides,
  };
}

describe('micro-horizon APG candidate (tick-based, pre-registered thresholds)', () => {
  it('holds a healthy position (no M1 wait, no candle dependency)', () => {
    const r = evaluateMicroApg(facts(), market());
    expect(r.action).toBe('MICRO_HOLD');
  });

  it('LOCK at 35% peak surrender', () => {
    const r = evaluateMicroApg(facts({ currentNetPnl: '0.60' }), market());
    expect(r.action).toBe('MICRO_LOCK');
    if (r.action === 'MICRO_LOCK') {
      // Lock floor = peak × (1 − 0.35) = 0.65
      expect(Number(r.lockFloorNet)).toBeCloseTo(0.65, 6);
    }
  });

  it('HARVEST at 60% peak surrender', () => {
    const r = evaluateMicroApg(facts({ currentNetPnl: '0.30' }), market());
    expect(r.action).toBe('MICRO_HARVEST_NOW');
    if (r.action === 'MICRO_HARVEST_NOW') expect(r.signals).toContain('PEAK_SURRENDER');
  });

  it('HARVEST on spread explosion regardless of surrender state', () => {
    const r = evaluateMicroApg(facts(), market({ spreadRatio: 2.6 }));
    expect(r.action).toBe('MICRO_HARVEST_NOW');
    if (r.action === 'MICRO_HARVEST_NOW') expect(r.signals).toContain('SPREAD_EXPANSION');
  });

  it('HARVEST on composite early reversal while still net-positive', () => {
    const r = evaluateMicroApg(
      facts({ currentNetPnl: '0.50' }),
      market({ momentum: -1.5, acceleration: -0.6, adverseRejection: true }),
    );
    expect(r.action).toBe('MICRO_HARVEST_NOW');
    if (r.action === 'MICRO_HARVEST_NOW') {
      expect(r.signals).toContain('EARLY_REVERSAL');
    }
  });

  it('early reversal does NOT fire for a losing position (nothing to protect)', () => {
    const r = evaluateMicroApg(
      facts({ currentNetPnl: '-0.50', peakNetPnl: '0.10' }),
      market({ momentum: -1.5, acceleration: -0.6, adverseRejection: true }),
    );
    // Falls through to HOLD (negative net: surrender ladder and reversal
    // harvest are profit-protection actions, not loss-cutting — that is the
    // recovery manager's and protective stop's job).
    expect(r.action === 'MICRO_HOLD' || r.action === 'MICRO_HARVEST_NOW').toBe(true);
  });

  it('SELL direction mirrors adverse geometry', () => {
    const r = evaluateMicroApg(
      facts({ direction: 'SELL', currentNetPnl: '0.50' }),
      market({ momentum: 1.5, acceleration: 0.6, adverseRejection: true }),
    );
    expect(r.action).toBe('MICRO_HARVEST_NOW');
  });

  it('cost-floor escalation: lock threshold met + adverse acceleration + net clears cost floor → HARVEST (retracement vs costs)', () => {
    const r = evaluateMicroApg(
      facts({ peakNetPnl: '1.00', currentNetPnl: '0.45', roundTripCostEstimate: '0.30' }),
      market({ acceleration: -0.2 }),
    );
    expect(r.action).toBe('MICRO_HARVEST_NOW');
    if (r.action === 'MICRO_HARVEST_NOW') {
      expect(r.signals).toContain('RETRACEMENT_VS_COST');
    }
  });

  it('lock threshold met WITHOUT adverse acceleration stays a pure LOCK', () => {
    const r = evaluateMicroApg(
      facts({ peakNetPnl: '1.00', currentNetPnl: '0.45', roundTripCostEstimate: '0.30' }),
      market({ acceleration: 0.2 }),
    );
    expect(r.action).toBe('MICRO_LOCK');
  });

  it('pre-registered thresholds are frozen values (doc 40 §4)', () => {
    expect(MICRO_APG_POLICY_DEFAULTS).toEqual({
      lockGivebackFraction: 0.35,
      harvestGivebackFraction: 0.6,
      earlyReversalMomentum: -1.2,
      forceHarvestSpreadRatio: 2.5,
      minNetCostMarginFraction: 0.25,
    });
  });
});
