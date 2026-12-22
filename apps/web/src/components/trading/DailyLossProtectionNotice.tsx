"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/**
 * Account-scoped daily-loss protection notice with explicit owner decisions
 * (2026-12-22 engineering directive, requirement A).
 *
 * - Shows the protection state, recorded losses, the cap basis and the
 *   remaining waiting time until the next UTC risk period.
 * - KEEP_PROTECTION records a durable, append-only server acknowledgement
 *   (never a client-only dismissal that hides the warning without changing
 *   the protection state — the verified finding this component fixes).
 * - RESET_AND_RESUME executes only where the server marks it available
 *   (DEMO). For LIVE accounts the server reports
 *   LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW: the button renders as a
 *   non-executing pending-approval notice — there is no client-side bypass.
 * - A failed server decision never implies resumed trading; errors surface
 *   verbatim under the actions.
 */

type ProtectionState = "ACTIVE" | "NOT_TRIGGERED" | "UNAVAILABLE";
type Action = "KEEP_PROTECTION" | "RESET_AND_RESUME";

const liveLedgerExplanations = {
  NO_RECORD: "No independently reviewed reset approval is on file for this risk period.",
  REVIEW_RECORDED: "A review is on file; it does not authorize trading.",
  RECEIPT_RECORDED: "A reset receipt is on file; it does not authorize trading.",
  REVOKED: "The recorded review was revoked.",
  OUTSIDE_REVIEW_WINDOW: "The recorded review is outside its valid risk period.",
  UNVERIFIED: "The review record could not be verified.",
} as const;
type ReviewedLiveResetLedgerStatus = keyof typeof liveLedgerExplanations;

interface ProtectionStatusView {
  supported: true;
  brokerConnectionId: string;
  accountType: "DEMO" | "LIVE";
  riskPeriodDate: string;
  protection: {
    state: ProtectionState;
    unavailabilityReason: string | null;
    measurement: "LIVE_ALLOCATION_GUARD_GROSS" | "RISK_ENGINE_NET" | null;
    recordedLossUsd: string;
    capPercent: string | null;
    capBasisUsd: string | null;
    capUsd: string | null;
    thresholdReached: boolean;
    periodEndIso: string;
    remainingWaitSeconds: number;
    historicalPnlPreserved: true;
  };
  ownerDecisions: {
    keepProtectionAvailable: boolean;
    resetAndResumeAvailable: boolean;
    resetAndResumeRefusal: string | null;
    liveResetAuthorization: {
      mode: "FAIL_CLOSED_PENDING_REVIEW";
      available: false;
      ledgerStatus?: ReviewedLiveResetLedgerStatus;
      outstandingRequirements: string[];
    } | null;
    decisionsToday: number;
    lastAcknowledgement: {
      action: Action;
      decisionAt: string;
      remainingWaitSecondsAtDecision: number;
    } | null;
  };
  concurrentPositionAuthority: {
    accountType: "DEMO" | "LIVE";
    authority: string;
    effectiveCapacity: number | null;
    openPositionCount: number | null;
    missingApproval: string | null;
    effectiveBlockingCode: string | null;
  };
}

const POLL_MS = 60_000;

function readStatus(raw: unknown): ProtectionStatusView | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<ProtectionStatusView>;
  if (s.supported !== true) return null;
  const p = s.protection;
  if (!p || typeof p !== "object") return null;
  if (
    (p.state !== "ACTIVE" && p.state !== "NOT_TRIGGERED" && p.state !== "UNAVAILABLE") ||
    typeof p.recordedLossUsd !== "string" ||
    !/^\d+(\.\d+)?$/.test(p.recordedLossUsd) ||
    typeof p.remainingWaitSeconds !== "number" ||
    p.remainingWaitSeconds < 0 ||
    p.remainingWaitSeconds > 90000 ||
    Number.isNaN(Date.parse(p.periodEndIso)) ||
    p.historicalPnlPreserved !== true
  ) return null;
  const d = s.ownerDecisions;
  if (!d || typeof d !== "object") return null;
  const c = s.concurrentPositionAuthority;
  if (!c || typeof c !== "object") return null;
  return s as ProtectionStatusView;
}

function waitLabel(seconds: number): string {
  if (seconds <= 0) return "less than a minute";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  if (m > 0) return `${m}m`;
  return "less than a minute";
}

export function DailyLossProtectionNotice({
  brokerConnectionId,
  accountType,
}: {
  brokerConnectionId: string;
  accountType: "DEMO" | "LIVE";
}) {
  return (
    <AccountNotice
      key={brokerConnectionId}
      brokerConnectionId={brokerConnectionId}
      accountType={accountType}
    />
  );
}

function AccountNotice({
  brokerConnectionId,
  accountType,
}: {
  brokerConnectionId: string;
  accountType: "DEMO" | "LIVE";
}) {
  const [status, setStatus] = useState<ProtectionStatusView | null>(null);
  const [state, setState] = useState<"checking" | "current" | "unavailable">("checking");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<{ at: string; waitSeconds: number } | null>(null);
  const [resetOutcome, setResetOutcome] = useState<{ at: string; message: string } | null>(null);
  const [resetArmed, setResetArmed] = useState<string | null>(null);
  const requestIdRef = useRef<string | null>(null);

  const nextRequestId = useCallback((): string => {
    // One id per explicit action attempt: retries of the same attempt converge
    // on the server (idempotent); a new attempt generates a fresh id.
    if (requestIdRef.current === null) {
      requestIdRef.current =
        globalThis.crypto?.randomUUID?.() ??
        `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return requestIdRef.current;
  }, []);

  const poll = useCallback(async (): Promise<void> => {
    try {
      const raw = await api.request<unknown>(
        `/trading/daily-loss/protection-status?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      );
      const view = readStatus(raw);
      if (!view || view.accountType !== accountType) {
        setStatus(null);
        setState("unavailable");
        return;
      }
      setStatus(view);
      if (view.protection.state === "ACTIVE" && kept === null) {
        setKept(
          view.ownerDecisions.lastAcknowledgement?.action === "KEEP_PROTECTION"
            ? {
                at: view.ownerDecisions.lastAcknowledgement.decisionAt,
                waitSeconds: view.ownerDecisions.lastAcknowledgement.remainingWaitSecondsAtDecision,
              }
            : null,
        );
      }
      if (view.protection.state !== "ACTIVE") setKept(null);
      if (view.protection.state !== "ACTIVE" || resetOutcome) setResetArmed(null);
      setState("current");
    } catch {
      setStatus(null);
      setState("unavailable");
    }
  }, [accountType, brokerConnectionId, kept, resetOutcome]);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await poll();
      if (!disposed) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [poll]);

  const decide = useCallback(
    async (action: Action) => {
      setBusy(true);
      setError(null);
      try {
        const result = await api.request<{
          recorded?: boolean;
          duplicate?: boolean;
          action?: string;
          decisionAt?: string;
          resetApplied?: boolean;
          reset?: { resetAt: string; message: string };
          status?: unknown;
        } | null>("/trading/daily-loss/protection-decision", {
          method: "POST",
          body: JSON.stringify({
            brokerConnectionId,
            action,
            acknowledged: true,
            requestId: nextRequestId(),
          }),
        });
        if (action === "KEEP_PROTECTION") {
          if (result && (result.recorded || result.duplicate) && result.decisionAt) {
            setKept({ at: result.decisionAt, waitSeconds: status?.protection.remainingWaitSeconds ?? 0 });
          }
        } else if (result?.resetApplied && result.reset?.resetAt) {
          setResetOutcome({ at: result.reset.resetAt, message: result.reset.message });
        }
      } catch (err) {
        // A failed decision never implies kept or resumed trading.
        setError(err instanceof Error ? err.message : "The decision could not be recorded.");
      } finally {
        setBusy(false);
        requestIdRef.current = null; // a new attempt gets a fresh id
      }
    },
    [brokerConnectionId, nextRequestId, status],
  );

  if (state === "checking") {
    return (
      <p role="status" className="ai-live-notices__empty">
        Checking daily-loss protection…
      </p>
    );
  }

  if (state === "unavailable" || !status) {
    return (
      <p role="status" className="ai-live-notices__empty">
        Daily-loss protection status is unverified. This does not establish permission to trade.
      </p>
    );
  }

  const p = status.protection;
  const decisions = status.ownerDecisions;
  const livePendingReview =
    decisions.resetAndResumeRefusal === "LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW";

  const liveLedgerStatus = decisions.liveResetAuthorization?.ledgerStatus;
  const liveLedgerExplanation =
    liveLedgerStatus && Object.prototype.hasOwnProperty.call(liveLedgerExplanations, liveLedgerStatus)
      ? liveLedgerExplanations[liveLedgerStatus]
      : "A separately reviewed LIVE protection-reset approval is required.";

  if (p.state === "NOT_TRIGGERED") {
    return (
      <p role="status" className="ai-live-notices__empty" data-testid="daily-loss-protection-clear">
        {accountType} daily-loss protection is below its threshold.{" "}
        {resetOutcome
          ? `Protection was reset at ${new Date(resetOutcome.at).toLocaleString()}. `
          : ""}
        Other entry checks still apply.
      </p>
    );
  }

  if (p.state === "UNAVAILABLE") {
    return (
      <p role="status" className="ai-live-notices__empty" data-testid="daily-loss-protection-unavailable">
        Daily-loss protection status cannot be proven for this account.{" "}
        {p.unavailabilityReason ?? ""} This does not establish permission to trade.
      </p>
    );
  }

  // ── ACTIVE ──────────────────────────────────────────────────────────────
  const remaining = waitLabel(p.remainingWaitSeconds);
  const measurement =
    p.measurement === "LIVE_ALLOCATION_GUARD_GROSS"
      ? "gross realised losses incl. embedded costs (the allocation guard's charge)"
      : "net realised losing trades (the risk engine's charge)";

  if (resetOutcome) {
    return (
      <div
        role="status"
        className="portfolio-brake-alert portfolio-brake-alert--accepted"
        aria-label="Daily-loss protection reset"
        data-testid="daily-loss-protection-reset"
      >
        <strong>{accountType} daily-loss protection was reset by the owner</strong>
        <p>
          Reset recorded at {new Date(resetOutcome.at).toLocaleString()}. {resetOutcome.message}{" "}
          Historical P&L was preserved.
        </p>
        <p className="portfolio-brake-alert__fine">
          All other risk checks (stop-loss, margin, drawdown, exposure) remain active.{" "}
          {livePendingReview ? "" : ""}
        </p>
      </div>
    );
  }

  if (kept) {
    return (
      <div
        role="status"
        className="ai-live-notices__empty"
        aria-label="Daily-loss protection kept"
        data-testid="daily-loss-protection-kept"
      >
        {accountType} daily-loss protection remains active. Remaining waiting time {remaining}
        ({new Date(p.periodEndIso).toLocaleString(undefined, { timeZoneName: "short" })}).{" "}
        <button type="button" className="btn btn--sm" onClick={() => setKept(null)}>
          View notice
        </button>
      </div>
    );
  }

  return (
    <div
      className="portfolio-brake-alert"
      role="alert"
      aria-label={`${accountType} daily loss protection notice`}
      data-testid="daily-loss-protection-alert"
    >
      <div className="portfolio-brake-alert__header">
        <span className="portfolio-brake-alert__tag">{accountType} · DAILY-LOSS PROTECTION</span>
        <strong>{accountType} daily loss limit reached — new entries paused</strong>
      </div>
      <p>
        Recorded losses: USD {p.recordedLossUsd} of the {p.capPercent}% limit (USD {p.capUsd} on a
        basis of USD {p.capBasisUsd}). Measured as {measurement}.
      </p>
      <p>
        Keeping the protection waits until the next applicable risk period — remaining waiting time{" "}
        {remaining} (until {new Date(p.periodEndIso).toLocaleString(undefined, { timeZoneName: "short" })}).
      </p>
      <p className="portfolio-brake-alert__fine">
        Historical losses and accounting records are preserved. Stop-loss, margin, drawdown and all
        other entry checks remain active.
      </p>
      {status.concurrentPositionAuthority.missingApproval && (
        <p className="portfolio-brake-alert__fine" data-testid="concurrent-position-authority">
          Concurrent positions: {status.concurrentPositionAuthority.authority ===
            "CERTIFIED_SINGLE_POSITION_FALLBACK"
            ? "the certified single-position fallback is in force (1 position)"
            : status.concurrentPositionAuthority.authority}{" "}
          — {status.concurrentPositionAuthority.missingApproval}
        </p>
      )}
      {error && (
        <p className="portfolio-brake-error" role="alert" data-testid="daily-loss-protection-error">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn--sm btn--primary"
          disabled={busy}
          onClick={() => void decide("KEEP_PROTECTION")}
          data-testid="keep-protection"
        >
          {busy ? "Recording…" : "Keep protection"}
        </button>
        {accountType === "DEMO" && decisions.resetAndResumeAvailable ? (
          resetArmed ? (
            <>
              <label className="portfolio-brake-checkbox" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={resetArmed === "armed"}
                  onChange={(e) => setResetArmed(e.target.checked ? "armed" : "seen")}
                  data-testid="reset-acknowledgement"
                />
                <span>
                  I understand this resets the daily-loss protection period and immediately resumes
                  automated trading on this DEMO account. Historical losses stay recorded.
                </span>
              </label>
              <button
                type="button"
                className="btn btn--sm btn--danger"
                disabled={resetArmed !== "armed" || busy}
                onClick={() => void decide("RESET_AND_RESUME")}
                data-testid="reset-and-resume-confirm"
              >
                {busy ? "Resetting…" : "Reset & resume trading"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn--sm btn--danger"
              onClick={() => setResetArmed("seen")}
              data-testid="reset-and-resume"
            >
              Reset & resume trading
            </button>
          )
        ) : livePendingReview ? (
          <span
            className="portfolio-brake-alert__fine"
            data-testid="live-reset-pending-review"
            title={decisions.liveResetAuthorization?.outstandingRequirements.join(" · ")}
          >
            Reset &amp; resume is disabled for LIVE. {liveLedgerExplanation}
          </span>
        ) : null}
      </div>
    </div>
  );
}
