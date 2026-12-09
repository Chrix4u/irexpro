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
    expect(alert).toHaveTextContent("USD 12.5 gross realised losses");
    expect(alert).toHaveTextContent("USD 10 snapshot threshold");
    expect(alert).toHaveTextContent("2026-01-11T05:00:00.000Z");
    expect(screen.getByRole("link", { name: "Review risk settings" })).toHaveAttribute(
      "href", "#live-account-risk-policy",
    );
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge — keep protection active" }));
    expect(screen.getByRole("status", { name: "LIVE daily loss protection notice" }))
      .toHaveTextContent("Server safeguards are unchanged");
    expect(request.mock.calls).toEqual([
      ["/execution/account-live-risk-policy?brokerConnectionId=account-a"],
    ]);
  });

  it("refreshes and requests acknowledgement again in a new allocation period", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      observedAt: "2026-01-11T06:00:00.000Z",
      periodStart: "2026-01-11T05:00:00.000Z",
      periodEnd: "2026-01-12T05:00:00.000Z",
    }));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge — keep protection active" }));
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("2026-01-12T05:00:00.000Z");
    expect(screen.getByRole("button", { name: "Acknowledge — keep protection active" })).toBeEnabled();
  });

  it("preserves a confirmed notice when the next equity snapshot is unverified", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      snapshotCapUsd: null, snapshotThresholdReached: null,
    }));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Current status is unverified");
    expect(screen.getByRole("alert")).toHaveTextContent("USD 10 snapshot threshold");
  });

  it("does not clear a confirmed notice on a failed poll", async () => {
    request.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error("unavailable"));
    render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    await act(async () => { jest.advanceTimersByTime(60_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Last available snapshot reached");
  });

  it("does not carry acknowledgement or data across account switches", async () => {
    request.mockResolvedValueOnce(response()).mockResolvedValueOnce(response({
      grossRealisedLossUsd: "20",
    }));
    const { rerender } = render(<LiveAllocationLossNotice brokerConnectionId="account-a" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge — keep protection active" }));
    rerender(<LiveAllocationLossNotice brokerConnectionId="account-b" />);
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent("USD 20 gross realised losses");
    expect(screen.getByRole("alert")).not.toHaveTextContent("USD 12.5 gross realised losses");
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
