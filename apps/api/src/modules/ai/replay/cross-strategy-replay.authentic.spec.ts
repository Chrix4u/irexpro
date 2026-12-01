/**
 * AUTHENTIC third-party replay (directive 2026-12-02, sections 6-8).
 *
 * Runs ONLY when IREXPRO_CROSS_STRATEGY_REPLAY_DATA points at a directory
 * containing HistData ASCII M1 bar quotes (verified third-party market
 * data; BID basis) — CI never sets the variable, so this suite skips there.
 * Nothing in this file fabricates broker evidence: every replayed decision
 * is tagged VERIFIED_THIRD_PARTY and MIDPOINT-basis, and the observed
 * baseline (variant A) uses ONLY the already-public in-repo deal
 * fingerprints with OBSERVED_FILL economics.
 *
 * Outputs a public-safe aggregate report (no account identifiers, no
 * private economics) to scripts/research/cross-strategy/reports/.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  runReplayComparison,
  type ReplayInput,
  type ReplayInstrumentSeries,
} from './cross-strategy-replay';
import { computeCostAwareMetrics, type TradeRecord } from './cost-metrics';
import type { StructureCandleInput } from '../cross-strategy/market-structure';

const DATA_DIR = process.env.IREXPRO_CROSS_STRATEGY_REPLAY_DATA ?? '';
const hasData = DATA_DIR !== '' && fs.existsSync(path.join(DATA_DIR, 'extracted'));
const REPORT_DIR = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'scripts',
  'research',
  'cross-strategy',
  'reports',
);

const PAIRS = ['EURUSD', 'AUDUSD', 'USDCAD', 'USDJPY', 'GBPUSD', 'USDCHF'] as const;
// The free HistData November 2026 file is published mid-month and covers
// Nov 1-13; the replay window is the overlap with the deal corpus start
// (Nov 10-13). Later November days remain broker-native-only evidence.
const GRID_START = Date.UTC(2026, 10, 10, 0, 0, 0);
const GRID_END = Date.UTC(2026, 10, 13, 21, 0, 0);
const GRID_STEP_MS = 15 * 60_000;

/** HistData ASCII: `YYYYMMDD HHMMSS;open;high;low;close;volume` in EST. */
function parseHistData(file: string): StructureCandleInput[] {
  const rows = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const out: StructureCandleInput[] = [];
  for (const line of rows) {
    const [stamp, open, high, low, close] = line.split(';');
    if (!stamp || !close) continue;
    const year = Number(stamp.slice(0, 4));
    const month = Number(stamp.slice(4, 6));
    const day = Number(stamp.slice(6, 8));
    const hour = Number(stamp.slice(9, 11));
    const minute = Number(stamp.slice(11, 13));
    const second = Number(stamp.slice(13, 15));
    if (![year, month, day, hour, minute].every(Number.isFinite)) continue;
    // HistData timestamps are US Eastern (EST=UTC-5 after the Nov DST end).
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) + 5 * 3_600_000;
    out.push({
      timestamp: new Date(utcMs).toISOString(),
      open: open!,
      high: high!,
      low: low!,
      close: close!,
    });
  }
  return out;
}

function observedDeals(): TradeRecord[] {
  const csvPath = path.join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'scripts',
    'fixtures',
    'pepperstone-demo-deal-fingerprints.csv',
  );
  const lines = fs
    .readFileSync(csvPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const header = lines[0]!.split(',');
  const trades: TradeRecord[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(',');
    const row: Record<string, string> = {};
    header.forEach((name, i) => {
      row[name] = cols[i] ?? '';
    });
    const net = Number(row.net_usd);
    const gross = Number(row.computed_gross_usd);
    const residual = Number(row.residual_usd);
    trades.push({
      tradeId: `deal-${row.seq}`,
      instrument: row.symbol,
      direction: row.opening_direction === 'Buy' ? 'BUY' : 'SELL',
      strategyRoute: null,
      executionAuthorityPath: null,
      m1Route: null,
      session:
        Number(row.closing_time_utc.slice(11, 13)) < 7
          ? 'ASIA_00_07'
          : Number(row.closing_time_utc.slice(11, 13)) < 12
            ? 'LONDON_07_12'
            : Number(row.closing_time_utc.slice(11, 13)) < 17
              ? 'LONDON_NY_OVERLAP_12_17'
              : Number(row.closing_time_utc.slice(11, 13)) < 21
                ? 'NY_17_21'
                : 'ROLLOVER_21_24',
      openedAt: row.closing_time_utc,
      closedAt: row.closing_time_utc,
      grossPnlUsd: Number.isFinite(gross) ? gross : null,
      commissionUsd: Number.isFinite(residual) ? residual : null,
      swapUsd: 0,
      netPnlUsd: Number.isFinite(net) ? net : null,
      lots: Number(row.closing_quantity_lots),
      riskAtStopUsd: null,
      priceBasis: 'OBSERVED_FILL',
      provenance: 'BROKER_NATIVE',
      oppositeDirectionEvidenceAvailable: false,
    });
  }
  return trades;
}

(hasData ? describe : describe.skip)('authentic third-party cross-strategy replay', () => {
  beforeAll(() => {
    jest.setTimeout(900_000);
  });

  it('replays the November 2026 window across all pairs and writes the public-safe report', () => {
    const seriesByInstrument: Record<string, ReplayInstrumentSeries> = {};
    for (const pair of PAIRS) {
      const file = path.join(DATA_DIR, 'extracted', `DAT_ASCII_${pair}_M1_202611.csv`);
      expect(fs.existsSync(file)).toBe(true);
      seriesByInstrument[pair] = {
        instrument: pair,
        m1: parseHistData(file),
      };
      // Sanity: November 2026 data must cover the replay window.
      expect(seriesByInstrument[pair]!.m1.length).toBeGreaterThan(10_000);
    }

    const decisionPoints: ReplayInput['decisionPoints'] = [];
    for (const pair of PAIRS) {
      for (let at = GRID_START; at <= GRID_END; at += GRID_STEP_MS) {
        decisionPoints.push({ instrument: pair, decisionTime: new Date(at) });
      }
    }

    const observed = observedDeals();
    expect(observed).toHaveLength(424);

    const input: ReplayInput = {
      seriesByInstrument,
      decisionPoints,
      observedTrades: observed,
      provenance: 'VERIFIED_THIRD_PARTY',
      // Finding 6 (2026-12-01): HistData publishes BID bars — declare the
      // candle price basis so the executable-price audit (BUY enters at
      // ask, SELL exits at ask) is applied and any missing-spread bias is
      // recorded instead of hidden.
      dataBasis: 'BID',
      variants: [
        'A_PRODUCTION_BASELINE',
        'B_BASELINE_MINUS_QUARANTINED',
        'C_STRICT_M1_CONFIRMED_REVERSAL',
        'D_CROSS_STRATEGY_ARBITRATION',
        'E_ARBITRATION_STRUCTURAL',
        'F_TRAINED_MODEL_ADVISORY',
      ],
    };
    const reports = runReplayComparison(input);

    // Variant A reproduces the observed corpus economics.
    const a = reports.find((r) => r.variant === 'A_PRODUCTION_BASELINE')!;
    expect(a.authorizedCount).toBe(424);

    // Variant B: no public authority attribution exists for the deal corpus,
    // so every baseline trade must be counted as unattributable (explicit,
    // never silently retained or dropped).
    const b = reports.find((r) => r.variant === 'B_BASELINE_MINUS_QUARANTINED')!;
    expect(b.authorizedCount).toBe(0);
    expect(b.decisions.filter((d) => d.note === 'AUTHORITY_ATTRIBUTION_UNAVAILABLE')).toHaveLength(
      424,
    );

    // Variant F is not run without a qualified model.
    const f = reports.find((r) => r.variant === 'F_TRAINED_MODEL_ADVISORY')!;
    expect(f.notes[0]).toContain('F_TRAINED_MODEL_ADVISORY_NOT_RUN_NO_QUALIFIED_MODEL');

    // Simulated variants must stay a small minority of grid points (a
    // strategy that trades constantly cannot survive costs).
    for (const report of reports) {
      if (report.variant.startsWith('C_')) {
        const rate = report.authorizedCount / Math.max(1, report.decisions.length);
        expect(rate).toBeLessThan(0.2);
      }
    }

    // Public-safe aggregate report (no account identifiers).
    const report = {
      generatedAt: new Date().toISOString(),
      engineVersion: 'cross-strategy-replay-v1',
      windowUtc: {
        gridStart: new Date(GRID_START).toISOString(),
        gridEnd: new Date(GRID_END).toISOString(),
        gridStepMinutes: 15,
        gridPointsPerPair: (GRID_END - GRID_START) / GRID_STEP_MS + 1,
      },
      dataProvenance: {
        marketData: 'VERIFIED_THIRD_PARTY_HISTDATA_ASCII_M1_BID_NOVEMBER_2026',
        observedBaseline: 'IN_REPO_PEPPERSTONE_DEMO_DEAL_FINGERPRINTS_424_DEALS',
        limitations: [
          'Third-party BID M1 bars, not broker-native candles: replay decisions are labelled VERIFIED_THIRD_PARTY and differ from the broker-native evidence the production engine consumed.',
          'The free third-party source covers 2026-11-01..2026-11-13 only; the replay grid is 2026-11-10..2026-11-13 UTC (the overlap with the deal corpus). 2026-11-14..12-01 remains broker-native-only evidence.',
          'Observed deal entries lack entry timestamps and strategy/authority labels in the public evidence, so variant B counts all 424 as unattributable and missed-winners/prevented-losses linkage is not computable from public data alone.',
          'Simulated outcomes are MIDPOINT-basis with SL-first conservative fills; observed baseline economics are OBSERVED_FILL (commission added, spread/slippage already in prices).',
        ],
      },
      observedBaselineMetrics: computeCostAwareMetrics(observed),
      variants: reports.map((r) => ({
        variant: r.variant,
        decisions: r.decisions.length,
        authorizedCount: r.authorizedCount,
        rejectedCount: r.rejectedCount,
        newOpportunities: r.newOpportunities,
        missedWinners: r.missedWinners,
        preventedLosses: r.preventedLosses,
        averageEvaluationMs: r.averageEvaluationMs,
        notes: r.notes.slice(0, 5),
        directionSplit: r.decisions.reduce<Record<string, number>>((acc, d) => {
          const key = d.direction ?? 'NONE';
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
        simulatedNetR: r.decisions
          .filter((d) => d.outcome)
          .reduce((sum, d) => sum + (d.outcome?.netR ?? 0), 0),
        simulatedExits: r.decisions.reduce<Record<string, number>>((acc, d) => {
          if (!d.outcome) return acc;
          acc[d.outcome.exit] = (acc[d.outcome.exit] ?? 0) + 1;
          return acc;
        }, {}),
      })),
    };

    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const outFile = path.join(REPORT_DIR, 'authentic-replay-202611.json');
    fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
    expect(fs.existsSync(outFile)).toBe(true);

    // Console summary for the research log.

    console.log(
      'authentic replay summary:',
      JSON.stringify(
        report.variants.map((v) => ({
          variant: v.variant,
          authorized: v.authorizedCount,
          of: v.decisions,
          netR: Math.round(v.simulatedNetR * 100) / 100,
        })),
      ),
    );
  });
});
