/**
 * IREX-ATI-001 §4 — Multi-Horizon Prediction Engine (MHPE).
 *
 * Produces the full 10-horizon forecast grid (1,2,3,5,10,15,20,30,60,120 min)
 * from ONE shared market-feature snapshot: per horizon the bullish / bearish /
 * neutral probabilities, expected move (pips + ATR), expected net return after
 * costs for the reference stop, forecast uncertainty, reversal / continuation
 * probabilities and expected favourable / adverse excursion.
 *
 * Three tiers, strictly benchmarked (§4: simpler models are the MANDATORY
 * benchmark):
 *  1. PARAMETRIC — calibration-free drift/ATR estimate from the snapshot
 *     itself (ships functional with zero artifacts; the recovery-predictor
 *     philosophy).
 *  2. EMPIRICAL — per-instrument train-window statistics (baseline-stats.json).
 *  3. GBT — LightGBM heads per horizon × target with validation-fitted
 *     isotonic calibration. GBT heads SUPERSEDE the empirical value per
 *     target only when present; missing heads fall back tier-by-tier so a
 *     partial bundle degrades gracefully and honestly.
 *
 * The engine is PURE (no I/O after construction) and latency-bounded: one
 * forecast = at most 70 tree-ensemble evaluations + O(1) math. Inference
 * budget is asserted in the resource benchmark (docs/research/apg/15).
 *
 * Leakage control (§4): a single snapshot feeds all horizons (no cross-horizon
 * recursion); horizons never see future data by construction because the
 * snapshot builder is decision-time-only; overlapping-horizon correlation is
 * handled at the research layer (purged splits + embargo, ati_mhpe_train.py).
 */
import {
  ATI_HORIZONS,
  AtiHorizonForecast,
  AtiHorizonMinutes,
  AtiMarketFeatureSnapshot,
  AtiMultiHorizonForecast,
} from '../ati-contracts';
import {
  atiApplyIsotonic,
  AtiMhpeLoadedModels,
  baselineStatsFor,
  evalAtiMhpeGbt,
} from './mhpe-models';
import { atiExitCostR, atiPipSize, buildAtiMarketFeatureSnapshot } from './market-features';
import { ApgM1Candle } from '../../apg/apg-contracts';

export const ATI_MHPE_ENGINE_VERSION = 'ati-mhpe-v1';
/** Neutral band as an ATR15 fraction (up/down label boundary; trainer parity). */
export const ATI_MHPE_NEUTRAL_BAND_ATR = 0.15;
/** Reference stop = 1.5×ATR15 (C15 parity). */
export const ATI_MHPE_REFERENCE_STOP_ATR = 1.5;
/** Per-minute sigma approximation: sigma_1m ≈ atr15 / 1.5 (documented). */
const PARAMETRIC_SIGMA_PER_MIN_ATR = 1 / 1.5;
/** Parametric drift ceiling (ATR units per minute) — keeps the drift prior sane. */
const PARAMETRIC_DRIFT_CAP_ATR = 0.06;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26 approximation (|eps| < 7.5e-8).
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/** Tier-1 parametric baseline for one horizon (no artifacts needed). */
function parametricHorizon(
  snapshot: AtiMarketFeatureSnapshot,
  horizon: AtiHorizonMinutes,
): AtiHorizonForecast {
  const f = snapshot.features;
  const atr = snapshot.atr15;
  // Drift prior: blend of recent 5-min and 30-min ATR-normalized returns with
  // the momentum streak, capped hard (a prior, not a fit).
  const drift5 = f.ret5Atr / 5;
  const drift30 = f.ret30Atr / 30;
  const streakBias = clamp(f.momStreakAtr / 15, -0.4, 0.4) / 10;
  const drift = clamp(
    0.5 * drift5 + 0.3 * drift30 + 0.2 * streakBias,
    -PARAMETRIC_DRIFT_CAP_ATR,
    PARAMETRIC_DRIFT_CAP_ATR,
  );

  const sigma = Math.max(1e-9, PARAMETRIC_SIGMA_PER_MIN_ATR * Math.sqrt(horizon));
  const band = ATI_MHPE_NEUTRAL_BAND_ATR;
  // Drifted-normal move distribution over the horizon (ATR units).
  const mu = drift * horizon;
  const zUp = (band - mu) / sigma;
  const zDown = (-band - mu) / sigma;
  const pUp = 1 - normCdf(zUp);
  const pDown = normCdf(zDown);

  // Excursion expectations under the same diffusion: E[max excursion] ≈
  // |mu| + sigma·sqrt(2/π)·reflection term; keep the simple reflection form.
  const refl = sigma * Math.sqrt(2 / Math.PI);
  const mfe = Math.max(0, mu) + refl;
  const mae = Math.max(0, -mu) + refl;

  return {
    horizonMinutes: horizon,
    bullishProbability: clamp01(pUp),
    bearishProbability: clamp01(pDown),
    neutralProbability: clamp01(1 - pUp - pDown),
    expectedMovePips: (mu * atr) / atiPipSize(snapshot.instrument),
    expectedMoveAtr: mu,
    expectedNetReturnR: 0, // filled by engine (needs cost model)
    moveSigmaPips: (sigma * atr) / atiPipSize(snapshot.instrument),
    reversalProbability: clamp01(normCdf((-1 - mu) / sigma)),
    continuationProbability: clamp01(1 - normCdf((1 - mu) / sigma)),
    expectedMfeAtr: mfe,
    expectedMaeAtr: mae,
    source: 'BASELINE',
    modelVersion: 'parametric-v1',
  };
}

/** Merge GBT heads over the empirical/parametric fallback per target. */
function refineWithGbt(
  base: AtiHorizonForecast,
  models: AtiMhpeLoadedModels,
  horizon: AtiHorizonMinutes,
  row: Record<string, number>,
  atr: number,
  pip: number,
): AtiHorizonForecast {
  const up = evalAtiMhpeGbt(models, horizon, 'up', row);
  const down = evalAtiMhpeGbt(models, horizon, 'down', row);
  const move = evalAtiMhpeGbt(models, horizon, 'move', row);
  const rev = evalAtiMhpeGbt(models, horizon, 'rev', row);
  const cont = evalAtiMhpeGbt(models, horizon, 'cont', row);
  const mfe = evalAtiMhpeGbt(models, horizon, 'mfe', row);
  const mae = evalAtiMhpeGbt(models, horizon, 'mae', row);

  let pUp = up !== null ? clamp01(up) : base.bullishProbability;
  let pDown = down !== null ? clamp01(down) : base.bearishProbability;
  // Binary heads calibrated independently: enforce pUp + pDown <= 1 with a
  // proportional rescale (documented in the trainer).
  if (pUp + pDown > 1) {
    const s = 1 / (pUp + pDown);
    pUp *= s;
    pDown *= s;
  }
  const expectedMoveAtr = move !== null ? move : base.expectedMoveAtr;
  return {
    ...base,
    bullishProbability: pUp,
    bearishProbability: pDown,
    neutralProbability: clamp01(1 - pUp - pDown),
    expectedMoveAtr,
    expectedMovePips: (expectedMoveAtr * atr) / pip,
    reversalProbability: rev !== null ? clamp01(rev) : base.reversalProbability,
    continuationProbability: cont !== null ? clamp01(cont) : base.continuationProbability,
    expectedMfeAtr: mfe !== null ? Math.max(0, mfe) : base.expectedMfeAtr,
    expectedMaeAtr: mae !== null ? Math.max(0, mae) : base.expectedMaeAtr,
    source: 'GBT',
    modelVersion: models.registry.version,
  };
}

export class AtiMhpeEngine {
  readonly engineVersion = ATI_MHPE_ENGINE_VERSION;
  private readonly models: AtiMhpeLoadedModels | null;
  /** Forecast cache: one snapshot per (instrument, minute) shared across all
   *  positions on that instrument (§11 shared computation). */
  private readonly cache = new Map<
    string,
    { forecast: AtiMultiHorizonForecast; expiresAtMs: number }
  >();
  private readonly cacheTtlMs: number;

  constructor(models: AtiMhpeLoadedModels | null, cacheTtlMs = 50_000) {
    this.models = models;
    this.cacheTtlMs = cacheTtlMs;
  }

  get tier(): 'PARAMETRIC' | 'EMPIRICAL_GBT' {
    return this.models ? 'EMPIRICAL_GBT' : 'PARAMETRIC';
  }

  get registryVersion(): string | null {
    return this.models?.registry.version ?? null;
  }

  /** Latest cached forecast for an instrument (status projection, read-only). */
  latestFor(instrument: string): AtiMultiHorizonForecast | null {
    for (const entry of this.cache.values()) {
      if (entry.forecast.instrument === instrument.toUpperCase()) return entry.forecast;
    }
    return null;
  }

  /** Instruments with a live cached forecast (status projection). */
  latestInstruments(): string[] {
    const out = new Set<string>();
    for (const entry of this.cache.values()) out.add(entry.forecast.instrument);
    return Array.from(out).sort();
  }

  /**
   * Full 10-horizon forecast for one instrument at one decision minute.
   * `candles` = closed M1 buckets (chronological; last = decision minute).
   * Returns null when the view is too short (fail-closed: callers fall back
   * to model-free policies with NO_FORECAST_FALLBACK reason codes).
   */
  forecast(
    instrument: string,
    candles: ApgM1Candle[],
    observedAtISO: string,
  ): AtiMultiHorizonForecast | null {
    const snapshot = buildAtiMarketFeatureSnapshot(instrument, candles, observedAtISO);
    if (!snapshot) return null;

    const cacheKey = `${instrument}|${snapshot.observedAtISO}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) return cached.forecast;

    const t0 = Date.now();
    const pip = atiPipSize(instrument);
    const atr = snapshot.atr15;
    const refStop = ATI_MHPE_REFERENCE_STOP_ATR * atr;
    const costR = atiExitCostR(instrument, refStop);
    const row = snapshot.features;

    const horizons = {} as Record<AtiHorizonMinutes, AtiHorizonForecast>;
    for (const h of ATI_HORIZONS) {
      // Tier 1: parametric.
      let f = parametricHorizon(snapshot, h);
      // Tier 2: empirical train-window statistics.
      const stats = this.models ? baselineStatsFor(this.models, instrument, h) : null;
      if (stats) {
        f = {
          ...f,
          bullishProbability: clamp01(stats.pUp),
          bearishProbability: clamp01(stats.pDown),
          neutralProbability: clamp01(1 - stats.pUp - stats.pDown),
          expectedMoveAtr: stats.meanMoveAtr,
          expectedMovePips: (stats.meanMoveAtr * atr) / pip,
          moveSigmaPips: (stats.sigmaAtr * atr) / pip,
          reversalProbability: clamp01(stats.reversalRate),
          continuationProbability: clamp01(stats.continuationRate),
          expectedMfeAtr: Math.max(0, stats.meanMfeAtr),
          expectedMaeAtr: Math.max(0, stats.meanMaeAtr),
          source: 'BASELINE',
          modelVersion: this.models!.baseline!.version,
        };
      }
      // Tier 3: GBT heads supersede per-target where present.
      if (this.models) {
        f = refineWithGbt(f, this.models, h, row, atr, pip);
      }
      // Expected NET return after costs, BUY-reference convention:
      // SELL callers negate expectedMoveAtr (costs are symmetric).
      f.expectedNetReturnR = (f.expectedMoveAtr * atr) / refStop - costR;
      horizons[h] = f;
    }

    // Dominant direction across decision-relevant horizons (5/10/15/30).
    const rel = [5, 10, 15, 30].map((h) => horizons[h as AtiHorizonMinutes]);
    const bull = rel.reduce((a, f) => a + f.bullishProbability, 0) / rel.length;
    const bear = rel.reduce((a, f) => a + f.bearishProbability, 0) / rel.length;
    const dominantDirection =
      bull > bear + 0.05 ? 'BULLISH' : bear > bull + 0.05 ? 'BEARISH' : 'NEUTRAL';
    const dominantConfidence = Math.round(Math.max(bull, bear) * 1000) / 1000;

    const forecast: AtiMultiHorizonForecast = {
      instrument,
      observedAtISO: snapshot.observedAtISO,
      atr15: atr,
      referenceStopDistance: refStop,
      horizons,
      dominantDirection,
      dominantConfidence,
      engineVersion: ATI_MHPE_ENGINE_VERSION,
      computedInMs: Date.now() - t0,
    };
    this.cache.set(cacheKey, { forecast, expiresAtMs: Date.now() + this.cacheTtlMs });
    // Bounded cache (shared across instruments; one entry per minute).
    if (this.cache.size > 64) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return forecast;
  }
}

/** Convenience: neutral-band isotonic helper re-export for tests. */
export { atiApplyIsotonic };
