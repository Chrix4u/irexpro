import { assessRecovery, type RecoveryPositionFacts } from './smart-recovery-core';

const now = 1_700_000_100_000;

function facts(overrides: Partial<RecoveryPositionFacts> = {}): RecoveryPositionFacts {
  return {
    tradeId: 't-1',
    engine: 'RAPID_SCALPING',
    instrument: 'EURUSD',
    openedAtMs: now - 120_000,
    windowElapsedAtMs: now - 60_000,
    thesis: 'STILL_VALID',
    netPnl: '-0.40',
    targetNet: '0.50',
    maxAdverseExcursion: '-0.80',
    maxFavorableExcursion: '0.20',
    spreadRatio: 1.1,
    riskHeadroomOk: true,
    ...overrides,
  };
}

const limits = { maxRecoverySeconds: 1_800, maxConcurrentRecovery: 3, currentRecoveryCount: 1 };

describe('smart recovery core (bounded, no martingale, thesis-driven)', () => {
  it('harvests a recovered position at the qualified net target', () => {
    const d = assessRecovery(facts({ netPnl: '0.55' }), limits, now);
    expect(d.action).toBe('HARVEST_RECOVERED');
  });

  it('closes when the original thesis is invalidated', () => {
    const d = assessRecovery(facts({ thesis: 'INVALIDATED' }), limits, now);
    expect(d.action).toBe('CLOSE_THESIS_INVALID');
  });

  it('escalates a WEAKENED thesis with deep MAE and negative net', () => {
    const d = assessRecovery(
      facts({ thesis: 'WEAKENED', netPnl: '-1.5', maxAdverseExcursion: '-1.6' }),
      limits,
      now,
    );
    expect(d.action).toBe('CLOSE_THESIS_INVALID');
  });

  it('closes protectively when margin/exposure headroom is gone', () => {
    const d = assessRecovery(facts({ riskHeadroomOk: false }), limits, now);
    expect(d.action).toBe('CLOSE_PROTECTIVE_LIMIT');
  });

  it('closes protectively on spread blow-out with a weakened thesis', () => {
    const d = assessRecovery(facts({ thesis: 'WEAKENED', spreadRatio: 3.5 }), limits, now);
    expect(d.action).toBe('CLOSE_PROTECTIVE_LIMIT');
  });

  it('enforces the hard recovery timeout bound (never hold-until-profit)', () => {
    const d = assessRecovery(
      facts({ thesis: 'STILL_VALID', netPnl: '-0.10' }),
      { ...limits, maxRecoverySeconds: 30 },
      now,
    );
    expect(d.action).toBe('CLOSE_RECOVERY_TIMEOUT');
  });

  it('enforces bounded accumulation: NEW handoffs beyond capacity close immediately', () => {
    const d = assessRecovery(facts(), { ...limits, currentRecoveryCount: 4 }, now);
    expect(d.action).toBe('CLOSE_RECOVERY_CAPACITY');
  });

  it('continues monitoring inside all bounds with a valid thesis', () => {
    const d = assessRecovery(facts(), limits, now);
    expect(d.action).toBe('CONTINUE_MONITORING');
    if (d.action === 'CONTINUE_MONITORING') {
      expect(d.rationale).toContain('still_valid');
    }
  });

  it('the action space contains NO position-opening action (structurally no martingale/averaging)', () => {
    const actions = new Set<string>();
    for (const thesis of ['STILL_VALID', 'WEAKENED', 'INVALIDATED'] as const) {
      for (const net of ['2', '-2']) {
        for (const headroom of [true, false]) {
          const d = assessRecovery(
            facts({ thesis, netPnl: net, riskHeadroomOk: headroom }),
            limits,
            now,
          );
          actions.add(d.action);
        }
      }
    }
    for (const action of actions) {
      expect(action).not.toMatch(/OPEN|ADD|SCALE|DOUBLE|MARTINGALE/i);
    }
  });
});
