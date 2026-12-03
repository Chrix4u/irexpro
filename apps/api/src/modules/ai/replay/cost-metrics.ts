/**
 * Cost-aware profitability metrics (directive 2026-12-02, section 8).
 *
 * Single implementation shared by the replay harness and the corpus
 * reproduction. Rules:
 *   - NO DOUBLE COUNTING: each trade carries a priceBasis. OBSERVED_FILL
 *     P&L already includes spread and slippage in its prices, so only the
 *     commission/swap components are added on top. MIDPOINT-basis trades
 *     (candle-mid simulation) carry spread and slippage inside their
 *     simulated gross instead. The two bases are reported separately and
 *     never silently mixed.
 *   - INCOMPLETE SETTLEMENT IS NEVER ZERO-FILLED: trades lacking complete
 *     financial settlement are excluded from financial aggregates and
 *     counted in incompleteSettlementCount (directive section 7).
 *   - Metrics: grossProfit, grossLoss, netProfit, profitFactor,
 *     expectancy, winRate, avgWinner, avgLoser, payoffRatio, sharpe
 *     (per-trade), maxDrawdown, resultPerUnitRisk, plus totals for
 *     commission, swap and lots; breakdowns by instrument, direction,
 *     session, strategy, execution authority and data provenance.
 */

export type ReplayProvenance = 'BROKER_NATIVE' | 'VERIFIED_THIRD_PARTY' | 'SYNTHETIC';
export type TradePriceBasis = 'OBSERVED_FILL' | 'MIDPOINT';

export interface TradeRecord {
  tradeId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  strategyRoute: string | null;
  executionAuthorityPath: string | null;
  m1Route: string | null;
  session: string;
  openedAt: string;
  closedAt: string | null;
  /** Signed gross P&L in USD before commission/swap; null = unsettled. */
  grossPnlUsd: number | null;
  /** Signed commission in USD (typically negative); null = unknown. */
  commissionUsd: number | null;
  /** Signed swap in USD; null = unknown. */
  swapUsd: number | null;
  /** Signed net P&L (gross + commission + swap); null = unsettled. */
  netPnlUsd: number | null;
  lots: number;
  riskAtStopUsd: number | null;
  priceBasis: TradePriceBasis;
  provenance: ReplayProvenance;
  /** Whether opposite-direction tactical evidence existed at decision time. */
  oppositeDirectionEvidenceAvailable: boolean;
}

export interface MetricsBreakdown {
  key: string;
  trades: number;
  netPnlUsd: number;
  wins: number;
  losses: number;
  profitFactor: number | null;
}

export interface CostAwareMetrics {
  settledTrades: number;
  incompleteSettlementCount: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  netPnlUsd: number;
  commissionUsd: number;
  swapUsd: number;
  lots: number;
  wins: number;
  losses: number;
  winRate: number | null;
  profitFactor: number | null;
  expectancyUsd: number | null;
  avgWinnerUsd: number | null;
  avgLoserUsd: number | null;
  payoffRatio: number | null;
  /** Per-trade Sharpe (mean/std of net P&L); no annualisation claimed. */
  sharpePerTrade: number | null;
  maxDrawdownUsd: number;
  resultPerUnitRisk: number | null;
  observedFillTrades: number;
  midpointSimulatedTrades: number;
  byInstrument: MetricsBreakdown[];
  byDirection: MetricsBreakdown[];
  bySession: MetricsBreakdown[];
  byStrategy: MetricsBreakdown[];
  byAuthority: MetricsBreakdown[];
  byProvenance: MetricsBreakdown[];
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function isSettled(trade: TradeRecord): boolean {
  return (
    trade.netPnlUsd != null &&
    Number.isFinite(trade.netPnlUsd) &&
    trade.grossPnlUsd != null &&
    Number.isFinite(trade.grossPnlUsd)
  );
}

function breakdown(
  trades: TradeRecord[],
  keyOf: (trade: TradeRecord) => string,
): MetricsBreakdown[] {
  const groups = new Map<string, TradeRecord[]>();
  for (const trade of trades) {
    if (!isSettled(trade)) continue;
    const key = keyOf(trade) || 'UNKNOWN';
    const list = groups.get(key) ?? [];
    list.push(trade);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => {
      const net = list.reduce((sum, t) => sum + (t.netPnlUsd ?? 0), 0);
      const grossWin = list.reduce((s, t) => s + Math.max(0, t.grossPnlUsd ?? 0), 0);
      const grossLoss = list.reduce((s, t) => s + Math.min(0, t.grossPnlUsd ?? 0), 0);
      return {
        key,
        trades: list.length,
        netPnlUsd: round(net),
        wins: list.filter((t) => (t.netPnlUsd ?? 0) > 0).length,
        losses: list.filter((t) => (t.netPnlUsd ?? 0) < 0).length,
        profitFactor: grossLoss < 0 ? round(grossWin / -grossLoss, 4) : null,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function computeCostAwareMetrics(trades: TradeRecord[]): CostAwareMetrics {
  const settled = trades.filter(isSettled);
  const incomplete = trades.length - settled.length;

  const grossProfit = settled.reduce((s, t) => s + Math.max(0, t.grossPnlUsd ?? 0), 0);
  const grossLoss = settled.reduce((s, t) => s + Math.min(0, t.grossPnlUsd ?? 0), 0);
  const net = settled.reduce((s, t) => s + (t.netPnlUsd ?? 0), 0);
  const commission = settled.reduce((s, t) => s + (t.commissionUsd ?? 0), 0);
  const swap = settled.reduce((s, t) => s + (t.swapUsd ?? 0), 0);
  const lots = settled.reduce((s, t) => s + t.lots, 0);
  const winners = settled.filter((t) => (t.netPnlUsd ?? 0) > 0);
  const losers = settled.filter((t) => (t.netPnlUsd ?? 0) < 0);
  const avgWinner = winners.length
    ? winners.reduce((s, t) => s + (t.netPnlUsd ?? 0), 0) / winners.length
    : null;
  const avgLoser = losers.length
    ? losers.reduce((s, t) => s + (t.netPnlUsd ?? 0), 0) / losers.length
    : null;
  const nets = settled.map((t) => t.netPnlUsd ?? 0);
  const mean = nets.length ? net / nets.length : 0;
  const variance =
    nets.length > 1 ? nets.reduce((s, v) => s + (v - mean) ** 2, 0) / (nets.length - 1) : 0;
  const std = Math.sqrt(variance);

  // Max drawdown over the chronological cumulative net sequence.
  const chronological = [...settled].sort(
    (a, b) =>
      new Date(a.closedAt ?? a.openedAt).getTime() - new Date(b.closedAt ?? b.openedAt).getTime(),
  );
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const trade of chronological) {
    cumulative += trade.netPnlUsd ?? 0;
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
  }

  const riskTotal = settled.reduce((s, t) => s + (t.riskAtStopUsd ?? 0), 0);
  const riskTrades = settled.filter((t) => t.riskAtStopUsd != null).length;

  return {
    settledTrades: settled.length,
    incompleteSettlementCount: incomplete,
    grossProfitUsd: round(grossProfit),
    grossLossUsd: round(grossLoss),
    netPnlUsd: round(net),
    commissionUsd: round(commission),
    swapUsd: round(swap),
    lots: round(lots, 2),
    wins: winners.length,
    losses: losers.length,
    winRate: settled.length ? round((winners.length / settled.length) * 100, 2) : null,
    profitFactor: grossLoss < 0 ? round(grossProfit / -grossLoss, 4) : null,
    expectancyUsd: settled.length ? round(net / settled.length) : null,
    avgWinnerUsd: avgWinner != null ? round(avgWinner) : null,
    avgLoserUsd: avgLoser != null ? round(avgLoser) : null,
    payoffRatio:
      avgWinner != null && avgLoser != null && avgLoser < 0
        ? round(avgWinner / -avgLoser, 4)
        : null,
    sharpePerTrade: std > 0 ? round(mean / std, 4) : null,
    maxDrawdownUsd: round(maxDrawdown),
    resultPerUnitRisk: riskTotal > 0 && riskTrades > 0 ? round(net / riskTotal, 4) : null,
    observedFillTrades: settled.filter((t) => t.priceBasis === 'OBSERVED_FILL').length,
    midpointSimulatedTrades: settled.filter((t) => t.priceBasis === 'MIDPOINT').length,
    byInstrument: breakdown(trades, (t) => t.instrument),
    byDirection: breakdown(trades, (t) => t.direction),
    bySession: breakdown(trades, (t) => t.session),
    byStrategy: breakdown(trades, (t) => t.strategyRoute ?? 'UNKNOWN'),
    byAuthority: breakdown(trades, (t) => t.executionAuthorityPath ?? 'UNKNOWN'),
    byProvenance: breakdown(trades, (t) => t.provenance),
  };
}
