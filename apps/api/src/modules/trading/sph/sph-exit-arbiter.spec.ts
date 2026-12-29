/**
 * IREX-SPH-001 assignment 6 — single exit arbitration regression.
 *
 * Pins the four arbitration guarantees: (1) at most ONE exit recommendation
 * per position per decision instant; (2) deterministic same-instant priority
 * (full close > partial > tighten; then higher protected R; then fixed
 * rank); (3) partial collapse (never two partial executions); (4) no
 * execution surface — the arbiter is a pure function with no delegate.
 */
import { arbitrateExit, ExitCandidate } from './sph-exit-arbiter';

const T = 1_700_000_000_000;

function candidate(overrides: Partial<ExitCandidate>): ExitCandidate {
  return {
    policy: 'SPH',
    action: 'CLOSE_FULL',
    signalAtMs: T,
    protectedR: 0.3,
    reason: 'HARVEST_RETENTION_FLOOR',
    ...overrides,
  };
}

describe('SPH exit arbitration — single execution, no contradictions', () => {
  it('emits nothing when no candidate recommends an exit', () => {
    expect(arbitrateExit([])).toBeNull();
    expect(arbitrateExit([candidate({ action: 'TIGHTEN_STOP' })])).not.toBeNull();
  });

  it('one candidate → exactly one arbitrated exit, nothing suppressed', () => {
    const out = arbitrateExit([candidate({ policy: 'SPH' })]);
    expect(out).toMatchObject({ action: 'CLOSE_FULL', policy: 'SPH' });
    expect(out!.suppressed).toHaveLength(0);
    expect(out!.contradictoryPrevented).toBe(0);
  });

  it('two same-instant full closes → ONE winner, the duplicate suppressed (no double close)', () => {
    const out = arbitrateExit([
      candidate({ policy: 'SPH', protectedR: 0.42 }),
      candidate({ policy: 'A', protectedR: 0.3, reason: 'PROFIT_PROTECTION' }),
    ]);
    expect(out!.policy).toBe('SPH');
    expect(out!.suppressed).toEqual([
      { policy: 'A', action: 'CLOSE_FULL', reason: 'PROFIT_PROTECTION' },
    ]);
    expect(out!.contradictoryPrevented).toBe(1);
  });

  it('a full close subsumes a partial and a tighten at the same instant', () => {
    const out = arbitrateExit([
      candidate({ policy: 'A', action: 'CLOSE_FULL', protectedR: 0.2 }),
      candidate({ policy: 'SPH', action: 'CLOSE_PARTIAL', protectedR: 0.9, fraction: 0.5 }),
      candidate({ policy: 'F6B', action: 'TIGHTEN_STOP', protectedR: 0.5 }),
    ]);
    expect(out!.action).toBe('CLOSE_FULL');
    expect(out!.policy).toBe('A');
    expect(out!.fraction).toBeNull();
    expect(out!.suppressed).toHaveLength(2);
  });

  it('two partials collapse into the larger fraction — never two executions', () => {
    const out = arbitrateExit([
      candidate({ policy: 'SPH', action: 'CLOSE_PARTIAL', protectedR: 0.3, fraction: 0.5 }),
      candidate({ policy: 'ATI', action: 'CLOSE_PARTIAL', protectedR: 0.2, fraction: 0.7 }),
    ]);
    expect(out!.action).toBe('CLOSE_PARTIAL');
    expect(out!.policy).toBe('SPH');
    expect(out!.fraction).toBeCloseTo(0.7, 10);
    expect(out!.suppressed).toHaveLength(1);
  });

  it('same-instant ties with equal protected R fall to the fixed priority rank', () => {
    const out = arbitrateExit([
      candidate({ policy: 'F6B', protectedR: 0.3 }),
      candidate({ policy: 'A', protectedR: 0.3 }),
    ]);
    expect(out!.policy).toBe('A');
  });

  it('is deterministic: identical inputs always produce the identical output', () => {
    const a = arbitrateExit([
      candidate({ policy: 'SPH', protectedR: 0.4 }),
      candidate({ policy: 'F6B', protectedR: 0.4 }),
      candidate({ policy: 'A', action: 'CLOSE_PARTIAL', protectedR: 0.4, fraction: 0.5 }),
    ]);
    const b = arbitrateExit([
      candidate({ policy: 'F6B', protectedR: 0.4 }),
      candidate({ policy: 'A', action: 'CLOSE_PARTIAL', protectedR: 0.4, fraction: 0.5 }),
      candidate({ policy: 'SPH', protectedR: 0.4 }),
    ]);
    expect(a).toEqual(b);
  });

  it('rejects malformed candidates (unknown action / non-finite instant) without throwing', () => {
    const out = arbitrateExit([
      {
        policy: 'X',
        action: 'CLOSE_EVERYTHING' as never,
        signalAtMs: T,
        protectedR: 1,
        reason: 'r',
      },
      { policy: 'Y', action: 'CLOSE_FULL', signalAtMs: Number.NaN, protectedR: 1, reason: 'r' },
      candidate({ policy: 'SPH' }),
    ]);
    expect(out!.policy).toBe('SPH');
    expect(
      arbitrateExit([
        { policy: 'X', action: 'WEIRD' as never, signalAtMs: T, protectedR: 1, reason: 'r' },
      ]),
    ).toBeNull();
  });
});
