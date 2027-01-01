import {
  arbitrateExits,
  arbitrationDecisionId,
  sourcePriority,
  type ExitCandidate,
} from './exit-arbitration-core';

function candidate(
  source: ExitCandidate['source'],
  raisedAtMs: number,
  rationale = '',
): ExitCandidate {
  return { source, raisedAtMs, rationale };
}

describe('exit arbitration core (deterministic, single-winner)', () => {
  const tradeId = '00000000-0000-0000-0000-000000000001';

  it('protective stop always wins over every other source', () => {
    const result = arbitrateExits(tradeId, [
      candidate('ENGINE_HARVEST', 1_000),
      candidate('APG_PROTECTIVE', 2_000),
      candidate('PROTECTIVE_STOP_BREACH', 3_000), // latest raised, still wins
      candidate('TAKE_PROFIT', 4_000),
      candidate('MANUAL_OVERRIDE', 5_000),
      candidate('RECOVERY_MANAGER_PROTECTIVE', 6_000),
    ]);
    expect(result.winner.source).toBe('PROTECTIVE_STOP_BREACH');
    expect(result.suppressed.map((c) => c.source).sort()).toEqual(
      [
        'APG_PROTECTIVE',
        'ENGINE_HARVEST',
        'MANUAL_OVERRIDE',
        'RECOVERY_MANAGER_PROTECTIVE',
        'TAKE_PROFIT',
      ].sort(),
    );
  });

  it('full deterministic priority ladder (§6.4)', () => {
    const sources: ExitCandidate['source'][] = [
      'TAKE_PROFIT',
      'ENGINE_HARVEST',
      'APG_PROTECTIVE',
      'RECOVERY_MANAGER_PROTECTIVE',
      'MANUAL_OVERRIDE',
      'PROTECTIVE_STOP_BREACH',
    ];
    const result = arbitrateExits(
      tradeId,
      sources.map((s, i) => candidate(s, i)),
    );
    const order = [result.winner.source, ...result.suppressed.map((c) => c.source)];
    expect(order).toEqual([
      'PROTECTIVE_STOP_BREACH',
      'MANUAL_OVERRIDE',
      'RECOVERY_MANAGER_PROTECTIVE',
      'APG_PROTECTIVE',
      'ENGINE_HARVEST',
      'TAKE_PROFIT',
    ]);
    expect(sourcePriority('PROTECTIVE_STOP_BREACH')).toBeLessThan(
      sourcePriority('MANUAL_OVERRIDE'),
    );
    expect(sourcePriority('APG_PROTECTIVE')).toBeLessThan(sourcePriority('ENGINE_HARVEST'));
  });

  it('equal priority is impossible across sources; same-source duplicates collapse deterministically (earliest first)', () => {
    const result = arbitrateExits(tradeId, [
      candidate('ENGINE_HARVEST', 5_000, 'second tick'),
      candidate('ENGINE_HARVEST', 4_000, 'first tick'),
    ]);
    expect(result.winner.rationale).toBe('first tick');
    expect(result.suppressed).toHaveLength(1);
  });

  it('decision id is stable within one second bucket — repeat raises are idempotent, not duplicate orders', () => {
    const a = arbitrationDecisionId(tradeId, 10_500);
    const b = arbitrationDecisionId(tradeId, 10_900);
    const c = arbitrationDecisionId(tradeId, 11_100);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('decision ids are SOURCE-FREE (P0-5): competing sources in the same bucket share ONE decision id', () => {
    // The previous scheme hashed the winning source into the id, so two
    // competing sources in the same second minted two DIFFERENT ids and
    // both believed they owned the authoritative close (duplicate-dispatch
    // window). Source-free ids make the second raise an idempotent no-op.
    expect(arbitrationDecisionId(tradeId, 10_000)).toBe(
      arbitrationDecisionId(tradeId, 10_400),
    );
    const harvest = arbitrateExits(tradeId, [candidate('ENGINE_HARVEST', 10_000, 'harvest')]);
    const protective = arbitrateExits(tradeId, [
      candidate('APG_PROTECTIVE', 10_200, 'protective'),
    ]);
    expect(harvest.decisionId).toBe(protective.decisionId);
  });

  it('requires at least one candidate', () => {
    expect(() => arbitrateExits(tradeId, [])).toThrow();
  });

  it('rejects unknown sources (fail closed on taxonomy drift)', () => {
    expect(() => sourcePriority('MYSTERY_SOURCE' as ExitCandidate['source'])).toThrow();
  });
});
