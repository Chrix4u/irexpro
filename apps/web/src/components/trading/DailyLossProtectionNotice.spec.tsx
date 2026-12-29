import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { DailyLossProtectionNotice } from "./DailyLossProtectionNotice";

jest.mock("@/lib/api", () => ({ api: { request: jest.fn() } }));
const request = api.request as jest.Mock;

const NOW = Date.parse("2026-12-22T18:30:00.000Z");

jest.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (this: Date) {
  return this.toISOString();
});

function statusResponse(overrides: Record<string, unknown> = {}) {
  return {
    supported: true,
    brokerConnectionId: "account-a",
    logicalAccountKey: "pepperstone-ctrader|live-123001",
    accountCurrency: "USD",
    accountType: "LIVE",
    riskPeriodDate: "2026-12-22",
    protection: {
      state: "ACTIVE",
      unavailabilityReason: null,
      measurement: "LIVE_ALLOCATION_GUARD_GROSS",
      recordedLossUsd: "420",
      capPercent: "4",
      capBasisUsd: "10000",
      capUsd: "400",
      thresholdReached: true,
      periodStartIso: "2026-12-22T00:00:00.000Z",
      periodEndIso: "2026-12-23T00:00:00.000Z",
      remainingWaitSeconds: 19800,
      historicalPnlPreserved: true,
    },
    ownerDecisions: {
      keepProtectionAvailable: true,
      resetAndResumeAvailable: false,
      resetAndResumeRefusal: "LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW",
      liveResetAuthorization: {
        mode: "FAIL_CLOSED_PENDING_REVIEW",
        available: false,
        outstandingRequirements: [
          "An explicit, independently reviewed LIVE protection-reset approval for this exact account",
        ],
      },
      decisionsToday: 0,
      lastAcknowledgement: null,
    },
    concurrentPositionAuthority: {
      accountType: "LIVE",
      authority: "CERTIFIED_SINGLE_POSITION_FALLBACK",
      effectiveCapacity: 1,
      capacitySemantics: "…",
      openPositionCount: 1,
      approvedPolicyPresent: false,
      missingApproval:
        "No account-specific approved LIVE risk policy exists for this account. Widening concurrency above 1 requires the independently reviewed ADMIN_REVIEW approval path (owner self-service can never widen it).",
      effectiveBlockingCode: "ALLOCATION_LIVE_MICRO_ONE_POSITION",
    },
    ...overrides,
  };
}

function pollCalledTimes() {
  return request.mock.calls.filter(
    ([path]) => typeof path === "string" && path.startsWith("/trading/daily-loss/protection-status"),
  ).length;
}

function decisionCalls() {
  return request.mock.calls.filter(
    ([path]) => typeof path === "string" && path === "/trading/daily-loss/protection-decision",
  );
}

function resetCalls() {
  return request.mock.calls.filter(([path]) => path === "/trading/daily-loss/protection-reset");
}

Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute("open", ""); } },
  close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute("open"); } },
});

describe("DailyLossProtectionNotice (directive requirement A)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(NOW));
    request.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("only enables the paired risk-card layout when LIVE policy content exists", async () => {
    request.mockImplementation((path: string) => Promise.resolve(
      path.includes("protection-settings?") ? { mode: "AUTOMATIC_PROTECTION" } : statusResponse(),
    ));
    const { rerender } = render(<DailyLossProtectionNotice accountType="DEMO" brokerConnectionId="account-a" />);
    await act(async () => {});
    const group = screen.getByRole("region", { name: "Risk settings" });
    expect(group.querySelector(".risk-settings__cards")).not.toHaveClass("risk-settings__cards--paired");
    rerender(<DailyLossProtectionNotice accountType="LIVE" brokerConnectionId="account-a"
      livePolicySettings={<div className="risk-settings__row">Mock LIVE policy</div>} />);
    await act(async () => {});
    const liveGroup = screen.getByRole("region", { name: "Risk settings" });
    expect(liveGroup.querySelector(".risk-settings__cards")).toHaveClass("risk-settings__cards--paired");
    expect(liveGroup.querySelectorAll(".risk-settings__row")).toHaveLength(2);
  });

  it("shows only the selected mode until the owner opens Edit", async () => {
    request.mockImplementation((path: string) => Promise.resolve(
      path.includes("protection-settings?") ? { mode: "AUTOMATIC_PROTECTION" } : statusResponse(),
    ));
    render(<DailyLossProtectionNotice accountType="LIVE" brokerConnectionId="account-a" />);
    await act(async () => {});
    expect(screen.getByRole("status", { name: "Saved protection mode" })).toHaveTextContent("Automatic Protection");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit daily-loss protection" }));
    const dialog = screen.getByRole("dialog", { name: "Daily-loss protection" });
    expect(dialog).toContainElement(screen.getByRole("radio", { name: "Automatic Protection" }));
    fireEvent.click(screen.getByRole("radio", { name: "Disabled" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Saved protection mode" })).toHaveTextContent("Automatic Protection");
  });

  it("shows the saved mode separately and cancel clears typed confirmation without a write", async () => {
    request.mockImplementation((path: string) => Promise.resolve(
      path.includes("protection-settings?") ? { mode: "AUTOMATIC_PROTECTION" } : statusResponse(),
    ));
    render(<DailyLossProtectionNotice accountType="LIVE" brokerConnectionId="account-a" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit daily-loss protection" }));
    const owner = await screen.findByRole("radio", { name: /Owner Decision/ });
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    fireEvent.click(owner);
    expect(screen.getByRole("status", { name: "Saved protection mode" })).toHaveTextContent("Automatic Protection");
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel changes" }));
    expect(screen.getByRole("radio", { name: /Automatic Protection/ })).toBeChecked();
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    fireEvent.click(owner);
    expect(screen.getByLabelText("Current password")).toHaveValue("");
    expect(request.mock.calls.some(([path]) => path === "/trading/daily-loss/protection-settings")).toBe(false);
  });

  it("saves an authenticated mode only for the selected connection", async () => {
    request.mockImplementation((path: string) => Promise.resolve(
      path === "/trading/daily-loss/protection-settings" ? { mode: "DISABLED" } :
      path.includes("protection-settings?") ? { mode: "AUTOMATIC_PROTECTION" } : statusResponse(),
    ));
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit daily-loss protection" }));
    fireEvent.click(screen.getByRole("radio", { name: /Disabled/ }));
    expect(screen.getByText(/does not start trading or resume an already paused session/)).toBeInTheDocument();
    expect(screen.getByText(/Maximum drawdown, broker requirements/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    fireEvent.click(screen.getByLabelText("I confirm this mode change."));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save protection mode" })); });
    const calls = request.mock.calls.filter(([path]) => path === "/trading/daily-loss/protection-settings");
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0][1].body)).toEqual({
      brokerConnectionId: "account-a", mode: "DISABLED", acknowledged: true,
      confirmationPassword: "fixture-password",
    });
    expect(screen.getByRole("status", { name: "Saved protection mode" })).toHaveTextContent("Disabled");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(decisionCalls()).toHaveLength(0);
  });

  it("does not apply a delayed LIVE settings response to the newly selected DEMO account", async () => {
    let complete!: (value: { mode: string }) => void;
    request.mockImplementation((path: string) => {
      if (path === "/trading/daily-loss/protection-settings") return new Promise(resolve => { complete = resolve; });
      const demo = path.endsWith("account-b");
      return Promise.resolve(path.includes("protection-settings?")
        ? { mode: demo ? "OWNER_DECISION" : "AUTOMATIC_PROTECTION" }
        : statusResponse(demo ? { accountType: "DEMO", brokerConnectionId: "account-b" } : {}));
    });
    const { rerender } = render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit daily-loss protection" }));
    fireEvent.click(screen.getByRole("radio", { name: /Disabled/ }));
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    fireEvent.click(screen.getByLabelText("I confirm this mode change."));
    fireEvent.click(screen.getByRole("button", { name: "Save protection mode" }));
    rerender(<DailyLossProtectionNotice brokerConnectionId="account-b" accountType="DEMO" />);
    await act(async () => { complete({ mode: "DISABLED" }); });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit daily-loss protection" }));
    expect(screen.getByRole("group", { name: "DEMO daily-loss protection mode" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Owner Decision/ })).toBeChecked();
    expect(screen.getByRole("status", { name: "Saved protection mode" })).not.toHaveTextContent("Saved mode: Disabled.");
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
  });

  it("shows a quiet line below the threshold (NOT_TRIGGERED)", async () => {
    request.mockResolvedValue(
      statusResponse({
        accountType: "DEMO",
        protection: {
          state: "NOT_TRIGGERED",
          recordedLossUsd: "20",
          capUsd: "500",
          capPercent: "5",
          capBasisUsd: "10000",
          thresholdReached: false,
          measurement: "RISK_ENGINE_NET",
          periodEndIso: "2026-12-23T00:00:00.000Z",
          remainingWaitSeconds: 19800,
          historicalPnlPreserved: true,
        },
        ownerDecisions: {
          keepProtectionAvailable: false,
          resetAndResumeAvailable: false,
          resetAndResumeRefusal: "PROTECTION_NOT_TRIGGERED",
          liveResetAuthorization: null,
          decisionsToday: 0,
          lastAcknowledgement: null,
        },
        concurrentPositionAuthority: {
          accountType: "DEMO",
          authority: "DEMO_CAPITAL_ALLOCATION",
          effectiveCapacity: null,
          openPositionCount: 0,
          missingApproval: null,
          effectiveBlockingCode: null,
        },
      }),
    );
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="DEMO" />);
    await act(async () => {});
    expect(screen.getByTestId("daily-loss-protection-clear")).toHaveTextContent(
      /is not blocking new entries/,
    );
  });

  it("shows the triggered protection facts with the remaining waiting time (LIVE)", async () => {
    request.mockResolvedValue(statusResponse());
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    const alert = screen.getByRole("alert", {
      name: "LIVE daily loss protection notice",
    });
    expect(alert).toHaveTextContent("USD 420");
    expect(alert).toHaveTextContent("USD 400");
    expect(alert).toHaveTextContent("5h 30m");
    expect(alert).toHaveTextContent(/Historical losses and accounting records are preserved/);
    // Investigation transparency: the missing LIVE policy surfaces verbatim.
    expect(screen.getByTestId("concurrent-position-authority")).toHaveTextContent(
      /No account-specific approved LIVE risk policy exists/,
    );
    expect(screen.getByTestId("concurrent-position-authority")).toHaveTextContent(
      /certified single-position fallback/,
    );
  });

  it("Keep protection records a durable server acknowledgement — never a client-only dismissal", async () => {
    request.mockImplementation((path: string) => {
      if (path === "/trading/daily-loss/protection-decision") {
        return Promise.resolve({
          recorded: true,
          duplicate: false,
          action: "KEEP_PROTECTION",
          decisionAt: "2026-12-22T18:31:00.000Z",
          resetApplied: false,
        });
      }
      return Promise.resolve(statusResponse());
    });
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId("keep-protection"));
    });
    expect(decisionCalls()).toHaveLength(1);
    const [, options] = decisionCalls()[0] as [string, { method: string; body: string }];
    expect(options.method).toBe("POST");
    const body = JSON.parse(options.body) as {
      brokerConnectionId: string;
      action: string;
      acknowledged: boolean;
      requestId: string;
    };
    expect(body.brokerConnectionId).toBe("account-a");
    expect(body.action).toBe("KEEP_PROTECTION");
    expect(resetCalls()).toHaveLength(0);
    expect(body.acknowledged).toBe(true);
    expect(body.requestId).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
    // Server confirmation is required before the kept view appears.
    expect(
      await screen.findByTestId("daily-loss-protection-kept"),
    ).toHaveTextContent("LIVE daily-loss protection remains active");
    expect(screen.getByTestId("daily-loss-protection-kept")).toHaveTextContent(
      "Remaining waiting time 5h 30m",
    );
    // View notice reveals the full alert again.
    fireEvent.click(screen.getByRole("button", { name: "View notice" }));
    expect(
      screen.getByRole("alert", { name: "LIVE daily loss protection notice" }),
    ).toHaveTextContent("USD 420");
  });

  it("LIVE Reset & Resume obeys server denial (no POST)", async () => {
    request.mockResolvedValue(statusResponse());
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    const pending = screen.getByTestId("reset-and-resume-refusal");
    expect(pending).toHaveTextContent(/LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW/);
    expect(screen.getByTestId("reset-and-resume")).toBeDisabled();
    expect(resetCalls()).toHaveLength(0);
    expect(decisionCalls()).toHaveLength(0);
  });

  it("eligible LIVE opens an owner step-up dialog and retries with the same request ID", async () => {
    const approved = statusResponse({
      ownerDecisions: {
        keepProtectionAvailable: true, resetAndResumeAvailable: true, resetAndResumeRefusal: null,
        liveResetAuthorization: { mode: "APPROVED_REVIEW_ACTIVE", available: true,
          approvalReference: "review-123", additionalRiskBudgetUsd: "50",
          expiresAt: "2026-12-22T23:00:00Z", outstandingRequirements: [] },
        decisionsToday: 0, lastAcknowledgement: null,
      },
    });
    request.mockImplementation((path: string) => path === "/trading/daily-loss/protection-reset"
      ? Promise.reject(new Error("Network unavailable")) : Promise.resolve(approved));
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId("reset-and-resume"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).not.toHaveTextContent("review-123");
    expect(dialog).toHaveTextContent("USD 420");
    expect(screen.getByTestId("reset-and-resume-confirm")).toBeDisabled();
    fireEvent.click(screen.getByTestId("reset-acknowledgement"));
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    await act(async () => { fireEvent.click(screen.getByTestId("reset-and-resume-confirm")); });
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    await act(async () => { fireEvent.click(screen.getByTestId("reset-and-resume-confirm")); });
    expect(resetCalls()).toHaveLength(2);
    expect(JSON.parse(resetCalls()[0][1].body)).toEqual(JSON.parse(resetCalls()[1][1].body));
  });

  it("DEMO Reset & Resume requires the explicit acknowledgement then displays the reset outcome", async () => {
    const demoStatus = statusResponse({
      accountType: "DEMO",
      protection: {
        state: "ACTIVE",
        measurement: "RISK_ENGINE_NET",
        recordedLossUsd: "620",
        capPercent: "5",
        capBasisUsd: "10000",
        capUsd: "500",
        thresholdReached: true,
        periodStartIso: "2026-12-22T00:00:00.000Z",
        periodEndIso: "2026-12-23T00:00:00.000Z",
        remainingWaitSeconds: 19800,
        historicalPnlPreserved: true,
      },
      ownerDecisions: {
        keepProtectionAvailable: true,
        resetAndResumeAvailable: true,
        resetAndResumeRefusal: null,
        liveResetAuthorization: null,
        decisionsToday: 0,
        lastAcknowledgement: null,
      },
      concurrentPositionAuthority: {
        accountType: "DEMO",
        authority: "DEMO_CAPITAL_ALLOCATION",
        effectiveCapacity: null,
        openPositionCount: 2,
        missingApproval: null,
        effectiveBlockingCode: null,
      },
    });
    request.mockImplementation((path: string) => {
      if (path === "/trading/daily-loss/protection-reset") {
        return Promise.resolve({
          recorded: true,
          duplicate: false,
          action: "RESET_AND_RESUME",
          decisionAt: "2026-12-22T19:30:00.000Z",
          resetApplied: true,
          reset: {
            resetAt: "2026-12-22T19:30:00.000Z",
            resetCount: 1,
            message: "Risk protection was reset from this moment.",
          },
        });
      }
      return Promise.resolve(demoStatus);
    });
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="DEMO" />);
    await act(async () => {});
    // Arm the flow, then confirm the checkbox gates the confirm button.
    fireEvent.click(screen.getByTestId("reset-and-resume"));
    const confirm = screen.getByTestId("reset-and-resume-confirm");
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByTestId("reset-acknowledgement"));
    expect(screen.getByTestId("reset-and-resume-confirm")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "fixture-password" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("reset-and-resume-confirm"));
    });
    expect(screen.getByTestId("daily-loss-protection-reset")).toBeInTheDocument();
    expect(screen.getByTestId("daily-loss-protection-reset")).toHaveTextContent(
      /Historical P&L was preserved/,
    );
    const body = JSON.parse(resetCalls()[0][1].body) as { action: string; acknowledged: boolean };
    expect(body).not.toHaveProperty("action");
    expect(decisionCalls()).toHaveLength(0);
    expect(body.acknowledged).toBe(true);
    expect(body).toHaveProperty("confirmationPassword", "fixture-password");
  });

  it("a failed server decision surfaces the error and never implies resumed trading", async () => {
    request.mockImplementation((path: string) => {
      if (path === "/trading/daily-loss/protection-decision") {
        return Promise.reject(
          new Error("LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW: not available for LIVE"),
        );
      }
      return Promise.resolve(statusResponse());
    });
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId("keep-protection"));
    });
    expect(screen.getByTestId("daily-loss-protection-error")).toHaveTextContent(
      /could not be recorded|LIVE_PROTECTION_RESET/,
    );
    // The protection alert is still fully visible (never hidden by a failure).
    expect(
      screen.getByRole("alert", { name: "LIVE daily loss protection notice" }),
    ).toBeInTheDocument();
    expect(pollCalledTimes()).toBeGreaterThan(0);
  });

  it("refuses a response with a mismatched account type", async () => {
    request.mockResolvedValue(statusResponse({ accountType: "DEMO" }));
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="LIVE" />);
    await act(async () => {});
    expect(screen.queryByTestId("reset-and-resume")).not.toBeInTheDocument();
    expect(decisionCalls()).toHaveLength(0);
  });

  it("unprovable status stays honest (never a permission claim)", async () => {
    request.mockResolvedValue(
      statusResponse({
        accountType: "DEMO",
        protection: {
          state: "UNAVAILABLE",
          unavailabilityReason: "No provable session opening balance or durable day baseline is available for the cap basis.",
          measurement: null,
          recordedLossUsd: "0",
          capPercent: null,
          capBasisUsd: null,
          capUsd: null,
          thresholdReached: false,
          periodEndIso: "2026-12-23T00:00:00.000Z",
          remainingWaitSeconds: 19800,
          historicalPnlPreserved: true,
        },
      }),
    );
    render(<DailyLossProtectionNotice brokerConnectionId="account-a" accountType="DEMO" />);
    await act(async () => {});
    expect(screen.getByTestId("daily-loss-protection-unavailable")).toHaveTextContent(
      /cannot be proven/,
    );
  });
});
