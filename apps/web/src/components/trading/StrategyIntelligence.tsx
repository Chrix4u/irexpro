"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type Assessment = {
  strategyId: string;
  family: string;
  recommendation: "BUY" | "SELL" | "ABSTAIN" | "WAIT";
  score: number;
  entryConfirmation: "CONFIRMED" | "PENDING" | "REJECTED";
  trendStrength: number;
  trendExhaustion: number;
  marketStructure: {
    classification: string;
    direction: string;
    trendState: string;
    reasons: string[];
    window: number | null;
  };
  afterCostExpectedR: number | null;
  calibratedProbability: number | null;
  calibrationBasis: string;
  supportingEvidence?: string[];
  contradictingEvidence?: string[];
};

type Decision = {
  instrument: string;
  direction: string;
  route: string;
  barTime: string;
  evaluatedAt: string;
  executionAuthority: string;
  blockers: string[];
  crossStrategy: {
    snapshotFingerprint: string;
    provenance: string;
    primaryWindow: number | null;
    complete: boolean;
    stalenessReasons: string[];
    mode: "shadow" | "authorized";
    executionAuthorityPath: string | null;
    authorityBindingRefusalReason: string | null;
    dataCompleteness: {
      m1Available: number;
      m1Requested: number;
      m5Available: number;
      windows: {
        window: number;
        bars: number;
        available: boolean;
        contiguous: boolean;
      }[];
      historyProvenance: {
        deepHistoryRequested: number;
        deepHistoryAvailable: number;
        deepHistoryUsed: boolean;
        deepHistoryLoadMs: number;
        tacticalM1Bars: number;
      } | null;
    };
    arbitration: {
      decision: string;
      outcome: string;
      selectedFamily: string | null;
      confidence: number;
      afterCostExpectedR: number | null;
      decisionId: string;
      ruleTrace: { rule: string; detail: string; outcome: string }[];
      authorized: boolean;
      mode: "shadow" | "authorized";
    };
    assessments: Assessment[];
  } | null;
  reversalQuarantine: {
    blocked: boolean;
    reason: string;
    quarantinedPath: string | null;
    m1Route: string;
    strategyRoute: string | null;
    researchEvidencePreserved: boolean;
  } | null;
};

type Economics = {
  strategy: string;
  /** Actual account currency of the linked trades (never summed across currencies). */
  currency: string;
  closedTrades: number;
  unsettledTrades: number;
  /** CLOSED trades without a close time: explicit missing-close-time exception cohort. */
  closedMissingCloseTime: number;
  grossGains: number;
  grossLosses: number;
  commissions: number;
  swaps: number;
  netPnl: number;
};

type Snapshot = {
  decisions: Decision[];
  strategyEconomics: Economics[];
  readOnly: true;
  executionAuthority: "NONE";
};

const recommendationLabels: Record<string, string> = {
  BUY: "BUY",
  SELL: "SELL",
  ABSTAIN: "WAIT",
  WAIT: "WAIT",
};

const familyLabels: Record<string, string> = {
  BULLISH_TREND_CONTINUATION: "Bullish Trend Continuation",
  BEARISH_TREND_CONTINUATION: "Bearish Trend Continuation",
  BULLISH_CONFIRMED_REVERSAL: "Bullish Confirmed Reversal",
  BEARISH_CONFIRMED_REVERSAL: "Bearish Confirmed Reversal",
  BULLISH_EARLY_TRANSITION: "Bullish Early Transition",
  BEARISH_EARLY_TRANSITION: "Bearish Early Transition",
};

function money(value: number): string {
  return `${value.toFixed(2)}`;
}

/**
 * Expandable, read-only Strategy Intelligence panel (directive 2026-12-02,
 * section 10). Shows each strategy's assessment, direction-specific scores,
 * trend strength, reversal confirmation, supporting and conflicting
 * evidence, the final arbitration decision with its rule trace, why entries
 * were accepted or rejected, the analyzed candle windows, and per-strategy
 * after-cost economics. Calibrated probabilities are displayed ONLY when a
 * calibrated cohort exists — never fabricated.
 */
export function StrategyIntelligence({
  brokerConnectionId,
}: {
  brokerConnectionId: string;
}) {
  const [status, setStatus] = useState<
    "idle" | "loading" | "ready" | "missing" | "error"
  >("idle");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [expanded, setExpanded] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    // Scope change: drop stale data and reload when expanded. The toggle
    // state itself is preserved so the open <details> never desyncs from
    // React state.
    setSnapshot(null);
    setStatus("idle");
  }, [brokerConnectionId]);

  useEffect(() => {
    if (
      !expanded ||
      status === "loading" ||
      status === "ready" ||
      status === "error" ||
      status === "missing"
    ) {
      return;
    }
    const current = ++generation.current;
    setStatus("loading");
    const query = brokerConnectionId
      ? `?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`
      : "";
    api
      .request<Snapshot>(`/ai/strategy-intelligence${query}`)
      .then((data) => {
        if (current !== generation.current) return;
        if (
          !data ||
          !Array.isArray(data.decisions) ||
          data.decisions.length === 0
        ) {
          setStatus("missing");
          return;
        }
        setSnapshot(data);
        setStatus("ready");
      })
      .catch(() => {
        if (current !== generation.current) return;
        setStatus("error");
      });
  }, [expanded, status, brokerConnectionId]);

  return (
    <details
      className="ai-dashboard-details ai-strategy-intelligence"
      aria-label="Strategy Intelligence"
      onToggle={(event) =>
        setExpanded((event.target as HTMLDetailsElement).open)
      }
    >
      <summary>Strategy Intelligence</summary>
      <div className="ai-dashboard-details__body" aria-live="polite">
        {status === "idle" ? (
          <p>Expand to load the latest cross-strategy assessments.</p>
        ) : null}
        {status === "loading" ? (
          <p role="status">Loading strategy intelligence…</p>
        ) : null}
        {status === "missing" ? (
          <p>
            No cross-strategy decisions recorded yet for this broker connection.
          </p>
        ) : null}
        {status === "error" ? (
          <p role="alert">
            Strategy intelligence is unavailable right now. Open the panel again
            to retry.
          </p>
        ) : null}
        {status === "ready" && snapshot ? (
          <div>
            <small>
              Read-only research projection. Evaluators and the arbitration
              engine have no execution authority; calibrated probabilities are
              shown only where a calibrated cohort exists.
            </small>
            {snapshot.decisions.map((decision) => (
              <section
                key={`${decision.instrument}-${decision.barTime}-${decision.direction}`}
                aria-label={`Strategy intelligence ${decision.instrument}`}
                style={{
                  marginTop: "0.75rem",
                  border: "1px solid currentColor",
                  borderRadius: 6,
                  padding: "0.5rem",
                }}
              >
                <h4>
                  {decision.instrument} · {decision.evaluatedAt} · M1 route{" "}
                  {decision.route}
                </h4>
                {!decision.crossStrategy ? (
                  <p>Cross-strategy context unavailable for this decision.</p>
                ) : (
                  <>
                    <div>
                      <strong>Final arbitration:</strong>{" "}
                      {decision.crossStrategy.arbitration.decision} ·{" "}
                      {decision.crossStrategy.arbitration.outcome} ·{" "}
                      {decision.crossStrategy.mode === "authorized"
                        ? "authorized (bound execution authority)"
                        : "shadow (no execution authority)"}{" "}
                      · confidence{" "}
                      {decision.crossStrategy.arbitration.confidence.toFixed(2)}
                      {decision.crossStrategy.arbitration.afterCostExpectedR !=
                      null
                        ? ` · after-cost expected R ${decision.crossStrategy.arbitration.afterCostExpectedR.toFixed(2)}`
                        : ""}
                    </div>
                    <div>
                      <strong>Data:</strong> {decision.crossStrategy.provenance}{" "}
                      · primary window{" "}
                      {decision.crossStrategy.primaryWindow ?? "—"} of M1{" "}
                      {decision.crossStrategy.dataCompleteness.m1Available} bars
                      ·{" "}
                      {decision.crossStrategy.dataCompleteness.windows
                        .filter((w) => w.available)
                        .map((w) => `${w.window} (${w.bars} bars)`)
                        .join(", ") || "no windows"}
                      {decision.crossStrategy.stalenessReasons.length > 0
                        ? ` · stale: ${decision.crossStrategy.stalenessReasons.join(", ")}`
                        : ""}
                    </div>
                    {decision.reversalQuarantine ? (
                      <div>
                        <strong>Reversal quarantine:</strong>{" "}
                        {decision.reversalQuarantine.blocked
                          ? `blocked (${decision.reversalQuarantine.reason})`
                          : `not blocked (${decision.reversalQuarantine.reason})`}
                        {decision.reversalQuarantine.researchEvidencePreserved
                          ? " · research evidence preserved"
                          : ""}
                      </div>
                    ) : null}
                    {decision.blockers.length > 0 ? (
                      <div>
                        <strong>Rejected because:</strong>{" "}
                        {decision.blockers.join(", ")}
                      </div>
                    ) : null}
                    <table
                      className="ai-data-table"
                      style={{ marginTop: "0.5rem", width: "100%" }}
                    >
                      <thead>
                        <tr>
                          <th>Strategy</th>
                          <th>Assessment</th>
                          <th>Score</th>
                          <th>Confirmation</th>
                          <th>Trend strength</th>
                          <th>Exhaustion</th>
                          <th>Structure</th>
                          <th>After-cost R</th>
                          <th>Probability</th>
                        </tr>
                      </thead>
                      <tbody>
                        {decision.crossStrategy.assessments.map(
                          (assessment) => (
                            <tr key={assessment.strategyId}>
                              <td>
                                {familyLabels[assessment.strategyId] ??
                                  assessment.strategyId}
                              </td>
                              <td>
                                {recommendationLabels[
                                  assessment.recommendation
                                ] ?? "WAIT"}
                              </td>
                              <td>{assessment.score.toFixed(2)}</td>
                              <td>{assessment.entryConfirmation}</td>
                              <td>{assessment.trendStrength.toFixed(2)}</td>
                              <td>{assessment.trendExhaustion.toFixed(2)}</td>
                              <td>
                                {assessment.marketStructure.classification}
                                {assessment.marketStructure.direction !==
                                "NEUTRAL"
                                  ? ` ${assessment.marketStructure.direction}`
                                  : ""}
                              </td>
                              <td>
                                {assessment.afterCostExpectedR != null
                                  ? assessment.afterCostExpectedR.toFixed(2)
                                  : "—"}
                              </td>
                              <td>
                                {assessment.calibratedProbability != null
                                  ? assessment.calibratedProbability.toFixed(2)
                                  : "uncalibrated"}
                              </td>
                            </tr>
                          ),
                        )}
                      </tbody>
                    </table>
                    {decision.crossStrategy.assessments.some(
                      (a) =>
                        (a.supportingEvidence?.length ?? 0) > 0 ||
                        (a.contradictingEvidence?.length ?? 0) > 0,
                    ) ? (
                      <details style={{ marginTop: "0.4rem" }}>
                        <summary>Supporting and conflicting evidence</summary>
                        <ul>
                          {decision.crossStrategy.assessments.map(
                            (assessment) => (
                              <li key={assessment.strategyId}>
                                <strong>
                                  {familyLabels[assessment.strategyId] ??
                                    assessment.strategyId}
                                  :
                                </strong>{" "}
                                supporting:{" "}
                                {assessment.supportingEvidence?.join(", ") ||
                                  "—"}{" "}
                                · conflicting:{" "}
                                {assessment.contradictingEvidence?.join(", ") ||
                                  "—"}
                              </li>
                            ),
                          )}
                        </ul>
                      </details>
                    ) : null}
                    <details style={{ marginTop: "0.4rem" }}>
                      <summary>Arbitration rule trace</summary>
                      <ul>
                        {decision.crossStrategy.arbitration.ruleTrace.map(
                          (trace, index) => (
                            <li key={`${trace.rule}-${index}`}>
                              {trace.rule} → {trace.outcome}: {trace.detail}
                            </li>
                          ),
                        )}
                      </ul>
                    </details>
                  </>
                )}
              </section>
            ))}
            <section
              aria-label="Strategy economics"
              style={{ marginTop: "0.75rem" }}
            >
              <h4>Strategy economics (last 30 days, after costs)</h4>
              <small>
                Grouped by executed strategy attribution and actual account
                currency; only completely settled closed trades contribute money
                amounts. Gross amounts are before commissions and swaps; net =
                gross &minus; commissions + swaps.
              </small>
              {snapshot.strategyEconomics.length === 0 ? (
                <p>No linked settled trades in the last 30 days.</p>
              ) : (
                <table className="ai-data-table" style={{ width: "100%" }}>
                  <thead>
                    <tr>
                      <th>Strategy</th>
                      <th>Currency</th>
                      <th>Closed</th>
                      <th>Unsettled</th>
                      <th>Missing close time</th>
                      <th>Gross gains</th>
                      <th>Gross losses</th>
                      <th>Commissions</th>
                      <th>Swaps</th>
                      <th>Net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.strategyEconomics.map((row) => (
                      <tr key={`${row.strategy}-${row.currency}`}>
                        <td>{row.strategy}</td>
                        <td>{row.currency}</td>
                        <td>{row.closedTrades}</td>
                        <td>{row.unsettledTrades}</td>
                        <td>{row.closedMissingCloseTime}</td>
                        <td>{money(row.grossGains)}</td>
                        <td>{money(row.grossLosses)}</td>
                        <td>{money(row.commissions)}</td>
                        <td>{money(row.swaps)}</td>
                        <td>{money(row.netPnl)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>
        ) : null}
      </div>
    </details>
  );
}
