import {
  chartCandles,
  chartSeries,
  cumulativePnl,
  scopedReadiness,
  positionMark,
  selectedSession,
} from "../native-ai-dashboard.logic";
import type { MarketCandleView } from "@irexpro/types/market-intelligence";
import type {
  TradingSessionView,
  TradeExecutionView,
  AiAutomationRuntimeStatusView,
} from "@irexpro/types/execution";
import type { LivePositionRowView } from "@irexpro/types/live-account";

const candle = (
  timestamp: string,
  open: string,
  high: string,
  low: string,
  close: string,
): MarketCandleView => ({ timestamp, open, high, low, close, volume: "0" });
const a = candle("2027-01-01T10:00:00Z", "1.1", "1.3", "1.0", "1.2");
const b = candle("2027-01-01T10:01:00Z", "1.2", "1.4", "1.1", "1.3");

test("market candles are chronological, deduplicated and invalid OHLC is excluded", () => {
  expect(
    chartCandles([
      b,
      a,
      a,
      candle("2027-01-01T10:02:00Z", "1.2", "1.1", "1.0", "1.3"),
    ]),
  ).toEqual([a, b]);
  expect(chartSeries([a, b], 40)).toHaveLength(2);
  expect(chartSeries([a], 40)[0]?.close).toBeGreaterThanOrEqual(0);
});
test("P&L chart only uses completed trades with verified matching currency", () => {
  const trade = (
    id: string,
    status: string,
    pnl: string,
    currency: string,
    date: string,
  ) =>
    ({
      id,
      status,
      realisedPnl: pnl,
      accountCurrency: currency,
      closedAt: date,
      updatedAt: date,
    }) as TradeExecutionView;
  expect(
    cumulativePnl(
      [
        trade("b", "CLOSED", "-1", "USD", b.timestamp),
        trade("a", "CLOSED", "2", "USD", a.timestamp),
        trade("c", "OPEN", "900", "USD", b.timestamp),
      ],
      "USD",
    ),
  ).toEqual([2, 1]);
  expect(
    cumulativePnl([trade("a", "CLOSED", "2", "EUR", a.timestamp)], "USD"),
  ).toEqual([]);
});
test("session display must match the selected account and reject duplicates", () => {
  const live = {
    id: "s1",
    brokerConnectionId: "live",
    status: "ACTIVE",
    executionMode: "FULL_AUTO",
  } as TradingSessionView;
  const demo = {
    ...live,
    id: "s2",
    brokerConnectionId: "demo",
  } as TradingSessionView;
  expect(selectedSession([demo, live], "live")).toEqual(live);
  expect(selectedSession([live, live], "live")).toBeNull();
  expect(selectedSession(null, "live")).toBeNull();
});
test("meter with no matching runtime is unavailable, never zero or ready", () => {
  expect(
    scopedReadiness({
      sessionId: "s1",
      status: "ACTIVE",
      runtime: {
        trading_session_id: "s2",
        last_confidence_score: 0.99,
      } as AiAutomationRuntimeStatusView,
      marketClosed: false,
    }),
  ).toMatchObject({ score: null });
  expect(
    scopedReadiness({
      sessionId: "s1",
      status: "ACTIVE",
      runtime: {
        trading_session_id: "s1",
        last_confidence_score: 0.83,
        last_confidence_at: "2027-01-01T10:00:00Z",
        registered: true,
        enabled: true,
        active: true,
      } as AiAutomationRuntimeStatusView,
      marketClosed: false,
    }),
  ).toMatchObject({ score: 83 });
  expect(
    scopedReadiness({
      sessionId: "s1",
      status: "ACTIVE",
      runtime: null,
      marketClosed: true,
    }),
  ).toMatchObject({ score: null, label: "Market closed" });
});
test("stale or unverified marks are not shown as current P&L", () => {
  const p = {
    markIsStale: false,
    markSource: "PROVIDER",
    markObservedAt: "2027-01-01T10:00:00Z",
    unrealisedPnl: "2.10",
    currentPrice: "1.1",
    status: "OPEN",
  } as LivePositionRowView;
  expect(positionMark(p)).toEqual({ current: true, pnl: "2.10", price: "1.1" });
  expect(positionMark({ ...p, markIsStale: true })).toEqual({
    current: false,
    pnl: "2.10",
    price: "1.1",
  });
  expect(positionMark({ ...p, markSource: null }).current).toBe(false);
});

test("scanner evidence requires a single matching account and a fresh evaluation after session start", () => {
  const { matchesScannerEvaluation } = require("../native-ai-dashboard.logic");
  const input = {
    environment: "LIVE",
    matchingAccounts: 1,
    startedAt: "2027-01-01T09:59:00Z",
    evaluatedAccountType: "LIVE",
    evaluatedAt: "2027-01-01T10:00:00Z",
    now: Date.parse("2027-01-01T10:01:00Z"),
  };
  expect(matchesScannerEvaluation(input)).toBe(true);
  expect(matchesScannerEvaluation({ ...input, matchingAccounts: 2 })).toBe(
    false,
  );
  expect(
    matchesScannerEvaluation({ ...input, evaluatedAccountType: "DEMO" }),
  ).toBe(false);
  expect(
    matchesScannerEvaluation({
      ...input,
      now: Date.parse("2027-01-01T10:05:00Z"),
    }),
  ).toBe(false);
  expect(
    matchesScannerEvaluation({ ...input, startedAt: "2027-01-01T10:00:30Z" }),
  ).toBe(false);
});
