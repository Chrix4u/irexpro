/**
 * IREX-ATI-001 §6 — ICPE counter-position engine + orchestrator safety tests.
 */
import { evaluateCounterPosition, atiCounterIdempotencyKeys } from './ati-counter-engine';
import { AtiCounterGuards } from './ati-contracts';
import { atiFacts, atiForecastFixture } from './ati-test-helpers';

const guards = (): AtiCounterGuards => ({
  reversalCooldownMin: 20,
  maxReversalsPerDay: 4,
  maxReentriesPerDay: 3,
  minSequenceEvR: 0.05,
  minCounterEdgeAtr: 0.25,
});

const baseInput = (overrides: Record<string, unknown> = {}) => ({
  facts: atiFacts(), // BUY
  forecast: atiForecastFixture(),
  primaryRealizedNetR: 0.1,
  guards: guards(),
  exitCostR: 0.08,
  lastReversalMinuteAgo: null,
  reversalsToday: 0,
  reentriesToday: 0,
  consecutiveFlips: 0,
  ...overrides,
});

describe('IREX-ATI-001 §6 ICPE — counter-position decisions', () => {
  it('qualifies a confirmed reversal: credible counter evidence + edge + EV', () => {
    // BUY position, market strongly bearish with a real counter edge.
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.75, expectedMoveAtr: -0.6 },
      10: { bearishProbability: 0.7, expectedMoveAtr: -0.6 },
      15: { bearishProbability: 0.7, expectedMoveAtr: -0.6 },
      30: { bearishProbability: 0.7, expectedMoveAtr: -0.6 },
    });
    const result = evaluateCounterPosition(baseInput({ forecast, primaryRealizedNetR: 0.2 }));
    expect(result.kind).toBe('CONFIRMED_REVERSAL');
    expect(result.counterQualified).toBe(true);
    expect(result.counterDirection).toBe('SELL');
    expect(result.sequenceEvR).not.toBeNull();
  });

  it('refuses the reverse when sequence EV after BOTH cost sets is negative (EXIT_ONLY)', () => {
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.75, expectedMoveAtr: -0.3 },
      10: { bearishProbability: 0.7, expectedMoveAtr: -0.3 },
      15: { bearishProbability: 0.7, expectedMoveAtr: -0.3 },
      30: { bearishProbability: 0.7, expectedMoveAtr: -0.3 },
    });
    // Counter edge 0.3 ATR is real, but the primary realized a -0.5R loss:
    // sequence EV = -0.5 + (0.3/1.5 - 0.08) = -0.38R < 0.05R guard.
    const result = evaluateCounterPosition(baseInput({ forecast, primaryRealizedNetR: -0.5 }));
    expect(result.kind).toBe('EXIT_ONLY');
    expect(result.counterQualified).toBe(false);
    expect(result.reasons[0]).toBe('ICPE_SEQUENCE_EV_NEGATIVE');
  });

  it('churn guard: reversal cooldown blocks immediate re-reversal', () => {
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.8, expectedMoveAtr: -0.6 },
      15: { bearishProbability: 0.8, expectedMoveAtr: -0.6 },
    });
    const result = evaluateCounterPosition(baseInput({ forecast, lastReversalMinuteAgo: 5 }));
    expect(result.kind).toBe('NEUTRAL');
    expect(result.counterQualified).toBe(false);
    expect(result.reasons).toContain('ICPE_CHURN_COOLDOWN');
  });

  it('churn guard: daily reversal cap', () => {
    const result = evaluateCounterPosition(baseInput({ reversalsToday: 4 }));
    expect(result.kind).toBe('NEUTRAL');
    expect(result.reasons).toContain('ICPE_DAILY_CAP');
  });

  it('churn guard: consecutive-flip breaker stops sideways ping-pong', () => {
    const result = evaluateCounterPosition(baseInput({ consecutiveFlips: 2 }));
    expect(result.kind).toBe('NEUTRAL');
    expect(result.reasons).toContain('CONSECUTIVE_FLIP_BREAKER');
  });

  it('classifies a temporary pullback with continuation evidence (hold / same-direction re-entry)', () => {
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.3, continuationProbability: 0.7, expectedMoveAtr: 0.1 },
      10: { bearishProbability: 0.3, continuationProbability: 0.65 },
      15: { bearishProbability: 0.3, continuationProbability: 0.65 },
    });
    const result = evaluateCounterPosition(baseInput({ forecast }));
    expect(['TEMPORARY_PULLBACK', 'SAME_DIRECTION_REENTRY']).toContain(result.kind);
    expect(result.counterQualified === false || result.counterDirection === 'BUY').toBe(true);
  });

  it('same-direction re-entry is capped per day', () => {
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.1, continuationProbability: 0.8, expectedMoveAtr: 0.05 },
      10: { continuationProbability: 0.7 },
    });
    const result = evaluateCounterPosition(baseInput({ forecast, reentriesToday: 3 }));
    expect(result.kind).not.toBe('SAME_DIRECTION_REENTRY');
  });

  it('NEUTRAL when no forecast is available (fail-closed)', () => {
    const result = evaluateCounterPosition(baseInput({ forecast: null }));
    expect(result.kind).toBe('NEUTRAL');
    expect(result.reasons).toContain('NO_FORECAST_FALLBACK');
  });

  it('no counter edge in a flat market ⇒ NEUTRAL (guards sideways churn)', () => {
    const forecast = atiForecastFixture({
      5: { bearishProbability: 0.5, expectedMoveAtr: 0.0 },
      10: { bearishProbability: 0.5, expectedMoveAtr: 0.0 },
      15: { bearishProbability: 0.5, expectedMoveAtr: 0.0 },
      30: { bearishProbability: 0.5, expectedMoveAtr: 0.0 },
    });
    const result = evaluateCounterPosition(baseInput({ forecast }));
    expect(result.kind).toBe('NEUTRAL');
    expect(result.counterQualified).toBe(false);
  });

  it('idempotency keys are stable per (position, minute)', () => {
    const k1 = atiCounterIdempotencyKeys('p1', '2026-12-21T08:05:00Z');
    const k2 = atiCounterIdempotencyKeys('p1', '2026-12-21T08:05:00Z');
    const k3 = atiCounterIdempotencyKeys('p1', '2026-12-21T08:06:00Z');
    expect(k1).toEqual(k2);
    expect(k1.closeRequestId).not.toBe(k3.closeRequestId);
    expect(k1.counterSignalId).not.toBe(k3.counterSignalId);
  });
});
