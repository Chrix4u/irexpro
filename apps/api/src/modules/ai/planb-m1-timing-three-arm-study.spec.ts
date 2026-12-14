import { evaluateM1CausalOutcome15m } from './m1-causal-outcome';

interface TimingResearchGroup {
  episodes: number;
  observed: number;
  unobservable: number;
  ambiguous: number;
  wins: number;
  losses: number;
  netR: number;
  winRate: number | null;
  expectancyR: number | null;
  profitFactor: number | null;
  maxDrawdownR: number | null;
  perEpisodeSharpe: number | null;
  statisticallyMeaningful: boolean;
}
interface ThreeArmStudyReport {
  artifact: string;
  executionAuthority: string;
  modifiesExecution: boolean;
  promotionEligible: boolean;
  qualificationEvidence: boolean;
  researchOnly: boolean;
  evaluatedDecisionRows: number;
  observedQuoteCandles: number;
  arms: {
    ARM_A_MANDATORY_M1: TimingResearchGroup;
    ARM_B_OBSERVATIONAL: TimingResearchGroup;
    ARM_C_DELAYED_UNTIL_M1: TimingResearchGroup;
  };
  delayedVersusImmediate: Record<string, unknown>;
  holdout: {
    splitAt: string;
    purgedEpisodes: number;
    development: Record<string, TimingResearchGroup>;
    untouchedHoldout: Record<string, TimingResearchGroup>;
  };
}

// Deliberately exercise the deployable, manually invoked read-only CommonJS
// entrypoint with the repository's real causal outcome evaluator.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runner = require('../../../scripts/research-planb-m1-timing-three-arm-study.cjs') as {
  ARTIFACT: string;
  SCOPE_SQL: string;
  DECISIONS_SQL: string;
  CANDLES_SQL: string;
  selectStudyEpisodes: (rows: Array<Record<string, unknown>>) => {
    armA: Array<Record<string, unknown>>;
    armB: Array<Record<string, unknown>>;
    timingAndOtherGates: Array<Record<string, unknown>>;
    infrastructureUnavailable: number;
  };
  runPlanBM1TimingThreeArmStudy: (input: Record<string, unknown>) => Promise<ThreeArmStudyReport>;
};

const userId = '11111111-1111-4111-8111-111111111111';
const connectionId = '22222222-2222-4222-8222-222222222222';
const snapshotAt = '2026-12-10T23:00:00.000Z';
const since = '2026-12-10T10:00:00.000Z';

function decision(
  evaluatedAt: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    barTime: new Date(new Date(evaluatedAt).getTime() - 60_000).toISOString(),
    evaluatedAt,
    instrument: 'EURUSD',
    direction: 'BUY',
    route: 'ABSTAIN',
    m1Route: 'ABSTAIN',
    m1Reason: 'HIGHER_TIMEFRAME_CONFLICT',
    planBAdmitted: 'true',
    planBRegime: 'TREND_HEALTHY',
    planBRoute: 'TREND_CONTINUATION',
    planBRegimeAllowed: 'true',
    authorityBlockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
    finalBlockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
    authorityExecutable: false,
    authorityPath: 'BLOCKED',
    governanceEligible: true,
    portfolioSnapshotAvailable: true,
    executionAuthority: 'NONE',
    stopDistance: '0.0010',
    targetDistance: '0.0020',
    estimatedCostR: '0.05',
    ...overrides,
  };
}

function armA(evaluatedAt: string, overrides: Record<string, unknown> = {}) {
  return decision(evaluatedAt, {
    m1Route: 'M1_TREND_CONTINUATION',
    m1Reason: 'FRESH_M5_CONTINUATION',
    authorityBlockers: [],
    finalBlockers: [],
    authorityExecutable: true,
    authorityPath: 'PRIMARY_PLAN_B',
    executionAuthority: 'BROKER_NATIVE',
    ...overrides,
  });
}

function quoteBars(startMinute: string, count: number, driftUp = true) {
  const base = new Date(startMinute).getTime();
  return Array.from({ length: count }, (_, i) => ({
    instrument: 'EURUSD',
    timestamp: new Date(base + i * 60_000).toISOString(),
    open: 1.1,
    high: driftUp ? 1.1003 : 1.1,
    low: driftUp ? 1.0999 : 1.0997,
    close: driftUp ? 1.1002 : 1.0998,
  }));
}

class FakeClient {
  readonly calls: Array<{ sql: string; params?: unknown[] }> = [];
  constructor(
    private readonly decisions: Array<Record<string, unknown>>,
    private readonly candles: Array<Record<string, unknown>>,
    private readonly demoScope = true,
  ) {}

  async query(sql: string, params?: unknown[]) {
    this.calls.push({ sql, params });
    if (sql.includes('CURRENT_TIMESTAMP AS "snapshotAt"')) {
      return { rows: this.demoScope ? [{ snapshotAt, brokerId: 'ctrader' }] : [] };
    }
    if (sql.includes('FROM trading.m1_tactical_decisions')) {
      return { rows: this.decisions };
    }
    if (sql.includes('FROM market_data.provider_quote_candles')) {
      return { rows: this.candles };
    }
    return { rows: [] };
  }
}

function study(client: FakeClient) {
  return runner.runPlanBM1TimingThreeArmStudy({
    client,
    userId,
    connectionId,
    since,
    evaluateOutcome: evaluateM1CausalOutcome15m,
  });
}

describe('Plan-B / M1 timing three-arm entry-timing research study', () => {
  it('scores all three arms through the real causal evaluator and never implies execution authority', async () => {
    const client = new FakeClient(
      [
        armA('2026-12-10T11:00:00Z'),
        decision('2026-12-10T12:00:00Z'),
        armA('2026-12-10T12:35:00Z'),
      ],
      quoteBars('2026-12-10T11:01:00.000Z', 15),
    );
    const report = await study(client);
    expect(report.artifact).toBe(runner.ARTIFACT);
    expect(report.executionAuthority).toBe('NONE');
    expect(report.modifiesExecution).toBe(false);
    expect(report.promotionEligible).toBe(false);
    expect(report.qualificationEvidence).toBe(false);
    expect(report.researchOnly).toBe(true);
    // Only the 11:00 leader has complete 15-bar coverage (11:01..11:16); it
    // rides the rising synthetic path to a +0.15R MTM outcome after 0.05R cost.
    expect(report.arms.ARM_A_MANDATORY_M1.episodes).toBe(2);
    expect(report.arms.ARM_A_MANDATORY_M1.observed).toBe(1);
    expect(report.arms.ARM_A_MANDATORY_M1.wins).toBe(1);
    // The timing-rejected leader at 12:00 has no candles after 12:01 (its 15-bar
    // window is 12:01..12:16; candles start 11:01 and end 11:16) -> unobservable.
    expect(report.arms.ARM_B_OBSERVATIONAL.episodes).toBe(1);
    expect(report.arms.ARM_B_OBSERVATIONAL.observed).toBe(0);
    expect(report.arms.ARM_B_OBSERVATIONAL.unobservable).toBe(1);
    const sql = client.calls.map((c) => c.sql);
    expect(sql[0]).toContain('REPEATABLE READ READ ONLY');
    expect(sql.at(-1)).toBe('COMMIT');
    expect(sql.join(' ')).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|GRANT)\b/i);
    expect(runner.CANDLES_SQL).toContain("source = 'ctrader-broker-native'");
    expect(runner.CANDLES_SQL).toContain('positive_quote_sample_count > 0');
    expect(runner.SCOPE_SQL).toContain("account_type = 'DEMO'");
  });

  it('links delayed entries to strictly later timing-consistent decisions on the same market path', async () => {
    const client = new FakeClient(
      [decision('2026-12-10T12:00:00Z'), armA('2026-12-10T12:35:00Z')],
      [
        ...quoteBars('2026-12-10T12:01:00.000Z', 15), // immediate hypothetical path
        ...quoteBars('2026-12-10T12:36:00.000Z', 15), // delayed actual path
      ],
    );
    const report = await study(client);
    expect(report.arms.ARM_B_OBSERVATIONAL.episodes).toBe(1);
    expect(report.arms.ARM_A_MANDATORY_M1.episodes).toBe(1);
    // Both arms observe the same rising path geometry: identical 2:1 target.
    expect(report.arms.ARM_B_OBSERVATIONAL.observed).toBe(1);
    expect(report.arms.ARM_A_MANDATORY_M1.observed).toBe(1);
    expect(report.arms.ARM_C_DELAYED_UNTIL_M1.observed).toBe(1);
    expect(report.delayedVersusImmediate.linkedPairs).toBe(1);
    expect(report.delayedVersusImmediate.bothObservable).toBe(1);
  });

  it('keeps the holdout untouched: boundary-crossing observations are purged, never scored', async () => {
    const client = new FakeClient(
      [
        armA('2026-12-10T12:00:00Z'),
        armA('2026-12-10T18:00:00Z'),
        armA('2026-12-10T19:40:00Z'), // observation horizon crosses the 19:45 boundary
      ],
      [],
    );
    const report = await study(client);
    expect(new Date(report.holdout.splitAt).getTime()).toBe(
      new Date(since).getTime() +
        0.75 * (new Date(snapshotAt).getTime() - new Date(since).getTime()),
    );
    const evaluated = ['2026-12-10T12:00:00Z', '2026-12-10T18:00:00Z', '2026-12-10T19:40:00Z'].map(
      (t) => new Date(t).getTime(),
    );
    const splitAt = new Date(report.holdout.splitAt).getTime();
    const crossing = evaluated.filter((t) => t < splitAt && t + 16 * 60_000 > splitAt).length;
    expect(report.holdout.purgedEpisodes).toBe(crossing);
    const scoredEpisodes =
      report.holdout.development.armA.episodes +
      report.holdout.untouchedHoldout.armA.episodes +
      report.holdout.purgedEpisodes;
    expect(scoredEpisodes).toBe(3);
  });

  it('fails closed on a missing or non-DEMO broker scope without reading decisions', async () => {
    const client = new FakeClient([], [], false);
    await expect(study(client)).rejects.toThrow('CTRADER_DEMO_SCOPE_UNAVAILABLE');
    expect(client.calls.some((c) => c.sql.includes('FROM trading.m1_tactical_decisions'))).toBe(
      false,
    );
    expect(client.calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('does not double-count episodes: minute rows are leaders, not independent trades', () => {
    const rows = [
      armA('2026-12-10T12:00:00Z'),
      armA('2026-12-10T12:02:00Z'),
      armA('2026-12-10T12:10:00Z'),
      decision('2026-12-10T12:11:00Z'),
    ];
    const episodes = runner.selectStudyEpisodes(rows);
    expect(episodes.armA).toHaveLength(1);
    expect(episodes.armB).toHaveLength(1);
  });
});
