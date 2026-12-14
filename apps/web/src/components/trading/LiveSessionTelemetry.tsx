"use client";

/** Presentation-only: the session runtime is not the global M1 scheduler. */
type SessionScope = {
  id: string;
  brokerConnectionId: string;
  startedAt: string;
};
type RuntimeEvidence = {
  trading_session_id: string;
  registered: boolean;
  last_run_at: string | null;
  last_decision: string | null;
  last_reason?: string | null;
  last_market_data_at?: string | null;
  last_publish_failed: boolean;
};
interface Props {
  brokerConnectionId: string;
  sessionKnown: boolean;
  session: SessionScope | null;
  runtime: RuntimeEvidence | null;
  refreshFailed: boolean;
}
const reportedDecision: Record<string, string> = {
  NO_TRADE: "No trade reported",
  NO_NEW_MARKET_DATA: "No new market data reported",
  BLOCKED: "Entry blocked in session runtime",
  ERROR: "Runtime reported an error",
  SIGNAL_PUBLISHED: "Signal published (not a confirmed fill)",
};
/** Interpret only the scheduler's known, outcome-consistent reason codes. */
function sessionReason(runtime: RuntimeEvidence): string | null {
  if (runtime.last_decision === "NO_TRADE" && runtime.last_reason === "confidence_below_threshold") {
    return "Session model confidence did not meet its entry threshold.";
  }
  if (runtime.last_decision === "NO_NEW_MARKET_DATA" && runtime.last_reason === "market_data_unchanged") {
    return "Session runtime reported no new market-data revision.";
  }
  if (runtime.last_decision === "SIGNAL_PUBLISHED" && runtime.last_reason === "confidence_threshold_passed") {
    return "Session model confidence passed; downstream execution is not established.";
  }
  if (runtime.last_decision === "ERROR") return "Session runtime reported a processing error.";
  return null;
}

export function LiveSessionTelemetry({
  brokerConnectionId, sessionKnown, session, runtime, refreshFailed,
}: Props) {
  const scoped = sessionKnown && session?.brokerConnectionId === brokerConnectionId;
  const lastRun = runtime?.last_run_at ? Date.parse(runtime.last_run_at) : NaN;
  const started = session ? Date.parse(session.startedAt) : NaN;
  const verified = scoped && !refreshFailed && runtime?.registered === true &&
    runtime.trading_session_id === session?.id &&
    Number.isFinite(lastRun) && Number.isFinite(started) && lastRun >= started;
  const decision = verified && runtime?.last_decision
    ? (Object.prototype.hasOwnProperty.call(reportedDecision, runtime.last_decision)
      ? reportedDecision[runtime.last_decision] : "Other reported runtime outcome")
    : "No verified session runtime outcome";
  const reason = verified && runtime ? sessionReason(runtime) : null;
  const marketAt = verified && runtime?.last_market_data_at ? Date.parse(runtime.last_market_data_at) : NaN;
  const marketTimeVerified = Number.isFinite(marketAt) && marketAt <= lastRun;
  return (
    <section className="ai-control-card__diagnosis" aria-label="LIVE session telemetry">
      <strong>LIVE · Session telemetry</strong>
      <small role="status">{decision}</small>
      {verified && runtime?.last_run_at ? (
        <small>Last reported evaluation: <time dateTime={runtime.last_run_at}>{new Date(lastRun).toISOString()}</time></small>
      ) : (
        <small>Current account runtime evidence is unavailable or has not been verified.</small>
      )}
      {reason && <small>Session runtime reason: {reason}</small>}
      {marketTimeVerified && runtime?.last_market_data_at && (
        <small>Session market data through: <time dateTime={runtime.last_market_data_at}>{new Date(marketAt).toISOString()}</time></small>
      )}
      {verified && runtime?.last_publish_failed === true ? (
        <small className="ai-control-card__diagnosis-alert">Last signal publication reported a failure.</small>
      ) : null}
      <small>
        Session telemetry may differ from the shared market scanner. Account-specific M1
        admission counts and detailed blocker reasons are not supplied by this view.
        An active session or a published signal does not establish an executed trade.
      </small>
    </section>
  );
}
