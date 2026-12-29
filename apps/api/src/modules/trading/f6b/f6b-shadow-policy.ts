/** Forward-only broker-observation policy; never imported by the frozen replay. */
export const F6B_MINUTE_MS = 60_000;
export const F6B_HORIZON = 240;
export const F6B_VERSION = 'f6b-broker-shadow-v1';
export const F6B_MARK_MAX_DELAY_MS = 20_000;

export type F6bPolicy = 'F6B' | 'C15_REF';
export interface F6bAdmission {
  openedAtMs: number;
  direction: 'BUY' | 'SELL';
  entry: number;
  originalStop: number;
  originalTarget: number;
  riskPnl: number;
  lotSize: number;
  instrument: string;
  currency: string;
}
export interface F6bBar {
  startMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
export interface F6bSignal {
  kind: 'SIGNAL';
  reason: 'ORIGINAL_SL' | 'ORIGINAL_TP' | 'ATR_TRAIL_CONF_3' | 'ATR_TRAIL_CONF_1';
  signalAtMs: number;
  stop: number;
  close: number;
  breachBars: number;
}
export type F6bEvaluation = F6bSignal | { kind: 'WAIT' | 'DATA_GAP' | 'HORIZON_END' };

export interface F6bMark {
  observedAtMs: number | null;
  stale: boolean;
  price: number | null;
  netPnl: number | null;
}

export function f6bShadowMode(value: string | undefined): 'SHADOW' | 'DISABLED' {
  return value === undefined || value === 'SHADOW' ? 'SHADOW' : 'DISABLED';
}

export function validF6bAdmission(a: F6bAdmission): boolean {
  return (
    (a.direction === 'BUY' || a.direction === 'SELL') &&
    Number.isFinite(a.openedAtMs) &&
    a.openedAtMs > 0 &&
    [a.entry, a.originalStop, a.originalTarget, a.riskPnl, a.lotSize].every(
      (v) => Number.isFinite(v) && v > 0,
    ) &&
    (a.direction === 'BUY'
      ? a.originalStop < a.entry && a.originalTarget > a.entry
      : a.originalStop > a.entry && a.originalTarget < a.entry) &&
    typeof a.instrument === 'string' &&
    a.instrument.length > 0 &&
    typeof a.currency === 'string' &&
    a.currency.length > 0
  );
}

/** First FULL post-entry minute; pre-entry extremes cannot enter the trail. */
export function firstF6bBucket(openedAtMs: number): number {
  return Math.ceil(openedAtMs / F6B_MINUTE_MS) * F6B_MINUTE_MS;
}

function validBar(b: F6bBar): boolean {
  return (
    [b.open, b.high, b.low, b.close].every((p) => Number.isFinite(p) && p > 0) &&
    b.low <= Math.min(b.open, b.close) &&
    b.high >= Math.max(b.open, b.close)
  );
}

/**
 * Exact F6B decision rule (doc 23): barriers first, running high/low peak,
 * mean high-low range of 15 closed bars, 1.5 multiplier, third consecutive
 * close beyond its own recomputed stop. No adaptive floor or retuning.
 * C15_REF uses identical barrier precedence and pricing availability, but
 * one close. It is a matched reference, NOT the pinned replay C15 ordering.
 * The runtime evaluates actual broker position history, never doc-19 data.
 */
export function evaluateF6b(
  a: F6bAdmission,
  bars: readonly F6bBar[],
  observedAtMs: number,
  policy: F6bPolicy,
): F6bEvaluation {
  if (!validF6bAdmission(a) || !Number.isFinite(observedAtMs)) return { kind: 'DATA_GAP' };
  const first = firstF6bBucket(a.openedAtMs);
  const expected = Math.min(
    F6B_HORIZON,
    Math.max(0, Math.floor((observedAtMs - first) / F6B_MINUTE_MS)),
  );
  const byStart = new Map<number, F6bBar>();
  for (const b of bars) {
    if (b.startMs < first || b.startMs >= first + expected * F6B_MINUTE_MS) continue;
    if (!Number.isInteger((b.startMs - first) / F6B_MINUTE_MS) || byStart.has(b.startMs)) {
      return { kind: 'DATA_GAP' };
    }
    byStart.set(b.startMs, b);
  }
  const buy = a.direction === 'BUY';
  let peak = buy ? -Infinity : Infinity;
  let breaches = 0;
  const ranges: number[] = [];
  for (let m = 0; m < expected; m++) {
    const b = byStart.get(first + m * F6B_MINUTE_MS);
    if (!b || !validBar(b)) return { kind: 'DATA_GAP' };
    const signal = (reason: F6bSignal['reason'], stop: number): F6bSignal => ({
      kind: 'SIGNAL',
      reason,
      signalAtMs: b.startMs + F6B_MINUTE_MS,
      stop,
      close: b.close,
      breachBars: breaches,
    });
    // Original stop wins if both barriers are touched on the same bar.
    if (buy ? b.low <= a.originalStop : b.high >= a.originalStop)
      return signal('ORIGINAL_SL', a.originalStop);
    if (buy ? b.high >= a.originalTarget : b.low <= a.originalTarget)
      return signal('ORIGINAL_TP', a.originalTarget);
    peak = buy ? Math.max(peak, b.high) : Math.min(peak, b.low);
    ranges.push(b.high - b.low);
    if (ranges.length > 15) ranges.shift();
    if (m < 14) continue;
    const atr = ranges.reduce((sum, range) => sum + range, 0) / 15;
    const stop = buy ? peak - 1.5 * atr : peak + 1.5 * atr;
    breaches = (buy ? b.close <= stop : b.close >= stop) ? breaches + 1 : 0;
    if (breaches >= (policy === 'F6B' ? 3 : 1)) {
      return signal(policy === 'F6B' ? 'ATR_TRAIL_CONF_3' : 'ATR_TRAIL_CONF_1', stop);
    }
  }
  return { kind: expected === F6B_HORIZON ? 'HORIZON_END' : 'WAIT' };
}

/** No fill at the trail level. A contemporaneous broker net mark is a proxy, not a fill. */
export function f6bMarkProxy(a: F6bAdmission, s: F6bSignal, mark: F6bMark, now: number) {
  if (
    !Number.isFinite(now) ||
    !s.reason.startsWith('ATR_TRAIL_CONF_') ||
    mark.stale ||
    mark.observedAtMs === null ||
    mark.price === null ||
    !Number.isFinite(mark.price) ||
    mark.price <= 0 ||
    mark.netPnl === null ||
    !Number.isFinite(mark.netPnl) ||
    !Number.isFinite(mark.observedAtMs) ||
    mark.observedAtMs < s.signalAtMs ||
    mark.observedAtMs > now ||
    now - s.signalAtMs > F6B_MARK_MAX_DELAY_MS ||
    now < s.signalAtMs ||
    !validF6bAdmission(a)
  )
    return null;
  const netR = mark.netPnl / a.riskPnl;
  const priceR =
    ((a.direction === 'BUY' ? 1 : -1) * (mark.price - a.entry)) /
    Math.abs(a.entry - a.originalStop);
  if (!Number.isFinite(netR) || !Number.isFinite(priceR)) return null;
  return {
    basis: 'BROKER_NET_UNREALISED_MARK_PROXY' as const,
    observedAtMs: mark.observedAtMs,
    price: mark.price,
    netPnl: mark.netPnl,
    netR,
    priceR,
  };
}
