'use strict';
/**
 * V2 HX dataset: elapsed-time outcomes, outcome-availability
 * partitioning, and synchronized UTC folds (directive 2026-11-29,
 * HX-3/HX-4/HX-5).
 *
 * WHY THIS MODULE EXISTS: the RH phase defined forward outcomes by
 * OBSERVED BAR COUNT ("12 M5 candles ahead"), but twelve observed M5
 * candles do NOT necessarily represent 60 elapsed minutes — missing
 * candles, weekend gaps and market closures make bar-count horizons
 * drift arbitrarily far from wall-clock horizons. HX outcomes are
 * strictly ELAPSED-TIME:
 *
 *   decision at the close of a sampled M5 bar (t = bar.t + 300),
 *   target time  T = t + H minutes (H in {15, 30, 60, 120, 240}),
 *   outcome price = close of the LAST M1 bar fully closed by T
 *     (the realizable price nearest T; a bar covering T is NOT used —
 *     it has not closed yet),
 *   outcome availability = the close time of that bar — the exact
 *     moment the label becomes computable.
 *
 * PARTITIONING (HX-3): a row's horizon-H label is assigned to a
 * partition by its OUTCOME-AVAILABILITY timestamp, never by its
 * decision time. No forward label crosses a training/validation/test
 * boundary: if a decision taken in partition P needs a label that only
 * becomes computable in P+1, the row is evaluated in P+1, not P.
 *
 * SYNCHRONIZED FOLDS (HX-4): every boundary (dev/val/test/fresh and
 * each walk-forward fold) is an absolute UTC epoch second shared by
 * ALL six instruments, so results are directly comparable across
 * pairs.
 *
 * GAP ACCOUNTING (HX-5): every horizon label carries gapSeconds =
 * T - availability (0 in continuous trading) and spansClosure (true
 * when the target lands inside a market closure such as a weekend);
 * the campaign reports closure-spanning trades separately instead of
 * silently treating a weekend hold as a normal one.
 *
 * Features are the PI feature set computed by the audited
 * v2-prediction-dataset grid (closed candles only, no future peek);
 * only the LABELS are new. Research-only; never order authority.
 */

const {
  buildPredictionOpportunities,
} = require('./v2-prediction-dataset.cjs');
const {
  ingestBarSeries,
  aggregateTimeframe,
} = require('./v2-historical-data-contract.cjs');

const HX_HORIZON_MINUTES = Object.freeze([15, 30, 60, 120, 240]);
const HX_SAMPLE_EVERY_M5 = 12; // hourly decisions (60-minute grid)
const HX_CLOSURE_GAP_SECONDS = 120; // >2min between target and availability
const HX_DATASET_REFUSALS = Object.freeze([
  'HX_DATASET_FIXTURE_REQUIRED',
  'HX_DATASET_HORIZON_INVALID',
  'HX_DATASET_M1_REQUIRED',
  'HX_DATASET_BOUNDARIES_REQUIRED',
  'HX_DATASET_BOUNDARY_ORDER',
  'HX_DATASET_FOLDS_INVALID',
]);

/** Default synchronized UTC partition boundaries (epoch seconds). */
function defaultHxPartitionBoundaries() {
  const utc = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 1000);
  return Object.freeze({
    devEnd: utc('2026-01-01'),
    valEnd: utc('2026-05-01'),
    testEnd: utc('2026-11-01'),
    freshEnd: utc('2026-12-01'),
  });
}

/** Rightmost M1 bar index whose close time (t+60) is <= targetSec. */
function lastClosedBarIndex(m1Bars, targetSec) {
  let lo = 0;
  let hi = m1Bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (m1Bars[mid].t + 60 <= targetSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** Elapsed-time outcome for one decision/horizon (no mutation). */
function elapsedTimeOutcome(m1Bars, decisionCloseSec, horizonMinutes) {
  if (!Number.isInteger(horizonMinutes) || horizonMinutes <= 0) {
    throw new Error(`HX_DATASET_HORIZON_INVALID:${horizonMinutes}`);
  }
  const targetSec = decisionCloseSec + horizonMinutes * 60;
  const idx = lastClosedBarIndex(m1Bars, targetSec);
  if (idx < 0) {
    throw new Error('HX_DATASET_M1_REQUIRED:no closed bar before target');
  }
  const bar = m1Bars[idx];
  const availableAt = bar.t + 60;
  const gapSeconds = targetSec - availableAt;
  return Object.freeze({
    targetSec,
    outcomeBarIndex: idx,
    outcomePrice: bar.close,
    availableAt,
    gapSeconds,
    spansClosure: gapSeconds > HX_CLOSURE_GAP_SECONDS,
  });
}

/** Assign a row+horizon label to a partition by outcome availability. */
function partitionForAvailability(availableAtSec, boundaries) {
  if (!boundaries || !Number.isFinite(boundaries.devEnd)
    || !Number.isFinite(boundaries.valEnd) || !Number.isFinite(boundaries.testEnd)) {
    throw new Error('HX_DATASET_BOUNDARIES_REQUIRED');
  }
  if (!(boundaries.devEnd < boundaries.valEnd
    && boundaries.valEnd < boundaries.testEnd)) {
    throw new Error('HX_DATASET_BOUNDARY_ORDER');
  }
  if (availableAtSec <= boundaries.devEnd) return 'dev';
  if (availableAtSec <= boundaries.valEnd) return 'val';
  if (availableAtSec <= boundaries.testEnd) return 'test';
  return 'fresh';
}

/** Synchronized walk-forward fold boundaries: nFolds equal TIME blocks
 *  between t0 and t1 (absolute UTC instants, identical for all symbols). */
function synchronizedFoldBoundaries(t0Sec, t1Sec, nFolds) {
  if (!Number.isFinite(t0Sec) || !Number.isFinite(t1Sec) || t0Sec >= t1Sec) {
    throw new Error('HX_DATASET_FOLDS_INVALID:range');
  }
  if (!Number.isInteger(nFolds) || nFolds < 2) {
    throw new Error(`HX_DATASET_FOLDS_INVALID:nFolds ${nFolds}`);
  }
  const bounds = [];
  for (let k = 1; k < nFolds; k += 1) {
    bounds.push(Math.round(t0Sec + ((t1Sec - t0Sec) * k) / nFolds));
  }
  return Object.freeze(bounds);
}

/**
 * Build the HX grid over a real-data fixture (buildRhFixture shape):
 * hourly decision rows with PI features and one elapsed-time label per
 * horizon. Rows are frozen; horizons map keyed by minute value.
 */
function buildHxDataset(fixture, options = {}) {
  if (!fixture || !fixture.series || typeof fixture.series !== 'object'
    || !Array.isArray(fixture.symbols)) {
    throw new Error('HX_DATASET_FIXTURE_REQUIRED');
  }
  const horizons = options.horizons ?? HX_HORIZON_MINUTES;
  const sampleEveryM5 = options.sampleEveryM5 ?? HX_SAMPLE_EVERY_M5;
  for (const h of horizons) {
    if (!Number.isInteger(h) || h <= 0) {
      throw new Error(`HX_DATASET_HORIZON_INVALID:${h}`);
    }
  }
  // PI grid for FEATURES ONLY (labels recomputed below with elapsed-time
  // semantics). horizonM5=1 walks every legal decision index; sampling
  // keeps the non-overlapping hourly decision grid.
  const pi = buildPredictionOpportunities(fixture, {
    horizonM5: 1,
    sampleEveryM5,
  });

  const rows = [];
  const perSymbol = {};
  for (const row of pi.rows) {
    const m1Bars = fixture.series[row.symbol].M1.bars;
    if (!m1Bars || m1Bars.length === 0) {
      throw new Error(`HX_DATASET_M1_REQUIRED:${row.symbol}`);
    }
    const entryIdx = lastClosedBarIndex(m1Bars, row.t);
    if (entryIdx < 0) {
      throw new Error(`HX_DATASET_M1_REQUIRED:entry ${row.symbol}`);
    }
    const entryPrice = m1Bars[entryIdx].close;
    const horizonsOut = {};
    for (const h of horizons) {
      const outcome = elapsedTimeOutcome(m1Bars, row.t, h);
      horizonsOut[h] = Object.freeze({
        up: outcome.outcomePrice > entryPrice ? 1 : 0,
        fwdRet: outcome.outcomePrice / entryPrice - 1,
        availableAt: outcome.availableAt,
        gapSeconds: outcome.gapSeconds,
        spansClosure: outcome.spansClosure,
      });
    }
    const px = perSymbol[row.symbol] ?? {
      symbol: row.symbol, rows: 0, closures: 0, upCounts: {},
    };
    px.rows += 1;
    for (const h of horizons) {
      if (horizonsOut[h].spansClosure) px.closures += 1;
      px.upCounts[h] = (px.upCounts[h] ?? 0) + horizonsOut[h].up;
    }
    perSymbol[row.symbol] = px;
    rows.push(Object.freeze({
      symbol: row.symbol,
      t: row.t,
      entryPrice,
      features: row.features,
      horizons: Object.freeze(horizonsOut),
    }));
  }

  return Object.freeze({
    scenario: 'HX_ELAPSED_TIME',
    horizons: Object.freeze([...horizons]),
    sampleEveryM5,
    symbols: Object.freeze([...fixture.symbols]),
    rows: Object.freeze(rows),
    perSymbol: Object.freeze(
      Object.fromEntries(Object.entries(perSymbol).map(([k, v]) => [k, Object.freeze(v)])),
    ),
  });
}

/** Partition rows per horizon by outcome availability (HX-3) and
 *  summarize counts. Returns perHorizon -> partition -> rows array. */
function partitionByAvailability(dataset, boundaries) {
  const out = {};
  for (const h of dataset.horizons) {
    const parts = { dev: [], val: [], test: [], fresh: [] };
    for (const row of dataset.rows) {
      const label = row.horizons[h];
      parts[partitionForAvailability(label.availableAt, boundaries)].push(row);
    }
    out[h] = Object.freeze({
      dev: Object.freeze(parts.dev),
      val: Object.freeze(parts.val),
      test: Object.freeze(parts.test),
      fresh: Object.freeze(parts.fresh),
    });
  }
  return Object.freeze(out);
}

/** Build a real-data fixture shape directly from in-memory M1 bars
 *  (used by tests; the runner uses the audited RH file loader). */
function fixtureFromM1Bars(symbolBars, { sourceTag = 'PUBLIC_MARKET_DATA' } = {}) {
  const series = {};
  const symbols = [];
  for (const [symbol, bars] of Object.entries(symbolBars)) {
    const m1 = ingestBarSeries({ symbol, timeframe: 'M1', bars, sourceTag });
    series[symbol] = Object.freeze({
      M1: m1,
      M5: aggregateTimeframe(m1, 'M5'),
      M15: aggregateTimeframe(m1, 'M15'),
      H1: aggregateTimeframe(m1, 'H1'),
      H4: aggregateTimeframe(m1, 'H4'),
      groundTruth: Object.freeze({ regimeEpisodes: Object.freeze([]) }),
    });
    symbols.push(symbol);
  }
  return Object.freeze({
    scenario: 'RH_REAL_MARKET',
    sourceTag,
    symbols: Object.freeze(symbols),
    series,
    specsBySymbol: Object.freeze({
      EURUSD: Object.freeze({ pip: 0.0001, spreadPips: 0.2, commissionPips: 0.2 }),
    }),
    perSymbol: Object.freeze([]),
  });
}

module.exports = {
  HX_HORIZON_MINUTES,
  HX_SAMPLE_EVERY_M5,
  HX_CLOSURE_GAP_SECONDS,
  HX_DATASET_REFUSALS,
  defaultHxPartitionBoundaries,
  lastClosedBarIndex,
  elapsedTimeOutcome,
  partitionForAvailability,
  synchronizedFoldBoundaries,
  buildHxDataset,
  partitionByAvailability,
  fixtureFromM1Bars,
};
