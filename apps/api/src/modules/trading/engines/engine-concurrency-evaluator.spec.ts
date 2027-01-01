import { evaluateEngineConcurrency } from './engine-concurrency-evaluator';
import type { EngineConcurrencyInput } from './engine-contracts';

function baseInput(overrides: Partial<EngineConcurrencyInput> = {}): EngineConcurrencyInput {
  return {
    engine: 'RAPID_SCALPING',
    accountType: 'DEMO',
    userEnabled: true,
    operatingMode: 'DEMO_ACTIVE',
    hasActiveFullAutoSession: true,
    instrument: 'EURUSD',
    openPositionsByEngine: { RAPID_SCALPING: 0, EXTENDED_SCALPING: 0, STANDARD_AI: 0 },
    accountOpenPositions: 0,
    accountConcurrentCeiling: 10,
    engineConcurrentCap: 5,
    nettingInstrumentConflict: false,
    sameInstrumentReservationConflict: false,
    ...overrides,
  };
}

describe('engine concurrency evaluator (typed, fail-closed, ordered)', () => {
  it('allows a clean entry', () => {
    expect(evaluateEngineConcurrency(baseInput())).toEqual({ allowed: true });
  });

  it('rejects a user-disabled engine', () => {
    const d = evaluateEngineConcurrency(baseInput({ userEnabled: false }));
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ENGINE_DISABLED');
  });

  it('rejects an in-flight same-instrument reservation (admission-race closure, P0-4)', () => {
    const d = evaluateEngineConcurrency(baseInput({ sameInstrumentReservationConflict: true }));
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_INSTRUMENT_RESERVATION_CONFLICT');
  });

  it('rejects a new engine whose operating mode is not DEMO_ACTIVE (SHADOW/DISABLED)', () => {
    for (const operatingMode of ['DISABLED', 'SHADOW'] as const) {
      const d = evaluateEngineConcurrency(baseInput({ operatingMode }));
      expect(d.allowed).toBe(false);
      expect(d.failureCode).toBe('ENGINE_CONCURRENCY_MODE_BLOCKED');
    }
  });

  it('rejects without an active FULL_AUTO session (preference is not authority)', () => {
    const d = evaluateEngineConcurrency(baseInput({ hasActiveFullAutoSession: false }));
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_MODE_BLOCKED');
  });

  it('rejects netting instrument conflicts (merged positions are not independently controllable)', () => {
    const d = evaluateEngineConcurrency(baseInput({ nettingInstrumentConflict: true }));
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT');
  });

  it('rejects when the ENGINE-level concurrent cap is reached (requested batch respected)', () => {
    const d = evaluateEngineConcurrency(
      baseInput({
        openPositionsByEngine: { RAPID_SCALPING: 5, EXTENDED_SCALPING: 0, STANDARD_AI: 0 },
        engineConcurrentCap: 5,
      }),
    );
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ENGINE_LIMIT');
  });

  it('rejects when the ACCOUNT-level ceiling is reached — all engines coordinate (§8)', () => {
    const d = evaluateEngineConcurrency(
      baseInput({
        openPositionsByEngine: { RAPID_SCALPING: 2, EXTENDED_SCALPING: 4, STANDARD_AI: 4 },
        accountOpenPositions: 10,
        accountConcurrentCeiling: 10,
        engineConcurrentCap: 5,
      }),
    );
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ACCOUNT_LIMIT');
  });

  it('fails closed on unprovable census state', () => {
    const d = evaluateEngineConcurrency(
      baseInput({ accountOpenPositions: Number.NaN, accountConcurrentCeiling: Number.NaN }),
    );
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_STATE_UNPROVABLE');
  });

  it('engine cap is checked BEFORE the account ceiling (deterministic ordering)', () => {
    // Both limits exceeded: engine limit must win (first failure wins).
    const d = evaluateEngineConcurrency(
      baseInput({
        openPositionsByEngine: { RAPID_SCALPING: 9, EXTENDED_SCALPING: 0, STANDARD_AI: 0 },
        accountOpenPositions: 10,
        accountConcurrentCeiling: 10,
        engineConcurrentCap: 3,
      }),
    );
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ENGINE_LIMIT');
  });
});
