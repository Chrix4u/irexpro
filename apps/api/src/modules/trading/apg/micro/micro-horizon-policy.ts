/**
 * Micro-horizon APG research candidate (§6.2) — PURE decision core.
 *
 * Tick-based profit protection for micro-horizon (RSE-class) positions. It
 * does NOT wait for completed M1 candles: every input is tick-window or
 * broker-mark based, because a 30-second scalp can complete its entire
 * lifecycle before an M1 candle closes.
 *
 * RESEARCH-ONLY: the observer records evidence; it never executes. The
 * pre-registered protocol and qualification gates live in
 * docs/research/apg/40-micro-horizon-apg-pre-registration.md.
 */
import { ExactDecimal } from '../../../../common/utils/exact-decimal';

export interface MicroPositionFacts {
  tradeId: string;
  direction: 'BUY' | 'SELL';
  entryPrice: string;
  units: string;
  /** Peak net profit observed so far (account currency, decimal string). */
  peakNetPnl: string;
  /** Current projected net (account currency, decimal string, executable). */
  currentNetPnl: string;
  /** Round-trip transaction cost estimate (account currency). */
  roundTripCostEstimate: string;
  openedAtMs: number;
}

export interface MicroMarketFeatures {
  /** From the RSE tick feature engine (same instrument window). */
  momentum: number;
  acceleration: number;
  spreadRatio: number;
  /** Tick-level reversal flag against the position direction. */
  adverseRejection: boolean;
}

export type MicroApgRecommendation =
  | {
      action: 'MICRO_HOLD';
      rationale: string;
    }
  | {
      action: 'MICRO_LOCK';
      /** Suggested locked profit floor (account currency net). */
      lockFloorNet: string;
      rationale: string;
    }
  | {
      action: 'MICRO_HARVEST_NOW';
      rationale: string;
      signals: string[];
    };

export interface MicroApgPolicyConfig {
  /** Fraction of peak net that must be surrendered before LOCK (0..1). */
  lockGivebackFraction: number;
  /** Surrender fraction that triggers immediate HARVEST (0..1, > lock). */
  harvestGivebackFraction: number;
  /** Momentum flip threshold (micro-volatility units) for early reversal. */
  earlyReversalMomentum: number;
  /** Spread ratio above which harvesting is FORCED (exit costs exploding). */
  forceHarvestSpreadRatio: number;
  /** Never harvest below net-of-cost + this margin fraction of round-trip cost. */
  minNetCostMarginFraction: number;
}

export const MICRO_APG_POLICY_DEFAULTS: MicroApgPolicyConfig = {
  lockGivebackFraction: 0.35,
  harvestGivebackFraction: 0.6,
  earlyReversalMomentum: -1.2,
  forceHarvestSpreadRatio: 2.5,
  minNetCostMarginFraction: 0.25,
};

/**
 * Deterministic micro-horizon recommendation. All thresholds are
 * pre-registered in doc 40; changing them post-hoc invalidates the study.
 */
export function evaluateMicroApg(
  position: MicroPositionFacts,
  market: MicroMarketFeatures,
  config: MicroApgPolicyConfig = MICRO_APG_POLICY_DEFAULTS,
): MicroApgRecommendation {
  const peak = ExactDecimal.parse(position.peakNetPnl);
  const current = ExactDecimal.parse(position.currentNetPnl);
  const costs = ExactDecimal.parse(position.roundTripCostEstimate);
  const zero = ExactDecimal.parse('0');

  const adverseMomentum =
    position.direction === 'BUY'
      ? market.momentum < config.earlyReversalMomentum
      : market.momentum > -config.earlyReversalMomentum;
  const adverseAccel =
    position.direction === 'BUY' ? market.acceleration < 0 : market.acceleration > 0;

  // 1. Spread explosion — exit costs are exploding; harvest immediately.
  if (market.spreadRatio >= config.forceHarvestSpreadRatio) {
    return {
      action: 'MICRO_HARVEST_NOW',
      rationale: `spread ratio ${market.spreadRatio.toFixed(2)} ≥ ${config.forceHarvestSpreadRatio} — transaction costs exploding`,
      signals: ['SPREAD_EXPANSION'],
    };
  }

  // 2. Early reversal — adverse tick momentum + adverse acceleration +
  // adverse wick rejection, with position still in profit.
  if (adverseMomentum && adverseAccel && market.adverseRejection && current.gt(zero)) {
    return {
      action: 'MICRO_HARVEST_NOW',
      rationale:
        'early reversal: adverse momentum + acceleration + rejected breakout, still net-positive',
      signals: ['EARLY_REVERSAL', 'ADVERSE_REJECTION'],
    };
  }

  // 3. Peak-profit surrender ladder (only meaningful with a real peak).
  if (peak.gt(zero) && current.gt(zero)) {
    const surrenderFraction = peak.sub(current).div(peak, { scale: 6 });
    const surrender = Number(surrenderFraction.toString());
    const costFloor = costs.mul(
      ExactDecimal.parse(String(1 + config.minNetCostMarginFraction)),
    );
    if (surrender >= config.harvestGivebackFraction) {
      return {
        action: 'MICRO_HARVEST_NOW',
        rationale: `peak surrender ${(surrender * 100).toFixed(1)}% ≥ ${config.harvestGivebackFraction * 100}% harvest threshold`,
        signals: ['PEAK_SURRENDER'],
      };
    }
    if (surrender >= config.lockGivebackFraction) {
      // Retracement-vs-cost escalation: when the net still clears the
      // round-trip cost floor AND acceleration is adverse, harvesting NOW
      // beats locking a floor that adverse momentum is likely to breach
      // (the lock's value decays as exit costs rise relative to profit).
      if (current.gte(costFloor) && adverseAccel) {
        return {
          action: 'MICRO_HARVEST_NOW',
          rationale:
            'surrender ≥ lock threshold with adverse acceleration while net still clears the cost floor — harvest now (retracement vs transaction costs)',
          signals: ['RETRACEMENT_VS_COST', 'PROFIT_DETERIORATION'],
        };
      }
      const lockFloor = peak.mul(ExactDecimal.parse(String(1 - config.lockGivebackFraction)));
      return {
        action: 'MICRO_LOCK',
        lockFloorNet: lockFloor.toString(),
        rationale: `peak surrender ${(surrender * 100).toFixed(1)}% ≥ ${config.lockGivebackFraction * 100}% lock threshold`,
      };
    }
  }

  return {
    action: 'MICRO_HOLD',
    rationale: `peak ${position.peakNetPnl}, current ${position.currentNetPnl}, spread ${market.spreadRatio.toFixed(2)}×, momentum ${market.momentum.toFixed(2)}`,
  };
}
