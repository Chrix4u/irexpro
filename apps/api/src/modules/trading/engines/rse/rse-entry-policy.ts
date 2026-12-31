/**
 * RSE entry policy — pure qualification with EXPLICIT no-trade outcomes.
 *
 * The engine never "fills slots": every evaluation returns either a
 * qualified entry with evidence, or a typed NO_TRADE reason. Most windows
 * produce no trade — that is the designed behaviour (assignment §3:
 * "Do not assume that every 30-second or 60-second period will produce a
 * profitable trading opportunity").
 *
 * Higher-timeframe context (M1/M5) is an OPTIONAL gate computed from
 * FINALIZED candles only (APG/ATI/F6B finalized-candle discipline) — it can
 * only VETO, never trigger.
 */
import type { RseFeatures } from './rse-features';

export type RseEntryOutcome =
  | {
      outcome: 'NO_TRADE';
      reason:
        | 'INSUFFICIENT_SAMPLES'
        | 'STALE_FEED'
        | 'SPREAD_EXPANDED'
        | 'LOW_LIQUIDITY'
        | 'NO_DIRECTIONAL_EDGE'
        | 'FALSE_BREAKOUT_TRAP'
        | 'HTF_CONTEXT_VETO';
    }
  | {
      outcome: 'QUALIFIED';
      direction: 'BUY' | 'SELL';
      /** 0..1 — consumed downstream as signal confidenceScore. */
      confidence: number;
      evidence: {
        momentum: number;
        acceleration: number;
        spreadRatio: number;
        tickRate: number;
        rejectionAligned: boolean;
        htfContext: RseHtfContext;
      };
    };

export interface RseHtfContext {
  m1Trend: 'UP' | 'DOWN' | 'NEUTRAL';
  m5Trend: 'UP' | 'DOWN' | 'NEUTRAL';
  /** Context is OPTIONAL: without finalized-candle context the gate is skipped. */
  available: boolean;
}

export const RSE_NEUTRAL_HTF: RseHtfContext = {
  m1Trend: 'NEUTRAL',
  m5Trend: 'NEUTRAL',
  available: false,
};

export interface RseEntryPolicyConfig {
  minSamples: number;
  /** Max current/median spread ratio (cost awareness — §3 spread assessment). */
  maxSpreadRatio: number;
  /** Min ticks/second (liquidity floor). */
  minTickRate: number;
  /** Min |momentum| (micro-volatility units). */
  minMomentum: number;
  /** Min |acceleration| support. */
  minAcceleration: number;
  /** Min qualifying confidence after composition. */
  minConfidence: number;
}

export const RSE_ENTRY_POLICY_DEFAULTS: RseEntryPolicyConfig = {
  minSamples: 12,
  maxSpreadRatio: 1.8,
  minTickRate: 0.5,
  minMomentum: 1.6,
  minAcceleration: 0.4,
  minConfidence: 0.62,
};

export function evaluateRseEntry(
  features: RseFeatures,
  config: RseEntryPolicyConfig = RSE_ENTRY_POLICY_DEFAULTS,
  htf: RseHtfContext = RSE_NEUTRAL_HTF,
): RseEntryOutcome {
  if (features.sampleCount < config.minSamples) {
    return { outcome: 'NO_TRADE', reason: 'INSUFFICIENT_SAMPLES' };
  }
  if (features.spreadRatio > config.maxSpreadRatio) {
    return { outcome: 'NO_TRADE', reason: 'SPREAD_EXPANDED' };
  }
  if (features.tickRate < config.minTickRate) {
    return { outcome: 'NO_TRADE', reason: 'LOW_LIQUIDITY' };
  }
  if (Math.abs(features.momentum) < config.minMomentum) {
    return { outcome: 'NO_TRADE', reason: 'NO_DIRECTIONAL_EDGE' };
  }
  const direction: 'BUY' | 'SELL' = features.momentum > 0 ? 'BUY' : 'SELL';
  const adverseRejection =
    direction === 'BUY' ? features.upsideRejected : features.downsideRejected;
  if (adverseRejection) {
    // Price rejected the very level the entry chases — false-breakout trap.
    return { outcome: 'NO_TRADE', reason: 'FALSE_BREAKOUT_TRAP' };
  }
  const alignedRejection =
    direction === 'BUY' ? features.downsideRejected : features.upsideRejected;

  if (htf.available) {
    const strongAgainst =
      (direction === 'BUY' && (htf.m1Trend === 'DOWN' || htf.m5Trend === 'DOWN')) ||
      (direction === 'SELL' && (htf.m1Trend === 'UP' || htf.m5Trend === 'UP'));
    if (strongAgainst) {
      return { outcome: 'NO_TRADE', reason: 'HTF_CONTEXT_VETO' };
    }
  }

  // Confidence composition (bounded, monotone in edge strength):
  //   momentum term + acceleration support + breakout-rejection alignment
  //   + HTF alignment bonus. Clamped to [minConfidence, 0.95].
  const momentumTerm = Math.min(Math.abs(features.momentum) / 3, 1) * 0.55;
  const accelTerm = Math.min(Math.abs(features.acceleration) / 1.5, 1) * 0.2;
  const rejectionTerm = alignedRejection ? 0.15 : 0;
  const htfTerm =
    htf.available &&
    ((direction === 'BUY' && (htf.m1Trend === 'UP' || htf.m5Trend === 'UP')) ||
      (direction === 'SELL' && (htf.m1Trend === 'DOWN' || htf.m5Trend === 'DOWN')))
      ? 0.1
      : 0;
  const confidence = Math.min(
    0.95,
    Math.max(config.minConfidence, momentumTerm + accelTerm + rejectionTerm + htfTerm),
  );

  if (confidence < config.minConfidence) {
    return { outcome: 'NO_TRADE', reason: 'NO_DIRECTIONAL_EDGE' };
  }
  return {
    outcome: 'QUALIFIED',
    direction,
    confidence,
    evidence: {
      momentum: features.momentum,
      acceleration: features.acceleration,
      spreadRatio: features.spreadRatio,
      tickRate: features.tickRate,
      rejectionAligned: alignedRejection,
      htfContext: htf,
    },
  };
}
