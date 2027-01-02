import {
  resolveApgEnginePolicy,
  apgEnginePolicyModeAllowed,
  APG_MICRO_TUNING,
  APG_STANDARD_TUNING,
  APG_EXTENDED_TUNING,
} from './apg-engine-policy';

describe('multi-engine APG policy mapping (§6.1 — strategy-aware, fail-closed)', () => {
  it('RSE positions resolve to the MICRO profile with TICK feature source (no M1 wait)', () => {
    const r = resolveApgEnginePolicy('RAPID_SCALPING');
    expect(r.tuning.profile).toBe('MICRO');
    expect(r.featureSource).toBe('TICK_WINDOW');
    expect(r.tuning.activationR).toBeLessThan(APG_STANDARD_TUNING.activationR);
    expect(r.tuning.trailAtrMultiple).toBeLessThan(APG_STANDARD_TUNING.trailAtrMultiple);
  });

  it('ESE positions resolve to the EXTENDED profile with candle+tick features', () => {
    const r = resolveApgEnginePolicy('EXTENDED_SCALPING');
    expect(r.tuning.profile).toBe('EXTENDED');
    expect(r.featureSource).toBe('FINALIZED_CANDLES_PLUS_TICKS');
    expect(r.tuning.confirmationBars).toBeGreaterThan(APG_STANDARD_TUNING.confirmationBars);
  });

  it('STANDARD_AI and legacy NULL attribution keep the FROZEN C15 profile (no behaviour change)', () => {
    for (const engine of ['STANDARD_AI', null, undefined, 'MYSTERY_ENGINE'] as const) {
      const r = resolveApgEnginePolicy(engine as string | null);
      expect(r.tuning).toEqual(APG_STANDARD_TUNING);
      expect(r.tuning.trailAtrMultiple).toBe(1.5); // C15 reference
      expect(r.featureSource).toBe('FINALIZED_CANDLES');
    }
  });

  it('new profiles are SHADOW-gated until separately qualified (fail-closed authority)', () => {
    expect(apgEnginePolicyModeAllowed(APG_MICRO_TUNING, 'SHADOW')).toBe(true);
    expect(apgEnginePolicyModeAllowed(APG_MICRO_TUNING, 'DEMO_ACTIVE')).toBe(false);
    expect(apgEnginePolicyModeAllowed(APG_EXTENDED_TUNING, 'DEMO_ACTIVE')).toBe(false);
    expect(apgEnginePolicyModeAllowed(APG_STANDARD_TUNING, 'DEMO_ACTIVE')).toBe(true);
    expect(apgEnginePolicyModeAllowed(APG_STANDARD_TUNING, 'DISABLED')).toBe(false);
  });

  it('resolution provenance is recorded for evidence', () => {
    const r = resolveApgEnginePolicy('RAPID_SCALPING', 'TREND_CONTINUATION');
    expect(r.resolvedFrom).toEqual({
      engineCode: 'RAPID_SCALPING',
      strategyRoute: 'TREND_CONTINUATION',
    });
  });
});
