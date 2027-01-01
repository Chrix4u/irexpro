import type { ClosedTradeReportSummaryView } from "@irexpro/types/execution";
import type { LivePositionRowView } from "@irexpro/types/live-account";

export function capitalColumns(width: number, fontScale: number) {
  return width < 360 || fontScale > 1.3 ? 1 : width >= 768 ? 3 : 2;
}

// Keep decimal amounts exact; an incomplete or malformed broker value is unknown.
function sum(values: (string | null)[]): string | null {
  let total = 0n;
  const scale = 12;
  const factor = 10n ** BigInt(scale);
  for (const value of values) {
    if (typeof value !== "string") return null;
    const parsed = /^([+-]?)(\d{1,24})(?:\.(\d{1,12}))?$/.exec(value);
    if (!parsed) return null;
    const units = BigInt(parsed[2]) * factor + BigInt((parsed[3] ?? "").padEnd(scale, "0"));
    total += parsed[1] === "-" ? -units : units;
  }
  const magnitude = total < 0n ? -total : total;
  const fraction = String(magnitude % factor).padStart(scale, "0").replace(/0+$/, "");
  return (total < 0n ? "-" : "") + String(magnitude / factor) + (fraction ? "." + fraction : "");
}

function validRows(rows: LivePositionRowView[] | null, id: string) {
  return Array.isArray(rows) && rows.every(row => row?.brokerConnectionId === id && typeof row.id === "string")
    && new Set(rows.map(row => row.id)).size === rows.length ? rows : null;
}

export function projectAccountSnapshot({ id, currency, before, after, summary }: {
  id: string;
  currency: string | null;
  before: LivePositionRowView[] | null;
  after: LivePositionRowView[] | null;
  summary: ClosedTradeReportSummaryView | null;
}) {
  const rows = validRows(after, id);
  const earlier = validRows(before, id);
  const identity = (positions: LivePositionRowView[]) =>
    JSON.stringify(positions.map(p => [p.id, p.status, p.lotSize]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  const currencyKnown = !!currency && /^[A-Z]{3}$/.test(currency);
  const emptyReport = summary?.totalTrades === 0 && summary.pnlTradeCount === 0
    && summary.unresolvedPnlCount === 0 && summary.wins === 0 && summary.losses === 0
    && summary.flats === 0 && Array.isArray(summary.currencyBreakdown) && summary.currencyBreakdown.length === 0
    && (summary.netRealisedPnl === null || sum([summary.netRealisedPnl]) === "0")
    && (summary.accountCurrency == null || summary.accountCurrency === currency);
  const realised = !currencyKnown || !summary ? null
    : emptyReport ? "0"
    : summary.accountCurrency === currency && summary.totalTrades > 0
      && summary.pnlTradeCount === summary.totalTrades && summary.unresolvedPnlCount === 0
      ? sum([summary.netRealisedPnl]) : null;
  const open = currencyKnown && rows && rows.every(row => row.status === "OPEN"
    && row.accountCurrency === currency && row.markIsStale === false && row.markSource != null
    && typeof row.markObservedAt === "string" && Number.isFinite(Date.parse(row.markObservedAt)))
    ? sum(rows.map(row => row.unrealisedPnl)) : null;
  const combined = earlier && rows && identity(earlier) === identity(rows) ? sum([realised, open]) : null;
  return { rows, count: rows?.length ?? null, realised, open, combined, currency: currencyKnown ? currency : null };
}
