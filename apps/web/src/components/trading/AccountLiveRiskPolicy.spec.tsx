import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AccountLiveRiskPolicy } from "./AccountLiveRiskPolicy";
import { api } from "@/lib/api";
jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
const request = api.request as jest.Mock;
const active = { version: 1, maxTradeRiskPercent: "2", maxDailyLossPercent: "4", maxEffectiveLeverage: 30, preferredLots: "0.1" };
const view = { active, proposal: null, proposalOnly: true, approvedPolicyActive: false, approvedPolicyStale: false, brokerLeverage: 500, independentLimits: { currencyExposureReducePercent: "2", currencyExposureBlockPercent: "3" } };
// JSDOM exposes the element but does not implement the native modal methods.
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
  close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); } },
});

describe("LIVE risk policy dialog", () => {
  beforeEach(() => request.mockReset());

  it("opens the settings without expanding the Trade page, then returns focus on close", async () => {
    request.mockResolvedValue(view);
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    const trigger = screen.getByRole("button", { name: "Edit LIVE risk policy settings" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "LIVE risk policy settings" });
    expect(dialog).toHaveAttribute("open");
    const preferredLots = await within(dialog).findByLabelText("Preferred lot size");
    expect(preferredLots).not.toBeVisible();
    fireEvent.click(within(dialog).getByText("Advanced settings"));
    expect(preferredLots).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Preferred lot size")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("summarizes only active limits, not a saved proposal", async () => {
    request.mockResolvedValue({ ...view, active: { ...active, maxConcurrentPositions: 2, maxLotsPerOrder: "3.00" },
      proposal: { ...active, maxConcurrentPositions: 5, maxLotsPerOrder: "10.00" } });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    const summary = screen.getByRole("status", { name: "Current LIVE policy limits" });
    await waitFor(() => expect(summary).toHaveTextContent("Up to 2 positions · 3 lots per order"));
    expect(summary).not.toHaveTextContent("10 lots");
  });

  it("dismisses on Escape and restores account values rather than applying an unsaved edit", async () => {
    request.mockResolvedValue(view);
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    const trigger = screen.getByRole("button", { name: "Edit LIVE risk policy settings" });
    fireEvent.click(trigger);
    const input = await screen.findByLabelText("Preferred lot size");
    fireEvent.change(input, { target: { value: "0.35" } });
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    expect(await screen.findByLabelText("Preferred lot size")).toHaveValue(0.1);
    expect(request.mock.calls).toEqual([
      ["/execution/account-live-risk-policy?brokerConnectionId=account"],
    ]);
  });
});

describe("Account LIVE risk policy", () => {
  beforeEach(() => request.mockReset());
  it("saves an explicit account proposal without showing it as active", async () => {
    request.mockResolvedValueOnce(view).mockResolvedValueOnce({
      ...view, proposal: { ...active, maxTradeRiskPercent: "10", maxDailyLossPercent: "10", maxEffectiveLeverage: 500 },
    });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const risk = await screen.findByLabelText("Proposed maximum risk per trade (%)");
    fireEvent.change(risk, { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Proposed daily loss limit (%)"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Proposed effective leverage ceiling"), { target: { value: "500" } });
    fireEvent.click(screen.getByRole("button", { name: "Save proposal (not active)" }));
    expect(await screen.findByText("Proposal saved. Active LIVE limits have not changed.")).toBeInTheDocument();
    expect(screen.getByText(/Baseline controls: 2% per trade/)).toBeInTheDocument();
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Pending review");
    expect(request).toHaveBeenLastCalledWith("/execution/account-live-risk-policy/proposal", {
      method: "POST", body: JSON.stringify({ brokerConnectionId: "account", maxTradeRiskPercent: "10", maxDailyLossPercent: "10", maxEffectiveLeverage: 500, preferredLots: "0.1" }),
    });
  });
  it("discards delayed responses after broker selection changes", async () => {
    let resolve!: (value: unknown) => void;
    request.mockReturnValue(new Promise(r => { resolve = r; }));
    const { rerender } = render(<AccountLiveRiskPolicy brokerConnectionId="old" />);
    fireEvent.click(screen.getByRole("button",{name:"Edit LIVE risk policy settings"}));
    rerender(<AccountLiveRiskPolicy brokerConnectionId="new" />);
    await act(async () => { resolve(view); });
    await waitFor(() => expect(screen.getByRole("button",{name:"Edit LIVE risk policy settings"})).toBeVisible());
    expect(screen.queryByLabelText("Preferred lot size")).not.toBeInTheDocument();
  });
});

describe("read-only LIVE policy status", () => {
  beforeEach(() => request.mockReset());

  const approved = { ...view, approvedPolicyActive: true, profileRevision: 7,
    active: { ...active, profileRevision: 7 } };

  it.each([
    [view, "Not approved — no proposal on file"],
    [{ ...view, proposal: active }, "Pending review"],
    [approved, "Approved policy (revision 7)"],
    [{ ...approved, approvedPolicyStale: true }, "Stale"],
    [{ ...approved, profileRevision: 8 }, "Policy status unavailable"],
    [{ ...view, approvedPolicyActive: undefined }, "Policy status unavailable"],
    [{ ...view, approvedPolicyActive: true, profileRevision: 7 }, "Policy status unavailable"],
  ])("reports server evidence without inferring approval: %p", async (response, label) => {
    request.mockResolvedValueOnce(response);
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    expect(screen.queryByLabelText("LIVE risk policy status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByLabelText("Preferred lot size");
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent(label);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/execution/account-live-risk-policy?brokerConnectionId=account");
  });

  it("renders the observed allocation threshold without claiming entry authority", async () => {
    request.mockResolvedValueOnce({
      ...view,
      allocationLossDiagnostic: {
        observedAt: "2026-01-10T21:00:00Z",
        periodStart: "2026-01-10T05:00:00Z",
        periodEnd: "2026-01-11T05:00:00Z",
        timeZone: "America/Toronto",
        grossRealisedLossUsd: "12.5",
        capPercent: "4",
        snapshotEquityAt: "2026-01-10T20:59:50Z",
        snapshotCapUsd: "10",
        snapshotThresholdReached: true,
        executionAuthority: "NONE",
      },
    });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const diagnostic = await screen.findByRole("region", { name: "LIVE allocation loss snapshot" });
    expect(diagnostic).toHaveTextContent("Gross realised losses in the allocation period: USD 12.5");
    expect(diagnostic).toHaveTextContent("Snapshot threshold: USD 10");
    expect(diagnostic).toHaveTextContent("The recorded losses have reached the snapshot threshold");
    expect(diagnostic).toHaveTextContent("2026-01-11T05:00:00Z");
    expect(diagnostic).toHaveTextContent("An active session does not establish entry eligibility");
    expect(diagnostic).toHaveTextContent("not permission to trade");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not confuse a proposal on file with a separately approved revision", async () => {
    request.mockResolvedValueOnce({ ...approved, proposal: { ...active, preferredLots: "0.2" } });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    expect(await screen.findByText("Approved policy (revision 7)")).toBeInTheDocument();
    expect(screen.getByText(/Submission alone does not establish approval/)).toBeInTheDocument();
    expect(screen.getByText(/Approved controls: 2% per trade/)).toBeInTheDocument();
  });

  it("clears prior approval while refreshing and on a query failure", async () => {
    let reject!: (reason: Error) => void;
    request.mockResolvedValueOnce(approved).mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByText("Approved policy (revision 7)");
    fireEvent.click(screen.getByRole("button", { name: "Refresh LIVE risk policy" }));
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Checking policy status");
    expect(screen.queryByText("Approved policy (revision 7)")).not.toBeInTheDocument();
    await act(async () => reject(new Error("network")));
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Policy status unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent("Account risk settings unavailable");
    expect(screen.getByRole("button", { name: "Retry LIVE risk policy" })).toBeInTheDocument();
  });

  it("rejects malformed policy responses without rendering controls", async () => {
    request.mockResolvedValueOnce({ ...approved, independentLimits: null });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Policy status unavailable");
    expect(screen.queryByLabelText("Preferred lot size")).not.toBeInTheDocument();
  });

  it("removes loaded approval immediately when the account changes", async () => {
    request.mockResolvedValueOnce(approved).mockResolvedValueOnce(view);
    const { rerender } = render(<AccountLiveRiskPolicy brokerConnectionId="old" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByText("Approved policy (revision 7)");
    rerender(<AccountLiveRiskPolicy brokerConnectionId="new" />);
    expect(screen.queryByText("Approved policy (revision 7)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Preferred lot size")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByText("Not approved — no proposal on file");
    expect(request).toHaveBeenLastCalledWith("/execution/account-live-risk-policy?brokerConnectionId=new");
  });
});

describe("LIVE risk proposal guidance", () => {
  beforeEach(() => request.mockReset());
  it("separates reported limits from editable proposals and explains activation timing", async () => {
    request.mockResolvedValueOnce({ ...view, proposal: { ...active, preferredLots: "0.04" } });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    fireEvent.click(await screen.findByText("Current limits and risk details"));
    await screen.findByRole("heading", { name: "Current reported limits" });
    expect(screen.getByRole("heading", { name: "Propose new limits" })).toBeInTheDocument();
    expect(screen.getByText(/Refreshing the page or restarting AI trading does not approve it/)).toBeInTheDocument();
    expect(screen.getByText(/Approval requires ended trading sessions/)).toBeInTheDocument();
    expect(screen.getByLabelText("Preferred lot size")).toHaveValue(0.04);
    expect(screen.getByText("Baseline controls: 2% per trade; effective leverage ceiling 1:30. Broker leverage 1:500. Other portfolio controls also apply.")).toBeInTheDocument();
    expect(screen.getByText(/Both exposure thresholds and acknowledgment are required/)).toBeInTheDocument();
  });

  it("keeps review acknowledgment mandatory for a complete exposure proposal", async () => {
    request.mockResolvedValueOnce(view);
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    fireEvent.change(await screen.findByLabelText("Proposed currency-exposure reduction threshold (%)"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure blocking threshold (%)"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save proposal (not active)" }));
    expect(await screen.findByText(/Choose both exposure thresholds and acknowledge the exact proposal/)).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("self-service owner authorization", () => {
  const ownerLimits = {
    maxTradeRiskPercent: "2", maxDailyLossPercent: "4", maxEffectiveLeverage: 30,
    maxCurrencyExposureReducePercent: 2, maxCurrencyExposureBlockPercent: 3,
  };
  const ownerView = {
    ...view, profileRevision: 7, brokerLeverage: 30, ownerAuthorizationLimits: ownerLimits,
    authorizationKind: null,
  };
  const configured = {
    ...active, maxTradeRiskPercent: "2", maxDailyLossPercent: "4",
    maxEffectiveLeverage: 30, preferredLots: "0.04", profileRevision: 8,
    currencyExposureReducePercent: 1.5, currencyExposureBlockPercent: 2.5,
  };
  beforeEach(() => request.mockReset());

  it("keeps current technical settings when the owner edits only the position limit", async () => {
    const response = { ...ownerView, ownerAuthorizationLimits: { ...ownerLimits, maxConcurrentPositions: 5 } };
    const approved = { ...active, profileRevision: 8, maxConcurrentPositions: 3,
      currencyExposureReducePercent: 2, currencyExposureBlockPercent: 3 };
    request.mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ sessionStarted: false, approvedPolicy: approved })
      .mockResolvedValueOnce({ ...response, profileRevision: 8, approvedPolicyActive: true,
        authorizationKind: "OWNER_SELF_SERVICE", active: approved });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const cap = await screen.findByLabelText("Proposed maximum concurrent positions");
    expect(screen.getByLabelText("Preferred lot size")).not.toBeVisible();
    fireEvent.change(cap, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Authorize & save settings" }));
    await screen.findByText(/Settings authorized and saved/);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      maxConcurrentPositions: 3, preferredLots: "0.1", maxEffectiveLeverage: 30,
      currencyExposureReducePercent: 2, currencyExposureBlockPercent: 3, acknowledgeRisk: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("status", { name: "Current LIVE policy limits" })).toHaveTextContent("Up to 3 positions");
  });

  it("authorizes exact settings only after explicit consent and refreshes verified status", async () => {
    request.mockResolvedValueOnce(ownerView)
      .mockResolvedValueOnce({ sessionStarted: false, approvedPolicy: configured })
      .mockResolvedValueOnce({ ...ownerView, profileRevision: 8, approvedPolicyActive: true,
        authorizationKind: "OWNER_SELF_SERVICE", active: configured });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByRole("heading", { name: "My trading preferences" });
    expect(screen.getByRole("button", { name: "Authorize & save settings" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Preferred lot size"), { target: { value: "0.04" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure reduction threshold (%)"), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure blocking threshold (%)"), { target: { value: "2.5" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Authorize & save settings" }));
    expect(await screen.findByText(/Settings authorized and saved/)).toBeInTheDocument();
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Authorized settings (revision 8)");
    expect(request).toHaveBeenNthCalledWith(2, "/risk/account-live-policy/authorize", {
      method: "POST",
      body: JSON.stringify({ brokerConnectionId: "account", maxTradeRiskPercent: "2",
        maxDailyLossPercent: "4", maxEffectiveLeverage: 30, preferredLots: "0.04",
        expectedProfileRevision: 7, currencyExposureReducePercent: 1.5,
        currencyExposureBlockPercent: 2.5, acknowledgeRisk: true }),
    });
  });

  it("applies a five-position draft through explicit owner consent without review", async () => {
    const eligible = { ...ownerView, ownerAuthorizationLimits: { ...ownerLimits, maxConcurrentPositions: 5 } };
    const five = { ...configured, maxConcurrentPositions: 5 };
    request.mockResolvedValueOnce(eligible)
      .mockResolvedValueOnce({ sessionStarted: false, approvedPolicy: five })
      .mockResolvedValueOnce({ ...eligible, profileRevision: 8, approvedPolicyActive: true,
        authorizationKind: "OWNER_SELF_SERVICE", active: five });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    fireEvent.change(await screen.findByLabelText("Proposed maximum concurrent positions"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure reduction threshold (%)"), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure blocking threshold (%)"), { target: { value: "2.5" } });
    expect(screen.getByRole("button", { name: "Authorize & save settings" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Authorize & save settings" }));
    await screen.findByText(/Settings authorized and saved/);
    expect(request.mock.calls[1][0]).toBe("/risk/account-live-policy/authorize");
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ maxConcurrentPositions: 5, acknowledgeRisk: true });
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Authorized settings (revision 8)");
  });

  it("shows an accessible limit error after editing even when authorization is disabled", async () => {
    request.mockResolvedValueOnce({
      ...ownerView, ownerAuthorizationLimits: { ...ownerLimits, maxLotsPerOrder: "10" },
    });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const cap = await screen.findByLabelText("Maximum lots per order");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(cap, { target: { value: "10.01" } });
    const authorize = screen.getByRole("button", { name: "Authorize & save settings" });
    expect(authorize).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Maximum lots per order cannot exceed 10 lots.");
    expect(cap).toHaveAttribute("aria-invalid", "true");
    expect(cap).toHaveAccessibleDescription(/cannot exceed 10 lots/);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(authorize);
    expect(cap).toHaveFocus();
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.change(cap, { target: { value: "10" } });
    expect(cap).not.toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([true, false])("requires the exact lot cap on readback (matches=%s)", async (matches) => {
    const eligible = { ...ownerView, ownerAuthorizationLimits: { ...ownerLimits, maxLotsPerOrder: "10" } };
    const approved = { ...configured, maxLotsPerOrder: "10" };
    request.mockResolvedValueOnce(eligible)
      .mockResolvedValueOnce({ sessionStarted: false, approvedPolicy: approved })
      .mockResolvedValueOnce({ ...eligible, profileRevision: 8, approvedPolicyActive: true,
        authorizationKind: "OWNER_SELF_SERVICE",
        active: { ...approved, maxLotsPerOrder: matches ? "10" : "4" } });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const cap = await screen.findByLabelText("Maximum lots per order");
    expect(cap).toHaveValue(1);
    fireEvent.change(cap, { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure reduction threshold (%)"), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure blocking threshold (%)"), { target: { value: "2.5" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Authorize & save settings" }));
    await screen.findByText(matches ? /Settings authorized and saved/ : /Authorization could not be confirmed/);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      maxLotsPerOrder: "10", expectedProfileRevision: 7, acknowledgeRisk: true,
    });
  });

  it("blocks authorization when broker leverage is unverified", async () => {
    request.mockResolvedValueOnce({ ...ownerView, brokerLeverage: null });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    await screen.findByRole("heading", { name: "My trading preferences" });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Authorize & save settings" })).toBeDisabled();
    expect(screen.getByText(/Broker leverage is not verified yet/)).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("independently reviewed LIVE position proposals", () => {
  const ownerView = {
    ...view, profileRevision: 7, brokerLeverage: 30,
    ownerAuthorizationLimits: { maxTradeRiskPercent: "2", maxDailyLossPercent: "4",
      maxEffectiveLeverage: 30, maxCurrencyExposureReducePercent: 2,
      maxCurrencyExposureBlockPercent: 3, maxConcurrentPositions: 1 },
  };
  beforeEach(() => request.mockReset());
  it("submits five for review without changing or authorizing the active cap", async () => {
    request.mockResolvedValueOnce(ownerView).mockResolvedValueOnce({
      ...ownerView, proposal: { ...active, maxConcurrentPositions: 5 },
      reviewFingerprint: "review-test",
    });
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    const cap = await screen.findByLabelText("Proposed maximum concurrent positions");
    expect(cap).toHaveValue(1);
    fireEvent.change(cap, { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure reduction threshold (%)"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Proposed currency-exposure blocking threshold (%)"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.queryByRole("button", { name: "Authorize & save settings" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Submit proposal for review" }));
    await screen.findByText("Proposal saved. Active LIVE limits have not changed.");
    expect(request.mock.calls[1][0]).toBe("/execution/account-live-risk-policy/proposal");
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ maxConcurrentPositions: 5, maxTradeRiskPercent: "2", maxDailyLossPercent: "4", maxEffectiveLeverage: 30, preferredLots: "0.1", acknowledgeRisk: true });
    expect(screen.getByLabelText("LIVE risk policy status")).toHaveTextContent("Pending review");
  });
  it("does not submit an increased capacity without owner acknowledgment", async () => {
    request.mockResolvedValueOnce(ownerView);
    render(<AccountLiveRiskPolicy brokerConnectionId="account" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit LIVE risk policy settings" }));
    fireEvent.change(await screen.findByLabelText("Proposed maximum concurrent positions"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit proposal for review" }));
    expect(await screen.findByText(/Choose both exposure thresholds and acknowledge/)).toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
