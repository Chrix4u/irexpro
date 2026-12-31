"use client";

import { useId, useState } from "react";
import styles from "./TradingHelp.module.css";

/**
 * Contextual explanations use an in-flow disclosure, not an overlay.
 * This avoids covering trading actions and supports touch and keyboard alike.
 * Labels and content are explanatory only; never derive trading authority here.
 */
const topics = {
  view: ["Trader view", "Simple Mode gives you the essential account overview. Professional Mode shows more detail. Switching views changes only the display, not which trades the AI can place."],
  account: ["Broker account", "Select the account you want to view and manage. DEMO uses a broker's practice funds; PAPER is an internal simulation; LIVE uses real money and can lose it. A connected account is not necessarily authorized to trade."],
  allocation: ["AI capital allocation", "This is the amount you choose to make available to the AI, not a deposit or a fixed amount for each order. Available is unused capacity; committed is capital reserved for positions and orders. Allocation is not a guaranteed loss limit."],
  session: ["AI session", "Start AI Trading opens a confirmation and asks the server to start a session for the selected account. Running means the session is active, not that an order has been placed. Stop requires confirmation and requests closure of AI-opened positions. Broker execution may take time."],
  equity: ["Equity", "The broker's current account value, including unrealized gains and losses. It can change while positions are open. A missing or unverified value is not zero."],
  allocationMetric: ["AI Allocation", "The capital shared by AI trades for this account. Available is currently unused; in use is committed. This is not the account balance or a guaranteed maximum loss."],
  realised: ["24h Net P&L", "Profit and loss from closed trades over the last 24 hours, after recorded trading costs. It excludes positions still open. Pending broker settlement may delay the final amount."],
  openPnl: ["Open P&L", "Unrealized profit or loss on open AI-managed positions, based on verified broker prices. It can change before positions close; it is not money already earned."],
  simpleOverview: ["Account overview", "Broker equity is the account value. Combined net P&L adds verified closed net P&L for the last 24 hours to current open P&L only when account values and position evidence agree. An unavailable amount is not zero."],
  readiness: ["Trade Readiness", "The score describes current setup strength, not a countdown or probability of a profitable trade. A high score does not guarantee an entry: fresh data, risk, broker and execution checks must also pass."],
  performance: ["Recent Performance", "The last 24 hours of completed trades. Gross profit and gross losses are before separately recorded broker costs. Net P&L includes recorded commission and financing; win rate counts trades, not the money won."],
  profitQuality: ["Profit quality", "Profit factor compares gross gains to gross losses; average win and loss show typical closed-trade outcomes; expectancy is the average result per trade in this sample. Past results and small samples cannot predict future returns."],
  capital: ["Capital breakdown", "The capital pool is divided into available capacity and commitments for positions and orders. Margin is the broker collateral required to open or maintain a position; it is not the maximum possible loss."],
  market: ["Market chart", "Choose a currency pair and M1 (one minute), M5, M15, H1 (one hour) or H4 to view prices. Chart selection changes your view, not the AI strategy. Open, high and low describe a candle; spread is the difference between the buy and sell quotes."],
  analysis: ["Market analysis", "The current model evaluates market conditions and explains why it may wait. A signal or high readiness score is not an executed order. Market closure, delayed prices, or risk checks can prevent entry."],
  positions: ["Open Positions", "These are AI-managed trades not yet closed. BUY and SELL show direction; lot size shows volume; entry/current price and open P&L describe the position. A stop loss requests closure at a loss threshold, but gaps or slippage may cause larger losses. Close all requests closure of the displayed AI positions; verify the broker outcome."],
  closed: ["Closed Trades", "Completed trades and their realized profit or loss. Profit already booked is different from the changing P&L on open positions. Use View all for the full history and reports; final settlement may still be pending."],
  activity: ["Recent AI Activity", "Recent execution activity, including orders, fills and outcomes. A model decision, proposed order or rejected request is not a confirmed filled trade. Open View all for more detail."],
  model: ["Model policy and decision engine", "The session policy describes the selected account's verified execution mode. The global preset is separate, and last evaluated account identifies the most recent recorded model decision, not trading permission. FULL AUTO means eligible decisions may be executed only after all applicable checks."],
  risk: ["Risk settings", "These settings are account-specific and control when new AI entries may be restricted. The displayed daily-loss mode and LIVE limits are not a promise of safety. Editing settings does not start AI Trading."],
  protection: ["Daily-loss protection", "Automatic protection blocks new entries when the configured daily-loss limit is reached. Owner Decision lets you review available actions; keeping protection leaves the pause in place. Disabling this application guard does not disable all risk checks or erase earlier losses. Losses can exceed limits."],
  livePolicy: ["LIVE trading policy", "These are upper limits on eligible LIVE trades, not targets or guarantees. Changes require the appropriate validated account and authorization. Drafts do not change active limits; a proposal that requires review stays inactive until approved."],
  concurrency: ["Maximum concurrent positions", "This is an upper limit on simultaneous exposure, including open, pending and in-flight positions. It does not mean the AI must fill every available position."],
  lots: ["Maximum lots per order", "A lot is a unit of trading volume. The maximum is a ceiling, not a minimum: a signal, margin, stop-loss risk, exposure and broker rules can all require a smaller size or no order."],
  perTradeRisk: ["Risk per trade", "The planned loss budget for a new trade as a percentage of the applicable account basis. Stop-loss estimates are not guarantees; slippage, gaps and trading costs can produce larger losses."],
  dailyLimit: ["Daily loss limit", "A percentage used by the daily-loss guard within the configured risk period; other account and portfolio restrictions still apply. A daily limit does not guarantee an exact maximum loss."],
  leverage: ["Effective leverage ceiling", "An upper limit on how much exposure may be opened relative to capital, also subject to the broker's limits. Greater leverage increases exposure and potential loss."],
  preferredLot: ["Preferred lot size", "This is a preference for order volume, not a promised minimum. The actual approved order may be smaller or blocked when account, risk or broker constraints require it."],
  exposure: ["Currency exposure thresholds", "Concentration measures combined exposure to a currency across positions. The reduction threshold limits additional concentration; the blocking threshold can prevent additional exposure. Neither overrides other safeguards."],
  apg: ["Adaptive Profit Guardian", "Displays account-scoped evidence and the reported profit protection state. Research and monitoring status do not guarantee profit or authorize trades. Read the mode and status shown rather than assuming protection is active."],
  ati: ["Adaptive Trading Intelligence", "Model research and forecast evidence for the selected account. Forecasts are uncertain; read-only or research status does not grant trading permission or guarantee market direction."],
  safeguards: ["Automatic risk protection", "The server checks account limits and market safety before new entries. A pause can have several causes. Changing daily-loss protection alone does not remove margin, exposure, authorization or broker checks."],
} as const;

export type TradingHelpTopic = keyof typeof topics;

export function TradingHelp({topic}: {topic: TradingHelpTopic}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const [label, text] = topics[topic];

  return (
    <span className={styles.root} data-expanded={expanded}>
      <button
        type="button"
        className={styles.trigger}
        aria-label={`Explain ${label}`}
        aria-expanded={expanded}
        aria-controls={id}
        aria-describedby={expanded ? id : undefined}
        onClick={() => setExpanded(value => !value)}
        onKeyDown={event => {
          if (event.key === "Escape" && expanded) {
            event.preventDefault();
            event.stopPropagation();
            setExpanded(false);
          }
        }}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6"/>
          <path d="M12 10.5v6M12 7.5v.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
        </svg>
      </button>
      <span id={id} className={styles.note} hidden={!expanded}>{text}</span>
    </span>
  );
}
