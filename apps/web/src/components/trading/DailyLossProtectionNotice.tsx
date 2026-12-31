"use client";

import { TradingHelp } from "./TradingHelp";
import { useCallback, useEffect, useRef, useState, useId, type FormEvent, type ReactNode } from "react";
import { api } from "@/lib/api";
import { RiskSettingsDialog } from "./RiskSettingsDialog";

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
    resetAndResumeAvailable: boolean;
    resetAndResumeRefusal: string | null;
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
  livePolicySettings,
}: {
  livePolicySettings?: ReactNode;
  brokerConnectionId: string;
  accountType: "DEMO" | "LIVE";
}) {
  return <AccountProtection key={accountType + ":" + brokerConnectionId}
    accountType={accountType} brokerConnectionId={brokerConnectionId} livePolicySettings={livePolicySettings} />;
}

function AccountProtection({ livePolicySettings, ...props }: {
  brokerConnectionId: string; accountType: "DEMO" | "LIVE"; livePolicySettings?: ReactNode;
}) {
  const [revision, setRevision] = useState(0);
  return <div className="loss-protection">
    <section className="risk-settings" aria-label="Risk settings">
      <div className="trade-help-line"><h3>Risk settings</h3><TradingHelp topic="risk" /></div>
      <div className={livePolicySettings ? "risk-settings__cards risk-settings__cards--paired" : "risk-settings__cards"}>
        <ProtectionSettings {...props} onSaved={() => setRevision(n => n + 1)} />
        {livePolicySettings}
      </div>
    </section>
    <AccountNotice key={revision} {...props} />
  </div>;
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
    async (action: Action, confirmation?: ReturnType<typeof readConfirmation>) => {
      if (inFlight.current || status?.protection.state !== "ACTIVE") return;
      if (action === "KEEP_PROTECTION" && !status.ownerDecisions.keepProtectionAvailable) return;
      if (action === "RESET_AND_RESUME" &&
          (resetArmed !== "armed" || !status.ownerDecisions.resetAndResumeAvailable || !confirmation?.confirmationPassword)) return;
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
        } | null>(action === "RESET_AND_RESUME"
          ? "/trading/daily-loss/protection-reset"
          : "/trading/daily-loss/protection-decision", {
          method: "POST",
          body: JSON.stringify({
            brokerConnectionId,
            ...(action === "KEEP_PROTECTION" ? { action } : {}),
            acknowledged: true,
            requestId: nextRequestId(action),
            ...confirmation,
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
    [brokerConnectionId, nextRequestId, poll, status, resetArmed],
  );

  function submitReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const confirmation = readConfirmation(form);
    form.reset();
    void decide("RESET_AND_RESUME", confirmation);
  }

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
  const canReset = decisions.resetAndResumeAvailable === true;

  if (p.state === "NOT_TRIGGERED") {
    return (
      <p role="status" className="loss-protection__health" data-testid="daily-loss-protection-clear">
        <strong>No daily-loss pause</strong>{" "}{accountType} daily-loss protection is not blocking new entries.{" "}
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
      {!canReset && decisions.resetAndResumeRefusal && (
        <p className="portfolio-brake-alert__fine" data-testid="reset-and-resume-refusal">
          {decisions.resetAndResumeRefusal}
        </p>
      )}
      {modalOpen && canReset && (
        <div className="portfolio-brake-overlay">
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={dialogId}
            className="portfolio-brake-dialog" style={{maxHeight: "90dvh", overflowY: "auto", overflowWrap: "anywhere"}}>
            <h2 id={dialogId}>Reset &amp; resume trading — {accountType}</h2>
            <p>Recorded losses: USD {p.recordedLossUsd}</p>
            <p>Loss cap: USD {p.capUsd}</p>
            <p>Cap basis: USD {p.capBasisUsd}</p>
            <form onSubmit={submitReset} className="flex flex-col gap-2">
            <OwnerCredentials busy={busy} />
            <label className="portfolio-brake-checkbox" style={{display: "flex", alignItems: "start", gap: 8}}>
              <input type="checkbox" checked={resetArmed === "armed"} disabled={busy}
                onChange={(e) => setResetArmed(e.target.checked ? "armed" : "seen")} data-testid="reset-acknowledgement" />
              <span>I acknowledge the additional loss exposure. Historical losses remain recorded and other risk checks still apply.</span>
            </label>
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <button ref={cancelRef} type="button" className="btn btn--secondary" disabled={busy}
                onClick={() => setResetArmed(null)}>Cancel</button>
              <button type="submit" className="btn btn--danger" disabled={busy || resetArmed !== "armed"}
                data-testid="reset-and-resume-confirm">
                {busy ? "Resetting…" : "Confirm reset & resume"}
              </button>
            </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

const SETTINGS_API = "/trading/daily-loss/protection-settings";
const MODE_LABELS = {
  AUTOMATIC_PROTECTION: "Automatic Protection",
  OWNER_DECISION: "Owner Decision",
  DISABLED: "Disabled",
} as const;
type ProtectionMode = keyof typeof MODE_LABELS;
const MODE_OPTIONS: readonly ProtectionMode[] = ["AUTOMATIC_PROTECTION", "OWNER_DECISION", "DISABLED"];
const MODE_DESCRIPTION: Record<ProtectionMode, string> = {
  AUTOMATIC_PROTECTION: "Pause new entries at the daily limit until the next risk period.",
  OWNER_DECISION: "Pause at the limit, then let the owner keep the pause or confirm a reset when eligible.",
  DISABLED: "Do not enforce the app’s daily-loss limit for future entries. Other safeguards stay active.",
};

function readConfirmation(form: HTMLFormElement) {
  const fields = new FormData(form);
  const confirmationPassword = String(fields.get("password") ?? "");
  const confirmationMfaCode = String(fields.get("mfa") ?? "").trim();
  return { confirmationPassword, ...(confirmationMfaCode ? { confirmationMfaCode } : {}) };
}

function OwnerCredentials({ busy }: { busy: boolean }) {
  return <div className="loss-protection__credentials">
    <label><span>Current password</span>
      <input type="password" name="password" autoComplete="current-password" required disabled={busy} />
    </label>
    <label><span>Authenticator code (if enabled)</span>
      <input type="text" name="mfa" inputMode="numeric" autoComplete="one-time-code"
        pattern="[0-9]{6}" maxLength={6} disabled={busy} />
    </label>
  </div>;
}

function ProtectionSettings({ accountType, brokerConnectionId, onSaved }: {
  accountType: "DEMO" | "LIVE";
  brokerConnectionId: string;
  onSaved: () => void;
}) {
  const [mode, setMode] = useState<ProtectionMode>();
  const [draft, setDraft] = useState<ProtectionMode>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const active = useRef(false);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  const optionGroup = useRef<HTMLFieldSetElement>(null);
  const statusUrl = SETTINGS_API + "?brokerConnectionId=" + encodeURIComponent(brokerConnectionId);
  useEffect(() => {
    active.current = true;
    let current = true;
    void api.request<{ mode?: ProtectionMode }>(statusUrl).then((settings) => {
      if (!current) return;
      if (!settings?.mode || !Object.hasOwn(MODE_LABELS, settings.mode)) {
        setError("Daily-loss settings could not be verified.");
        return;
      }
      setMode(settings.mode);
      setDraft(settings.mode);
    }).catch(() => {
      if (current) setError("Daily-loss settings could not be loaded.");
    });
    return () => { current = false; active.current = false; };
  }, [statusUrl]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !draft || draft === mode) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const confirmation = readConfirmation(form);
    if (!confirmation.confirmationPassword || fields.get("acknowledged") !== "on") return;
    form.reset();
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.request<{ mode?: ProtectionMode }>(SETTINGS_API, {
        method: "POST",
        body: JSON.stringify({ brokerConnectionId, mode: draft, acknowledged: true, ...confirmation }),
      });
      if (!active.current) return;
      if (result?.mode !== draft) throw new Error("The server did not confirm the selected mode.");
      setMode(draft);
      setOpen(false);
      onSaved();
    } catch (err) {
      if (active.current) setError(err instanceof Error ? err.message : "Mode could not be changed.");
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }
  return <>
    <div className="risk-settings__row">
      <div>
        <div className="trade-help-line"><h4>Daily-loss protection</h4><TradingHelp topic="protection" /></div>
        <p role="status" aria-label="Saved protection mode">
          {mode ? <strong>{MODE_LABELS[mode]}</strong> : error ? "Saved mode unavailable" : "Checking saved mode…"}
        </p>
      </div>
      <button ref={triggerRef} type="button" className="live-policy__refresh" aria-haspopup="dialog"
        aria-expanded={open} aria-label="Edit daily-loss protection"
        onClick={() => { setDraft(mode); setOpen(true); }}>Edit</button>
    </div>
    {open && <RiskSettingsDialog title="Daily-loss protection" description={`Choose what happens when this ${accountType} account reaches its daily loss limit.`}
      triggerRef={triggerRef} busy={busy} onClose={() => { setDraft(mode); setOpen(false); }}>
      <div className="loss-protection__panel risk-settings__daily-editor">
        <fieldset className="loss-protection__options" ref={optionGroup} disabled={!mode || busy}>
          <legend>{accountType} daily-loss protection mode</legend>
          <div className="loss-protection__choices">
            {MODE_OPTIONS.map((value) => (
              <label key={value} className="loss-protection__choice" data-selected={draft === value} data-mode={value}>
                <input type="radio" name={optionsId} value={value} checked={draft === value}
                  aria-label={MODE_LABELS[value]} aria-describedby={optionsId + "-" + value}
                  onChange={() => { setDraft(value); setError(undefined); }} />
                <span className="loss-protection__choice-copy">
                  <strong>{MODE_LABELS[value]}</strong>
                  <span id={optionsId + "-" + value}>{MODE_DESCRIPTION[value]}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {mode === "DISABLED" && draft === mode && <DisabledModeGuidance />}
        {draft && draft !== mode &&
          <form key={draft} onSubmit={event => void save(event)} className="loss-protection__review" aria-label="Confirm protection mode change">
            <div className="loss-protection__review-heading">
              <strong>Confirm change to {MODE_LABELS[draft]}</strong>
              <p>Changes apply only to this {accountType} account.</p>
            </div>
            {draft === "DISABLED" && <DisabledModeGuidance />}
            <OwnerCredentials busy={busy} />
            <label className="loss-protection__ack"><input type="checkbox" name="acknowledged" required disabled={busy} />
              <span>I confirm this mode change.</span>
            </label>
            <div className="loss-protection__actions">
              <button type="button" className="btn btn--secondary" disabled={busy}
                onClick={() => {
                  if (mode) optionGroup.current?.querySelector<HTMLInputElement>('input[value="' + mode + '"]')?.focus();
                  setDraft(mode);
                  setError(undefined);
                }}>Cancel changes</button>
              <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? "Saving…" : "Save protection mode"}</button>
            </div>
          </form>}
        {error && <p className="loss-protection__error" role="alert">{error}</p>}
      </div>
    </RiskSettingsDialog>}
  </>;
}


function DisabledModeGuidance() {
  return <p className="loss-protection__caution">
    Disabled affects future daily-loss checks only. It does not start trading or resume an already paused session.
    Use normal session controls when available. For a verified daily-loss pause, select Owner Decision and confirm
    Reset &amp; Resume if offered. Maximum drawdown, broker requirements, and other safety checks still apply.
  </p>;
}
