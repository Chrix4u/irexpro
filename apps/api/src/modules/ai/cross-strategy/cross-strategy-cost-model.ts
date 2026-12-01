/**
 * Cost-aware expected-return model for the cross-strategy engine
 * (2026-12-02 directive, section 8).
 *
 * Anchors (independently reproduced in
 * apps/api/scripts/research/cross-strategy/reproduce-november-corpus.cjs):
 *   - Pepperstone cTrader USD DEMO commission: USD 6.00 per lot round-turn
 *     (corpus residual family; min -9.00 covers minimum-commission rounding).
 *   - Slippage allowance: 25% of the observed spread, mirroring the
 *     production governance cost model (`ensemble-governance.ts`, v5
 *     formula `(1.25 x spread) / stop`).
 *
 * DOUBLE-COUNTING PREVENTION: observed broker fill prices already include
 * spread and slippage. When a trade's P&L basis is OBSERVED_FILL, only the
 * commission component is added. Spread and slippage components are added
 * only for MIDPOINT-basis replays (candle-mid simulation), where the spread
 * was never crossed in the recorded prices. The basis is part of every
 * result so downstream metrics can never silently mix the two.
 */

export const CROSS_STRATEGY_COST_MODEL_VERSION = 'cross-strategy-cost-v1';
export const DEFAULT_COMMISSION_PER_LOT_ROUND_TURN_USD = 6;
export const DEFAULT_SLIPPAGE_FRACTION_OF_SPREAD = 0.25;

export type CostPriceBasis = 'OBSERVED_FILL' | 'MIDPOINT';

export interface CostModelInput {
  instrument: string;
  /** Stop distance in PRICE units (absolute). */
  stopDistancePrice: number;
  targetR: number;
  /** USD commission per 1.0 lot round turn. */
  commissionPerLotRoundTurnUsd?: number;
  /** Observed spread in PRICE units, when available. */
  spreadPrice?: number | null;
  slippageFractionOfSpread?: number;
  /** Approximate rate for quote-currency conversion (defaults to stop geometry midpoint-free price). */
  rate?: number;
}

export interface CostModelResult {
  costModelVersion: typeof CROSS_STRATEGY_COST_MODEL_VERSION;
  basis: CostPriceBasis;
  stopPips: number;
  pipValuePerLotUsd: number;
  riskPerLotUsd: number;
  commissionR: number;
  spreadR: number;
  slippageR: number;
  totalCostR: number;
  grossExpectedR: number;
  afterCostExpectedR: number;
  commissionPerLotRoundTurnUsd: number;
  notes: string[];
}

export function pipSize(instrument: string): number {
  return instrument.trim().toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

/** USD pip value per 1.0 lot at a given rate for the supported majors. */
export function pipValuePerLotUsd(instrument: string, rate: number): number {
  const symbol = instrument.trim().toUpperCase();
  if (!Number.isFinite(rate) || rate <= 0) return Number.NaN;
  if (symbol === 'USDJPY') return 1000 / rate;
  if (symbol === 'USDCAD' || symbol === 'USDCHF') return 10 / rate;
  // EURUSD, GBPUSD, AUDUSD and other USD-quoted majors.
  return 10;
}

export function estimateCosts(
  input: CostModelInput,
  basis: CostPriceBasis,
): CostModelResult | null {
  const instrument = input.instrument.trim().toUpperCase();
  const stop = input.stopDistancePrice;
  const targetR = input.targetR;
  if (!instrument || !Number.isFinite(stop) || stop <= 0 || !Number.isFinite(targetR)) {
    return null;
  }
  const commission =
    input.commissionPerLotRoundTurnUsd ?? DEFAULT_COMMISSION_PER_LOT_ROUND_TURN_USD;
  const slippageFraction = input.slippageFractionOfSpread ?? DEFAULT_SLIPPAGE_FRACTION_OF_SPREAD;
  if (!Number.isFinite(commission) || commission < 0) return null;

  // Conversion rate: prefer the supplied rate; otherwise approximate from the
  // stop geometry (price scale unknown) and fail closed on non-finite values.
  const rate = Number.isFinite(input.rate) && (input.rate ?? 0) > 0 ? input.rate! : Number.NaN;
  const pipValue = pipValuePerLotUsd(instrument, rate);
  const stopPips = stop / pipSize(instrument);
  const riskPerLotUsd = stopPips * pipValue;
  if (!Number.isFinite(pipValue) || !Number.isFinite(riskPerLotUsd) || riskPerLotUsd <= 0) {
    return null;
  }

  const commissionR = commission / riskPerLotUsd;
  const spreadPrice = input.spreadPrice ?? null;
  const notes: string[] = [];
  let spreadR = 0;
  let slippageR = 0;
  if (basis === 'MIDPOINT') {
    if (spreadPrice != null && Number.isFinite(spreadPrice) && spreadPrice > 0) {
      spreadR = spreadPrice / stop;
      slippageR = (spreadPrice * slippageFraction) / stop;
      notes.push('MIDPOINT_BASIS_SPREAD_AND_SLIPPAGE_ADDED');
    } else {
      notes.push('MIDPOINT_BASIS_WITHOUT_OBSERVED_SPREAD_COSTS_EXCLUDED');
    }
  } else {
    notes.push('OBSERVED_FILL_BASIS_SPREAD_AND_SLIPPAGE_ALREADY_IN_PRICES');
  }

  const totalCostR = commissionR + spreadR + slippageR;
  return {
    costModelVersion: CROSS_STRATEGY_COST_MODEL_VERSION,
    basis,
    stopPips,
    pipValuePerLotUsd: pipValue,
    riskPerLotUsd,
    commissionR,
    spreadR,
    slippageR,
    totalCostR,
    grossExpectedR: targetR,
    afterCostExpectedR: targetR - totalCostR,
    commissionPerLotRoundTurnUsd: commission,
    notes,
  };
}
