/**
 * IREX-APG-001 — Peak Recovery Predictor (Phase 10).
 *
 * Estimates P(price returns to a target level within H minutes) for
 * H ∈ {1,3,5,10,15,30,60,120} and targets {PEAK, BREAKEVEN, TP}.
 *
 * Two modes:
 *  - PARAMETRIC_BASELINE: a deterministic, calibration-free survival-style
 *    estimate from the barrier distance, M1 volatility (ATR in price units),
 *    momentum agreement and time-decay. Ships functional TODAY so the guardian
 *    is complete without training data.
 *  - MODEL_OVERRIDE: a versioned model from the registry (trained by the
 *    delivered pipeline once production forensics data exists). The override
 *    must be SHADOW-qualified before it can influence DEMO_ACTIVE decisions.
 */
import {
  ApgFeatureVector,
  ApgM1Candle,
  ApgPositionFacts,
  ApgRecoveryProbabilities,
  ApgRecoveryTarget,
  APG_RECOVERY_HORIZONS,
} from './apg-contracts';

export interface ApgRecoveryModel {
  version: string;
  /** Predict P(return to `distanceR` within horizon) — monotone checks enforced. */
  predictProbability(input: {
    distanceR: number;
    horizonMinutes: number;
    features: ApgFeatureVector;
  }): number | null;
}

export interface ApgRecoveryInput {
  facts: ApgPositionFacts;
  features: ApgFeatureVector;
  peakR: number;
  currentR: number;
  m1Candles: ApgM1Candle[];
  model?: ApgRecoveryModel | null;
  /** APG-002: current stop in R (negative); enables the STOP (adverse
   *  continuation) target. Defaults to −1 (original stop) when omitted. */
  stopR?: number | null;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/**
 * Parametric baseline: probability of covering a distance of `d` price-units
 * within H minutes given per-minute volatility `sigma` and momentum bias `b`.
 * Uses a one-sided reflection approximation of a drifted Brownian barrier hit:
 *   P(hit) ≈ Φ((b·H − d) / (σ√H)) + exp(2bd/σ²) · Φ((−b·H − d) / (σ√H))
 * with drift b from momentum agreement (bounded), σ from M1 ATR.
 */
export function parametricBarrierHitProbability(
  distance: number,
  sigmaPerMinute: number,
  driftPerMinute: number,
  horizonMinutes: number,
): number {
  if (distance <= 0) return 1;
  if (sigmaPerMinute <= 0 || horizonMinutes <= 0) return 0;
  const h = horizonMinutes;
  const d = distance;
  const mu = Math.max(-0.5 * sigmaPerMinute, Math.min(0.5 * sigmaPerMinute, driftPerMinute));
  const s = sigmaPerMinute * Math.sqrt(h);
  const normCdf = (x: number): number => {
    // Abramowitz–Stegun 7.1.26 approximation of the normal CDF.
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const poly =
      0.31938153 * t -
      0.356563782 * t ** 2 +
      1.781477937 * t ** 3 -
      1.821255978 * t ** 4 +
      1.330274429 * t ** 5;
    const cdf = 1 - (Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)) * poly;
    return x >= 0 ? cdf : 1 - cdf;
  };
  const first = normCdf((mu * h - d) / s);
  const exponent = (2 * mu * d) / (sigmaPerMinute * sigmaPerMinute);
  const second = Math.exp(Math.max(-30, Math.min(30, exponent))) * normCdf((-mu * h - d) / s);
  return clamp01(first + second);
}

export function predictRecoveryProbabilities(input: ApgRecoveryInput): ApgRecoveryProbabilities[] {
  const { facts, features, peakR, currentR, m1Candles, model, stopR } = input;
  const sign = facts.direction === 'BUY' ? 1 : -1;
  void sign; // direction-corrected quantities already live in the feature vector

  // Per-minute price-unit volatility from the last completed M1 bars. Bar
  // completion is enforced by the feature engine's availability flags; use the
  // provided bars only when that engine reported them available.
  const bars = features.availability.m1Candles ? m1Candles.slice(0, 20) : [];
  const ranges = bars.map((c) => c.high - c.low).filter((r) => r > 0);
  const atrPrice = ranges.length >= 10 ? ranges.reduce((a, b) => a + b, 0) / ranges.length : null;
  const riskDistance = Math.abs(facts.entryPrice - facts.originalStopLoss);
  if (atrPrice === null || riskDistance <= 0 || !features.availability.m1Candles) {
    // Unprovable volatility: return all-zero probabilities with the explicit
    // method marker — the EV engine then fails closed (never optimistic).
    return targetsFor(features, peakR, currentR, facts, stopR ?? null).map((t) => ({
      target: t.target,
      byHorizon: Object.fromEntries(APG_RECOVERY_HORIZONS.map((h) => [h, 0])) as Record<
        number,
        number
      >,
      method: 'PARAMETRIC_BASELINE' as const,
      modelVersion: null,
      uncertainty: null,
    }));
  }

  // Momentum drift: bounded direction-corrected per-minute drift estimate.
  const momentumBias = (() => {
    const m1 = features.m1.bodyPressure ?? 0;
    const mom3 = features.m1.momentum3 ?? 0;
    const m5 = features.m5.emaSlope ?? 0;
    const agreement = 0.5 * Math.tanh(3 * m1) + 0.3 * Math.tanh(3 * mom3) + 0.2 * Math.tanh(3 * m5);
    return agreement * (atrPrice * 0.25); // fraction of ATR per minute
  })();

  // APG-002: parametric-method uncertainty. The baseline ignores drift
  // persistence, regime and microstructure — treat its probabilities as
  // uncertain (drives a conservative action margin in the EV engine). Model
  // overrides carry their own calibrated uncertainty via the model contract.
  const parametricUncertainty = (horizon: number): number => Math.min(0.4, 0.15 + 0.002 * horizon);

  const perRPrice = riskDistance; // price units per 1R
  const targets = targetsFor(features, peakR, currentR, facts, stopR ?? null);
  return targets.map(({ target, distanceR }) => {
    const distancePrice = Math.abs(distanceR) * perRPrice;
    const byHorizon: Record<number, number> = {};
    const uncertaintyByHorizon: Record<number, number> = {};
    for (const horizon of APG_RECOVERY_HORIZONS) {
      let probability = parametricBarrierHitProbability(
        distancePrice,
        atrPrice,
        momentumBias,
        horizon,
      );
      let uncertainty = parametricUncertainty(horizon);
      if (model) {
        const override = model.predictProbability({
          distanceR: Math.abs(distanceR),
          horizonMinutes: horizon,
          features,
        });
        if (override !== null && Number.isFinite(override)) {
          probability = clamp01(override);
          uncertainty = 0.12; // calibrated model — materially lower uncertainty
        }
      }
      byHorizon[horizon] = Number(probability.toFixed(4));
      uncertaintyByHorizon[horizon] = Number(uncertainty.toFixed(4));
    }
    return {
      target,
      byHorizon,
      method: model ? ('MODEL_OVERRIDE' as const) : ('PARAMETRIC_BASELINE' as const),
      modelVersion: model?.version ?? null,
      uncertainty: uncertaintyByHorizon,
    };
  });
}

function targetsFor(
  features: ApgFeatureVector,
  peakR: number,
  currentR: number,
  facts: ApgPositionFacts,
  stopR: number | null = null,
): Array<{ target: ApgRecoveryTarget; distanceR: number }> {
  const result: Array<{ target: ApgRecoveryTarget; distanceR: number }> = [];
  if (peakR > currentR) result.push({ target: 'PEAK', distanceR: peakR - currentR });
  if (currentR < 0) result.push({ target: 'BREAKEVEN', distanceR: -currentR });
  const tpR =
    facts.initialRiskPnl !== null && facts.initialRiskPnl > 0
      ? Math.abs(facts.originalTakeProfit - facts.entryPrice) /
        Math.abs(facts.entryPrice - facts.originalStopLoss)
      : null;
  if (tpR !== null && tpR > currentR) result.push({ target: 'TP', distanceR: tpR - currentR });
  // APG-002: adverse continuation — distance to the (possibly tightened) stop.
  const effectiveStopR = stopR ?? -1;
  if (currentR > effectiveStopR)
    result.push({ target: 'STOP', distanceR: effectiveStopR - currentR });
  if (result.length === 0) result.push({ target: 'PEAK', distanceR: 0 });
  return result;
}

/** Monotonicity sanity for model overrides (protection against bad models). */
export function isMonotoneReprobabilityCurve(byHorizon: Record<number, number>): boolean {
  const ordered = APG_RECOVERY_HORIZONS.map((h) => byHorizon[h]).filter((v) => v !== undefined);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i] < ordered[i - 1] - 1e-9) return false;
  }
  return true;
}
