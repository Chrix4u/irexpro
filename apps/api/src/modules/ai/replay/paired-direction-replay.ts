/** Offline-only counterfactual: reverse the exact same selected opportunity.
 * Assumes source OHLC is midpoint, reconstructs bid/ask with fixed spread,
 * charges adverse slippage once per side and commission once per round turn.
 * Neither direction is a broker order or a new signal.
 */
import type { StructureCandleInput } from '../cross-strategy/market-structure';

type Side = 'BUY' | 'SELL';
interface PairInput {
  instrument: string;
  direction: Side;
  decisionIndex: number;
  m1: readonly StructureCandleInput[];
  stopDistance: number;
  targetDistance: number;
  spreadPrice: number;
  horizonBars: number;
  commissionPerLotRoundTurnUsd: number;
  slippagePips: number;
  lots: number;
}

interface Outcome {
  direction: Side;
  entryPrice: number;
  exitPrice: number;
  exitReason: 'STOP' | 'TARGET' | 'TIME';
  barsHeld: number;
  netUsd: number;
  netR: number;
}

export interface PairedDirectionOutcome {
  original: Outcome;
  reversed: Outcome;
}

export function replayPairedDirection(input: PairInput): PairedDirectionOutcome | null {
  const {
    instrument,
    direction,
    m1,
    decisionIndex,
    stopDistance,
    targetDistance,
    spreadPrice,
    horizonBars,
    commissionPerLotRoundTurnUsd,
    slippagePips,
    lots,
  } = input;
  if (
    ![stopDistance, targetDistance, lots].every((v) => Number.isFinite(v) && v > 0) ||
    ![spreadPrice, commissionPerLotRoundTurnUsd, slippagePips].every(
      (v) => Number.isFinite(v) && v >= 0,
    ) ||
    !Number.isInteger(horizonBars) ||
    horizonBars < 1 ||
    !Number.isInteger(decisionIndex) ||
    decisionIndex < 0 ||
    (direction !== 'BUY' && direction !== 'SELL')
  ) {
    return null;
  }
  const symbol = instrument.toUpperCase();
  if (!/^[A-Z]{6}$/.test(symbol) || (!symbol.startsWith('USD') && !symbol.endsWith('USD'))) {
    return null;
  }
  const entryIndex = decisionIndex + 1;
  const entryBar = m1[entryIndex];
  const decisionBar = m1[decisionIndex];
  if (!entryBar || !decisionBar) return null;
  const entryTime = new Date(entryBar.timestamp).getTime();
  if (entryTime - new Date(decisionBar.timestamp).getTime() !== 60_000) return null;
  const midpoint = Number(entryBar.open);
  if (!Number.isFinite(midpoint) || midpoint <= 0) return null;
  // Fixed entry-reference conversion for both arms; exact historical conversion
  // at each settlement is outside this candle study.
  const unitsUsdPerPriceUnit = (100_000 * lots) / (symbol.endsWith('USD') ? 1 : midpoint);
  const pip = symbol.endsWith('JPY') ? 0.01 : 0.0001;
  const half = spreadPrice / 2;
  const slip = slippagePips * pip;
  const fees = commissionPerLotRoundTurnUsd * lots;
  const riskUsd = stopDistance * unitsUsdPerPriceUnit;
  const run = (side: Side): Outcome | null => {
    const sign = side === 'BUY' ? 1 : -1;
    const entryPrice = midpoint + sign * (half + slip);
    const stop = entryPrice - sign * stopDistance;
    const target = entryPrice + sign * targetDistance;
    for (let n = 0; n < horizonBars; n += 1) {
      const candle = m1[entryIndex + n];
      if (!candle || new Date(candle.timestamp).getTime() !== entryTime + n * 60_000) {
        return null; // no invented prices across missing bars/weekends
      }
      const [open, high, low, close] = [candle.open, candle.high, candle.low, candle.close].map(
        Number,
      );
      if (
        ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0) ||
        high! < Math.max(open!, close!) ||
        low! > Math.min(open!, close!)
      ) {
        return null;
      }
      const openExit = open! - sign * half;
      const favourable = (sign === 1 ? high! : low!) - sign * half;
      const adverse = (sign === 1 ? low! : high!) - sign * half;
      let exit: number | null = null;
      let exitReason: Outcome['exitReason'] = 'TIME';
      // SL first when intrabar order cannot be known. Gap stops get the worse
      // executable open, not a fictitious fill at the stop.
      if ((adverse - stop) * sign <= 0) {
        exit = sign === 1 ? Math.min(stop, openExit) : Math.max(stop, openExit);
        exitReason = 'STOP';
      } else if ((favourable - target) * sign >= 0) {
        exit = target;
        exitReason = 'TARGET';
      } else if (n === horizonBars - 1) {
        exit = close! - sign * half;
      }
      if (exit !== null) {
        const exitPrice = exit - sign * slip;
        const netUsd = (exitPrice - entryPrice) * sign * unitsUsdPerPriceUnit - fees;
        return {
          direction: side,
          entryPrice,
          exitPrice,
          exitReason,
          barsHeld: n + 1,
          netUsd,
          netR: netUsd / riskUsd,
        };
      }
    }
    return null;
  };
  const original = run(direction);
  const reversed = run(direction === 'BUY' ? 'SELL' : 'BUY');
  return original && reversed ? { original, reversed } : null;
}
