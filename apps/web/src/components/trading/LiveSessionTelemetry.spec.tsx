import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { LiveSessionTelemetry } from "./LiveSessionTelemetry";

const session = { id: "live-session", brokerConnectionId: "live-account", startedAt: "2026-12-10T10:00:00Z" };
const runtime = { trading_session_id: session.id, registered: true, last_run_at: "2026-12-10T10:05:00Z", last_decision: "NO_TRADE", last_publish_failed: false };
const props = { brokerConnectionId: session.brokerConnectionId, sessionKnown: true, session, runtime, refreshFailed: false };

describe("LIVE session telemetry", () => {
  it("reports matching runtime evidence without interpreting it as model admission", () => {
    render(<LiveSessionTelemetry {...props} />);
    const region = screen.getByRole("region", { name: "LIVE session telemetry" });
    expect(region).toHaveTextContent("No trade reported");
    expect(region).toHaveTextContent("2026-12-10T10:05:00.000Z");
    expect(region).toHaveTextContent("Account-specific M1 admission counts and detailed blocker reasons are not supplied");
    expect(region).toHaveTextContent("does not establish an executed trade");
  });

  it("shows the known reason and market-data timestamp only for a verified session", () => {
    const evidence = { ...runtime, last_reason: "confidence_below_threshold", last_market_data_at: "2026-12-10T10:04:00Z" };
    const { rerender } = render(<LiveSessionTelemetry {...props} runtime={evidence} />);
    expect(screen.getByText(/Session model confidence did not meet/)).toBeInTheDocument();
    expect(screen.getByText("2026-12-10T10:04:00.000Z")).toBeInTheDocument();
    rerender(<LiveSessionTelemetry {...props} runtime={evidence} brokerConnectionId="other-account" />);
    expect(screen.queryByText(/Session model confidence did not meet/)).not.toBeInTheDocument();
    expect(screen.queryByText("2026-12-10T10:04:00.000Z")).not.toBeInTheDocument();
    rerender(<LiveSessionTelemetry {...props} runtime={evidence} refreshFailed />);
    expect(screen.queryByText(/Session model confidence did not meet/)).not.toBeInTheDocument();
  });

  it("does not display arbitrary or inconsistent reasons and future market timestamps", () => {
    const { rerender } = render(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_reason: "unexpected_internal_message", last_market_data_at: "2026-12-10T10:06:00Z" }} />);
    expect(screen.queryByText(/unexpected_internal_message/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Session market data through/)).not.toBeInTheDocument();
    rerender(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_reason: "confidence_threshold_passed" }} />);
    expect(screen.queryByText(/Session model confidence passed/)).not.toBeInTheDocument();
    rerender(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_decision: "NO_NEW_MARKET_DATA", last_reason: "market_data_unchanged" }} />);
    expect(screen.getByText(/no new market-data revision/)).toBeInTheDocument();
  });

  it("never treats a published signal as a fill", () => {
    render(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_decision: "SIGNAL_PUBLISHED" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Signal published (not a confirmed fill)");
  });

  it("does not transfer prior account or prior session evidence", () => {
    const { rerender } = render(<LiveSessionTelemetry {...props} />);
    rerender(<LiveSessionTelemetry {...props} brokerConnectionId="other-account" />);
    expect(screen.getByRole("status")).toHaveTextContent("No verified session runtime outcome");
    expect(screen.queryByText("2026-12-10T10:05:00.000Z")).not.toBeInTheDocument();
    rerender(<LiveSessionTelemetry {...props} session={{ ...session, id: "new-session" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("No verified session runtime outcome");
  });

  it("withholds stale results after a failed read or an unverified session", () => {
    const { rerender } = render(<LiveSessionTelemetry {...props} refreshFailed />);
    expect(screen.getByRole("status")).toHaveTextContent("No verified session runtime outcome");
    rerender(<LiveSessionTelemetry {...props} sessionKnown={false} />);
    expect(screen.getByRole("status")).toHaveTextContent("No verified session runtime outcome");
  });

  it("does not present a run predating the session", () => {
    render(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_run_at: "2026-12-10T09:59:00Z" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("No verified session runtime outcome");
  });

  it("keeps an unknown outcome distinct from an error or a fill", () => {
    render(<LiveSessionTelemetry {...props} runtime={{ ...runtime, last_decision: "toString" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Other reported runtime outcome");
  });
});
