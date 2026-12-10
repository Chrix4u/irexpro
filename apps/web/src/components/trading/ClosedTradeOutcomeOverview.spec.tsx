import { render, screen } from "@testing-library/react";
import { ClosedTradeOutcomeOverview, outcomeSegments } from "./ClosedTradeOutcomeOverview";

const summary = { totalTrades: 10, wins: 4, losses: 3, flats: 1, unresolvedPnlCount: 2 };

describe("filtered trade outcome overview", () => {
  it("renders gross outcome and pending counts separately", () => {
    const { container } = render(<ClosedTradeOutcomeOverview summary={summary} />);
    expect(screen.getByText("10 trades")).toBeTruthy();
    expect(screen.getByText("Settlement pending")).toBeTruthy();
    expect(container.querySelector('.history-outcome-overview__bar [data-outcome="pending"]')?.getAttribute("style")).toContain("flex-grow: 2");
    expect(screen.getByText(/not net profitability/)).toBeTruthy();
  });
  it("does not plot inconsistent or unavailable totals", () => {
    expect(outcomeSegments(null)).toBeNull();
    expect(outcomeSegments({ ...summary, wins: 9 })).toBeNull();
    expect(outcomeSegments({ ...summary, losses: -1 })).toBeNull();
    expect(outcomeSegments({ ...summary, flats: 0.5 })).toBeNull();
    render(<ClosedTradeOutcomeOverview summary={{ ...summary, totalTrades: 12 }} />);
    expect(screen.getByRole("status").textContent).toBe("Outcome counts are not verified.");
  });
  it("shows an explicit empty state for an empty filtered report", () => {
    render(<ClosedTradeOutcomeOverview summary={{ totalTrades: 0, wins: 0, losses: 0, flats: 0, unresolvedPnlCount: 0 }} />);
    expect(screen.getByRole("status").textContent).toBe("No closed trades match the selected filters.");
  });
});
