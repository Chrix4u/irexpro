/**
 * ESE entry policy — pure, M1-finalized-candle-anchored qualification.
 *
 * The Extended AI Scalping Engine (ESE) works on 1–5 minute windows, so it
 * MAY use finalized M1 candles (the finalized-candle discipline of
 * APG/ATI/F6B is preserved: only CLOSED, historically-finalized bars). An
 * entry needs BOTH a trend/momentum continuation setup AND an independent
 * confirmation candle — confirmation-only or setup-only is a NO_TRADE.
 */
export interface EseCandle {
  openTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** True only for broker-native finalized bars (historical_finalized_at set). */
  finalized: boolean;
}

export interface EseEntryConfig {
  /** Min body/range ratio for the setup candle (0..1). */
  minSetupBodyRatio: number;
  /** Confirmation candle must close beyond setup close in trade direction. */
  requireConfirmationClose: boolean;
  /** Min ATR-normalized net move over the lookback. */
  minTrendStrength: number;
  /** Lookback candles for trend/ATR. */
  lookback: number;
}

export const ESE_ENTRY_DEFAULTS: EseEntryConfig = {
  minSetupBodyRatio: 0.5,
  requireConfirmationClose: true,
  minTrendStrength: 0.8,
  lookback: 12,
};

export type EseEntryOutcome =
  | {
      outcome: 'NO_TRADE';
      reason:
        | 'INSUFFICIENT_HISTORY'
        | 'UNFINALIZED_CANDLES'
        | 'NO_TREND'
        | 'NO_SETUP_CANDLE'
        | 'NO_CONFIRMATION'
        | 'REVERSAL_DETECTED';
    }
  | {
      outcome: 'QUALIFIED';
      direction: 'BUY' | 'SELL';
      confidence: number;
      evidence: {
        trendStrength: number;
        setupBodyRatio: number;
        confirmed: boolean;
        atr: number;
      };
    };

function atr(candles: EseCandle[]): number {
  if (candles.length === 0) return 0;
  const trs = candles.map((c) =>
    Math.max(c.high - c.low, Math.abs(c.high - c.open), Math.abs(c.close - c.open)),
  );
  return trs.reduce((a, b) => a + b, 0) / trs.length;
}

/** Detect a counter-trend reversal pattern in the last two candles. */
function reversalDetected(candles: EseCandle[], direction: 'BUY' | 'SELL'): boolean {
  if (candles.length < 2) return false;
  const [prev, last] = candles.slice(-2);
  if (direction === 'BUY') {
    // Bearish reversal: prior up-candle followed by a down-candle closing below prior midpoint.
    return (
      prev.close > prev.open && last.close < last.open && last.close < (prev.high + prev.low) / 2
    );
  }
  return (
    prev.close < prev.open && last.close > last.open && last.close > (prev.high + prev.low) / 2
  );
}

export function evaluateEseEntry(
  history: EseCandle[],
  config: EseEntryConfig = ESE_ENTRY_DEFAULTS,
): EseEntryOutcome {
  if (history.length < Math.max(3, config.lookback)) {
    return { outcome: 'NO_TRADE', reason: 'INSUFFICIENT_HISTORY' };
  }
  if (history.some((c) => !c.finalized)) {
    return { outcome: 'NO_TRADE', reason: 'UNFINALIZED_CANDLES' };
  }
  const lookback = history.slice(-config.lookback);
  const avgAtr = atr(lookback.slice(0, -1));
  if (avgAtr <= 0) return { outcome: 'NO_TRADE', reason: 'NO_TREND' };

  const first = lookback[0];
  const last = lookback[lookback.length - 1];
  const netMove = last.close - first.open;
  const trendStrength = Math.abs(netMove) / (avgAtr * Math.sqrt(lookback.length));
  if (trendStrength < config.minTrendStrength) {
    return { outcome: 'NO_TRADE', reason: 'NO_TREND' };
  }
  const direction: 'BUY' | 'SELL' = netMove > 0 ? 'BUY' : 'SELL';
  if (reversalDetected(lookback, direction)) {
    return { outcome: 'NO_TRADE', reason: 'REVERSAL_DETECTED' };
  }

  // Setup candle: second-to-last, strong body in trend direction.
  const setup = lookback[lookback.length - 2];
  const range = setup.high - setup.low;
  const body = Math.abs(setup.close - setup.open);
  const bodyRatio = range > 0 ? body / range : 0;
  const setupAligned = direction === 'BUY' ? setup.close > setup.open : setup.close < setup.open;
  if (!setupAligned || bodyRatio < config.minSetupBodyRatio) {
    return { outcome: 'NO_TRADE', reason: 'NO_SETUP_CANDLE' };
  }

  // Independent confirmation candle: last candle closes beyond setup close.
  const confirmed = direction === 'BUY' ? last.close > setup.close : last.close < setup.close;
  if (config.requireConfirmationClose && !confirmed) {
    return { outcome: 'NO_TRADE', reason: 'NO_CONFIRMATION' };
  }

  const confidence = Math.min(
    0.95,
    Math.max(
      0.62,
      0.5 + Math.min(trendStrength / 2, 0.25) + (bodyRatio / 2) * 0.2 + (confirmed ? 0.05 : 0),
    ),
  );
  return {
    outcome: 'QUALIFIED',
    direction,
    confidence,
    evidence: { trendStrength, setupBodyRatio: bodyRatio, confirmed, atr: avgAtr },
  };
}
