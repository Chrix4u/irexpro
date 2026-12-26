import type { LivePositionRowView } from "@irexpro/types/live-account";
import type { ClosedTradeReportSummaryView } from "@irexpro/types/execution";
import { capitalColumns, projectAccountSnapshot } from "../trade-web-parity.logic";

const mark = { id: "p1", brokerConnectionId: "demo", status: "OPEN", accountCurrency: "USD",
  markSource: "PROVIDER", markObservedAt: "2026-12-26T08:00:00Z", markIsStale: false,
  unrealisedPnl: "-0.10" } as LivePositionRowView;
const summary = { totalTrades: 1, pnlTradeCount: 1, unresolvedPnlCount: 0, accountCurrency: "USD",
  netRealisedPnl: "0.30" } as ClosedTradeReportSummaryView;
const input = { id: "demo", currency: "USD", before: [mark], after: [mark], summary };

test("keeps the web allocation breakpoint with a large-text fallback", () => {
  expect([capitalColumns(390, 1), capitalColumns(767, 1), capitalColumns(768, 1), capitalColumns(1440, 1), capitalColumns(390, 1.5)]).toEqual([2, 2, 3, 3, 1]);
});
test("reports exact net values when position identity and marks agree", () => {
  expect(projectAccountSnapshot(input)).toMatchObject({ realised: "0.3", open: "-0.1", combined: "0.2", count: 1 });
});
test("does not combine changing positions, delayed marks or another account", () => {
  expect(projectAccountSnapshot({ ...input, before: [] }).combined).toBeNull();
  expect(projectAccountSnapshot({ ...input, after: [{ ...mark, markIsStale: true }] }).open).toBeNull();
  expect(projectAccountSnapshot({ ...input, after: [{ ...mark, brokerConnectionId: "live" }] }).count).toBeNull();
  expect(projectAccountSnapshot({ ...input, after: [mark, mark] }).open).toBeNull();
  expect(projectAccountSnapshot({ ...input, summary: { ...summary, accountCurrency: "EUR" } }).realised).toBeNull();
});
test("distinguishes a confirmed empty feed from a failed read", () => {
  expect(projectAccountSnapshot({ ...input, after: [], before: [] })).toMatchObject({ open: "0", count: 0, combined: "0.3" });
  expect(projectAccountSnapshot({ ...input, after: null })).toMatchObject({ open: null, count: null, combined: null });
});
