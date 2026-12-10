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
