import { ExactDecimal } from '../../common/utils/exact-decimal';

/**
 * Normalize a model's absolute protection prices BEFORE the risk grant.
 * The cTrader MARKET wire requires whole 1e-5 relative price units; use
 * the coarser of that grid and the proven native symbol price precision.
 * SL moves only toward entry (never farther), TP only away from entry.
 * No quote rebase, increased loss distance, lot override, or gate bypass.
 */
export function normalizeCtraderLiveProtectionGrid(input: {
  direction: 'BUY' | 'SELL';
  entry: ExactDecimal;
  stopLoss: string;
  takeProfit: string;
  digits: number;
}): { stopLoss: string; takeProfit: string; changed: boolean } | null {
  if (!Number.isInteger(input.digits) || input.digits < 0 || input.digits > 12) return null;
  const sl = ExactDecimal.tryParse(input.stopLoss);
  const tp = ExactDecimal.tryParse(input.takeProfit);
  const entry = input.entry;
  if (!sl?.isPositive() || !tp?.isPositive() || !entry.isPositive()) return null;
  const buy = input.direction === 'BUY';
  if (buy ? !sl.lt(entry) || !tp.gt(entry) : !sl.gt(entry) || !tp.lt(entry)) return null;
  const scale = Math.min(input.digits, 5);
  // The actual executable quote itself must lie on the wire point grid.
  if (!ExactDecimal.parse(entry.toFixed(5, 'DOWN')).eq(entry)) return null;
  const mode = buy ? 'UP' : 'DOWN';
  const normalizedSl = ExactDecimal.parse(sl.toFixed(scale, mode));
  const normalizedTp = ExactDecimal.parse(tp.toFixed(scale, mode));
  if (!normalizedSl.isPositive() || !normalizedTp.isPositive()) return null;
  if (
    buy
      ? normalizedSl.lt(sl) || !normalizedSl.lt(entry) || normalizedTp.lt(tp)
      : normalizedSl.gt(sl) || !normalizedSl.gt(entry) || normalizedTp.gt(tp)
  )
    return null;
  const changed = !normalizedSl.eq(sl) || !normalizedTp.eq(tp);
  return {
    stopLoss: changed ? normalizedSl.toString() : input.stopLoss,
    takeProfit: changed ? normalizedTp.toString() : input.takeProfit,
    changed,
  };
}
