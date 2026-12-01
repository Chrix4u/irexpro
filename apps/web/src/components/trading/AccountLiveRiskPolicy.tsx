"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type Policy = {
  version: 1;
  maxTradeRiskPercent: string;
  maxDailyLossPercent: string;
  maxEffectiveLeverage: number;
  preferredLots: string;
};
type View = {
  active: Policy;
  proposal: Policy | null;
  proposalOnly: true;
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

export function AccountLiveRiskPolicy({ brokerConnectionId }: { brokerConnectionId: string }) {
  const [view, setView] = useState<View | null>(null);
  const [draft, setDraft] = useState<Policy>(empty);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  const endpoint = "/execution/account-live-risk-policy";
  useEffect(() => {
    generation.current++;
    setView(null);
    setDraft(empty);
    setStatus("idle");
    setMessage("");
    return () => { generation.current++; };
  }, [brokerConnectionId]);

  async function load() {
    const request = ++generation.current;
    setStatus("loading");
    setMessage("");
    try {
      const response = await api.request<View>(
        `${endpoint}?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      );
      if (request !== generation.current) return;
      if (!response || response.proposalOnly !== true || !response.active) throw Error("Unavailable");
      setView(response);
      setDraft(response.proposal ?? response.active);
      setStatus("ready");
    } catch {
      if (request === generation.current) {
        setStatus("error");
        setMessage("Account risk settings unavailable. Try loading again.");
      }
    }
  }

  async function save() {
    const request = ++generation.current;
    setStatus("saving");
    setMessage("");
    try {
      const { version: _version, ...fields } = draft;
      void _version;
      const response = await api.request<View>(`${endpoint}/proposal`, {
        method: "POST",
        body: JSON.stringify({ brokerConnectionId, ...fields }),
      });
      if (request !== generation.current) return;
      if (!response || response.proposalOnly !== true || !response.proposal) throw Error("Unavailable");
      setView(response);
      setDraft(response.proposal);
      setStatus("saved");
      setMessage("Proposal saved. Active LIVE limits have not changed.");
    } catch {
      if (request === generation.current) {
        setStatus("error");
        setMessage("Proposal not saved. Verify the inputs or reload the account.");
      }
    }
  }

  const busy = status === "loading" || status === "saving";
  return (
    <section aria-label="LIVE lot policy" style={{ display: "grid", gap: 8 }}>
      <button type="button" onClick={() => void load()} disabled={busy} style={{ textDecoration: "underline" }}>
        {status === "loading" ? "Loading policy…" : "LIVE risk policy settings"}
      </button>
      {view && (
        <>
          <small>Active controls: {view.active.maxTradeRiskPercent}% per trade; effective leverage ceiling 1:{view.active.maxEffectiveLeverage}. Broker leverage {view.brokerLeverage ? `1:${view.brokerLeverage}` : "unverified"}. Other portfolio controls also apply.</small>
          <small>Daily-loss controls: profile {view.independentLimits.profileDailyLossPercentOfOpeningBalance ?? "unavailable"}% of opening balance; LIVE pilot {view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity ?? "unavailable"}% of current equity. Currency-exposure reduction starts at {view.independentLimits.currencyExposureReducePercent}%.</small>
          <small>Save a proposal for review. This is not an activation control. Preferred lots are not a guaranteed minimum.</small>
          <label>Proposed maximum risk per trade (%)
            <input type="number" min="0.5" max="10" step="0.01" value={draft.maxTradeRiskPercent} disabled={busy}
              onChange={e => setDraft({ ...draft, maxTradeRiskPercent: e.target.value })} />
          </label>
          <label>Proposed daily loss limit (%)
            <input type="number" min="0.5" max="20" step="0.01" value={draft.maxDailyLossPercent} disabled={busy}
              onChange={e => setDraft({ ...draft, maxDailyLossPercent: e.target.value })} />
          </label>
          <label>Proposed effective leverage ceiling
            <input type="number" min="1" max="500" step="1" value={draft.maxEffectiveLeverage} disabled={busy}
              onChange={e => setDraft({ ...draft, maxEffectiveLeverage: Number(e.target.value) })} />
          </label>
          <label>Preferred lot size
            <input type="number" min="0.01" max="1" step="0.01" value={draft.preferredLots} disabled={busy}
              onChange={e => setDraft({ ...draft, preferredLots: e.target.value })} />
          </label>
          <button type="button" disabled={busy} onClick={() => void save()}>
            {status === "saving" ? "Saving…" : "Save proposal (not active)"}
          </button>
        </>
      )}
      <small role="status">{message}</small>
    </section>
  );
}
