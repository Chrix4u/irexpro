/**
 * Strategy-aware APG profile gating (P0-6, §6.1) — guardian-level proofs:
 *   - the profile is resolved from the position's DURABLE engine attribution
 *   - MICRO/EXTENDED research profiles are structurally SHADOW-only: even in
 *     a DEMO_ACTIVE guardian they can never reach execution (no unqualified
 *     model to execution)
 *   - the frozen C15 STANDARD profile keeps its existing authority (and is
 *     the fail-closed fallback for legacy/unknown attribution)
 */
import { ApgGuardianService } from './apg-guardian.service';
import { ApgDecisionEvidenceService } from './decision-evidence.service';
import { facts, mark, telemetry, makeM1Series } from './apg-test-helpers';

function makeGuardian(mode: 'SHADOW' | 'DEMO_ACTIVE'): ApgGuardianService {
  const evidence = {
    record: jest.fn().mockResolvedValue(undefined),
  } as unknown as ApgDecisionEvidenceService;
  // No execution delegate: any execution attempt would still be refused by
  // the safety adapter — the profile gate is what we prove here.
  return new ApgGuardianService(null, evidence, null, undefined, mode);
}

describe('strategy-aware APG profiles (P0-6 §6.1)', () => {
  const observedAt = new Date('2026-12-31T12:00:00Z');
  const m1Candles = makeM1Series({
    from: new Date('2026-12-31T11:00:00Z'),
    bars: 60,
    start: 1.1,
    drift: 0.00002,
    noise: 0.00001,
  });

  it('resolves the profile from durable engine attribution and records it on the decision', async () => {
    const guardian = makeGuardian('SHADOW');
    const decision = await guardian.tick({
      facts: facts({ engineCode: 'RAPID_SCALPING' }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    expect(decision.enginePolicy).toBeDefined();
    expect(decision.enginePolicy?.profile).toBe('MICRO');
    expect(decision.enginePolicy?.featureSource).toBe('TICK_WINDOW');
    expect(decision.enginePolicy?.resolvedFrom.engineCode).toBe('RAPID_SCALPING');
    // SHADOW observation IS the qualified mode for the MICRO research
    // profile (evidence collection); execution remains structurally absent
    // in a SHADOW guardian.
    expect(decision.enginePolicy?.executionAllowed).toBe(true);
    expect(decision.mode).toBe('SHADOW');
  });

  it('MICRO (RSE) is structurally SHADOW-only: a DEMO_ACTIVE guardian still cannot execute it', async () => {
    const guardian = makeGuardian('DEMO_ACTIVE');
    const decision = await guardian.tick({
      facts: facts({ engineCode: 'RAPID_SCALPING' }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    // The decision itself runs in SHADOW (evidence only).
    expect(decision.mode).toBe('SHADOW');
    expect(decision.enginePolicy?.executionAllowed).toBe(false);
    expect(decision.executionStatus).toBe('NOT_DISPATCHED_SHADOW');
  });

  it('EXTENDED (ESE) is structurally SHADOW-only in a DEMO_ACTIVE guardian', async () => {
    const guardian = makeGuardian('DEMO_ACTIVE');
    const decision = await guardian.tick({
      facts: facts({ engineCode: 'EXTENDED_SCALPING' }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    expect(decision.enginePolicy?.profile).toBe('EXTENDED');
    expect(decision.enginePolicy?.executionAllowed).toBe(false);
    expect(decision.mode).toBe('SHADOW');
  });

  it('STANDARD (and legacy NULL attribution) keeps the frozen C15 authority — DEMO_ACTIVE remains DEMO_ACTIVE', async () => {
    const guardian = makeGuardian('DEMO_ACTIVE');
    const standard = await guardian.tick({
      facts: facts({ engineCode: 'STANDARD_AI' }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    expect(standard.enginePolicy?.profile).toBe('STANDARD');
    expect(standard.enginePolicy?.executionAllowed).toBe(true);
    expect(standard.mode).toBe('DEMO_ACTIVE');

    const legacy = await guardian.tick({
      facts: facts({ engineCode: null }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    expect(legacy.enginePolicy?.profile).toBe('STANDARD');
    expect(legacy.enginePolicy?.executionAllowed).toBe(true);
  });

  it('unknown engine codes fail closed to the frozen STANDARD profile', async () => {
    const guardian = makeGuardian('SHADOW');
    const decision = await guardian.tick({
      facts: facts({ engineCode: 'SOMETHING_ELSE' as never }),
      mark: mark(),
      telemetry: telemetry(),
      m1Candles,
      observedAt,
    });
    expect(decision.enginePolicy?.profile).toBe('STANDARD');
  });
});
