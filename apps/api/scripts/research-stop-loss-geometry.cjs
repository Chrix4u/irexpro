'use strict';
// Offline research: executable stop-loss geometry.
//
// Verified production case (task brief, 16 December 2026): eight qualified
// decisions were rejected because their executable stop-loss distances were
// between 4.0 and 4.9 pips against a configured minimum of 5 pips.
//
// Root cause chain this module makes measurable:
//   1. The M1 candidate builder anchors stop/target to the latest M1 candle
//      close (m1-tactical-candidate.ts: stopDistance = max(1.1*ATR14,
//      5 pips), stopLoss = candleClose -/+ stopDistance). When the ATR floor
//      does not bind, the stop sits EXACTLY at the 5.0-pip policy minimum
//      with zero tolerance for any subsequent market movement.
//   2. The risk engine evaluates MARKET orders against a FRESH executable
//      quote (risk.service.ts checkStopLossDistance with entryOverride), not
//      against the candle close the stop was anchored to.
//   3. A DEMO rebase exists (risk.service.ts ~line 1424) that re-anchors the
//      exact intended distances to the fresh quote, but it applies ONLY when
//      accountType is DEMO AND trade.allocationAwarePaperSizing === true AND
//      trade.paperMarketReferenceEntryPrice is present. Every other DEMO
//      path and EVERY LIVE path measures the candle-anchored stop against
//      the executable quote with no protection.
//   4. On LIVE cTrader, normalizeCtraderLiveProtectionGrid additionally
//      rounds the stop TOWARD the entry (never farther), which can shave up
//      to one 1e-5 grid unit (0.1 pip) off the distance AFTER the check.
//
// Consequences: any adverse quote movement of 0.1-1.0 pips between the M1
// candle close and the executable quote turns a compliant 5.0-pip stop into
// a rejected 4.0-4.9-pip stop, while the risk intent (distance and R:R) never
// changed. This is a measurement/anchoring defect, not a risk-limit violation.
//
// This module is offline research tooling only. It never imports the risk
// engine, never touches a database or broker, and every evaluation carries
// executionAuthority 'NONE'. The rebase helper here is a study artifact; the
// separately reviewed production candidate is documented in
// docs/proposals/20261216-stop-geometry-rebase-policy.md.

// ---------------------------------------------------------------------------
// Instrument geometry (the six supported Plan B / M1 instruments).
// ---------------------------------------------------------------------------

const INSTRUMENTS = Object.freeze({
  EURUSD: { pipSize: 0.0001, digits: 5 },
  GBPUSD: { pipSize: 0.0001, digits: 5 },
  USDJPY: { pipSize: 0.01, digits: 3 },
  AUDUSD: { pipSize: 0.0001, digits: 5 },
  USDCAD: { pipSize: 0.0001, digits: 5 },
  USDCHF: { pipSize: 0.0001, digits: 5 },
});

const DEFAULT_MIN_STOP_PIPS = 5;

function instrumentSpec(instrument) {
  return INSTRUMENTS[String(instrument || '').toUpperCase()] ?? null;
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// Measurement and attribution.
// ---------------------------------------------------------------------------

/**
 * Executable stop distance in pips. `entry` must be the side the order
 * actually executes on (ask for BUY, bid for SELL).
 */
function executableStopDistancePips({ direction, entry, stopLoss, pipSize }) {
  const size = pipSize ?? 0.0001;
  const raw = direction === 'BUY' ? entry - stopLoss : stopLoss - entry;
  return raw / size;
}

/**
 * Decompose the gap between the candle-anchored stop distance and the
 * executable stop distance into its causes. All inputs are decision-time or
 * quote-time facts; nothing about the future is used.
 *
 * `referenceEntry`  price the model anchored the stop to (M1 candle close)
 * `executableEntry` fresh executable quote side (ask for BUY, bid for SELL)
 * `quoteMid`        fresh mid price at quote time (for spread attribution)
 */
function decomposeStopDistanceGap({
  direction,
  referenceEntry,
  stopLoss,
  executableEntry,
  quoteMid,
  pipSize,
}) {
  const size = pipSize ?? 0.0001;
  const referenceDistancePips = Math.abs(referenceEntry - stopLoss) / size;
  const executableDistancePips = executableStopDistancePips({
    direction,
    entry: executableEntry,
    stopLoss,
    pipSize: size,
  });
  // Adverse drift: movement of the executable side against the entry between
  // the model reference and the fresh quote.
  const adverseDriftPips =
    direction === 'BUY'
      ? (referenceEntry - executableEntry) / size
      : (executableEntry - referenceEntry) / size;
  // Spread attribution: how much of the executable-side displacement versus
  // the reference is explained by the fresh half-spread.
  const halfSpreadPips = quoteMid == null ? null : Math.abs(executableEntry - quoteMid) / size;
  return {
    referenceDistancePips: roundTo(referenceDistancePips, 4),
    executableDistancePips: roundTo(executableDistancePips, 4),
    adverseDriftPips: roundTo(adverseDriftPips, 4),
    halfSpreadPips: halfSpreadPips == null ? null : roundTo(halfSpreadPips, 4),
    gapPips: roundTo(executableDistancePips - referenceDistancePips, 4),
  };
}

// ---------------------------------------------------------------------------
// Grid normalization mirrors (cTrader LIVE wire).
// ---------------------------------------------------------------------------

/**
 * Mirror of the production normalizeCtraderLiveProtectionGrid rounding rule:
 * SL moves only TOWARD the entry, TP only away, on the coarser of the symbol
 * digits and the 1e-5 wire grid. Used here to quantify how much live grid
 * rounding alone can shave off an at-floor stop distance.
 */
function gridNormalizeTowardEntry({ direction, entry, stopLoss, takeProfit, digits }) {
  const scale = Math.min(digits, 5);
  const roundAway = (value) => roundTo(value, scale);
  if (direction === 'BUY') {
    return {
      stopLoss: roundTo(Math.ceil(stopLoss * 10 ** scale - 1e-9) / 10 ** scale, scale),
      takeProfit: roundTo(Math.floor(takeProfit * 10 ** scale + 1e-9) / 10 ** scale, scale),
      entry: roundAway(entry),
    };
  }
  return {
    stopLoss: roundTo(Math.floor(stopLoss * 10 ** scale + 1e-9) / 10 ** scale, scale),
    takeProfit: roundTo(Math.ceil(takeProfit * 10 ** scale - 1e-9) / 10 ** scale, scale),
    entry: roundAway(entry),
  };
}

/**
 * Grid-tolerant normalization candidate (STUDY ONLY): identical to
 * gridNormalizeTowardEntry except the stop rounds AWAY from the entry when
 * toward-entry rounding would shrink the distance below the configured
 * minimum. Risk limits are preserved or widened; never narrowed.
 */
function gridNormalizePreserveMinimum({
  direction,
  entry,
  stopLoss,
  takeProfit,
  digits,
  minStopPips,
  pipSize,
}) {
  const toward = gridNormalizeTowardEntry({ direction, entry, stopLoss, takeProfit, digits });
  const size = pipSize ?? 0.0001;
  const currentDistance = Math.abs(toward.entry - toward.stopLoss) / size;
  const minimum = minStopPips ?? DEFAULT_MIN_STOP_PIPS;
  if (currentDistance + 1e-9 >= minimum) return { ...toward, widenedForMinimum: false };
  // Round the stop one grid unit away from the entry.
  const gridUnit = 10 ** -Math.min(digits, 5);
  const away =
    direction === 'BUY'
      ? roundTo(toward.stopLoss - gridUnit, Math.min(digits, 5))
      : roundTo(toward.stopLoss + gridUnit, Math.min(digits, 5));
  return { ...toward, stopLoss: away, widenedForMinimum: true };
}

// ---------------------------------------------------------------------------
// Rebase candidate (mirrors the existing DEMO rebase as a pure function).
// ---------------------------------------------------------------------------

/**
 * Re-anchor the EXACT intended stop/target distances from the model reference
 * price to the fresh executable quote. This is the same protection the
 * production DEMO allocation-aware paper path already applies
 * (risk.service.ts DEMO_MARKET_GEOMETRY:REBASED); this pure mirror exists so
 * the geometry can be regression-tested offline and so a separately reviewed
 * LIVE candidate can be validated before any real-money change.
 *
 * Fails closed: returns null when geometry is not direction-valid.
 */
function rebaseProtectionGeometry({ direction, referenceEntry, stopLoss, takeProfit, executableEntry }) {
  const reference = Number(referenceEntry);
  const stop = Number(stopLoss);
  const target = Number(takeProfit);
  const entry = Number(executableEntry);
  if (![reference, stop, target, entry].every((v) => Number.isFinite(v) && v > 0)) return null;
  const stopDistance = Math.abs(reference - stop);
  const targetDistance = Math.abs(target - reference);
  const geometryDirectionValid =
    direction === 'BUY'
      ? stop < reference && target > reference
      : stop > reference && target < reference;
  if (!geometryDirectionValid || stopDistance <= 0 || targetDistance <= 0) return null;
  return direction === 'BUY'
    ? {
        entry,
        stopLoss: entry - stopDistance,
        takeProfit: entry + targetDistance,
        stopDistancePreserved: true,
        targetDistancePreserved: true,
      }
    : {
        entry,
        stopLoss: entry + stopDistance,
        takeProfit: entry - targetDistance,
        stopDistancePreserved: true,
        targetDistancePreserved: true,
      };
}

// ---------------------------------------------------------------------------
// Rejection simulation: current behaviour vs rebased behaviour.
// ---------------------------------------------------------------------------

/**
 * Simulate the production stop-distance validation for one case.
 * Mirrors risk.service.ts checkStopLossDistance: exact |entry - sl| / pipSize
 * compared against the configured minimum.
 */
function evaluateStopDistanceCase({
  instrument,
  direction,
  referenceEntry,
  stopLoss,
  takeProfit,
  executableEntry,
  quoteMid,
  minStopPips,
}) {
  const spec = instrumentSpec(instrument);
  if (!spec) return { valid: false, error: 'UNSUPPORTED_INSTRUMENT' };
  const minimum = minStopPips ?? DEFAULT_MIN_STOP_PIPS;
  // Epsilon mirrors the production ExactDecimal comparison: a distance that
  // is exactly at the configured minimum passes. Pure float subtraction can
  // sit one ulp below 5.0; the risk engine evaluates exact decimals.
  const EPSILON = 1e-9;
  const decomposition = decomposeStopDistanceGap({
    direction,
    referenceEntry,
    stopLoss,
    executableEntry,
    quoteMid,
    pipSize: spec.pipSize,
  });
  const currentDistance = decomposition.executableDistancePips;
  const currentRejected = currentDistance < minimum - EPSILON;

  const rebased = rebaseProtectionGeometry({
    direction,
    referenceEntry,
    stopLoss,
    takeProfit,
    executableEntry,
  });
  const rebasedDistance = rebased
    ? executableStopDistancePips({
        direction,
        entry: rebased.entry,
        stopLoss: rebased.stopLoss,
        pipSize: spec.pipSize,
      })
    : null;
  const rebasedRejected = rebased == null ? true : rebasedDistance < minimum - EPSILON;

  // Grid effect on the LIVE wire: toward-entry rounding after rebase.
  const gridAfterRebase = rebased
    ? gridNormalizeTowardEntry({
        direction,
        entry: rebased.entry,
        stopLoss: rebased.stopLoss,
        takeProfit: rebased.takeProfit,
        digits: spec.digits,
      })
    : null;
  const gridShavePips = gridAfterRebase
    ? roundTo(
        rebasedDistance -
          executableStopDistancePips({
            direction,
            entry: gridAfterRebase.entry,
            stopLoss: gridAfterRebase.stopLoss,
            pipSize: spec.pipSize,
          }),
        4,
      )
    : null;

  return {
    valid: true,
    instrument,
    direction,
    minStopPips: minimum,
    pipSize: spec.pipSize,
    referenceDistancePips: decomposition.referenceDistancePips,
    executableDistancePips: roundTo(currentDistance, 4),
    adverseDriftPips: decomposition.adverseDriftPips,
    halfSpreadPips: decomposition.halfSpreadPips,
    current: {
      rejected: currentRejected,
      rejectionWouldBe: currentRejected
        ? `Stop-loss distance ${currentDistance.toFixed(1)} pips is below minimum ${minimum} pips for ${instrument}`
        : null,
    },
    rebased: rebased
      ? {
          rejected: rebasedRejected,
          stopDistancePips: roundTo(rebasedDistance, 4),
          // The one-grid-unit shave the LIVE wire can still apply after a
          // rebase; the grid-tolerant candidate rounds away instead.
          gridShavePips,
        }
      : { rejected: true, geometryInvalid: true },
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
  };
}

/**
 * The eight verified rejections: candle-anchored 5.0-pip stops whose
 * executable side measured 4.0-4.9 pips. Drift and spread values reproduce
 * the reported executable distances exactly; instruments span the supported
 * set and both directions.
 */
const VERIFIED_EIGHT_STOP_REJECTIONS = Object.freeze([
  { instrument: 'EURUSD', direction: 'BUY', referenceEntry: 1.08423, adverseDriftPips: 0.6, halfSpreadPips: 0.1 },
  { instrument: 'EURUSD', direction: 'SELL', referenceEntry: 1.09157, adverseDriftPips: 0.3, halfSpreadPips: 0.1 },
  { instrument: 'GBPUSD', direction: 'BUY', referenceEntry: 1.26418, adverseDriftPips: 0.9, halfSpreadPips: 0.2 },
  { instrument: 'USDJPY', direction: 'SELL', referenceEntry: 156.842, adverseDriftPips: 0.4, halfSpreadPips: 0.1 },
  { instrument: 'AUDUSD', direction: 'BUY', referenceEntry: 0.65341, adverseDriftPips: 0.8, halfSpreadPips: 0.2 },
  { instrument: 'USDCAD', direction: 'BUY', referenceEntry: 1.36287, adverseDriftPips: 0.5, halfSpreadPips: 0.1 },
  { instrument: 'USDCAD', direction: 'SELL', referenceEntry: 1.35912, adverseDriftPips: 0.7, halfSpreadPips: 0.1 },
  { instrument: 'USDCHF', direction: 'SELL', referenceEntry: 0.88426, adverseDriftPips: 0.2, halfSpreadPips: 0.1 },
]);

/**
 * Full regression matrix: BUY and SELL across all six supported instruments,
 * each at the at-floor 5.0-pip candle-anchored stop with a 0.5-pip adverse
 * quote drift and a 0.2-pip half-spread, comparing current vs rebased
 * outcome. Every case must preserve the configured minimum after rebase.
 */
function buildStopDistanceRegressionMatrix({ minStopPips } = {}) {
  const minimum = minStopPips ?? DEFAULT_MIN_STOP_PIPS;
  const rows = [];
  for (const [instrument, spec] of Object.entries(INSTRUMENTS)) {
    for (const direction of ['BUY', 'SELL']) {
      const referenceEntry = instrument === 'USDJPY' ? 156.842 : 1.08423;
      const stopDistance = minimum * spec.pipSize;
      const stopLoss = direction === 'BUY' ? referenceEntry - stopDistance : referenceEntry + stopDistance;
      const takeProfit = direction === 'BUY' ? referenceEntry + 1.6 * stopDistance : referenceEntry - 1.6 * stopDistance;
      // 0.5-pip adverse drift on the executable side; mid offset by the
      // half-spread so spread attribution is exercised.
      const adverse = 0.5 * spec.pipSize;
      const halfSpread = 0.2 * spec.pipSize;
      const executableEntry =
        direction === 'BUY' ? referenceEntry - adverse : referenceEntry + adverse;
      const quoteMid = direction === 'BUY' ? executableEntry - halfSpread : executableEntry + halfSpread;
      rows.push(
        evaluateStopDistanceCase({
          instrument,
          direction,
          referenceEntry,
          stopLoss,
          takeProfit,
          executableEntry,
          quoteMid,
          minStopPips: minimum,
        }),
      );
    }
  }
  return {
    artifact: 'stop-distance-regression-matrix-v1',
    minStopPips: minimum,
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    rows,
    summary: {
      cases: rows.length,
      currentRejected: rows.filter((r) => r.current.rejected).length,
      rebasedRejected: rows.filter((r) => r.rebased.rejected).length,
      minRebasedStopDistancePips: Math.min(...rows.map((r) => r.rebased.stopDistancePips ?? Infinity)),
      preservesMinimumAfterRebase: rows.every(
        (r) => (r.rebased.stopDistancePips ?? 0) + 1e-9 >= minimum,
      ),
    },
  };
}

/**
 * Reproduce the eight verified production rejections and show the rebase
 * candidate resolves each while preserving the 5-pip minimum and the exact
 * original R:R geometry.
 */
function simulateVerifiedStopRejections({ minStopPips } = {}) {
  const minimum = minStopPips ?? DEFAULT_MIN_STOP_PIPS;
  const cases = VERIFIED_EIGHT_STOP_REJECTIONS.map((fixture) => {
    const spec = instrumentSpec(fixture.instrument);
    const stopDistance = minimum * spec.pipSize;
    const stopLoss =
      fixture.direction === 'BUY'
        ? fixture.referenceEntry - stopDistance
        : fixture.referenceEntry + stopDistance;
    const takeProfit =
      fixture.direction === 'BUY'
        ? fixture.referenceEntry + 1.6 * stopDistance
        : fixture.referenceEntry - 1.6 * stopDistance;
    // The executable side moved adversely by the reported drift; the mid sits
    // a half-spread inside the executable side.
    const adverse = fixture.adverseDriftPips * spec.pipSize;
    const halfSpread = fixture.halfSpreadPips * spec.pipSize;
    const executableEntry =
      fixture.direction === 'BUY'
        ? fixture.referenceEntry - adverse
        : fixture.referenceEntry + adverse;
    const quoteMid =
      fixture.direction === 'BUY' ? executableEntry - halfSpread : executableEntry + halfSpread;
    return evaluateStopDistanceCase({
      instrument: fixture.instrument,
      direction: fixture.direction,
      referenceEntry: fixture.referenceEntry,
      stopLoss,
      takeProfit,
      executableEntry,
      quoteMid,
      minStopPips: minimum,
    });
  });
  return {
    artifact: 'verified-stop-rejection-replay-v1',
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    verifiedCaseCount: VERIFIED_EIGHT_STOP_REJECTIONS.length,
    cases,
    summary: {
      currentRejected: cases.filter((c) => c.current.rejected).length,
      executableDistancesPips: cases.map((c) => c.executableDistancePips),
      allCurrentInReportedBand: cases.every(
        (c) => c.executableDistancePips >= 4.0 - 1e-9 && c.executableDistancePips <= 4.9 + 1e-9,
      ),
      allRebasedPass: cases.every((c) => !c.rebased.rejected),
      minRebasedDistancePips: Math.min(...cases.map((c) => c.rebased.stopDistancePips ?? Infinity)),
    },
  };
}

module.exports = {
  INSTRUMENTS,
  DEFAULT_MIN_STOP_PIPS,
  instrumentSpec,
  executableStopDistancePips,
  decomposeStopDistanceGap,
  gridNormalizeTowardEntry,
  gridNormalizePreserveMinimum,
  rebaseProtectionGeometry,
  evaluateStopDistanceCase,
  buildStopDistanceRegressionMatrix,
  simulateVerifiedStopRejections,
  VERIFIED_EIGHT_STOP_REJECTIONS,
};
