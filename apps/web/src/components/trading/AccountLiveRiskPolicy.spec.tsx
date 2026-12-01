import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AccountLiveRiskPolicy } from "./AccountLiveRiskPolicy";
import { api } from "@/lib/api";
jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
const request = api.request as jest.Mock;
const active = { version: 1, maxTradeRiskPercent: "2", maxDailyLossPercent: "4", maxEffectiveLeverage: 30, preferredLots: "0.1" };
const view = { active, proposal: null, proposalOnly: true, brokerLeverage: 500, independentLimits: { currencyExposureReducePercent: "2", currencyExposureBlockPercent: "3" } };
describe("Account LIVE risk policy", () => {
  beforeEach(() => request.mockReset());
  it("saves an explicit account proposal without showing it as active", async () => {
    request.mockResolvedValueOnce(view).mockResolvedValueOnce({
      ...view, proposal: { ...active, maxTradeRiskPercent: "10", maxDailyLossPercent: "10", maxEffectiveLeverage: 500 },
    });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "LIVE risk policy settings" }));
    const risk = await screen.findByLabelText("Proposed maximum risk per trade (%)");
    fireEvent.change(risk, { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Proposed daily loss limit (%)"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Proposed effective leverage ceiling"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Save proposal (not active)" }));
    expect(await screen.findByText("Proposal saved. Active LIVE limits have not changed.")).toBeInTheDocument();
    expect(screen.getByText(/Active controls: 2% per trade/)).toBeInTheDocument();
    expect(request).toHaveBeenLastCalledWith("/execution/account-live-risk-policy/proposal", {
      method: "POST", body: JSON.stringify({ brokerConnectionId: "account", maxTradeRiskPercent: "10", maxDailyLossPercent: "10", maxEffectiveLeverage: 500, preferredLots: "0.1" }),
    });
  });
  it("discards delayed responses after broker selection changes", async () => {
    let resolve!: (value: unknown) => void;
    request.mockReturnValue(new Promise(r => { resolve = r; }));
    const { rerender } = render(<AccountLiveRiskPolicy brokerConnectionId="old" />);
    fireEvent.click(screen.getByRole("button"));
    rerender(<AccountLiveRiskPolicy brokerConnectionId="new" />);
    await act(async () => { resolve(view); });
    await waitFor(() => expect(screen.getByRole("button")).toHaveTextContent("LIVE risk policy settings"));
    expect(screen.queryByLabelText("Preferred lot size")).not.toBeInTheDocument();
  });
});
