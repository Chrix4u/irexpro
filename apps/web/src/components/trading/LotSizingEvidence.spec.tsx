import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { LotSizingEvidence, PositionLotSize } from "./LotSizingEvidence";
import { api } from "@/lib/api";
jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
const request = api.request as jest.Mock;
const evidence = {
  historicalOnly: true, accountCurrency: "USD", requestedLots: "0.028",
  preferredLots: "0.1", allocatedLots: "0.01", recordedTradeLots: "0.01",
  riskPercent: "2", leverageCeiling: "30", lotsByRiskBudget: "0.026",
  lotsByLeverageCeiling: "0.01", liveCostRiskBudget: "1", liveCostRiskEstimate: "0.74",
  requiredMarginAtSizing: "2", bindingConstraints: ["EFFECTIVE_LEVERAGE"],
};
describe("historical position sizing", () => {
  beforeEach(() => request.mockReset());
  it("requests only when clicked and renders historical risk evidence", async () => {
    request.mockResolvedValue({ evidence });
    render(<LotSizingEvidence tradeId="trade" brokerConnectionId="account" />);
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Why this lot size?" }));
    expect(await screen.findByText("AI requested: 0.028")).toBeInTheDocument();
    expect(screen.getByText("Internal leverage ceiling: 1:30")).toBeInTheDocument();
    expect(screen.getByText("Recorded constraints: Internal effective leverage ceiling")).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith("/execution/trades/trade/lot-sizing?brokerConnectionId=account");
  });
  it("shows missing evidence instead of invented limits", async () => {
    request.mockResolvedValue({ evidence: null });
    render(<LotSizingEvidence tradeId="trade" brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button"));
    expect(await screen.findByText("No historical sizing evidence is available.")).toBeInTheDocument();
  });
  it("ignores a previous account response after scope changes", async () => {
    let resolve!: (value: unknown) => void;
    request.mockReturnValue(new Promise(r => { resolve = r; }));
    const { rerender } = render(<LotSizingEvidence tradeId="trade" brokerConnectionId="old" />);
    fireEvent.click(screen.getByRole("button"));
    rerender(<LotSizingEvidence tradeId="trade" brokerConnectionId="new" />);
    await act(async () => { resolve({ evidence }); });
    await waitFor(() => expect(screen.getByRole("button")).toHaveTextContent("Why this lot size?"));
    expect(screen.queryByText("AI requested: 0.028")).not.toBeInTheDocument();
  });
});

describe("position lot display", () => {
  beforeEach(() => request.mockReset());
  it("preserves the exact recorded lot value independently of the diagnostic action", async () => {
    request.mockResolvedValue({ evidence });
    render(<table><tbody><tr><td><PositionLotSize lotSize="0.1000" tradeId="trade" brokerConnectionId="account" /></td></tr></tbody></table>);
    expect(screen.getByText("0.1000", { exact: true })).toBeVisible();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Why this lot size?" }));
    expect(await screen.findByText("AI requested: 0.028")).toBeVisible();
    expect(screen.getByText("0.1000", { exact: true })).toBeVisible();
  });
  it("preserves an unbound PAPER ledger position without an invalid diagnostic link", () => {
    render(<table><tbody><tr><td><PositionLotSize lotSize="0.1000" tradeId="trade" brokerConnectionId="" /></td></tr></tbody></table>);
    expect(screen.getByText("0.1000", { exact: true })).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });
});
