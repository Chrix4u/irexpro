import { fireEvent, render, screen } from "@testing-library/react";
import type { PortfolioAccountView } from "@irexpro/types/portfolio";
import { PortfolioAccountOverview, portfolioCoverage, filterPortfolioAccounts } from "./PortfolioAccountOverview";

const demo: PortfolioAccountView = {
  connectionId: "demo", brokerName: "Broker", displayName: null,
  accountType: "DEMO", connectionStatus: "CONNECTED", liveTradingEnabled: false,
  snapshot: { currency: "USD", balance: "100", equity: "99", freshness: "FRESH", syncedAt: "2026-12-01T00:00:00Z", ageSeconds: 1 },
  snapshotUnavailableReason: null,
};
const live: PortfolioAccountView = { ...demo, connectionId: "live", accountType: "LIVE",
  snapshot: { ...demo.snapshot!, currency: "EUR", freshness: "STALE" } };
const unknown: PortfolioAccountView = { ...demo, connectionId: "unknown", snapshot: null,
  snapshotUnavailableReason: "NO_SYNC" };
const accounts = [demo, live, unknown];

describe("portfolio presentation", () => {
  it("counts coverage without combining money or inferring trade readiness", () => {
    expect(portfolioCoverage(accounts)).toEqual({ total: 3, live: 1, demo: 2, fresh: 1, stale: 1, unavailable: 1 });
    render(<PortfolioAccountOverview accounts={accounts} filter="ALL" onFilter={() => {}} />);
    expect(screen.getByText(/Freshness is not permission to trade/)).toBeTruthy();
    expect(screen.queryByText("USD 100")).toBeNull();
    expect(screen.queryByText("EUR 100")).toBeNull();
  });
  it("filters by environment without changing returned account values", () => {
    expect(filterPortfolioAccounts(accounts, "LIVE")).toEqual([live]);
    expect(filterPortfolioAccounts(accounts, "DEMO")).toEqual([demo, unknown]);
    expect(filterPortfolioAccounts(accounts, "ALL")).toEqual(accounts);
    const select = jest.fn();
    render(<PortfolioAccountOverview accounts={accounts} filter="ALL" onFilter={select} />);
    fireEvent.click(screen.getByRole("button", { name: "LIVE 1" }));
    expect(select).toHaveBeenCalledWith("LIVE");
    expect(screen.getByRole("button", { name: "All 3" }).getAttribute("aria-pressed")).toBe("true");
  });
  it("handles empty verified account collections", () => {
    expect(portfolioCoverage([])).toEqual({ total: 0, live: 0, demo: 0, fresh: 0, stale: 0, unavailable: 0 });
    expect(filterPortfolioAccounts([], "LIVE")).toEqual([]);
  });
});
