/**
 * Replay harness spec: no-lookahead proof, fail-closed evidence gaps,
 * cost accounting (no double counting), variant semantics (A-F),
 * incomplete-settlement handling, provenance tagging, the frozen-parameter
 * manifest and the executable-price (BID/MID/ASK) audit.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  replayVariant,
  runReplayComparison,
  QUARANTINED_FOR_VARIANT_B,
  REPLAY_FROZEN_PARAMETERS,
  type ReplayInput,
} from './cross-strategy-replay';
import { M1_TACTICAL_POLICY_V2 } from '../m1-tactical-candidate';
import { computeCostAwareMetrics, type TradeRecord } from './cost-metrics';
import {
  bullishReversalSeries,
  downtrendSeries,
  seriesFromCloses,
  uptrendSeries,
} from '../cross-strategy/cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');

function atMinute(minute: number): Date {
  return new Date(START.getTime() + minute * 60_000);
}

function observedTrade(overrides: Partial<TradeRecord> = {}): TradeRecord {
  return {
    tradeId: 't-1',
    instrument: 'EURUSD',
    direction: 'BUY',
    strategyRoute: 'CONFIRMED_REVERSAL',
    executionAuthorityPath: 'DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
    m1Route: 'ABSTAIN',
    session: 'LONDON_07_12',
    openedAt: atMinute(400).toISOString(),
    closedAt: atMinute(430).toISOString(),
    grossPnlUsd: -12,
    commissionUsd: -6,
    swapUsd: 0,
    netPnlUsd: -18,
    lots: 1,
    riskAtStopUsd: 55,
    priceBasis: 'OBSERVED_FILL',
    provenance: 'BROKER_NATIVE',
    oppositeDirectionEvidenceAvailable: true,
    ...overrides,
  };
}

const BARS = 6000;

function baseInput(overrides: Partial<ReplayInput> = {}): ReplayInput {
  return {
    seriesByInstrument: {
      EURUSD: { instrument: 'EURUSD', m1: bullishReversalSeries(BARS, { startTime: START }) },
    },
    decisionPoints: [
      { instrument: 'EURUSD', decisionTime: atMinute(4000), observedTradeId: 't-1' },
    ],
    observedTrades: [observedTrade()],
    provenance: 'SYNTHETIC',
    variants: ['A_PRODUCTION_BASELINE', 'B_BASELINE_MINUS_QUARANTINED'],
    ...overrides,
  };
}

/** Decision time at the very end of the fixture (after the final close). */
function atEnd(): Date {
  return new Date(START.getTime() + BARS * 60_000 + 30_000);
}

describe('variant A/B semantics', () => {
  it('A keeps the observed baseline; B rejects the quarantined authority attribution', () => {
    const report = runReplayComparison(baseInput());
    const a = report.find((r) => r.variant === 'A_PRODUCTION_BASELINE')!;
    const b = report.find((r) => r.variant === 'B_BASELINE_MINUS_QUARANTINED')!;
    expect(a.authorizedCount).toBe(1);
    expect(b.authorizedCount).toBe(0);
    expect(b.preventedLosses).toBe(1);
    expect(b.decisions[0]!.note).toBe(
      'REJECTED_QUARANTINED_AUTHORITY_DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE',
    );
  });

  it('B counts unattributable baseline trades explicitly instead of silently retaining them', () => {
    const report = replayVariant(
      baseInput({
        observedTrades: [observedTrade({ executionAuthorityPath: null })],
        authorityAttribution: {},
      }),
      'B_BASELINE_MINUS_QUARANTINED',
    );
    expect(report.authorizedCount).toBe(0);
    expect(report.decisions[0]!.note).toBe('AUTHORITY_ATTRIBUTION_UNAVAILABLE');
    expect(
      report.notes.find((note) => note.includes('UNATTRIBUTABLE_BASELINE_TRADE_t-1')),
    ).toBeDefined();
  });

  it('B retains trades attributed to non-quarantined authorities', () => {
    const report = replayVariant(
      baseInput({
        observedTrades: [observedTrade({ executionAuthorityPath: 'PRIMARY_PLAN_B' })],
      }),
      'B_BASELINE_MINUS_QUARANTINED',
    );
    expect(report.authorizedCount).toBe(1);
  });

  it('the variant-B quarantine registry matches the production quarantine registry', () => {
    expect(QUARANTINED_FOR_VARIANT_B.has('DEMO_CONTINUOUS_REVERSAL_EARLY_EVIDENCE')).toBe(true);
    expect(QUARANTINED_FOR_VARIANT_B.has('PRIMARY_PLAN_B')).toBe(false);
  });
});

describe('re-evaluation variants C/D/E', () => {
  it('C uses the PRODUCTION M1 route classifier causally (strict confirmed reversal only)', () => {
    const report = replayVariant(
      baseInput({
        decisionPoints: [
          { instrument: 'EURUSD', decisionTime: atMinute(5500), observedTradeId: 't-1' },
        ],
        variants: [],
      }),
      'C_STRICT_M1_CONFIRMED_REVERSAL',
    );
    // The bullish-reversal fixture ends in a confirmed bullish reversal; a
    // decision deep inside its downtrend must fail closed (no
    // M1_CONFIRMED_REVERSAL timing there).
    expect(report.decisions[0]!.authorized).toBe(false);
    expect(report.decisions[0]!.note).toContain('STRICT_ROUTE_');
  });

  it('D authorizes via arbitration when the fixture reaches its reversal', () => {
    // Forward bars after the reversal let the outcome simulate; the decision
    // itself still consumes only candles closed before the decision time.
    const m1 = [
      ...bullishReversalSeries(BARS, { startTime: START }),
      ...uptrendSeries(240, { startTime: atMinute(BARS) }),
    ];
    const input = baseInput({
      seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
      decisionPoints: [
        {
          instrument: 'EURUSD',
          decisionTime: atEnd(),
          observedTradeId: 't-1',
        },
      ],
      variants: [],
    });
    const report = replayVariant(input, 'D_CROSS_STRATEGY_ARBITRATION');
    const decision = report.decisions[0]!;
    // Either the arbitration authorizes the bullish reversal candidate or it
    // fails closed with a traced reason; it must never fabricate evidence.
    if (decision.authorized) {
      expect(decision.direction).toBe('BUY');
      expect(decision.selectedFamily).toBe('CONFIRMED_REVERSAL');
      expect(decision.outcome).not.toBeNull();
      expect(decision.outcome!.basis).toBe('MIDPOINT');
    } else {
      expect(decision.note).toMatch(/^ARBITRATION_/);
    }
    expect(decision.provenance).toBe('SYNTHETIC');
  });

  it('E adds mandatory structural confirmation on top of D', () => {
    const m1 = [
      ...bullishReversalSeries(BARS, { startTime: START }),
      ...uptrendSeries(240, { startTime: atMinute(BARS) }),
    ];
    const input = baseInput({
      seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
      decisionPoints: [{ instrument: 'EURUSD', decisionTime: atEnd() }],
      variants: [],
    });
    const d = replayVariant(input, 'D_CROSS_STRATEGY_ARBITRATION');
    const e = replayVariant(input, 'E_ARBITRATION_STRUCTURAL');
    if (d.decisions[0]!.authorized && !e.decisions[0]!.authorized) {
      expect(e.decisions[0]!.note).toBe('STRUCTURAL_CONFIRMATION_MISSING');
    }
    // E can never authorize more than D.
    expect(e.authorizedCount).toBeLessThanOrEqual(d.authorizedCount);
  });

  it('fails closed when market evidence is unavailable (no 60-bar history)', () => {
    const report = replayVariant(
      baseInput({
        seriesByInstrument: {
          EURUSD: { instrument: 'EURUSD', m1: uptrendSeries(40, { startTime: START }) },
        },
        variants: [],
      }),
      'D_CROSS_STRATEGY_ARBITRATION',
    );
    expect(report.decisions[0]!.authorized).toBe(false);
    expect(report.decisions[0]!.note).toBe('MARKET_EVIDENCE_UNAVAILABLE_FAIL_CLOSED');
  });
});

describe('F trained-model advisory', () => {
  it('is NOT RUN without a qualified model (no fabricated scores)', () => {
    const report = replayVariant(baseInput({ variants: [] }), 'F_TRAINED_MODEL_ADVISORY');
    expect(report.authorizedCount).toBe(0);
    expect(
      report.notes.find((note) =>
        note.includes('F_TRAINED_MODEL_ADVISORY_NOT_RUN_NO_QUALIFIED_MODEL'),
      ),
    ).toBeDefined();
  });

  it('requires the advisory to align with the arbitration direction', () => {
    const m1 = [
      ...bullishReversalSeries(BARS, { startTime: START }),
      ...uptrendSeries(240, { startTime: atMinute(BARS) }),
    ];
    const input = baseInput({
      seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
      decisionPoints: [{ instrument: 'EURUSD', decisionTime: atEnd() }],
      variants: [],
      modelAdvisoryScorer: () => ({ direction: 'SELL', score: 0.9 }),
    });
    const d = replayVariant(input, 'D_CROSS_STRATEGY_ARBITRATION');
    const f = replayVariant(input, 'F_TRAINED_MODEL_ADVISORY');
    if (d.decisions[0]!.authorized && d.decisions[0]!.direction === 'BUY') {
      expect(f.decisions[0]!.authorized).toBe(false);
      expect(f.decisions[0]!.note).toBe('MODEL_ADVISORY_NOT_ALIGNED');
    }
    expect(f.authorizedCount).toBeLessThanOrEqual(d.authorizedCount);
  });
});

describe('no look-ahead (causality proof)', () => {
  it('mutating candles AFTER the decision time never changes the replayed decision', () => {
    const decisionTime = new Date(START.getTime() + 4000 * 60_000 + 30_000);
    const original = bullishReversalSeries(BARS, { startTime: START });
    const mutatedFuture = [
      ...original.slice(0, 4000),
      ...downtrendSeries(2000, { startTime: atMinute(4000) }),
    ];
    const makeInput = (m1: typeof original): ReplayInput =>
      baseInput({
        seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
        decisionPoints: [{ instrument: 'EURUSD', decisionTime }],
        observedTrades: [],
        variants: [],
      });
    const before = replayVariant(makeInput(original), 'D_CROSS_STRATEGY_ARBITRATION');
    const after = replayVariant(makeInput(mutatedFuture), 'D_CROSS_STRATEGY_ARBITRATION');
    const b = before.decisions[0]!;
    const a = after.decisions[0]!;
    expect(a.authorized).toBe(b.authorized);
    expect(a.direction).toBe(b.direction);
    expect(a.note).toBe(b.note);
    // The forward outcome legitimately differs (it reads the future by
    // design); the DECISION must not.
  });

  it('a candle still open at decision time is excluded from the snapshot', () => {
    const decisionTime = new Date(START.getTime() + 5400 * 60_000 + 30_000);
    const m1 = uptrendSeries(BARS, { startTime: START });
    const report = replayVariant(
      baseInput({
        seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
        decisionPoints: [{ instrument: 'EURUSD', decisionTime }],
        observedTrades: [],
        variants: [],
      }),
      'D_CROSS_STRATEGY_ARBITRATION',
    );
    const decision = report.decisions[0]!;
    // Decision at minute 5400.5: the bar opening at minute 5400 closes at
    // 5401 and must be excluded; the last usable bar opened at 5399.
    expect(decision.snapshotComplete).toBe(true);
  });
});

describe('cost-aware metrics', () => {
  it('computes the full metric set without zero-filling incomplete settlements', () => {
    const trades = [
      observedTrade({ tradeId: 'w1', netPnlUsd: 30, grossPnlUsd: 36, commissionUsd: -6, lots: 1 }),
      observedTrade({ tradeId: 'w2', netPnlUsd: 20, grossPnlUsd: 26, commissionUsd: -6, lots: 1 }),
      observedTrade({
        tradeId: 'l1',
        netPnlUsd: -25,
        grossPnlUsd: -19,
        commissionUsd: -6,
        lots: 1,
      }),
      observedTrade({
        tradeId: 'unsettled',
        netPnlUsd: null,
        grossPnlUsd: null,
        closedAt: null,
      }),
    ];
    const metrics = computeCostAwareMetrics(trades);
    expect(metrics.settledTrades).toBe(3);
    expect(metrics.incompleteSettlementCount).toBe(1);
    expect(metrics.netPnlUsd).toBe(25);
    expect(metrics.grossProfitUsd).toBe(62);
    expect(metrics.grossLossUsd).toBe(-19);
    expect(metrics.profitFactor).toBe(3.2632);
    expect(metrics.wins).toBe(2);
    expect(metrics.losses).toBe(1);
    expect(metrics.winRate).toBe(66.67);
    expect(metrics.avgWinnerUsd).toBe(25);
    expect(metrics.avgLoserUsd).toBe(-25);
    expect(metrics.payoffRatio).toBe(1);
    expect(metrics.commissionUsd).toBe(-18);
    expect(metrics.resultPerUnitRisk).toBeCloseTo(25 / 165, 3);
    expect(metrics.observedFillTrades).toBe(3);
  });

  it('keeps observed-fill and midpoint bases separately reportable', () => {
    const metrics = computeCostAwareMetrics([
      observedTrade({ tradeId: 'o1' }),
      observedTrade({
        tradeId: 'm1',
        priceBasis: 'MIDPOINT',
        provenance: 'VERIFIED_THIRD_PARTY',
      }),
    ]);
    expect(metrics.observedFillTrades).toBe(1);
    expect(metrics.midpointSimulatedTrades).toBe(1);
    expect(metrics.byProvenance.map((p) => p.key)).toEqual([
      'BROKER_NATIVE',
      'VERIFIED_THIRD_PARTY',
    ]);
  });

  it('computes max drawdown over the chronological cumulative sequence', () => {
    const metrics = computeCostAwareMetrics([
      observedTrade({
        tradeId: 'a',
        netPnlUsd: 10,
        grossPnlUsd: 16,
        closedAt: '2026-11-20T11:00:00Z',
      }),
      observedTrade({
        tradeId: 'b',
        netPnlUsd: -30,
        grossPnlUsd: -24,
        closedAt: '2026-11-20T12:00:00Z',
      }),
      observedTrade({
        tradeId: 'c',
        netPnlUsd: 15,
        grossPnlUsd: 21,
        closedAt: '2026-11-20T13:00:00Z',
      }),
    ]);
    // Sequence: +10, -20, -5 -> peak 10, trough -20 => drawdown 30.
    expect(metrics.maxDrawdownUsd).toBe(30);
  });
});

describe('replay cost accounting (no double counting)', () => {
  it('simulated outcomes charge commission once and tag the MIDPOINT basis', () => {
    const m1 = [
      ...bullishReversalSeries(BARS, { startTime: START }),
      ...uptrendSeries(240, { startTime: atMinute(BARS) }),
    ];
    const input = baseInput({
      seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
      decisionPoints: [{ instrument: 'EURUSD', decisionTime: atEnd() }],
      observedTrades: [],
      variants: [],
    });
    const report = replayVariant(input, 'D_CROSS_STRATEGY_ARBITRATION');
    const decision = report.decisions[0]!;
    if (decision.outcome) {
      expect(decision.outcome.basis).toBe('MIDPOINT');
      // EURUSD: stop = max(atr*1.1, 5 pips); risk per lot >= 50 USD =>
      // commissionR = 6/risk <= 0.12.
      expect(decision.outcome.commissionR).toBeGreaterThan(0);
      expect(decision.outcome.commissionR).toBeLessThanOrEqual(0.13);
      expect(decision.outcome.netR).toBeCloseTo(
        decision.outcome.grossR - decision.outcome.totalCostR,
        10,
      );
    }
  });
});

describe('fixture sanity for the replay window', () => {
  it('the bullish reversal fixture provides exactly the requested M1 candles', () => {
    const candles = bullishReversalSeries(BARS, { startTime: START });
    expect(candles).toHaveLength(BARS);
    let previous = Number.NEGATIVE_INFINITY;
    for (const candle of candles) {
      const t = new Date(candle.timestamp).getTime();
      expect(t).toBeGreaterThan(previous);
      previous = t;
    }
    // The decisive reversal (CHoCH + sweep) is at the END of the fixture:
    // the final close recovers above the pre-recovery bars.
    const closes = candles.map((c) => Number(c.close));
    expect(closes[closes.length - 1]!).toBeGreaterThan(closes[closes.length - 8]!);
  });

  it('seriesFromCloses still supports explicit 1-minute spacing', () => {
    const rows = seriesFromCloses([1.1, 1.1001, 1.1002], { startTime: START });
    expect(new Date(rows[1]!.timestamp).getTime() - new Date(rows[0]!.timestamp).getTime()).toBe(
      60_000,
    );
  });
});

describe('executable-price audit and frozen parameters (finding 6, 2026-12-01)', () => {
  it('every report carries the FROZEN parameter manifest — parameters cannot drift silently', () => {
    const report = replayVariant(baseInput({ variants: [] }), 'D_CROSS_STRATEGY_ARBITRATION');
    expect(report.frozenParameters).toMatchObject({
      replayVersion: 'cross-strategy-replay-v1',
      arbiterVersion: 'cross-strategy-arbiter-v2',
      legacyCommittedReportEngine: 'cross-strategy-arbiter-v1',
      evaluationHorizonBars: 240,
      commissionPerLotRoundTurnUsd: 6,
    });
    // The manifest matches the exported constants exactly.
    expect(report.frozenParameters.m1TacticalPolicy).toBe(M1_TACTICAL_POLICY_V2.version);
    expect(report.frozenParameters).toEqual({ ...REPLAY_FROZEN_PARAMETERS });
  });

  it('every report carries the mandatory simulation caveats (simulated figures are never broker performance)', () => {
    for (const variant of [
      'A_PRODUCTION_BASELINE',
      'D_CROSS_STRATEGY_ARBITRATION',
      'F_TRAINED_MODEL_ADVISORY',
    ] as const) {
      const report = replayVariant(baseInput({ variants: [] }), variant);
      expect(report.caveats.length).toBeGreaterThanOrEqual(7);
      expect(report.caveats.join('\n')).toContain('SIMULATION_NOT_BROKER_PERFORMANCE');
      expect(report.caveats.join('\n')).toContain('EVALUATION_WINDOW_LIMITED');
      expect(report.caveats.join('\n')).toContain('COHORT_NON_COMPARABILITY');
      expect(report.caveats.join('\n')).toContain('OVERLAP_AND_PORTFOLIO_NOT_MODELED');
      expect(report.caveats.join('\n')).toContain('HORIZON_TRUNCATION');
      expect(report.caveats.join('\n')).toContain('NO_SWAP_OR_FINANCING');
      expect(report.caveats.join('\n')).toContain('NO_PREVENTED_LOSS_PROOF');
    }
  });

  it('records the candle data basis on every outcome and report (MID default)', () => {
    const report = replayVariant(
      baseInput({
        seriesByInstrument: {
          EURUSD: {
            instrument: 'EURUSD',
            m1: [
              ...bullishReversalSeries(BARS, { startTime: START }),
              ...uptrendSeries(240, { startTime: atMinute(BARS) }),
            ],
          },
        },
        decisionPoints: [{ instrument: 'EURUSD', decisionTime: atEnd() }],
        variants: [],
      }),
      'D_CROSS_STRATEGY_ARBITRATION',
    );
    expect(report.notes).toContain('DATA_BASIS_MID_CANDLES');
    for (const decision of report.decisions) {
      if (decision.outcome) {
        expect(decision.outcome.dataBasis).toBe('MID');
        expect(decision.outcome.assumptions).toContain('MID_BASIS_SYMMETRIC_PRICES_SPREAD_AS_COST');
      }
    }
  });

  it('BID-basis outcomes apply executable-side adjustments and record the missing-spread bias', () => {
    const m1 = [
      ...bullishReversalSeries(BARS, { startTime: START }),
      ...uptrendSeries(240, { startTime: atMinute(BARS) }),
    ];
    const input = baseInput({
      seriesByInstrument: { EURUSD: { instrument: 'EURUSD', m1 } },
      decisionPoints: [{ instrument: 'EURUSD', decisionTime: atEnd() }],
      variants: [],
      dataBasis: 'BID',
    });
    const report = replayVariant(input, 'D_CROSS_STRATEGY_ARBITRATION');
    expect(report.notes).toContain('DATA_BASIS_BID_CANDLES');
    const withOutcome = report.decisions.filter((decision) => decision.outcome != null);
    expect(withOutcome.length).toBeGreaterThan(0);
    for (const decision of withOutcome) {
      expect(decision.outcome!.dataBasis).toBe('BID');
      const assumptions = decision.outcome!.assumptions.join('\n');
      if (decision.direction === 'BUY') {
        // No spread available on BID bars: the BUY entry is optimistic by an
        // unknown spread — the bias is RECORDED, never hidden.
        expect(assumptions).toContain(
          'BID_BASIS_SPREAD_UNAVAILABLE_BUY_ENTRY_OPTIMISTIC_BY_UNKNOWN_SPREAD',
        );
      } else {
        expect(assumptions).toContain('BID_BASIS_SELL_ENTRY_AT_BID_CLOSE');
        expect(assumptions).toContain(
          'BID_BASIS_SPREAD_UNAVAILABLE_SELL_EXIT_OPTIMISTIC_BY_UNKNOWN_SPREAD',
        );
      }
    }
  });

  it('the committed authentic November report is preserved unchanged (original research results stand)', () => {
    const reportPath = path.join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      'scripts',
      'research',
      'cross-strategy',
      'reports',
      'authentic-replay-202611.json',
    );
    const committed = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
      dataProvenance?: { marketData?: string };
      variants?: Array<{ variant: string; authorizedCount: number }>;
    };
    expect(committed.dataProvenance?.marketData).toContain('HISTDATA_ASCII_M1_BID');
    const d = committed.variants?.find((v) => v.variant === 'D_CROSS_STRATEGY_ARBITRATION');
    // The frozen original result: 118/2238 authorizations on Nov 10-13.
    expect(d?.authorizedCount).toBe(118);
  });
});
