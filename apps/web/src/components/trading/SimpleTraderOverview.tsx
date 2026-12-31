"use client";

import { TradingHelp } from "./TradingHelp";
import Link from "next/link";
import type {
  AiAutomationRuntimeStatusView,
  ClosedTradeReportSummaryView,
  TradingSessionView,
  UserCapitalAllocationView,
} from "@irexpro/types/execution";
import type { LivePositionRowView } from "@irexpro/types/live-account";
import type { TerminalBrokerView } from "@/lib/trader-terminal-status";
import { describeOpenPositionFeed, positionSetIdentity, type PositionFeedStatus } from "@/lib/open-position-feed";
import { formatVerifiedZero, isExactZero, verifiedEmptyPnlCurrency } from "@/lib/verified-empty-pnl";

type MoneyFormatter = (value: string | null | undefined, currency: string | null | undefined) => string;

export interface SimpleTraderOverviewProps {
  broker: TerminalBrokerView | null;
  sessionKnown: boolean;
  session: TradingSessionView | null;
  controlsVerified: boolean;
  protectionMessage: string | null;
  runtimeWarning: string | null;
  brokerAuthorizationRequired: boolean;
  allocation: UserCapitalAllocationView | null;
  report: { brokerConnectionId: string; summary: ClosedTradeReportSummaryView; windowEnd: string; refreshFailed?: boolean; positionSetAtWindowEnd?: string | null } | null;
  lastEngineEvaluationAt?: string | null;
  sessionRuntime?: Pick<AiAutomationRuntimeStatusView, "trading_session_id" | "registered" | "enabled" | "active" | "last_run_at" | "last_market_data_at" | "last_decision" | "last_publish_failed" | "research_uat"> | null;
  positions: readonly LivePositionRowView[];
  positionFeedStatus: PositionFeedStatus;
  positionReadAt?: string | null;
  paperExecutionScope: string | null;
  formatMoney: MoneyFormatter;
  formatSignedMoney: MoneyFormatter;
  formatTimestamp: (value: string | null | undefined) => string;
  sumDecimalStrings: (values: Array<string | null | undefined>) => string | null;
  historyHref: string;
}

/** Presentation only. Existing trading controls, confirmations and risk gates remain in the parent. */
export function SimpleTraderOverview(props: SimpleTraderOverviewProps) {
  const { broker, session, sessionKnown, controlsVerified, protectionMessage, runtimeWarning,
    brokerAuthorizationRequired, formatMoney, formatSignedMoney, formatTimestamp } = props;
  const id = broker?.id;
  const allocation = id && props.allocation?.brokerConnectionId === id ? props.allocation : null;
  const report = id && props.report?.brokerConnectionId === id ? props.report : null;
  const summary = report?.summary;
  const emptyCurrency = verifiedEmptyPnlCurrency(summary, broker?.accountCurrency, allocation?.accountCurrency);
  const completePnl = emptyCurrency ? "0" : summary && summary.totalTrades > 0 && summary.unresolvedPnlCount === 0 && summary.accountCurrency
    ? summary.netRealisedPnl : null;
  const pnlCurrency = emptyCurrency ?? summary?.accountCurrency;
  const pnlDisplay = completePnl == null ? "Unavailable"
    : isExactZero(completePnl) && pnlCurrency && /^[A-Z]{3}$/.test(pnlCurrency)
      ? formatVerifiedZero(pnlCurrency) : formatSignedMoney(completePnl, pnlCurrency);
  const outcomeCounts = summary && completePnl != null
    && [summary.wins, summary.losses, summary.totalTrades].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) && summary.totalTrades > 0 && summary.wins + summary.losses <= summary.totalTrades
    ? { wins: summary.wins, losses: summary.losses,
        other: summary.totalTrades - summary.wins - summary.losses }
    : null;
  const scopedSession = id && session?.brokerConnectionId === id ? session : null;
  const status = !sessionKnown ? "Status unverified"
    : !broker ? "Connect a broker"
    : session && !scopedSession ? "Session scope unverified"
    : scopedSession?.status === "ACTIVE" ? "Session active"
    : scopedSession ? scopedSession.status.replaceAll("_", " ").toLowerCase()
    : "Session stopped";
  const activity = scopedSession?.status === "ACTIVE" && sessionKnown && controlsVerified
    && !protectionMessage && !runtimeWarning && !brokerAuthorizationRequired;
  const sessionRuntime = sessionKnown && scopedSession?.status === "ACTIVE"
    && !runtimeWarning && props.sessionRuntime?.trading_session_id === scopedSession.id
    ? props.sessionRuntime : null;
  const decisionLabels: Record<string, string> = {
    NO_TRADE: "No qualifying trade",
    NO_NEW_MARKET_DATA: "No new market data",
    BLOCKED: "Entry blocked",
    ERROR: "Evaluation error",
    SIGNAL_PUBLISHED: "Signal published; execution not confirmed",
  };
  const sessionStartedAt = scopedSession?.startedAt;
  const lastRunAt = sessionRuntime?.last_run_at;
  const cycleVerified = Boolean(sessionRuntime?.registered && sessionStartedAt && lastRunAt
    && Number.isFinite(Date.parse(sessionStartedAt)) && Number.isFinite(Date.parse(lastRunAt))
    && Date.parse(lastRunAt) >= Date.parse(sessionStartedAt));
  const recordedDecision = !cycleVerified ? "Not verified"
    : sessionRuntime?.last_publish_failed ? "Signal publication failed"
    : sessionRuntime?.last_decision
      ? decisionLabels[sessionRuntime.last_decision] ?? "Evaluation recorded"
      : "No decision recorded";
  const rows = props.positions.filter((row) => id && row.brokerConnectionId === id);
  const paper = broker?.brokerId === "paper-broker";
  const feedStatus = !id || (paper && props.paperExecutionScope !== id)
    ? "PENDING" : props.positionFeedStatus;
  const position = describeOpenPositionFeed(rows, feedStatus);
  // The API supplies broker marks; never estimate money from chart prices.
  const unsettledPositions = rows.some(row => row.status !== "OPEN");
  const duplicatePositions = new Set(rows.map(row => row.id)).size !== rows.length;
  const validCurrency = (value: string | null | undefined): value is string => Boolean(value && /^[A-Z]{3}$/.test(value));
  const openCurrency = position.emptyConfirmed
    ? broker?.accountCurrency ?? allocation?.accountCurrency ?? pnlCurrency : position.currency;
  const allMarksPresent = rows.every(row => row.markSource != null && row.markObservedAt != null
    && Number.isFinite(Date.parse(row.markObservedAt)));
  const openPnl = position.emptyConfirmed ? "0" : !position.lastKnown && !unsettledPositions
    && !duplicatePositions && allMarksPresent && validCurrency(openCurrency)
    ? props.sumDecimalStrings(rows.map((row) => row.unrealisedPnl)) : null;
  const openDisplay = openPnl == null || !validCurrency(openCurrency) ? "Unavailable"
    : isExactZero(openPnl) ? formatVerifiedZero(openCurrency) : formatSignedMoney(openPnl, openCurrency);
  const currenciesAgree = validCurrency(pnlCurrency) && openCurrency === pnlCurrency
    && [broker?.accountCurrency, allocation?.accountCurrency].every(value => value == null || value === pnlCurrency);
  const reportMatchesPositions = Boolean(id && report?.positionSetAtWindowEnd != null
    && report.positionSetAtWindowEnd === positionSetIdentity(rows, id));
  const combinedPnl = completePnl != null && openPnl != null && !report?.refreshFailed
    && currenciesAgree && reportMatchesPositions && props.positionReadAt
    ? props.sumDecimalStrings([completePnl, openPnl]) : null;
  const combinedDisplay = combinedPnl == null ? "Unavailable"
    : isExactZero(combinedPnl) && validCurrency(pnlCurrency) ? formatVerifiedZero(pnlCurrency)
      : formatSignedMoney(combinedPnl, pnlCurrency);
  const pnlTone = combinedPnl == null ? "neutral" : Number(combinedPnl) < 0 ? "negative" : Number(combinedPnl) > 0 ? "positive" : "neutral";
  const combinedStatus = report?.refreshFailed ? "Closed report refresh pending"
    : unsettledPositions ? "Position reconciliation pending"
    : !reportMatchesPositions && report && openPnl != null ? "Synchronizing position changes"
    : combinedPnl == null ? "Waiting for verified account values" : "Realized 24h + open now";
  const oldestMark = openPnl != null && rows.length > 0
    ? rows.reduce((oldest, row) => Math.min(oldest, Date.parse(row.markObservedAt!)), Infinity) : null;
  const equity = allocation?.brokerEquity && allocation.accountCurrency
    ? formatMoney(allocation.brokerEquity, allocation.accountCurrency) : "Unavailable";

  return (
    <section className="simple-trader" aria-labelledby="simple-trader-title" data-testid="simple-trader-overview">
      <header className="simple-trader__header">
        <div>
          <p className="simple-trader__eyebrow"><span aria-hidden="true" className="simple-trader__brand-mark">✧</span> iRexPro · AI account overview</p>
          <div className="trade-help-line"><h2 id="simple-trader-title">{broker?.displayName || broker?.brokerName || "No account selected"}</h2><TradingHelp topic="simpleOverview" /></div>
        </div>
        <span className="simple-trader__account" data-environment={paper ? "PAPER" : broker?.accountType ?? "NONE"}>
          {paper ? "PAPER" : broker?.accountType ?? "No broker"}
        </span>
      </header>
      <div className="simple-trader__equity">
        <span>Broker equity</span>
        <strong data-testid="simple-broker-equity">{equity}</strong>
        <small>Selected account · broker-reported</small>
      </div>
      <div className="simple-trader__dial" data-active={activity} data-tone={pnlTone}>
        <svg viewBox="0 0 280 280" aria-hidden="true" className="simple-trader__ring">
          <circle cx="140" cy="140" r="132" className="simple-trader__ticks" />
          <circle cx="140" cy="140" r="120" className="simple-trader__track" />
          <circle cx="140" cy="140" r="120" className="simple-trader__arc" pathLength="100" />
          <circle cx="140" cy="140" r="105" className="simple-trader__inner" />
        </svg>
        <div className="simple-trader__dial-content">
          <span className="simple-trader__label">Combined net P&amp;L</span>
          <strong data-testid="simple-combined-pnl" data-unavailable={combinedPnl == null}>{combinedDisplay}</strong>
          <span>{combinedStatus}</span>
          <small>{combinedPnl != null ? "Updates with verified broker marks" : "No estimate substituted"}</small>
        </div>
      </div>
      <div className="simple-trader__live-breakdown" aria-label="Account profit and open positions">
        <div>
          <span>{report?.refreshFailed ? "Last known net P&L · 24h" : "Realized net P&L · 24h"}</span>
          <strong data-testid="simple-realised-pnl">{pnlDisplay}</strong>
          <small>{summary?.unresolvedPnlCount ? "Broker settlement pending" : emptyCurrency ? "No closed trades · 24h" : report ? "Broker-scoped report" : "Waiting for verified report"}</small>
          <small>{report ? "Through " + formatTimestamp(report.windowEnd) : "No estimate substituted"}</small>
          {report?.refreshFailed && <small role="status">Refresh failed · previous report only</small>}
        </div>
        <div>
          <span>Open net P&amp;L · now</span>
          <strong data-testid="simple-open-pnl" data-tone={openPnl == null ? "neutral" : Number(openPnl) < 0 ? "negative" : Number(openPnl) > 0 ? "positive" : "neutral"}>{openDisplay}</strong>
          <small>{oldestMark != null && Number.isFinite(oldestMark) ? "Oldest mark " + formatTimestamp(new Date(oldestMark).toISOString())
            : position.emptyConfirmed ? "No tracked open positions" : "Awaiting verified broker marks"}</small>
        </div>
        <a href="#simple-open-positions">
          <span>Open positions</span>
          <strong data-testid="simple-open-position-count">{position.countLabel}</strong>
          <small>{unsettledPositions ? "Includes unresolved exposure" : "View position details ↗"}</small>
        </a>
        <div>
          <span>Position feed</span>
          <strong>{feedStatus === "CURRENT" ? "Current" : feedStatus === "PENDING" ? "Checking" : "Delayed"}</strong>
          <small>{props.positionReadAt ? "Received " + formatTimestamp(props.positionReadAt) : "Awaiting snapshot"}</small>
        </div>
      </div>
      <div className="simple-trader__status" role="status" data-testid="simple-session-status">
        <span className="simple-trader__dot" data-active={activity} aria-hidden="true" />
        <div><strong>{status}</strong><p>{protectionMessage || runtimeWarning || (brokerAuthorizationRequired
          ? "Broker automation authorization required."
          : activity ? "Active session. Orders still require all server checks."
          : "Review the account controls and trading notices below.")}</p></div>
      </div>
      <div className="simple-trader__engine">
        <div><span>Last recorded market evaluation</span><strong>{formatTimestamp(props.lastEngineEvaluationAt)}</strong></div>
        <small>Shared engine observation, not proof of an entry or scan for this account.</small>
      </div>
      {scopedSession?.status === "ACTIVE" && sessionKnown && (
        <div className="simple-trader__engine" aria-label="Selected session runtime evidence">
          <div><span>Selected session engine</span><strong>{!sessionRuntime
            ? "Unverified" : sessionRuntime.registered && sessionRuntime.enabled && sessionRuntime.active
              ? "Runtime reports active" : "Runtime not active"}</strong></div>
          {sessionRuntime && (
            <>
              <div><span>Session started</span><strong>{formatTimestamp(sessionStartedAt)}</strong></div>
              <div><span>Last recorded cycle</span><strong>{cycleVerified ? formatTimestamp(lastRunAt) : "Not verified"}</strong></div>
              <div><span>Market data through</span><strong>{cycleVerified ? formatTimestamp(sessionRuntime.last_market_data_at) : "Not verified"}</strong></div>
              <div><span>Last recorded decision</span><strong>{recordedDecision}</strong></div>
              {cycleVerified && sessionRuntime.research_uat === true && <small>Research replay telemetry; not proof of live market activity.</small>}
            </>
          )}
          <small>Session-specific runtime evidence; an active engine is not a confirmed trade.</small>
        </div>
      )}
      {allocation?.hasAllocation && (
        <div className="simple-trader__capital">
          <strong>AI capital allocation</strong>
          <div className="simple-trader__metrics simple-trader__metrics--allocation">
            <div><span>Allocated</span><strong>{formatMoney(allocation.allocatedCapital, allocation.accountCurrency)}</strong></div>
            <div><span>Committed</span><strong>{formatMoney(allocation.committedCapital, allocation.accountCurrency)}</strong></div>
            <div><span>Available</span><strong>{formatMoney(allocation.availableCapital, allocation.accountCurrency)}</strong></div>
          </div>
          <small>Committed capital is margin reserved across AI trades, not a realized loss.</small>
        </div>
      )}
      <div className="simple-trader__metrics">
        <div><span>{report?.refreshFailed ? "Last known closed · 24h" : "Closed · 24h"}</span><strong>{summary?.totalTrades ?? "—"}</strong></div>
        <div><span>{report?.refreshFailed ? "Last known win rate · 24h" : "Win rate · 24h"}</span><strong>{summary?.unresolvedPnlCount === 0 && summary.winRate != null ? (summary.winRate * 100).toFixed(1) + "%" : "—"}</strong></div>
      </div>
      {outcomeCounts && summary && (
        <div className="simple-trader__outcomes">
          <strong>{report?.refreshFailed ? "Last known closed trade outcomes · 24h" : "Closed trade outcomes · 24h"}</strong>
          <div className="simple-trader__outcome-bar" aria-hidden="true">
            <span data-outcome="win" style={{ flexGrow: outcomeCounts.wins }} />
            <span data-outcome="loss" style={{ flexGrow: outcomeCounts.losses }} />
            <span data-outcome="other" style={{ flexGrow: outcomeCounts.other }} />
          </div>
          <div className="simple-trader__outcome-labels">
            <span>{outcomeCounts.wins} wins</span>
            <span>{outcomeCounts.losses} losses</span>
            <span>{outcomeCounts.other} other</span>
          </div>
          <small>Trade counts, not a profit or equity chart.</small>
        </div>
      )}
      {completePnl != null && summary?.accountCurrency && (
        <div className="simple-trader__capital">
          <strong>{report?.refreshFailed ? "Last known profit quality · 24h" : "Profit quality · 24h"}</strong>
          <div className="simple-trader__metrics">
            <div><span>Gross profit</span><strong>{formatMoney(summary.grossProfit, summary.accountCurrency)}</strong></div>
            <div><span>Gross loss</span><strong>{formatMoney(summary.grossLoss, summary.accountCurrency)}</strong></div>
            <div><span>Net explicit costs</span><strong>{formatSignedMoney(summary.totalExplicitCosts, summary.accountCurrency)}</strong></div>
            <div><span>Net expectancy / trade</span><strong>{formatSignedMoney(summary.expectancyPerTrade, summary.accountCurrency)}</strong></div>
          </div>
          <small>Costs are net broker charges; a negative value represents net credits. Win rate alone does not establish profitability.</small>
        </div>
      )}
      <div className="simple-trader__footer">
        <span>Combined P&amp;L adds the rolling 24-hour realized net and currently verified open net values for tracked positions in this account. These are separate refreshed snapshots, not a lifetime return or a broker equity total. Ring motion is decorative.</span>
        <Link href={props.historyHref} prefetch={false}>View trade history</Link>
      </div>
    </section>
  );
}
