"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type Policy = {
  version: 1;
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
  currencyExposureReducePercent?: number;
  currencyExposureBlockPercent?: number;
  acknowledgeRisk?: boolean;
  profileRevision?: number;
};
type View = {
  active: Policy;
  proposal: Policy | null;
  proposalOnly: true;
  approvedPolicyActive?: boolean;
  approvedPolicyStale?: boolean;
  reviewFingerprint?: string | null;
  profileRevision?: number | null;
  brokerLeverage: number | null;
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

function isPolicy(value: unknown): value is Policy {
  if (!value || typeof value !== "object") return false;
  const p = value as Partial<Policy>;
  return p.version === 1 &&
    [p.maxTradeRiskPercent, p.maxDailyLossPercent, p.preferredLots].every(
      v => typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v),
    ) && Number.isFinite(p.maxEffectiveLeverage);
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
  const [view, setView] = useState<View | null>(null);
  const [draft, setDraft] = useState<Policy>(empty);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");
  const [reducePercent, setReducePercent] = useState("");
  const [blockPercent, setBlockPercent] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  function loadDraft(policy: Policy) {
    setDraft({ version: 1, maxTradeRiskPercent: policy.maxTradeRiskPercent,
      maxDailyLossPercent: policy.maxDailyLossPercent, maxEffectiveLeverage: policy.maxEffectiveLeverage,
      preferredLots: policy.preferredLots });
    setReducePercent(policy.currencyExposureReducePercent?.toString() ?? "");
    setBlockPercent(policy.currencyExposureBlockPercent?.toString() ?? "");
    setAcknowledged(false);
  }
  function editDraft(update: Partial<Policy>) {
    setDraft(previous => ({ ...previous, ...update }));
    setAcknowledged(false);
  }
  const generation = useRef(0);
  const endpoint = "/execution/account-live-risk-policy";
  useEffect(() => {
    generation.current++;
    setView(null);
    setDraft(empty);
    setReducePercent("");
    setBlockPercent("");
    setAcknowledged(false);
    setStatus("idle");
    setMessage("");
    return () => { generation.current++; };
  }, [brokerConnectionId]);

  async function load() {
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
      loadDraft(response.proposal ?? response.active);
      setStatus("ready");
    } catch {
      if (request === generation.current) {
        setStatus("error");
        setMessage("Account risk settings unavailable. Try loading again.");
      }
    }
  }

  async function save() {
    const reviewRequested = reducePercent !== "" || blockPercent !== "" || acknowledged;
    if (reviewRequested && (!reducePercent || !blockPercent || !acknowledged)) {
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

  const busy = status === "loading" || status === "saving";
  const approval = view ? approvalStatus(view) : "unavailable";
  return (
    <section aria-label="LIVE lot policy" className="live-policy">
      <header className="live-policy__header">
        <div className="live-policy__heading">
          <span className="live-policy__eyebrow">LIVE account · Risk management</span>
          <h3>Trading risk policy</h3>
          <p>Review current limits and propose changes for this account.</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={busy} className="live-policy__refresh">
          {status === "loading" ? "Loading policy…" : status === "error" && !view ? "Retry LIVE risk policy" : "LIVE risk policy settings"}
        </button>
      </header>
      <div className="live-policy__status">
        <span className={`live-policy__indicator live-policy__indicator--${approval}`} aria-hidden="true" />
        <span role="status" aria-label="LIVE risk policy status">
          {status === "loading" ? "Checking policy status…" :
            approval === "approved" ? `Approved policy (revision ${view?.active.profileRevision})` :
            approval === "stale" ? "Stale — approval is no longer current" :
            approval === "pending" ? "Pending review — proposal is not approval" :
            approval === "not-approved" ? "Not approved — no proposal on file" :
            "Policy status unavailable"}
        </span>
      </div>
      {view && (
        <>
          {approval === "stale" && <p className="live-policy__notice" role="alert">The approved policy is stale; new exposure is blocked pending review. Values below are baseline limits, not an active approval.</p>}
          {approval === "approved" && <p className="live-policy__note">Server reports an approved account policy. This does not verify session authorization.</p>}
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
            </div>
            <p className="live-policy__note">{approval === "approved" ? "Approved controls:" : approval === "unavailable" ? "Reported controls (approval unverified):" : "Baseline controls:"} {view.active.maxTradeRiskPercent}% per trade; effective leverage ceiling 1:{view.active.maxEffectiveLeverage}. Broker leverage {view.brokerLeverage ? `1:${view.brokerLeverage}` : "unverified"}. Other portfolio controls also apply.</p>
            <div className="live-policy__limits">
              <div><span>Profile daily loss · opening balance</span><strong>{view.independentLimits.profileDailyLossPercentOfOpeningBalance ?? "Unavailable"}{view.independentLimits.profileDailyLossPercentOfOpeningBalance != null ? "%" : ""}</strong></div>
              <div><span>LIVE pilot daily loss · current equity</span><strong>{view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity ?? "Unavailable"}{view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity != null ? "%" : ""}</strong></div>
              <div><span>Currency exposure · reduce / block</span><strong>{view.independentLimits.currencyExposureReducePercent}% / {view.independentLimits.currencyExposureBlockPercent}%</strong></div>
            </div>
          </div>
          <div className="live-policy__proposal">
            <div className="live-policy__section-head">
              <h4>Propose new limits</h4>
              <span>Not active</span>
            </div>
            {view.proposal && <p className="live-policy__note">A proposal is on file. Submission alone does not establish approval.</p>}
            <div className="live-policy__notice">
              <strong>When do changes take effect?</strong>
              <p>Saving only stores a proposal. Refreshing the page or restarting AI trading does not approve it. A complete acknowledged proposal must be reviewed and approved before it can replace the current limits.</p>
              <p>Approval requires ended trading sessions, settled positions and orders, and verified account eligibility. It does not start trading.</p>
            </div>
            <div className="live-policy__fields">
              <div className="live-policy__field">
                <label>Proposed maximum risk per trade (%)
                  <input type="number" min="0.5" max="10" step="0.01" value={draft.maxTradeRiskPercent} disabled={busy}
                    onChange={e => editDraft({ maxTradeRiskPercent: e.target.value })} />
                </label>
                <small>Calculated risk budget for a new trade.</small>
              </div>
              <div className="live-policy__field">
                <label>Proposed daily loss limit (%)
                  <input type="number" min="0.5" max="20" step="0.01" value={draft.maxDailyLossPercent} disabled={busy}
                    onChange={e => editDraft({ maxDailyLossPercent: e.target.value })} />
                </label>
                <small>Daily loss guard; other portfolio limits may also apply.</small>
              </div>
              <div className="live-policy__field">
                <label>Proposed effective leverage ceiling
                  <input type="number" min="1" max="500" step="1" value={draft.maxEffectiveLeverage} disabled={busy}
                    onChange={e => editDraft({ maxEffectiveLeverage: Number(e.target.value) })} />
                </label>
                <small>Maximum effective leverage, subject to broker verification.</small>
              </div>
              <div className="live-policy__field">
                <label>Preferred lot size
                  <input type="number" min="0.01" max="1" step="0.01" value={draft.preferredLots} disabled={busy}
                    onChange={e => editDraft({ preferredLots: e.target.value })} />
                </label>
                <small>A sizing preference, not a guaranteed minimum.</small>
              </div>
            </div>
            <fieldset className="live-policy__exposure" disabled={busy}>
              <legend>Currency exposure controls</legend>
              <p className="live-policy__note">Set both thresholds to submit a complete proposal for review.</p>
              <div className="live-policy__fields">
                <div className="live-policy__field">
                  <label>Proposed currency-exposure reduction threshold (%)
                    <input type="number" min="0.01" max="20" step="0.01" value={reducePercent} disabled={busy}
                      onChange={e => { setReducePercent(e.target.value); setAcknowledged(false); }} />
                  </label>
                  <small>Threshold for reducing concentrated exposure.</small>
                </div>
                <div className="live-policy__field">
                  <label>Proposed currency-exposure blocking threshold (%)
                    <input type="number" min="0.01" max="20" step="0.01" value={blockPercent} disabled={busy}
                      onChange={e => { setBlockPercent(e.target.value); setAcknowledged(false); }} />
                  </label>
                  <small>Threshold for blocking additional concentrated exposure.</small>
                </div>
              </div>
            </fieldset>
            <label className="live-policy__acknowledgement"><input type="checkbox" checked={acknowledged} disabled={busy}
                onChange={e => setAcknowledged(e.target.checked)} /> <span>I acknowledge these exact proposed automated-trading limits and that actual losses can exceed stop estimates.</span></label>
            {view.reviewFingerprint && <details className="live-policy__reference"><summary>Saved review reference</summary><p>{view.reviewFingerprint} (profile revision {view.profileRevision})</p></details>}
            {view.proposal && !view.reviewFingerprint && <p className="live-policy__note">Saved preferences may be incomplete. Both exposure thresholds and acknowledgment are required for a reviewable proposal.</p>}
            <footer className="live-policy__actions">
              <p className="live-policy__note">This does not activate trading or change current limits.</p>
              <button className="live-policy__save" type="button" disabled={busy} onClick={() => void save()}>
                {status === "saving" ? "Saving…" : "Save proposal (not active)"}
              </button>
            </footer>
          </div>
        </>
      )}
      <p className={`live-policy__feedback${message ? " live-policy__feedback--visible" : ""}`} role={status === "error" ? "alert" : "status"}>{message}</p>
    </section>
  );
}
