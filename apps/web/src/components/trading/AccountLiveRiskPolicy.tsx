"use client";

import { TradingHelp } from "./TradingHelp";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "@/lib/api";
import { RiskSettingsDialog } from "./RiskSettingsDialog";

type Policy = {
  version: 1;
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
  maxLotsPerOrder?: string;
  maxConcurrentPositions?: number;
  currencyExposureReducePercent?: number;
  currencyExposureBlockPercent?: number;
  acknowledgeRisk?: boolean;
  profileRevision?: number;
};
type View = {
  active: Policy;
  proposal: Policy | null;
  proposalOnly: true;
  authorizationKind?: "OWNER_SELF_SERVICE" | "ADMIN_REVIEW" | null;
  ownerAuthorizationLimits?: {
    maxTradeRiskPercent: string;
    maxDailyLossPercent: string;
    maxEffectiveLeverage: number;
    maxCurrencyExposureReducePercent: number;
    maxCurrencyExposureBlockPercent: number;
    maxConcurrentPositions?: number;
    maxLotsPerOrder?: string;
  };
  approvedPolicyActive?: boolean;
  approvedPolicyStale?: boolean;
  reviewFingerprint?: string | null;
  profileRevision?: number | null;
  brokerLeverage: number | null;
  allocationLossDiagnostic?: {
    observedAt: string;
    periodStart: string;
    periodEnd: string;
    timeZone: string;
    grossRealisedLossUsd: string;
    capPercent: string;
    snapshotEquityAt: string | null;
    snapshotCapUsd: string | null;
    snapshotThresholdReached: boolean | null;
    executionAuthority: "NONE";
  } | null;
  independentLimits: {
    profileDailyLossPercentOfOpeningBalance?: string;
    pilotGrossDailyLossPercentOfCurrentEquity?: string;
    currencyExposureReducePercent: string;
    currencyExposureBlockPercent: string;
  };
};
const empty: Policy = {
  version: 1, maxTradeRiskPercent: "", maxDailyLossPercent: "",
  maxEffectiveLeverage: 0, preferredLots: "",
};

// Remount on account changes so no previous account's status or draft can render.
export function AccountLiveRiskPolicy({ brokerConnectionId }: { brokerConnectionId: string }) {
  return <AccountPolicyView key={brokerConnectionId} brokerConnectionId={brokerConnectionId} />;
}

function validLotCap(value: unknown, ceiling = 10): value is string {
  return typeof value === "string" && /^\d{1,2}(?:\.\d{1,2})?$/.test(value) &&
    Number(value) >= 1 && Number(value) <= ceiling;
}

function isPolicy(value: unknown): value is Policy {
  if (!value || typeof value !== "object") return false;
  const p = value as Partial<Policy>;
  return p.version === 1 &&
    [p.maxTradeRiskPercent, p.maxDailyLossPercent, p.preferredLots].every(
      v => typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v),
    ) && Number.isFinite(p.maxEffectiveLeverage) &&
    (p.maxLotsPerOrder === undefined || validLotCap(p.maxLotsPerOrder)) &&
    (p.maxConcurrentPositions === undefined || (Number.isInteger(p.maxConcurrentPositions) && p.maxConcurrentPositions >= 1 && p.maxConcurrentPositions <= 5));
}

function isView(value: View | null): value is View {
  return !!value && value.proposalOnly === true && isPolicy(value.active) &&
    (value.proposal === null || isPolicy(value.proposal)) &&
    !!value.independentLimits &&
    typeof value.independentLimits.currencyExposureReducePercent === "string" &&
    typeof value.independentLimits.currencyExposureBlockPercent === "string";
}

function approvalStatus(view: View): "approved" | "pending" | "stale" | "unavailable" | "not-approved" {
  if (view.approvedPolicyStale === true) return "stale";
  if (view.approvedPolicyActive === true) {
    const revision = view.active.profileRevision;
    return view.approvedPolicyStale === false && typeof revision === "number" &&
      Number.isSafeInteger(revision) && revision > 0 && revision === view.profileRevision
      ? "approved" : "unavailable";
  }
  if (view.approvedPolicyActive !== false || view.approvedPolicyStale !== false) return "unavailable";
  return view.proposal ? "pending" : "not-approved";
}

function AccountPolicyView({ brokerConnectionId }: { brokerConnectionId: string }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const [view, setView] = useState<View | null>(null);
  const [draft, setDraft] = useState<Policy>(empty);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");
  const [reducePercent, setReducePercent] = useState("");
  const [blockPercent, setBlockPercent] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const lotCapRef = useRef<HTMLInputElement>(null);
  const lotCapErrorId = useId();
  const lotCap = draft.maxLotsPerOrder ?? "1";
  const lotCapMaximum = view?.ownerAuthorizationLimits?.maxLotsPerOrder;
  const lotCapError = lotCapMaximum && !validLotCap(lotCap, Number(lotCapMaximum))
    ? Number(lotCap) > Number(lotCapMaximum)
      ? `Maximum lots per order cannot exceed ${Number(lotCapMaximum)} lots.`
      : `Enter a maximum from 1 to ${Number(lotCapMaximum)} lots, with up to two decimal places.`
    : null;
  const loadDraft = useCallback((policy: Policy, reported?: View["independentLimits"]) => {
    setDraft({ version: 1, maxTradeRiskPercent: policy.maxTradeRiskPercent,
      maxDailyLossPercent: policy.maxDailyLossPercent, maxEffectiveLeverage: policy.maxEffectiveLeverage,
      preferredLots: policy.preferredLots,
      ...(policy.maxLotsPerOrder !== undefined ? { maxLotsPerOrder: policy.maxLotsPerOrder } : {}),
      ...(policy.maxConcurrentPositions !== undefined ? { maxConcurrentPositions: policy.maxConcurrentPositions } : {}) });
    setReducePercent(policy.currencyExposureReducePercent?.toString() ?? reported?.currencyExposureReducePercent ?? "");
    setBlockPercent(policy.currencyExposureBlockPercent?.toString() ?? reported?.currencyExposureBlockPercent ?? "");
    setAcknowledged(false);
  }, []);
  function editDraft(update: Partial<Policy>) {
    setDraft(previous => ({ ...previous, ...update }));
    setAcknowledged(false);
  }
  const generation = useRef(0);
  const endpoint = "/execution/account-live-risk-policy";
  const load = useCallback(async () => {
    const request = ++generation.current;
    setStatus("loading");
    setView(null);
    setMessage("");
    try {
      const response = await api.request<View>(
        `${endpoint}?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      );
      if (request !== generation.current) return;
      if (!isView(response)) throw Error("Unavailable");
      setView(response);
      loadDraft(response.proposal ?? response.active, !response.proposal && response.ownerAuthorizationLimits ? response.independentLimits : undefined);
      setStatus("ready");
    } catch {
      if (request === generation.current) {
        setStatus("error");
        setMessage("Account risk settings unavailable. Try loading again.");
      }
    }
  }, [brokerConnectionId, loadDraft]);

  useEffect(() => {
    void load();
    return () => { generation.current++; };
  }, [load]);

  async function save() {
    const capacity = draft.maxConcurrentPositions ?? 1;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 5) {
      setMessage("Choose a whole number from 1 to 5 for concurrent positions.");
      return;
    }
    if (draft.maxLotsPerOrder !== undefined &&
        !validLotCap(draft.maxLotsPerOrder, Number(view?.ownerAuthorizationLimits?.maxLotsPerOrder ?? "1"))) {
      setMessage("Choose a valid maximum lots per order.");
      return;
    }
    const reviewRequested = Number(draft.maxLotsPerOrder ?? "1") > 1 || capacity > 1 || reducePercent !== "" || blockPercent !== "" || acknowledged;
    if (reviewRequested && (!reducePercent || !blockPercent || !acknowledged)) {
      if ((!reducePercent || !blockPercent) && advancedRef.current) advancedRef.current.open = true;
      setMessage("Choose both exposure thresholds and acknowledge the exact proposal before requesting review.");
      return;
    }
    const request = ++generation.current;
    setStatus("saving");
    setMessage("");
    try {
      const { version: _version, ...fields } = draft;
      void _version;
      const response = await api.request<View>(`${endpoint}/proposal`, {
        method: "POST",
        body: JSON.stringify({ brokerConnectionId, ...fields, ...(reviewRequested ? {
          currencyExposureReducePercent: Number(reducePercent), currencyExposureBlockPercent: Number(blockPercent),
          acknowledgeRisk: true,
        } : {}) }),
      });
      if (request !== generation.current) return;
      if (!isView(response) || !response.proposal) throw Error("Unavailable");
      setView(response);
      loadDraft(response.proposal);
      setStatus("saved");
      setMessage("Proposal saved. Active LIVE limits have not changed.");
    } catch {
      if (request === generation.current) {
        setStatus("error");
        setView(null);
        setMessage("Proposal submission could not be confirmed. Reload account status before trying again.");
      }
    }
  }

  async function authorize() {
    const limits = view?.ownerAuthorizationLimits;
    const revision = view?.profileRevision;
    if (!limits || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      setMessage("Refresh account settings before authorizing.");
      return;
    }
    const capacity = draft.maxConcurrentPositions ?? 1;
    if (!validLotCap(lotCap, Number(limits.maxLotsPerOrder ?? "1"))) {
      lotCapRef.current?.focus();
      return;
    }
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > (limits.maxConcurrentPositions ?? 1)) {
      setMessage("This position limit requires independent review. Submit it as a proposal.");
      return;
    }
    if (!view?.brokerLeverage) {
      setMessage("Verified broker leverage is required. Refresh broker account information before authorizing.");
      return;
    }
    if (!acknowledged || !reducePercent || !blockPercent) {
      if ((!reducePercent || !blockPercent) && advancedRef.current) advancedRef.current.open = true;
      setMessage("Choose both exposure thresholds and acknowledge the exact settings before authorizing.");
      return;
    }
    const trade = Number(draft.maxTradeRiskPercent), daily = Number(draft.maxDailyLossPercent);
    const reduce = Number(reducePercent), block = Number(blockPercent), lots = Number(draft.preferredLots);
    if (![trade, daily, reduce, block, lots, draft.maxEffectiveLeverage].every(Number.isFinite) ||
        trade < 0.5 || daily < 0.5 || trade > daily ||
        trade > Number(limits.maxTradeRiskPercent) || daily > Number(limits.maxDailyLossPercent) ||
        !Number.isInteger(draft.maxEffectiveLeverage) || draft.maxEffectiveLeverage < 1 ||
        draft.maxEffectiveLeverage > Math.min(limits.maxEffectiveLeverage, view.brokerLeverage) ||
        lots < 0.01 || lots > 1 || reduce <= 0 || block <= reduce ||
        reduce > limits.maxCurrencyExposureReducePercent || block > limits.maxCurrencyExposureBlockPercent) {
      if (advancedRef.current) advancedRef.current.open = true;
      setMessage("Selected values must fit the displayed limits. Reduction must be below blocking; trade risk cannot exceed daily loss.");
      return;
    }
    const request = ++generation.current;
    setStatus("saving");
    setMessage("");
    try {
      const { version: _version, ...fields } = draft;
      void _version;
      const receipt = await api.request<{ sessionStarted: false; approvedPolicy: Policy }>("/risk/account-live-policy/authorize", {
        method: "POST",
        body: JSON.stringify({
          brokerConnectionId, ...fields, expectedProfileRevision: revision,
          currencyExposureReducePercent: reduce, currencyExposureBlockPercent: block, acknowledgeRisk: true,
        }),
      });
      if (request !== generation.current) return;
      if (!receipt || receipt.sessionStarted !== false || !isPolicy(receipt.approvedPolicy) ||
          receipt.approvedPolicy.profileRevision !== revision + 1 ||
          (receipt.approvedPolicy.maxConcurrentPositions ?? 1) !== capacity ||
          Number(receipt.approvedPolicy.maxLotsPerOrder ?? "1") !== Number(lotCap)) throw Error("Unconfirmed");
      const response = await api.request<View>(`${endpoint}?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`);
      if (request !== generation.current) return;
      if (!isView(response) || approvalStatus(response) !== "approved" ||
          response.authorizationKind !== "OWNER_SELF_SERVICE" ||
          response.profileRevision !== receipt.approvedPolicy.profileRevision ||
          (response.active.maxConcurrentPositions ?? 1) !== capacity ||
          Number(response.active.maxLotsPerOrder ?? "1") !== Number(lotCap)) throw Error("Unconfirmed");
      setView(response);
      loadDraft(response.active);
      setStatus("saved");
      setMessage("Settings authorized and saved. They apply to the next manually started LIVE session. No session was started.");
    } catch {
      if (request === generation.current) {
        setView(null);
        setStatus("error");
        setMessage("Authorization could not be confirmed. End all trading sessions, ensure positions and orders are settled, and refresh the account settings before retrying.");
      }
    }
  }

  function dismiss() {
    if (status === "saving") return;
    if (view) loadDraft(view.proposal ?? view.active, !view.proposal && view.ownerAuthorizationLimits ? view.independentLimits : undefined);
    setOpen(false);
  }

  const busy = status === "loading" || status === "saving";
  const ownerLimits = view?.ownerAuthorizationLimits;
  const requiresCapacityReview = (draft.maxConcurrentPositions ?? 1) > (ownerLimits?.maxConcurrentPositions ?? 1);
  const approval = view ? approvalStatus(view) : "unavailable";
  const panel = open ? (
    <section aria-label="LIVE lot policy" className="live-policy">
      <div className="live-policy__header">
        <button type="button" onClick={() => void load()} disabled={busy} className="live-policy__refresh">
          {status === "loading" ? "Loading policy…" : status === "error" && !view ? "Retry LIVE risk policy" : "Refresh LIVE risk policy"}
        </button>
      </div>
      <div className="live-policy__status">
        <span className={`live-policy__indicator live-policy__indicator--${approval}`} aria-hidden="true" />
        <span role="status" aria-label="LIVE risk policy status">
          {status === "loading" ? "Checking policy status…" :
            approval === "approved" ? `${view?.authorizationKind === "OWNER_SELF_SERVICE" ? "Authorized settings" : "Approved policy"} (revision ${view?.active.profileRevision})` :
            approval === "stale" ? "Stale — approval is no longer current" :
            approval === "pending" ? (ownerLimits && (view?.proposal?.maxConcurrentPositions ?? 1) <= (ownerLimits.maxConcurrentPositions ?? 1) ? "Saved draft — not authorized" : "Pending review — proposal is not approval") :
            approval === "not-approved" ? (ownerLimits ? "Baseline limits — no personal authorization" : "Not approved — no proposal on file") :
            "Policy status unavailable"}
        </span>
      </div>
      {view && (
        <>
          {approval === "stale" && <p className="live-policy__notice" role="alert">The approved policy is stale; new exposure is blocked pending review. Values below are baseline limits, not an active approval.</p>}
          {approval === "approved" && <p className="live-policy__note">Server reports an approved account policy. This does not verify session authorization.</p>}
          <details className="risk-settings__advanced">
            <summary>Current limits and risk details</summary>
            <div className="live-policy__current">
              <div className="live-policy__section-head">
                <h4>{approval === "approved" ? "Approved account limits" : "Current reported limits"}</h4>
                <span>Read only</span>
              </div>
              <div className="live-policy__metrics">
                <div><span>Risk per trade</span><strong>{view.active.maxTradeRiskPercent}%</strong></div>
                <div><span>Daily loss limit</span><strong>{view.active.maxDailyLossPercent}%</strong></div>
                <div><span>Leverage ceiling</span><strong>1:{view.active.maxEffectiveLeverage}</strong></div>
                <div><span>Preferred lots</span><strong>{view.active.preferredLots}</strong></div>
                <div><span>Maximum lots per order</span><strong>{view.active.maxLotsPerOrder ?? "1.00"}</strong></div>
                <div><span>Concurrent positions</span><strong>{view.active.maxConcurrentPositions ?? 1}</strong></div>
              </div>
              <p className="live-policy__note">{approval === "approved" ? "Approved controls:" : approval === "unavailable" ? "Reported controls (approval unverified):" : "Baseline controls:"} {view.active.maxTradeRiskPercent}% per trade; effective leverage ceiling 1:{view.active.maxEffectiveLeverage}. Broker leverage {view.brokerLeverage ? `1:${view.brokerLeverage}` : "unverified"}. Other portfolio controls also apply.</p>
              <div className="live-policy__limits">
                <div><span>Profile daily loss · opening balance</span><strong>{view.independentLimits.profileDailyLossPercentOfOpeningBalance ?? "Unavailable"}{view.independentLimits.profileDailyLossPercentOfOpeningBalance != null ? "%" : ""}</strong></div>
                <div><span>LIVE pilot daily loss · current equity</span><strong>{view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity ?? "Unavailable"}{view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity != null ? "%" : ""}</strong></div>
                <div><span>Currency exposure · reduce / block</span><strong>{view.independentLimits.currencyExposureReducePercent}% / {view.independentLimits.currencyExposureBlockPercent}%</strong></div>
              </div>
            </div>
          </details>
          {view.allocationLossDiagnostic?.executionAuthority === "NONE" && (
            <section className="live-policy__notice" aria-label="LIVE allocation loss snapshot">
              <strong>LIVE allocation loss protection</strong>
              <p>
                Gross realised losses in the allocation period: USD {view.allocationLossDiagnostic.grossRealisedLossUsd}.
                Equity-based limit: {view.allocationLossDiagnostic.capPercent}%.
                {view.allocationLossDiagnostic.snapshotCapUsd !== null
                  ? ` Snapshot threshold: USD ${view.allocationLossDiagnostic.snapshotCapUsd}.`
                  : " Current threshold unavailable — equity snapshot missing or stale."}
              </p>
              <p>
                {view.allocationLossDiagnostic.snapshotThresholdReached === true
                  ? "The recorded losses have reached the snapshot threshold."
                  : view.allocationLossDiagnostic.snapshotThresholdReached === false
                    ? "The recorded losses are below the snapshot threshold."
                    : "Threshold status is unverified."}
                {" "}An active session does not establish entry eligibility.
              </p>
              <p>
                Allocation period ends {view.allocationLossDiagnostic.periodEnd} (UTC timestamp;
                database day zone: {view.allocationLossDiagnostic.timeZone}).
                Snapshot observed {view.allocationLossDiagnostic.observedAt}.
                This is a read-only diagnostic, not permission to trade.
              </p>
            </section>
          )}
          <div className="live-policy__proposal">
            <div className="live-policy__section-head">
              <h4>{ownerLimits ? "My trading preferences" : "Propose new limits"}</h4>
              <span>{ownerLimits ? "Editable settings" : "Not active"}</span>
            </div>
            {view.proposal && <p className="live-policy__note">{ownerLimits ? "Saved preferences are not executable unless separately authorized." : "A proposal is on file. Submission alone does not establish approval."}</p>}
            <div className="live-policy__notice">
              <strong>When do changes take effect?</strong>
              {ownerLimits ? <>
                <p>Authorize your own settings within the certified platform and broker limits. No administrator review is needed for these routine changes.</p>
                <p>End all trading sessions and settle positions and orders first. Saving updates your limit immediately; it does not start trading. The new limit applies to your next LIVE session.</p>
                <p>Current ceilings: {ownerLimits.maxTradeRiskPercent}% per trade, {ownerLimits.maxDailyLossPercent}% daily loss, 1:{view.brokerLeverage ? Math.min(ownerLimits.maxEffectiveLeverage, view.brokerLeverage) : ownerLimits.maxEffectiveLeverage} leverage, {ownerLimits.maxCurrencyExposureReducePercent}% reduction and {ownerLimits.maxCurrencyExposureBlockPercent}% blocking. Preferred lots remain subject to affordability and broker constraints.</p>
                {!view.brokerLeverage && <p>Broker leverage is not verified yet; authorization is unavailable until the account information is verified.</p>}
              </> : <>
                <p>Saving only stores a proposal. Refreshing the page or restarting AI trading does not approve it. A complete acknowledged proposal must be reviewed and approved before it can replace the current limits.</p>
                <p>Approval requires ended trading sessions, settled positions and orders, and verified account eligibility. It does not start trading.</p>
              </>}
            </div>
            <div className="live-policy__field">
              <label>Proposed maximum concurrent positions
                <input type="number" min="1" max="5" step="1" value={Number.isNaN(draft.maxConcurrentPositions ?? 1) ? "" : (draft.maxConcurrentPositions ?? 1)} disabled={busy}
                  onChange={e => editDraft({ maxConcurrentPositions: e.currentTarget.valueAsNumber })} />
              </label>
              <TradingHelp topic="concurrency" />
              <small>Includes open, pending and in-flight positions. {ownerLimits ? `You can authorize up to ${ownerLimits.maxConcurrentPositions ?? 1} yourself.` : "A saved proposal does not change the active limit."}</small>
            </div>
            {ownerLimits?.maxLotsPerOrder && (
              <div className="live-policy__field">
                <label>
                  <span>Maximum lots per order</span>
                  <input ref={lotCapRef} aria-label="Maximum lots per order" type="number" min="1"
                    aria-invalid={lotCapError ? true : undefined}
                    aria-describedby={lotCapError ? lotCapErrorId : undefined}
                    max={ownerLimits.maxLotsPerOrder} step="0.01" disabled={busy}
                    value={draft.maxLotsPerOrder ?? "1"}
                    onChange={e => editDraft({ maxLotsPerOrder: e.target.value })} />
                </label>
                {lotCapError && <p id={lotCapErrorId} className="live-policy__notice" role="alert">{lotCapError}</p>}
                <TradingHelp topic="lots" />
                <small>A ceiling, not a target. The signal, stop-loss risk, available margin, exposure and broker limits can still require a smaller order.</small>
              </div>
            )}
            <details className="risk-settings__advanced" ref={advancedRef}>
              <summary>Advanced settings</summary>
              <p className="live-policy__note">Leave these unchanged unless you want to adjust risk, leverage or currency exposure.</p>
              <div className="live-policy__fields">
                <div className="live-policy__field">
                  <label>Proposed maximum risk per trade (%)
                    <input type="number" min="0.5" max={ownerLimits?.maxTradeRiskPercent ?? "10"} step="0.01" value={draft.maxTradeRiskPercent} disabled={busy}
                      onChange={e => editDraft({ maxTradeRiskPercent: e.target.value })} />
                  </label>
                  <TradingHelp topic="perTradeRisk" />
                  <small>Calculated risk budget for a new trade.</small>
                </div>
                <div className="live-policy__field">
                  <label>Proposed daily loss limit (%)
                    <input type="number" min="0.5" max={ownerLimits?.maxDailyLossPercent ?? "20"} step="0.01" value={draft.maxDailyLossPercent} disabled={busy}
                      onChange={e => editDraft({ maxDailyLossPercent: e.target.value })} />
                  </label>
                  <TradingHelp topic="dailyLimit" />
                  <small>Daily loss guard; other portfolio limits may also apply.</small>
                </div>
                <div className="live-policy__field">
                  <label>Proposed effective leverage ceiling
                    <input type="number" min="1" max={ownerLimits ? Math.min(ownerLimits.maxEffectiveLeverage, view.brokerLeverage ?? ownerLimits.maxEffectiveLeverage) : 500} step="1" value={draft.maxEffectiveLeverage} disabled={busy}
                      onChange={e => editDraft({ maxEffectiveLeverage: Number(e.target.value) })} />
                  </label>
                  <TradingHelp topic="leverage" />
                  <small>Maximum effective leverage, subject to broker verification.</small>
                </div>
                <div className="live-policy__field">
                  <label>Preferred lot size
                    <input type="number" min="0.01" max="1" step="0.01" value={draft.preferredLots} disabled={busy}
                      onChange={e => editDraft({ preferredLots: e.target.value })} />
                  </label>
                  <TradingHelp topic="preferredLot" />
                  <small>A sizing preference, not a guaranteed minimum.</small>
                </div>
              </div>
              <fieldset className="live-policy__exposure" disabled={busy}>
                <legend>Currency exposure controls</legend>
                <TradingHelp topic="exposure" />
                <p className="live-policy__note">Set both thresholds explicitly; reduction must be below blocking.</p>
                <div className="live-policy__fields">
                  <div className="live-policy__field">
                    <label>Proposed currency-exposure reduction threshold (%)
                      <input type="number" min="0.01" max={ownerLimits?.maxCurrencyExposureReducePercent ?? 20} step="0.01" value={reducePercent} disabled={busy}
                        onChange={e => { setReducePercent(e.target.value); setAcknowledged(false); }} />
                    </label>
                    <small>Threshold for reducing concentrated exposure.</small>
                  </div>
                  <div className="live-policy__field">
                    <label>Proposed currency-exposure blocking threshold (%)
                      <input type="number" min="0.01" max={ownerLimits?.maxCurrencyExposureBlockPercent ?? 20} step="0.01" value={blockPercent} disabled={busy}
                        onChange={e => { setBlockPercent(e.target.value); setAcknowledged(false); }} />
                    </label>
                    <small>Threshold for blocking additional concentrated exposure.</small>
                  </div>
                </div>
              </fieldset>
            </details>
            <label className="live-policy__acknowledgement"><input type="checkbox" checked={acknowledged} disabled={busy}
                onChange={e => setAcknowledged(e.target.checked)} /> <span>{ownerLimits && !requiresCapacityReview ? "I authorize iRexPro to use these exact settings on my LIVE account and understand that actual losses can exceed stop estimates." : "I acknowledge these exact proposed automated-trading limits and that actual losses can exceed stop estimates."}</span></label>
            {view.reviewFingerprint && <details className="live-policy__reference"><summary>Saved review reference</summary><p>{view.reviewFingerprint} (profile revision {view.profileRevision})</p></details>}
            {!ownerLimits && view.proposal && !view.reviewFingerprint && <p className="live-policy__note">Saved preferences may be incomplete. Both exposure thresholds and acknowledgment are required for a reviewable proposal.</p>}
            <footer className="live-policy__actions">
              <p className="live-policy__note">{ownerLimits ? "Authorizing settings never starts a trading session." : "This does not activate trading or change current limits."}</p>
              {ownerLimits && !requiresCapacityReview && <button className="live-policy__save" type="button" disabled={busy || !acknowledged || !view.brokerLeverage} onClick={() => void authorize()}>
                {status === "saving" ? "Saving…" : "Authorize & save settings"}
              </button>}
              <button className={ownerLimits ? "live-policy__refresh" : "live-policy__save"} type="button" disabled={busy} onClick={() => void save()}>
                {status === "saving" ? "Saving…" : requiresCapacityReview ? "Submit proposal for review" : ownerLimits ? "Save draft (not active)" : "Save proposal (not active)"}
              </button>
            </footer>
          </div>
        </>
      )}
      <p className={`live-policy__feedback${message ? " live-policy__feedback--visible" : ""}`} role={status === "error" ? "alert" : "status"}>{message}</p>
    </section>
  ) : null;
  const summaryAvailable = view && approval !== "stale" && approval !== "unavailable";
  return (
    <>
      <div className="risk-settings__row">
        <div>
          <div className="trade-help-line"><h4>LIVE trading policy</h4><TradingHelp topic="livePolicy" /></div>
          <p role="status" aria-label="Current LIVE policy limits">
            {summaryAvailable
              ? <strong>Up to {view.active.maxConcurrentPositions ?? 1} {(view.active.maxConcurrentPositions ?? 1) === 1 ? "position" : "positions"} · {Number(view.active.maxLotsPerOrder ?? "1")} lots per order</strong>
              : approval === "stale" ? "Policy needs review"
                : busy || status === "idle" ? "Checking current limits…" : "Current limits unavailable"}
          </p>
        </div>
        <button ref={triggerRef} type="button" aria-haspopup="dialog" aria-expanded={open}
          aria-label="Edit LIVE risk policy settings" className="live-policy__refresh" onClick={() => setOpen(true)}>Edit</button>
      </div>
      {open && <RiskSettingsDialog title="LIVE risk policy settings"
        description="Set how many positions can be open and the largest order size. These are limits, not targets."
        triggerRef={triggerRef} busy={status === "saving"} onClose={dismiss}>
        {panel}
      </RiskSettingsDialog>}
    </>
  );
}
