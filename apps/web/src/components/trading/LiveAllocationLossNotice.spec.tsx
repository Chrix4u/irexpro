import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { api } from "@/lib/api";
import { LiveAllocationLossNotice } from "./LiveAllocationLossNotice";

jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
const request = api.request as jest.Mock;

function response(overrides: Record<string, unknown> = {}) {
  return {
    allocationLossDiagnostic: {
      observedAt: "2026-01-10T21:00:00.000Z",
      periodStart: "2026-01-10T05:00:00.000Z",
      periodEnd: "2026-01-11T05:00:00.000Z",
      timeZone: "America/Toronto",
      grossRealisedLossUsd: "12.5",
      capPercent: "4",
      snapshotCapUsd: "10",
      snapshotThresholdReached: true,
      executionAuthority: "NONE",
      ...overrides,
    },
  };
}

describe("LIVE allocation loss notification", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    request.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("requires review and acknowledges without changing execution", async () => {
    request.mockResolvedValue(response());
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    const alert = screen.getByRole("alert", { name: "LIVE daily loss protection notice" });
    expect(alert).toHaveTextContent("USD 12.5");
    expect(alert).toHaveTextContent("Limit: USD 10");
    expect(alert).not.toHaveTextContent("2026-01-11T05:00:00.000Z");
    expect(screen.queryByRole("link", { name: "Review risk settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss notice" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Keep protection" }));
    expect(screen.getByRole("status", { name: "LIVE daily loss protection notice" }))
      .toHaveTextContent("LIVE loss protection kept active");
    expect(request.mock.calls).toEqual([
      ["/execution/account-live-risk-policy?brokerConnectionId=account-a"],
    ]);
  });

  it("dismisses details without clearing protection or making a write request", async () => {
    request.mockResolvedValue(response());
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("LIVE loss protection remains active");
    expect(screen.queryByText(/USD 12.5/)).not.toBeInTheDocument();
    expect(request.mock.calls).toEqual([
      ["/execution/account-live-risk-policy?brokerConnectionId=account-a"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "View notice" }));
    expect(screen.getByRole("alert")).toHaveTextContent("USD 12.5");
  });

  it("shows stale evidence again after a dismissed warning", async () => {
    request.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error("unavailable"));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Current status is unverified");
    expect(screen.getByRole("alert")).toHaveTextContent("Limit: USD 10");
  });

  it("refreshes and requests acknowledgement again in a new allocation period", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      observedAt: "2026-01-11T06:00:00.000Z",
      periodStart: "2026-01-11T05:00:00.000Z",
      periodEnd: "2026-01-12T05:00:00.000Z",
    }));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Keep protection" }));
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("LIVE daily loss limit reached");
    expect(screen.getByRole("button", { name: "Keep protection" })).toBeEnabled();
  });

  it("preserves a confirmed notice when the next equity snapshot is unverified", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      snapshotCapUsd: null, snapshotThresholdReached: null,
    }));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Current status is unverified");
    expect(screen.getByRole("alert")).toHaveTextContent("Limit: USD 10");
  });

  it("does not clear a confirmed notice on a failed poll", async () => {
    request.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error("unavailable"));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Current status is unverified");
  });

  it("does not carry acknowledgement or data across account switches", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      grossRealisedLossUsd: "20",
    }));
    const { rerender } = render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Keep protection" }));
    rerender(<LiveAllocationLossNotice brokerConnectionId="account-b" />);
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent("USD 20");
    expect(screen.getByRole("alert")).not.toHaveTextContent("USD 12.5");
    expect(request).toHaveBeenLastCalledWith(
      "/execution/account-live-risk-policy?brokerConnectionId=account-b",
    );
  });

  it("reports unavailable evidence rather than inferring permission on older servers", async () => {
    request.mockResolvedValue({});
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    expect(screen.getByRole("status")).toHaveTextContent("status is unverified");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not equate a below-threshold snapshot with admission", async () => {
    request.mockResolvedValue(response({
      grossRealisedLossUsd: "2", snapshotThresholdReached: false,
    }));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    expect(screen.getByRole("status")).toHaveTextContent("Other entry checks still apply");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
