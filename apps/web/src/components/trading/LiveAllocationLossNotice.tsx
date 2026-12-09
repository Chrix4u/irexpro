"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

type LossDiagnostic = {
  observedAt: string;
  periodStart: string;
  periodEnd: string;
  timeZone: string;
  grossRealisedLossUsd: string;
  capPercent: string;
  snapshotCapUsd: string | null;
  snapshotThresholdReached: boolean | null;
  executionAuthority: "NONE";
};

const POLL_MS = 60_000;

function readDiagnostic(response: unknown): LossDiagnostic | null {
  if (!response || typeof response !== "object") return null;
  const d = (response as { allocationLossDiagnostic?: unknown }).allocationLossDiagnostic;
  if (!d || typeof d !== "object") return null;
  const value = d as Partial<LossDiagnostic>;
  const decimal = (s: unknown): s is string =>
    typeof s === "string" && /^\d+(?:\.\d+)?$/.test(s);
  const date = (s: unknown): s is string =>
    typeof s === "string" && Number.isFinite(Date.parse(s));
  if (
    value.executionAuthority !== "NONE" ||
    !date(value.observedAt) ||
    !date(value.periodStart) ||
    !date(value.periodEnd) ||
    Date.parse(value.periodStart) >= Date.parse(value.periodEnd) ||
    Date.parse(value.observedAt) < Date.parse(value.periodStart) ||
    Date.parse(value.observedAt) >= Date.parse(value.periodEnd) ||
    typeof value.timeZone !== "string" ||
    !value.timeZone ||
    !decimal(value.grossRealisedLossUsd) ||
    !decimal(value.capPercent) ||
    !(value.snapshotCapUsd === null || decimal(value.snapshotCapUsd)) ||
    !(value.snapshotThresholdReached === null || typeof value.snapshotThresholdReached === "boolean") ||
    (value.snapshotThresholdReached !== null && value.snapshotCapUsd === null)
  ) return null;
  return value as LossDiagnostic;
}

/** Read-only notification; no acknowledgement can change server risk or session state. */
export function LiveAllocationLossNotice({ brokerConnectionId }: { brokerConnectionId: string }) {
  return <AccountNotice key={brokerConnectionId} brokerConnectionId={brokerConnectionId} />;
}

function AccountNotice({ brokerConnectionId }: { brokerConnectionId: string }) {
  const [snapshot, setSnapshot] = useState<LossDiagnostic | null>(null);
  const [state, setState] = useState<"checking" | "current" | "unavailable">("checking");
  const [acknowledgedPeriod, setAcknowledgedPeriod] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const result = await api.request<unknown>(
          `/execution/account-live-risk-policy?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
        );
        if (disposed) return;
        const diagnostic = readDiagnostic(result);
        if (!diagnostic) {
          setState("unavailable");
        } else if (diagnostic.snapshotThresholdReached === null) {
          // Unknown evidence cannot clear a previously confirmed warning for the same period.
          setSnapshot(previous =>
            previous?.snapshotThresholdReached === true && previous.periodEnd === diagnostic.periodEnd
              ? previous
              : diagnostic,
          );
          setState("unavailable");
        } else {
          setSnapshot(diagnostic);
          if (diagnostic.snapshotThresholdReached === false) setAcknowledgedPeriod(null);
          setState("current");
        }
      } catch {
        if (!disposed) setState("unavailable");
      } finally {
        // Serial polling avoids overlapping requests on a slow connection.
        if (!disposed) timer = setTimeout(() => void poll(), POLL_MS);
      }
    }

    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [brokerConnectionId]);

  const current = state === "current";
  const reached = snapshot?.snapshotThresholdReached === true;
  const acknowledged = reached && acknowledgedPeriod === snapshot?.periodEnd;

  if (current && snapshot?.snapshotThresholdReached === false) {
    return (
      <p role="status" className="ai-live-notices__empty">
        LIVE allocation loss is below its recorded snapshot threshold. Other entry checks still apply.
      </p>
    );
  }

  if (!reached || !snapshot) {
    return (
      <p role="status" className="ai-live-notices__empty">
        {state === "checking"
          ? "Checking LIVE allocation loss protection…"
          : "LIVE allocation loss status is unverified. This does not establish permission to trade."}
      </p>
    );
  }

  return (
    <div className="portfolio-brake-alert" role={acknowledged ? "status" : "alert"}
      aria-label="LIVE daily loss protection notice">
      <strong>LIVE daily loss protection — {acknowledged ? "acknowledged" : "review required"}</strong>
      <p>
        {current ? "Recorded losses have reached the equity-based allocation threshold."
          : "Last available snapshot reached the allocation threshold. Current status is unverified."}
        {" "}USD {snapshot.grossRealisedLossUsd} gross realised losses;
        {" "}USD {snapshot.snapshotCapUsd} snapshot threshold ({snapshot.capPercent}%).
      </p>
      <p>
        Snapshot: {snapshot.observedAt}. Allocation period ends {snapshot.periodEnd}
        {" "}({snapshot.timeZone} database day; timestamps in UTC).
        {" "}An active session does not establish entry eligibility.
      </p>
      <p>Acknowledging this notice does not reset losses, resume trading or change protection.</p>
      {!acknowledged && (
        <button type="button" className="btn btn--sm"
          onClick={() => setAcknowledgedPeriod(snapshot.periodEnd)}>
          Acknowledge — keep protection active
        </button>
      )}
      {" "}<a className="ai-text-link" href="#live-account-risk-policy">Review risk settings</a>
      {acknowledged && <p>Notice acknowledged for this view. Server safeguards are unchanged.</p>}
    </div>
  );
}
