import type { MarketCandleView } from "@irexpro/types/market-intelligence";
import type {
  TradeExecutionView,
  TradingSessionView,
  AiAutomationRuntimeStatusView,
} from "@irexpro/types/execution";
import type { LivePositionRowView } from "@irexpro/types/live-account";

const decimal = (value: unknown) =>
  typeof value === "string" &&
  /^-?\d+(?:\.\d+)?$/.test(value) &&
  Number.isFinite(Number(value))
    ? Number(value)
    : null;
export function chartCandles(
  rows: readonly MarketCandleView[],
): MarketCandleView[] {
  if (!Array.isArray(rows)) return [];
  const byTime = new Map<number, MarketCandleView>();
  for (const c of rows) {
    if (!c) continue;
    const t = Date.parse(c.timestamp);
    const [o, h, l, close] = [c.open, c.high, c.low, c.close].map(decimal);
    if (
      !Number.isFinite(t) ||
      o == null ||
      h == null ||
      l == null ||
      close == null ||
      l <= 0 ||
      l > Math.min(o, close) ||
      h < Math.max(o, close)
    )
      continue;
    byTime.set(t, c);
  }
  return [...byTime].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}
export function chartSeries(
  rows: readonly MarketCandleView[],
  limit = 40,
  offset = 0,
) {
  const parsed = chartCandles(rows);
  const end = Math.max(0, parsed.length - offset);
  const visible = parsed.slice(Math.max(0, end - limit), end);
  if (!visible.length) return [];
  const min = Math.min(...visible.map((c) => Number(c.low)));
  const max = Math.max(...visible.map((c) => Number(c.high)));
  const range = max - min || Math.abs(max) * 0.00001 || 1;
  const y = (n: string) =>
    Math.max(0, Math.min(100, ((max - Number(n)) / range) * 100));
  return visible.map((c) => ({
    timestamp: c.timestamp,
    open: y(c.open),
    high: y(c.high),
    low: y(c.low),
    close: y(c.close),
    up: Number(c.close) >= Number(c.open),
  }));
}
export function cumulativePnl(
  rows: readonly TradeExecutionView[],
  currency: string | null,
): number[] {
  if (!currency || !Array.isArray(rows)) return [];
  let total = 0;
  return [...rows]
    .filter(
      (t) =>
        t?.status === "CLOSED" &&
        t.accountCurrency === currency &&
        decimal(t.realisedPnl) !== null &&
        Number.isFinite(Date.parse(t.closedAt ?? t.updatedAt)),
    )
    .sort(
      (a, b) =>
        Date.parse(a.closedAt ?? a.updatedAt) -
        Date.parse(b.closedAt ?? b.updatedAt),
    )
    .slice(-20)
    .map((t) => (total += Number(t.realisedPnl)));
}
export function selectedSession(
  rows: TradingSessionView[] | null,
  brokerId: string | null,
) {
  const matches =
    brokerId && Array.isArray(rows)
      ? rows.filter((s) => s.brokerConnectionId === brokerId)
      : [];
  return matches.length === 1 ? matches[0] : null;
}
/** Last evaluated model confidence is not a readiness authorization or a probability of profit. */
export function scopedReadiness(input: {
  sessionId: string | null;
  status: string | null;
  runtime: AiAutomationRuntimeStatusView | null;
  marketClosed: boolean;
}) {
  const r = input.runtime;
  if (input.marketClosed)
    return {
      score: null,
      label: "Market closed",
      detail: "New entries are paused; historical results remain available.",
    };
  if (input.status !== "ACTIVE")
    return {
      score: null,
      label: input.status
        ? input.status.replaceAll("_", " ")
        : "No verified active session",
      detail:
        "Start or resume only through the existing validated session controls.",
    };
  if (
    !input.sessionId ||
    r?.trading_session_id !== input.sessionId ||
    !r.registered ||
    !r.enabled ||
    !r.active ||
    !Number.isFinite(Date.parse(r.last_confidence_at ?? "")) ||
    typeof r.last_confidence_score !== "number" ||
    !Number.isFinite(r.last_confidence_score) ||
    r.last_confidence_score < 0 ||
    r.last_confidence_score > 1
  )
    return {
      score: null,
      label: "Awaiting verified model evidence",
      detail: "A missing or unverified model score is not zero.",
    };
  return {
    score: Math.round(r.last_confidence_score * 100),
    label: "Last evaluated confidence",
    detail:
      "This is model evidence, not permission to trade. Final risk, broker and execution checks still apply.",
  };
}
export function positionMark(row: LivePositionRowView) {
  return {
    current:
      row.status === "OPEN" &&
      row.markIsStale === false &&
      row.markSource != null &&
      Number.isFinite(Date.parse(row.markObservedAt ?? "")),
    pnl: decimal(row.unrealisedPnl) === null ? null : row.unrealisedPnl,
    price: decimal(row.currentPrice) === null ? null : row.currentPrice,
  };
}

export function matchesScannerEvaluation(input: {
  environment: string;
  matchingAccounts: number;
  startedAt: string;
  evaluatedAccountType: string | null | undefined;
  evaluatedAt: string | null | undefined;
  now: number;
}) {
  const evaluated = Date.parse(input.evaluatedAt ?? ""),
    started = Date.parse(input.startedAt);
  return (
    input.matchingAccounts === 1 &&
    input.environment === input.evaluatedAccountType &&
    Number.isFinite(started) &&
    Number.isFinite(evaluated) &&
    evaluated >= started &&
    evaluated <= input.now &&
    input.now - evaluated <= 120_000
  );
}
