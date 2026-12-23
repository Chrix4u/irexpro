"use client";

import { useCallback, useEffect, useRef, useState, useId, type FormEvent } from "react";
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
 * - RESET_AND_RESUME follows account-scoped server availability and requires explicit acknowledgement.
 * - A failed server decision never implies resumed trading; errors surface
 *   verbatim under the actions.
 */

type ProtectionState = "ACTIVE" | "NOT_TRIGGERED" | "UNAVAILABLE";
type Action = "KEEP_PROTECTION" | "RESET_AND_RESUME";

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
    liveApprovalRequestAvailable?: boolean;
    resetAndResumeAvailable: boolean;
    resetAndResumeRefusal: string | null;
    liveResetAuthorization: {
      mode: "FAIL_CLOSED_PENDING_REVIEW";
      available: false;
      outstandingRequirements: string[];
    } | {
      mode: "APPROVED_REVIEW_ACTIVE";
      available: true;
      approvalReference: string;
      additionalRiskBudgetUsd: string;
      expiresAt: string;
      outstandingRequirements: [];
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
  const [liveReviewOpen, setLiveReviewOpen] = useState(false);
  const liveApprovalAttempt = useRef<{ key: string; id: string } | null>(null);
  const requestIdRef = useRef<Partial<Record<Action, string>>>({});
  const inFlight = useRef(false);
  const dialogId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const nextRequestId = useCallback((action: Action): string => {
    // One id per explicit action attempt: retries of the same attempt converge
    // on the server (idempotent); a new attempt generates a fresh id.
    if (!requestIdRef.current[action]) {
      requestIdRef.current[action] =
        globalThis.crypto?.randomUUID?.() ??
        `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return requestIdRef.current[action]!;
  }, []);

  const poll = useCallback(async (): Promise<void> => {
    try {
      const raw = await api.request<unknown>(
        `/trading/daily-loss/protection-status?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      );
      const view = readStatus(raw);
      if (!view || view.accountType !== accountType || view.brokerConnectionId !== brokerConnectionId) {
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
      if (view.protection.state !== "ACTIVE" || !view.ownerDecisions.resetAndResumeAvailable || resetOutcome) setResetArmed(null);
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
      if (inFlight.current || status?.protection.state !== "ACTIVE") return;
      if (action === "KEEP_PROTECTION" && !status.ownerDecisions.keepProtectionAvailable) return;
      if (action === "RESET_AND_RESUME" && (resetArmed !== "armed" || !status.ownerDecisions.resetAndResumeAvailable ||
          (accountType === "LIVE" && (status.ownerDecisions.liveResetAuthorization?.available !== true ||
           Date.parse(status.ownerDecisions.liveResetAuthorization.expiresAt) <= Date.now())))) return;
      inFlight.current = true;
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
            requestId: nextRequestId(action),
          }),
        });
        if (result?.recorded || result?.duplicate || result?.resetApplied) delete requestIdRef.current[action];
        if (action === "KEEP_PROTECTION") {
          if (result && (result.recorded || result.duplicate) && result.decisionAt) {
            setKept({ at: result.decisionAt, waitSeconds: status?.protection.remainingWaitSeconds ?? 0 });
          }
        } else if (result?.resetApplied && result.reset?.resetAt) {
          setResetOutcome({ at: result.reset.resetAt, message: result.reset.message });
          setResetArmed(null);
        }
      } catch (err) {
        // A failed decision never implies kept or resumed trading.
        setError(err instanceof Error ? err.message : "The decision could not be recorded.");
        await poll();
      } finally {
        setBusy(false);
        inFlight.current = false;
      }
    },
    [accountType, brokerConnectionId, nextRequestId, status, resetArmed],
  );

  const authorizeLiveAllowance = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || accountType !== "LIVE" || !status?.ownerDecisions.liveApprovalRequestAvailable) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const fullDayLossLimitUsd = String(fields.get("limit") ?? "").trim();
    const confirmationPassword = String(fields.get("password") ?? "");
    const confirmationMfaCode = String(fields.get("mfa") ?? "").trim();
    if (fields.get("acknowledged") !== "on" || !confirmationPassword || !fullDayLossLimitUsd) return;
    const expectedRecordedLossUsd = status.protection.recordedLossUsd;
    const key = `${status.riskPeriodDate}:${expectedRecordedLossUsd}:${fullDayLossLimitUsd}`;
    if (liveApprovalAttempt.current?.key !== key) {
      liveApprovalAttempt.current = { key, id: globalThis.crypto?.randomUUID?.() ??
        `req-${Date.now()}-${Math.random().toString(36).slice(2)}` };
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    form.reset();
    try {
      await api.request("/trading/daily-loss/live-recovery-approval", {
        method: "POST",
        body: JSON.stringify({
          brokerConnectionId, expectedRecordedLossUsd, fullDayLossLimitUsd, acknowledged: true,
          idempotencyKey: liveApprovalAttempt.current.id, confirmationPassword,
          ...(confirmationMfaCode ? { confirmationMfaCode } : {}),
        }),
      });
      setLiveReviewOpen(false);
      await poll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "LIVE authorization could not be recorded.");
      await poll();
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }, [accountType, brokerConnectionId, poll, status]);

  const modalOpen = resetArmed !== null;
  useEffect(() => {
    if (!modalOpen) return;
    cancelRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !inFlight.current) setResetArmed(null);
      if (event.key === "Tab") {
        const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? []);
        if (!controls.length) return;
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      document.body.style.overflow = previousOverflow;
      resetButtonRef.current?.focus();
    };
  }, [modalOpen]);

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
  const authorization = decisions.liveResetAuthorization;
  const livePendingReview = accountType === "LIVE" && authorization?.available !== true;
  const canReset = decisions.resetAndResumeAvailable && !livePendingReview &&
    (accountType !== "LIVE" || (authorization?.available === true && Date.parse(authorization.expiresAt) > Date.now()));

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
          disabled={busy || !decisions.keepProtectionAvailable}
          onClick={() => void decide("KEEP_PROTECTION")}
          data-testid="keep-protection"
        >
          {busy ? "Recording…" : "Keep protection"}
        </button>
        <button type="button" ref={resetButtonRef} className="btn btn--sm btn--danger"
          disabled={busy || !canReset} onClick={() => setResetArmed("seen")} data-testid="reset-and-resume">
          Reset &amp; resume trading
        </button>
      </div>
      {livePendingReview && decisions.liveApprovalRequestAvailable === true && (
        liveReviewOpen ? (
          <form className="portfolio-brake-alert__fine flex flex-col gap-2" onSubmit={authorizeLiveAllowance}
            aria-label="LIVE recovery authorization">
            <h3>Authorize a time-limited LIVE recovery</h3>
            <p>Enter your total loss limit for this risk day, including USD {p.recordedLossUsd} already recorded.
              Authorizing here does not resume trading. Confirm separately if you choose to resume.</p>
            <label>Total daily loss limit (USD) <input type="number" name="limit" min="0.01" step="0.0001" required disabled={busy} /></label>
            <label>Current password <input type="password" name="password" autoComplete="current-password" required disabled={busy} /></label>
            <label>Authenticator code (if enabled) <input type="text" name="mfa" inputMode="numeric" autoComplete="one-time-code"
              pattern="[0-9]{6}" maxLength={6} disabled={busy} /></label>
            <label><input type="checkbox" name="acknowledged" required disabled={busy} /> I confirm this total daily loss limit.</label>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setLiveReviewOpen(false)}>Cancel</button>
              <button type="submit" className="btn btn--primary" disabled={busy}>Authorize recovery</button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setLiveReviewOpen(true)}>
            Review LIVE recovery
          </button>
        )
      )}
      {livePendingReview && decisions.liveApprovalRequestAvailable !== true && (
        <div className="portfolio-brake-alert__fine" data-testid="live-reset-pending-review">
          Reset &amp; resume requires a separately reviewed LIVE protection-reset approval.
          <ul>{authorization?.outstandingRequirements.map((requirement) => <li key={requirement}>{requirement}</li>)}</ul>
        </div>
      )}
      {modalOpen && canReset && (
        <div className="portfolio-brake-overlay">
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={dialogId}
            className="portfolio-brake-dialog" style={{maxHeight: "90dvh", overflowY: "auto", overflowWrap: "anywhere"}}>
            <h2 id={dialogId}>Reset &amp; resume trading — {accountType}</h2>
            <p>Recorded losses: USD {p.recordedLossUsd}</p>
            <p>Loss cap: USD {p.capUsd}</p>
            <p>Cap basis: USD {p.capBasisUsd}</p>
            {accountType === "LIVE" && authorization?.available === true && (
              <>
                <p>Approval reference: {authorization.approvalReference}</p>
                <p>Additional risk budget: USD {authorization.additionalRiskBudgetUsd}</p>
                <p>Approval expires: {new Date(authorization.expiresAt).toLocaleString()}</p>
              </>
            )}
            <label className="portfolio-brake-checkbox" style={{display: "flex", alignItems: "start", gap: 8}}>
              <input type="checkbox" checked={resetArmed === "armed"} disabled={busy}
                onChange={(e) => setResetArmed(e.target.checked ? "armed" : "seen")} data-testid="reset-acknowledgement" />
              <span>I acknowledge the additional loss exposure. Historical losses remain recorded and other risk checks still apply.</span>
            </label>
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <button ref={cancelRef} type="button" className="btn btn--secondary" disabled={busy}
                onClick={() => setResetArmed(null)}>Cancel</button>
              <button type="button" className="btn btn--danger" disabled={busy || resetArmed !== "armed"}
                onClick={() => void decide("RESET_AND_RESUME")} data-testid="reset-and-resume-confirm">
                {busy ? "Resetting…" : "Confirm reset & resume"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
