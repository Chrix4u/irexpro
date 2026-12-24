"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type Evidence = {
  observedAt: string | null;
  accountCurrency: string | null;
  requestedLots: string | null;
  schedulerInitialLots?: string | null;
  schedulerFinalLots?: string | null;
  allocatedLots: string | null;
  recordedTradeLots: string | null;
  preferredLots: string | null;
  riskPercent: string | null;
  leverageCeiling: string | null;
  lotsByRiskBudget: string | null;
  lotsByLeverageCeiling: string | null;
  liveCostRiskBudget: string | null;
  liveCostRiskEstimate: string | null;
  requiredMarginAtSizing: string | null;
  bindingConstraints: string[];
  historicalOnly: true;
};
const constraintLabels: Record<string, string> = {
  MODEL_REQUEST: "AI requested volume",
  STOP_RISK: "Stop-loss risk budget",
  EFFECTIVE_LEVERAGE: "Internal effective leverage ceiling",
  LIVE_LOT_CAP: "LIVE maximum lots per order",
  BROKER_MARGIN_STEP_DOWN: "Available broker margin",
  LIVE_COST_INCLUSIVE_STEP_DOWN: "LIVE cost-inclusive risk reduction",
};

export function LotSizingEvidence({ tradeId, brokerConnectionId }: {
  tradeId: string;
  brokerConnectionId: string;
}) {
  const [state, setState] = useState<"idle" | "loading" | "ready" | "missing" | "error">("idle");
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    setState("idle");
    setEvidence(null);
    return () => { generation.current++; };
  }, [tradeId, brokerConnectionId]);
  async function load() {
    const request = ++generation.current;
    setState("loading");
    setEvidence(null);
    try {
      const result = await api.request<{ evidence: Evidence | null }>(
        `/execution/trades/${encodeURIComponent(tradeId)}/lot-sizing?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      );
      if (generation.current !== request) return;
      const item = result.evidence;
      if (!item || item.historicalOnly !== true || !Array.isArray(item.bindingConstraints)) {
        setState("missing");
        return;
      }
      setEvidence(item);
      setState("ready");
    } catch {
      if (generation.current === request) setState("error");
    }
  }
  const money = (v: string | null, currency: string | null) => v && currency ? `${currency} ${v}` : "Unavailable";
  return (
    <div style={{ marginBlock: 6, textAlign: "start", whiteSpace: "normal" }}>
      <button type="button" onClick={() => void load()} disabled={state === "loading"} style={{ textDecoration: "underline", cursor: "pointer" }}>
        {state === "loading" ? "Loading sizing…" : "Why this lot size?"}
      </button>
      <div aria-live="polite">
        {state === "error" && <small>Could not load sizing evidence. Select the link to retry.</small>}
        {state === "missing" && <small>No historical sizing evidence is available.</small>}
        {state === "ready" && evidence && (
          <div style={{ fontSize: "0.85rem", padding: 8, minWidth: 180, border: "1px solid currentColor", borderRadius: 6 }}>
            <strong>At the original sizing decision</strong>
            {evidence.schedulerInitialLots && <div>Initial strategy ceiling: {evidence.schedulerInitialLots}</div>}
            {evidence.schedulerFinalLots && <div>After scheduler checks: {evidence.schedulerFinalLots}</div>}
            <div>AI requested: {evidence.requestedLots ?? "Unavailable"}</div>
            <div>Preferred: {evidence.preferredLots ?? "Unavailable"}</div>
            <div>Allocated: {evidence.allocatedLots ?? "Unavailable"}</div>
            <div>Recorded trade lots: {evidence.recordedTradeLots ?? "Unavailable"}</div>
            <div>Risk budget: {evidence.riskPercent ? `${evidence.riskPercent}%` : "Unavailable"}</div>
            <div>Internal leverage ceiling: {evidence.leverageCeiling ? `1:${evidence.leverageCeiling}` : "Unavailable"}</div>
            <div>Stop-risk lot ceiling: {evidence.lotsByRiskBudget ?? "Unavailable"}</div>
            <div>Leverage lot ceiling: {evidence.lotsByLeverageCeiling ?? "Unavailable"}</div>
            <div>Cost-inclusive risk estimate: {money(evidence.liveCostRiskEstimate, evidence.accountCurrency)}</div>
            <div>Cost-inclusive budget: {money(evidence.liveCostRiskBudget, evidence.accountCurrency)}</div>
            <div>Margin at sizing: {money(evidence.requiredMarginAtSizing, evidence.accountCurrency)}</div>
            <div>Recorded constraints: {evidence.bindingConstraints.map(code => constraintLabels[code]).filter(Boolean).join(", ") || "Not established"}</div>
            <small>Historical evidence only. Not a current broker quote or order approval.</small>
          </div>
        )}
      </div>
    </div>
  );
}

/** Keep the recorded lot value distinct from the diagnostic action and its text. */
export function PositionLotSize({ lotSize, tradeId, brokerConnectionId }: {
  lotSize: string;
  tradeId: string;
  brokerConnectionId: string;
}) {
  return (
    <>
      <span>{lotSize}</span>
      {brokerConnectionId && (
        <LotSizingEvidence key={brokerConnectionId + ":" + tradeId} tradeId={tradeId} brokerConnectionId={brokerConnectionId} />
      )}
    </>
  );
}
