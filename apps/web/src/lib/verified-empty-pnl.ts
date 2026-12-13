import type { ClosedTradeReportSummaryView } from "@irexpro/types/execution";

/** A successful, account-scoped empty report is zero, not missing settlement. */
export function verifiedEmptyPnlCurrency(
  summary: ClosedTradeReportSummaryView | null | undefined,
  brokerCurrency: string | null | undefined,
  allocationCurrency: string | null | undefined,
): string | null {
  if (!summary || summary.totalTrades !== 0 || summary.pnlTradeCount !== 0
    || summary.unresolvedPnlCount !== 0 || summary.wins !== 0
    || summary.losses !== 0 || summary.flats !== 0
    || !Array.isArray(summary.currencyBreakdown) || summary.currencyBreakdown.length !== 0
    || (summary.netRealisedPnl != null && !isExactZero(summary.netRealisedPnl))) return null;
  const currencies = [summary.accountCurrency, brokerCurrency, allocationCurrency]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  const currency = currencies[0];
  return currency && /^[A-Z]{3}$/.test(currency) && currencies.every(value => value === currency)
    ? currency : null;
}

export function formatVerifiedZero(currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency, currencyDisplay: currency === "USD" ? "symbol" : "code",
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(0);
}

export function isExactZero(value: string | null | undefined): boolean {
  return typeof value === "string" && /^-?0+(?:\.0+)?$/.test(value);
}
