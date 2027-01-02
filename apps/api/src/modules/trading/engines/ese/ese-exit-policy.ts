/**
 * ESE exit policy — pure adaptive targets + dynamic protective exits for
 * 1–5 minute harvest windows (§4).
 *
 *   - ADAPTIVE profit target: ATR-fraction that scales with realized trend
 *     strength at entry (stronger trend → wider target, bounded).
 *   - DYNAMIC protective exit: once unrealized favourable movement exceeds
 *     1 × ATR, the protective stop moves to breakeven; beyond 1.5 × ATR a
 *     1-ATR trail applies. Stops NEVER widen (APG execution-safety rule).
 *   - Window elapsed without target → HANDOFF to the Smart Recovery
 *     Manager (never an auto-close).
 */
export interface EseExitState {
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  currentPrice: number;
  atr: number;
  /** Current protective stop price (from the position record). */
  currentStop: number;
  windowSeconds: number;
  openedAtMs: number;
  nowMs: number;
  /** Trend strength captured at entry — parameterizes the adaptive target. */
  trendStrengthAtEntry?: number;
  /**
   * Final-review regression 2: the CONFIGURED cost-aware net-profit criterion
   * (verified valuation net ≥ configured net target). The profit HARVEST
   * requires this to be true — price movement alone never harvests. Absent
   * (no verified valuation) is fail-closed: no profit harvest. Protective
   * exits (virtual stop tightening / breach) are independent of this gate.
   */
  costAwareTargetReached?: boolean;
}

export type EseExitOutcome =
  | { action: 'HOLD'; rationale: string; priceTargetReachedWithoutNet?: boolean }
  | {
      action: 'TIGHTEN_STOP';
      newStop: number;
      rationale: string;
    }
  | { action: 'HARVEST'; rationale: string }
  | { action: 'HANDOFF_RECOVERY'; rationale: string };

/** Adaptive target distance in price (ATR fraction scaled by trend strength). */
export function eseAdaptiveTargetDistance(atr: number, trendStrength: number): number {
  const fraction = Math.min(2.5, Math.max(1.0, 1.0 + trendStrength * 0.4));
  return atr * fraction;
}

export function evaluateEseExit(state: EseExitState): EseExitOutcome {
  const sign = state.direction === 'BUY' ? 1 : -1;
  const favorable = (state.currentPrice - state.entryPrice) * sign;
  const elapsedSec = (state.nowMs - state.openedAtMs) / 1000;
  const targetDistance = Math.max(
    eseAdaptiveTargetDistance(state.atr, state.trendStrengthAtEntry ?? 1),
    state.atr,
  );

  const priceTargetReached = favorable >= targetDistance;
  if (priceTargetReached && state.costAwareTargetReached === true) {
    return {
      action: 'HARVEST',
      rationale: `adaptive target ${targetDistance.toFixed(5)} reached (${favorable.toFixed(5)} favorable) and cost-aware net target met`,
    };
  }
  // Price target reached WITHOUT the configured net criterion: no profit
  // harvest — fall through to the protective logic below (stops still
  // tighten; a breach still closes) and report the fact in the HOLD rationale.
  const priceOnlyNote = priceTargetReached
    ? ' — price target reached but cost-aware net target NOT met (no profit harvest)'
    : '';

  // Dynamic protective exits — stop only ever tightens (never widens).
  const breakeven = state.entryPrice;
  const trailStop = state.currentPrice - sign * state.atr;
  if (favorable >= 1.5 * state.atr) {
    const newStop =
      sign === 1
        ? Math.min(trailStop, state.currentPrice - 0.5 * state.atr)
        : Math.max(trailStop, state.currentPrice + 0.5 * state.atr);
    if (
      (sign === 1 && newStop > state.currentStop) ||
      (sign === -1 && newStop < state.currentStop)
    ) {
      return { action: 'TIGHTEN_STOP', newStop, rationale: '1-ATR trail after 1.5×ATR favorable' };
    }
  }
  if (favorable >= 1 * state.atr) {
    const tightens = sign === 1 ? breakeven > state.currentStop : breakeven < state.currentStop;
    if (tightens) {
      return {
        action: 'TIGHTEN_STOP',
        newStop: breakeven,
        rationale: 'breakeven protection after 1×ATR favorable',
      };
    }
  }

  if (elapsedSec >= state.windowSeconds) {
    return {
      action: 'HANDOFF_RECOVERY',
      rationale: `window ${state.windowSeconds}s elapsed at ${favorable.toFixed(5)} favorable < target ${targetDistance.toFixed(5)}${priceOnlyNote} — Smart Recovery Manager assumes management`,
    };
  }
  return {
    action: 'HOLD',
    rationale: `${Math.round(elapsedSec)}s/${state.windowSeconds}s, favorable ${favorable.toFixed(5)}${priceOnlyNote}`,
    ...(priceTargetReached ? { priceTargetReachedWithoutNet: true } : {}),
  };
}
