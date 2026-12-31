/**
 * RSE harvest policy — pure, cost-aware profit-harvest decision per open
 * RSE position (§3 "Independent position closing immediately when a
 * qualified net profit target is reached").
 *
 * The net projection ALWAYS uses the executable price (bid for BUY, ask
 * for SELL) with conservative costs (net-profit-cost-model §6.3). When the
 * configured harvest window elapses WITHOUT the net target, the position is
 * HANDED OFF to the Smart Recovery Manager — it is never auto-closed merely
 * because the window elapsed (assignment §5).
 */
import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import { projectNetProfit, type NetProfitBasis } from '../net-profit-cost-model';
import type { EngineProfitTargetConfig } from '../engine-contracts';

export interface RsePositionState {
  tradeId: string;
  direction: 'BUY' | 'SELL';
  entryPrice: string;
  units: string;
  stopLoss: string;
  openedAtMs: number;
}

export interface RseQuoteSnapshot {
  bid: string;
  ask: string;
}

export interface RseHarvestCostEstimate {
  commissionOpen: string;
  commissionCloseEstimate: string;
  slippageEstimate: string;
  financingEstimate: string;
  accountConversionRate?: string;
}

export type RseHarvestAction =
  | { action: 'HOLD'; rationale: string }
  | { action: 'HARVEST'; rationale: string; netBasis: NetProfitBasis; targetNet: string }
  | { action: 'HANDOFF_RECOVERY'; rationale: string; netBasis: NetProfitBasis; targetNet: string };

/** Resolve the configured net target (account currency) for one position. */
export function resolveRseNetTarget(
  config: EngineProfitTargetConfig,
  position: RsePositionState,
  costs: RseHarvestCostEstimate,
): string {
  if (config.mode === 'FIXED_MONETARY') {
    return config.fixedNetTarget;
  }
  if (config.mode === 'ADAPTIVE') {
    // Adaptive: a bounded multiple of the position's risk unit (stop
    // distance) — stable proxy for recent giveback without look-ahead.
    const stopDistance = ExactDecimal.parse(position.entryPrice)
      .sub(ExactDecimal.parse(position.stopLoss))
      .abs();
    const units = ExactDecimal.parse(position.units);
    const conv = ExactDecimal.parse(costs.accountConversionRate ?? '1');
    const gross = stopDistance.mul(units).mul(conv);
    return gross.mul(ExactDecimal.parse(String(config.adaptiveGivebackMultiple * 0.5))).toString();
  }
  // RISK_ADJUSTED: fraction of the stop distance (R-multiple of the stop).
  const stopDistance = ExactDecimal.parse(position.entryPrice)
    .sub(ExactDecimal.parse(position.stopLoss))
    .abs();
  const units = ExactDecimal.parse(position.units);
  const conv = ExactDecimal.parse(costs.accountConversionRate ?? '1');
  const gross = stopDistance.mul(units).mul(conv);
  return gross.mul(ExactDecimal.parse(String(config.riskFraction))).toString();
}

export function evaluateRseHarvest(
  position: RsePositionState,
  quote: RseQuoteSnapshot,
  costs: RseHarvestCostEstimate,
  config: EngineProfitTargetConfig,
  harvestWindowSeconds: number,
  nowMs: number,
): RseHarvestAction {
  const netBasis = projectNetProfit({
    direction: position.direction,
    entryPrice: position.entryPrice,
    units: position.units,
    currentBid: quote.bid,
    currentAsk: quote.ask,
    commissionOpen: costs.commissionOpen,
    commissionCloseEstimate: costs.commissionCloseEstimate,
    slippageEstimate: costs.slippageEstimate,
    financingEstimate: costs.financingEstimate,
    accountConversionRate: costs.accountConversionRate,
  });
  const targetNet = resolveRseNetTarget(config, position, costs);
  const net = ExactDecimal.parse(netBasis.netPnl);
  const target = ExactDecimal.parse(targetNet);
  const elapsedSec = (nowMs - position.openedAtMs) / 1000;

  if (net.gte(target)) {
    return {
      action: 'HARVEST',
      rationale: `net ${netBasis.netPnl} >= target ${targetNet} after ${Math.round(elapsedSec)}s (executable ${netBasis.executableExitPrice})`,
      netBasis,
      targetNet,
    };
  }
  if (elapsedSec >= harvestWindowSeconds) {
    return {
      action: 'HANDOFF_RECOVERY',
      rationale: `window ${harvestWindowSeconds}s elapsed at net ${netBasis.netPnl} < target ${targetNet} — Smart Recovery Manager assumes management`,
      netBasis,
      targetNet,
    };
  }
  return {
    action: 'HOLD',
    rationale: `net ${netBasis.netPnl} < target ${targetNet}, ${Math.round(elapsedSec)}s/${harvestWindowSeconds}s`,
  };
}
