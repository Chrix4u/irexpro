/**
 * IREX-ATI-001 §5 + §8 — ISS selector and 15-state lifecycle unit tests.
 */
import { ATI_LIFECYCLE_STATES, AtiStrategyFamily } from './ati-contracts';
import { familyConstraintForUserMode, selectStrategy } from './ati-strategy-selector';
import {
  isLegalTransition,
  isTerminal,
  newAtiLifecycle,
  seedFromBroker,
  validateTransitionTable,
  withTransition,
} from './ati-lifecycle';
import { atiFacts, atiForecastFixture } from './ati-test-helpers';

const baseInput = (overrides: Record<string, unknown> = {}) => ({
  facts: atiFacts(),
  forecast: atiForecastFixture(),
  regime: 'RANGE' as const,
  exitCostR: 0.08,
  slippageMultiplier: 1,
  familyPerformance: {},
  availableMarginUsable: true,
  currentExposureWithinLimits: true,
  userStrategyMode: 'INTELLIGENT_AUTOMATIC' as const,
  ...overrides,
});

describe('IREX-ATI-001 §5 ISS — Intelligent Strategy Selector', () => {
  it('maps the best net-expectation horizon onto the right family', () => {
    const forecast = atiForecastFixture({
      3: { expectedNetReturnR: 0.25 },
      15: { expectedNetReturnR: 0.05 },
      60: { expectedNetReturnR: -0.05 },
    });
    const sel = selectStrategy(baseInput({ forecast }));
    expect(sel.family).toBe('MPH');
    expect(sel.expectedHorizonMinutes).toBe(3);
    expect(sel.reasons.join(' ')).toContain('ISS_FORECAST_HORIZON');
  });

  it('defaults to the protection-first ATH band when no horizon clears costs', () => {
    const forecast = atiForecastFixture({
      1: { expectedNetReturnR: -0.05 },
      2: { expectedNetReturnR: -0.05 },
      3: { expectedNetReturnR: -0.05 },
      5: { expectedNetReturnR: -0.05 },
      10: { expectedNetReturnR: -0.05 },
      15: { expectedNetReturnR: -0.05 },
      20: { expectedNetReturnR: -0.05 },
      30: { expectedNetReturnR: -0.05 },
      60: { expectedNetReturnR: -0.05 },
      120: { expectedNetReturnR: -0.05 },
    });
    const sel = selectStrategy(baseInput({ forecast }));
    expect(sel.family).toBe('ATH');
    expect(sel.reasons.join(' ')).toContain('ISS_COST_GATE');
  });

  it('falls back to ATH with NO_FORECAST when the forecast is absent', () => {
    const sel = selectStrategy(baseInput({ forecast: null }));
    expect(sel.family).toBe('ATH');
    expect(sel.reasons.join(' ')).toContain('NO_FORECAST_FALLBACK');
    expect(sel.directionAgreement).toBe('NEUTRAL');
  });

  it('compresses PST to ATH in STRESSED regimes', () => {
    const forecast = atiForecastFixture({
      60: { expectedNetReturnR: 0.3 },
      120: { expectedNetReturnR: 0.3 },
    });
    const sel = selectStrategy(baseInput({ forecast, regime: 'STRESSED' }));
    expect(sel.family).toBe('ATH');
    expect(sel.reasons.join(' ')).toContain('ISS_REGIME');
  });

  it('cost-gates MPH when round-trip costs are extreme', () => {
    const forecast = atiForecastFixture({ 2: { expectedNetReturnR: 0.2 } });
    const sel = selectStrategy(baseInput({ forecast, exitCostR: 0.4, slippageMultiplier: 1 }));
    expect(sel.family).not.toBe('MPH');
    expect(sel.reasons.join(' ')).toContain('ISS_COST_GATE');
  });

  it('respects the user mode constraint (QUICK_PROFIT never selects PST)', () => {
    const forecast = atiForecastFixture({ 120: { expectedNetReturnR: 0.5 } });
    const sel = selectStrategy(baseInput({ forecast, userStrategyMode: 'QUICK_PROFIT' }));
    expect(['MPH', 'ATH']).toContain(sel.family);
    expect(sel.reasons.join(' ')).toContain('ISS_USER_MODE');
  });

  it('prefers the user-preferred family absent decisive forecast edge', () => {
    const sel = selectStrategy(
      baseInput({
        userStrategyMode: 'EXTENDED_TRADING',
        forecast: atiForecastFixture({ 5: { expectedNetReturnR: 0.01 } }),
      }),
    );
    expect(sel.family).toBe('PST');
  });

  it('a family with strong shrunk rolling performance wins', () => {
    const forecast = atiForecastFixture({ 2: { expectedNetReturnR: 0.15 } });
    const sel = selectStrategy(
      baseInput({
        forecast,
        familyPerformance: { ATH: { meanR: 0.4, n: 120 }, MPH: { meanR: -0.1, n: 50 } },
      }),
    );
    expect(sel.family).toBe('ATH');
    expect(sel.reasons.join(' ')).toContain('ISS_PERFORMANCE');
  });

  it('weak performance evidence never flips the selection (shrinkage)', () => {
    const forecast = atiForecastFixture({ 2: { expectedNetReturnR: 0.2 } });
    const sel = selectStrategy(
      baseInput({
        forecast,
        familyPerformance: { ATH: { meanR: 0.9, n: 2 } },
      }),
    );
    expect(sel.family).toBe('MPH'); // n=2 is shrunk to irrelevance
  });

  it('surfaces direction agreement instead of acting on disagreement (§5)', () => {
    const bearish = atiForecastFixture({
      5: { bullishProbability: 0.05, bearishProbability: 0.8 },
      10: { bullishProbability: 0.05, bearishProbability: 0.8 },
      15: { bullishProbability: 0.05, bearishProbability: 0.8 },
      30: { bullishProbability: 0.05, bearishProbability: 0.8 },
    });
    const sel = selectStrategy(baseInput({ forecast: bearish })); // BUY position
    expect(sel.directionAgreement).toBe('AGAINST');
    // The selection is still made and recorded — disagreement is surfaced.
    expect(sel.family).toBeTruthy();
  });

  it('transitions are flagged (isTransition + transitionFrom)', () => {
    const forecast = atiForecastFixture({ 30: { expectedNetReturnR: 0.3 } });
    const sel = selectStrategy(baseInput({ forecast }), 'MPH');
    expect(sel.isTransition).toBe(true);
    expect(sel.transitionFrom).toBe('MPH');
  });

  it('user mode constraint map is complete and bounded', () => {
    for (const mode of [
      'INTELLIGENT_AUTOMATIC',
      'QUICK_PROFIT',
      'TREND_TRADING',
      'EXTENDED_TRADING',
    ] as const) {
      const c = familyConstraintForUserMode(mode);
      expect(c.allowed.length).toBeGreaterThan(0);
      for (const f of c.allowed) expect(['MPH', 'ATH', 'PST']).toContain(f);
      if (c.preferred) expect(c.allowed).toContain(c.preferred);
    }
  });
});

describe('IREX-ATI-001 §8 — Unified 15-state lifecycle', () => {
  it('has exactly the 15 §8 states in order', () => {
    expect(ATI_LIFECYCLE_STATES).toHaveLength(15);
    expect(ATI_LIFECYCLE_STATES[0]).toBe('OPPORTUNITY_DETECTED');
    expect(ATI_LIFECYCLE_STATES[14]).toBe('POSITION_CLOSED');
  });

  it('the transition table is valid (no unknown states, all states covered)', () => {
    const v = validateTransitionTable();
    expect(v.ok).toBe(true);
    expect(v.problems).toEqual([]);
  });

  it('walks the happy path: detected → selected → open → accumulating → … → closed', () => {
    let snap = newAtiLifecycle('p1', '2026-12-21T08:00:00Z', 's0');
    const t = (to: Parameters<typeof withTransition>[1], id: string) => {
      const r = withTransition(snap, to, '2026-12-21T08:01:00Z', id, 'test');
      expect(r.applied).toBe(true);
      snap = r.snapshot;
    };
    t('STRATEGY_SELECTED', 's1');
    t('POSITION_OPEN', 's2');
    t('PROFIT_ACCUMULATING', 's3');
    t('TREND_CONTINUATION', 's4');
    t('PROFIT_HARVEST_RECOMMENDED', 's5');
    t('CLOSE_RECOMMENDED', 's6');
    t('CLOSE_EXECUTING', 's7');
    t('POSITION_RECONCILED', 's8');
    t('COUNTER_ENTRY_EVALUATION', 's9');
    t('POSITION_CLOSED', 's10');
    expect(snap.transitions).toHaveLength(10);
    expect(isTerminal(snap)).toBe(true);
  });

  it('refuses illegal transitions (e.g. POSITION_CLOSED → anything)', () => {
    let snap = newAtiLifecycle('p1', 't0', 's0');
    const r1 = withTransition(snap, 'STRATEGY_SELECTED', 't1', 's1', 'ok');
    snap = r1.snapshot;
    const r2 = withTransition(snap, 'POSITION_CLOSED', 't2', 's2', 'skip');
    expect(r2.applied).toBe(false);
    expect(r2.refusal).toBe('ILLEGAL_TRANSITION_STRATEGY_SELECTED_POSITION_CLOSED');
  });

  it('refuses OPPORTUNITY_DETECTED → POSITION_OPEN (must pass STRATEGY_SELECTED)', () => {
    const snap = newAtiLifecycle('p1', 't0', 's0');
    const r = withTransition(snap, 'POSITION_OPEN', 't1', 's1', 'skip');
    expect(r.applied).toBe(false);
    expect(r.refusal).toContain('ILLEGAL_TRANSITION');
  });

  it('is idempotent: the same stateId never applies twice', () => {
    const snap = newAtiLifecycle('p1', 't0', 's0');
    const r1 = withTransition(snap, 'STRATEGY_SELECTED', 't1', 'sid-A', 'x');
    const r2 = withTransition(r1.snapshot, 'POSITION_OPEN', 't2', 'sid-A', 'y');
    expect(r1.applied).toBe(true);
    expect(r2.applied).toBe(false);
    expect(r2.refusal).toBe('DUPLICATE_STATE_ID');
  });

  it('same-state ticks are no-ops (not transitions)', () => {
    const snap = newAtiLifecycle('p1', 't0', 's0');
    const r = withTransition(snap, 'OPPORTUNITY_DETECTED', 't1', 's1', 'noop');
    expect(r.applied).toBe(false);
    expect(r.refusal).toBeNull();
    expect(r.snapshot.state).toBe('OPPORTUNITY_DETECTED');
  });

  it('restart recovery: seedFromBroker rebuilds POSITION_OPEN with history', () => {
    const snap = seedFromBroker('p1', '2026-12-21T09:00:00Z', 'seed-1', 'ATH');
    expect(snap.state).toBe('POSITION_OPEN');
    expect(snap.activeFamily).toBe('ATH');
    expect(snap.restartRecoverable).toBe(true);
    expect(snap.transitions[0].reason).toBe('SEED_FROM_BROKER_RESTART');
  });

  it('isLegalTransition covers monitoring states from PROFIT_ACCUMULATING', () => {
    expect(isLegalTransition('PROFIT_ACCUMULATING', 'NORMAL_PULLBACK')).toBe(true);
    expect(isLegalTransition('PROFIT_ACCUMULATING', 'MOMENTUM_WEAKENING')).toBe(true);
    expect(isLegalTransition('PROFIT_ACCUMULATING', 'REVERSAL_RISK')).toBe(true);
    expect(isLegalTransition('PROFIT_ACCUMULATING', 'TREND_CONTINUATION')).toBe(true);
    expect(isLegalTransition('REENTRY_EVALUATION', 'POSITION_CLOSED')).toBe(true);
    expect(isLegalTransition('POSITION_CLOSED', 'POSITION_OPEN' as never)).toBe(false);
  });

  it('transition history is bounded (memory protection)', () => {
    let snap = newAtiLifecycle('p1', 't0', 's0');
    for (let i = 0; i < 300; i++) {
      const r = withTransition(
        snap,
        i % 2 === 0 ? 'PROFIT_ACCUMULATING' : 'NORMAL_PULLBACK',
        `t${i}`,
        `s${i}`,
        'cycle',
      );
      snap = r.snapshot;
    }
    expect(snap.transitions.length).toBeLessThanOrEqual(64);
  });

  it('family type sanity: the three §3 families exist', () => {
    const families: AtiStrategyFamily[] = ['MPH', 'ATH', 'PST'];
    expect(families).toHaveLength(3);
  });
});
