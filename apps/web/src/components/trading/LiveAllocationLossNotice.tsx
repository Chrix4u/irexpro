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
  const [decision, setDecision] = useState<{ periodEnd: string; action: "keep" | "dismiss" } | null>(null);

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
          if (diagnostic.snapshotThresholdReached === false) setDecision(null);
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
  const acknowledged = reached && decision?.periodEnd === snapshot?.periodEnd;
  const dismissed = acknowledged && decision?.action === "dismiss";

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

  if (dismissed && current) {
    return (
      <div role="status" className="ai-live-notices__empty"
        aria-label="LIVE daily loss protection notice">
        LIVE loss protection remains active.{" "}
        <button type="button" className="btn btn--sm" onClick={() => setDecision(null)}>
          View notice
        </button>
      </div>
    );
  }

  return (
    <div className="portfolio-brake-alert" role={acknowledged && current ? "status" : "alert"}
      aria-label="LIVE daily loss protection notice">
      <strong>{acknowledged && current ? "LIVE loss protection kept active" : "LIVE daily loss limit reached"}</strong>
      <p>
        {current ? "Recorded losses:" : "Current status is unverified. Last recorded losses:"}
        {" "}USD {snapshot.grossRealisedLossUsd}. Limit: USD {snapshot.snapshotCapUsd} ({snapshot.capPercent}%).
      </p>
      <p>New entries remain subject to the server's daily loss protection.</p>
      {(!acknowledged || !current) && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn--sm btn--primary"
            onClick={() => setDecision({ periodEnd: snapshot.periodEnd, action: "keep" })}>
            Keep protection
          </button>
          <button type="button" className="btn btn--sm"
            onClick={() => setDecision({ periodEnd: snapshot.periodEnd, action: "dismiss" })}>
            Dismiss notice
          </button>
        </div>
      )}
      {acknowledged && current && (
        <button type="button" className="btn btn--sm" onClick={() => setDecision(null)}>
          View notice
        </button>
      )}
    </div>
  );
}
