/**
 * Per-strategy (per-engine) performance reporting (assignment §11,
 * architect-review P1-2).
 *
 * Realized metrics come from SQL over trading.trades with durable engine
 * attribution (engine_code, COALESCE('LEGACY_UNATTRIBUTED')).
 *
 * Honesty contract (P1-2):
 *   - Floating P&L is UNKNOWN (null) — never zero — when live broker marks
 *     are not available for ANY open trade of a row; `openNow` and
 *     order-state counts are always reported (losers never hide).
 *   - maxDrawdown is the TRUE closed-equity-curve max peak-to-trough
 *     drawdown (window-function cumulative equity), NOT the worst single
 *     trade.
 *   - gross/net are exact: grossRealizedPnl = SUM(realised_pnl),
 *     transactionCosts = SUM(commission + swap), netRealizedPnl = gross −
 *     costs. Profit factor uses gross profit/loss BEFORE costs.
 *   - DEMO/LIVE AND currency separation: rows are grouped by (engine,
 *     account_type, account_currency) — never mixed.
 *   - Recovery stats are reconciled to CONFIRMED executions: a recovery
 *     outcome only counts when the underlying trade is CLOSED.
 */
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ENGINE_OWNERSHIP_LEGACY } from './engine-ownership-constants';

export interface EnginePerformanceQuery {
  userId: string;
  accountType?: 'DEMO' | 'LIVE';
  /** Optional live net P&L per open tradeId (account currency). */
  liveNetByTradeId?: Map<string, string>;
}

interface TradeAgg {
  engine: string;
  account_type: string;
  account_currency: string | null;
  opened: string;
  closed: string;
  open_now: string;
  pending_now: string;
  reconciliation_pending_now: string;
  gross_profit: string | null;
  gross_loss: string | null;
  gross_realized: string | null;
  costs: string | null;
  wins: string;
  losses: string;
  avg_hold_seconds: string | null;
  max_mae: string | null;
  max_mfe: string | null;
  peak_surrender: string | null;
  rejected: string;
}

interface DrawdownAgg {
  engine: string;
  account_type: string;
  account_currency: string | null;
  max_drawdown: string | null;
}

function num(v: string | number | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function dec(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return '0';
  return n.toFixed(digits);
}

@Injectable()
export class EnginePerformanceReportService {
  constructor(private readonly dataSource: DataSource) {}

  async report(query: EnginePerformanceQuery): Promise<{
    rows: Array<Record<string, unknown>>;
    instruments: Array<Record<string, unknown>>;
    combinedFloatingIncluded: boolean;
    floatingPnlBasis: 'LIVE_MARKS' | 'UNPROVABLE_WITHOUT_LIVE_MARKS';
    generatedAt: string;
  }> {
    const params: unknown[] = [query.userId];
    let accountFilter = '';
    if (query.accountType) {
      params.push(query.accountType);
      accountFilter = 'AND bc.account_type = $2';
    }

    // Realized aggregates per (engine, account type, CURRENCY).
    const rows: TradeAgg[] = await this.dataSource.query(
      `SELECT
         COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
         bc.account_type AS account_type,
         t.account_currency AS account_currency,
         COUNT(*)::text AS opened,
         COUNT(*) FILTER (WHERE t.status = 'CLOSED')::text AS closed,
         COUNT(*) FILTER (WHERE t.status IN ('PENDING','OPEN','RECONCILIATION_PENDING'))::text AS open_now,
         COUNT(*) FILTER (WHERE t.status = 'PENDING')::text AS pending_now,
         COUNT(*) FILTER (WHERE t.status = 'RECONCILIATION_PENDING')::text AS reconciliation_pending_now,
         SUM(CASE WHEN t.realised_pnl > 0 THEN t.realised_pnl ELSE 0 END)::text AS gross_profit,
         SUM(CASE WHEN t.realised_pnl < 0 THEN t.realised_pnl ELSE 0 END)::text AS gross_loss,
         SUM(COALESCE(t.realised_pnl, 0))::text AS gross_realized,
         SUM(COALESCE(t.commission, 0) + COALESCE(t.swap, 0))::text AS costs,
         COUNT(*) FILTER (WHERE t.status = 'CLOSED' AND t.realised_pnl > 0)::text AS wins,
         COUNT(*) FILTER (WHERE t.status = 'CLOSED' AND t.realised_pnl < 0)::text AS losses,
         AVG(EXTRACT(EPOCH FROM (t.closed_at - t.opened_at)))::text AS avg_hold_seconds,
         MIN(COALESCE(t.max_adverse_pnl, 0))::text AS max_mae,
         MAX(COALESCE(t.max_favorable_pnl, 0))::text AS max_mfe,
         MAX(COALESCE(t.profit_giveback, 0))::text AS peak_surrender,
         COUNT(*) FILTER (WHERE t.status = 'REJECTED' OR t.broker_rejection_reason IS NOT NULL)::text AS rejected
       FROM trading.trades t
       JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
       WHERE t.user_id = $1 ${accountFilter}
       GROUP BY 1, 2, 3
       ORDER BY 1, 2, 3`,
      params,
    );

    // TRUE equity-curve max drawdown per group: cumulative closed-trade
    // equity ordered by (closed_at, id); drawdown = max(peak − equity).
    const ddParams: unknown[] = [query.userId];
    let ddAccountFilter = '';
    if (query.accountType) {
      ddParams.push(query.accountType);
      ddAccountFilter = 'AND bc.account_type = $2';
    }
    const drawdownRows: DrawdownAgg[] = await this.dataSource.query(
      `WITH closed_trades AS (
         SELECT COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
                bc.account_type AS account_type,
                t.account_currency AS account_currency,
                t.id,
                t.closed_at,
                COALESCE(t.realised_pnl, 0) AS pnl
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.user_id = $1
            AND t.status = 'CLOSED'
            AND t.closed_at IS NOT NULL
            ${ddAccountFilter}
       ),
       curve AS (
         SELECT engine, account_type, account_currency, closed_at, id,
                SUM(pnl) OVER (PARTITION BY engine, account_type, COALESCE(account_currency, '')
                                ORDER BY closed_at, id
                                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS equity
           FROM closed_trades
       ),
       dd AS (
         SELECT engine, account_type, account_currency,
                equity,
                MAX(equity) OVER (PARTITION BY engine, account_type, COALESCE(account_currency, '')
                                   ORDER BY closed_at, id
                                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS peak
           FROM curve
       )
       SELECT engine, account_type, account_currency,
              MAX(peak - equity)::text AS max_drawdown
         FROM dd
        GROUP BY engine, account_type, account_currency`,
      ddParams,
    );
    // The window functions compute the running closed-equity curve and its
    // running peak; the max peak-to-equity gap is the true max drawdown.
    const drawdownByGroup = new Map(
      drawdownRows.map((r) => [`${r.engine}|${r.account_type}|${r.account_currency ?? ''}`, r]),
    );

    // Recovery stats per engine — RECONCILED to confirmed executions: an
    // outcome only counts when the underlying trade actually reached CLOSED.
    const recoveryParams: unknown[] = [query.userId];
    let recoveryFilter = '';
    if (query.accountType) {
      recoveryParams.push(query.accountType);
      recoveryFilter = 'AND r2.account_type = $2';
    }
    const recoveryRows: Array<{
      engine: string;
      total: string;
      harvested_confirmed: string;
      closed_confirmed: string;
    }> = await this.dataSource.query(
      `SELECT r.engine, COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE r.state = 'HARVESTED' AND t.status = 'CLOSED')::text AS harvested_confirmed,
              COUNT(*) FILTER (WHERE r.state LIKE 'CLOSED_%' AND t.status = 'CLOSED')::text AS closed_confirmed
         FROM trading.smart_recovery_states r
         JOIN trading.trades t ON t.id = r.trade_id
         JOIN broker.broker_connections r2 ON r2.id = t.broker_connection_id
        WHERE r.user_id = $1 ${recoveryFilter}
        GROUP BY r.engine`,
      recoveryParams,
    );
    const recoveryByEngine = new Map(recoveryRows.map((r) => [r.engine, r]));

    // Floating P&L per (engine, account type, currency) over OPEN trades —
    // UNKNOWN (null) when any open trade lacks a live mark (P1-2).
    const openRows: Array<{
      trade_id: string;
      engine: string;
      account_type: string;
      account_currency: string | null;
      net: string | null;
    }> = await this.dataSource.query(
      `SELECT t.id AS trade_id,
                COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
                bc.account_type AS account_type,
                t.account_currency AS account_currency
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.user_id = $1
            AND t.status IN ('PENDING','OPEN','RECONCILIATION_PENDING') ${accountFilter}`,
      params,
    );
    const floatingByGroup = new Map<string, number>();
    const floatingKnownByGroup = new Map<string, boolean>();
    let floatingBasis: 'LIVE_MARKS' | 'UNPROVABLE_WITHOUT_LIVE_MARKS' =
      query.liveNetByTradeId && query.liveNetByTradeId.size > 0
        ? 'LIVE_MARKS'
        : 'UNPROVABLE_WITHOUT_LIVE_MARKS';
    for (const row of openRows) {
      const key = `${row.engine}|${row.account_type}|${row.account_currency ?? ''}`;
      const live = query.liveNetByTradeId?.get(row.trade_id);
      if (live === undefined) {
        floatingBasis = 'UNPROVABLE_WITHOUT_LIVE_MARKS';
        floatingKnownByGroup.set(key, false);
      } else {
        if (floatingKnownByGroup.get(key) !== false) floatingKnownByGroup.set(key, true);
        floatingByGroup.set(key, (floatingByGroup.get(key) ?? 0) + num(live));
      }
    }

    const outRows = rows.map((r) => {
      const groupKey = `${r.engine}|${r.account_type}|${r.account_currency ?? ''}`;
      const recovery = recoveryByEngine.get(r.engine);
      const closed = num(r.closed);
      const wins = num(r.wins);
      const grossProfit = num(r.gross_profit);
      const grossLoss = Math.abs(num(r.gross_loss));
      const costs = num(r.costs);
      const grossRealized = num(r.gross_realized);
      const netRealized = grossRealized - costs;
      const floatingKnown = floatingKnownByGroup.get(groupKey) === true;
      const floating = floatingByGroup.get(groupKey) ?? 0;
      const hasOpen = num(r.open_now) > 0;
      // UNKNOWN when there are open trades but no provable live marks for
      // all of them — reported as null, NEVER as zero (P1-2).
      const floatingUnknown = hasOpen && !floatingKnown;
      return {
        engine: r.engine,
        accountType: r.account_type as 'DEMO' | 'LIVE',
        accountCurrency: r.account_currency ?? 'UNKNOWN',
        opened: num(r.opened),
        closed,
        openNow: num(r.open_now),
        // Order-state accuracy (P1-2): explicit pending / reconciliation counts.
        pendingNow: num(r.pending_now),
        reconciliationPendingNow: num(r.reconciliation_pending_now),
        grossRealizedPnl: dec(grossRealized),
        transactionCosts: dec(costs),
        netRealizedPnl: dec(netRealized),
        grossProfit: dec(grossProfit),
        grossLoss: dec(grossLoss),
        // Floating is reported SEPARATELY; null = UNKNOWN (unprovable), a
        // number = live-mark-backed. combinedRealizedPlusFloating is only
        // meaningful when floating is known.
        floatingPnl: floatingUnknown ? null : dec(floating),
        floatingPnlKnown: !floatingUnknown,
        combinedRealizedPlusFloating: floatingUnknown ? null : dec(netRealized + floating),
        winRate: closed > 0 ? dec((wins / closed) * 100) : '0',
        averageHoldSeconds: dec(num(r.avg_hold_seconds), 1),
        profitFactor: grossLoss > 0 ? dec(grossProfit / grossLoss) : grossProfit > 0 ? 'INF' : '0',
        expectancyPerTrade: closed > 0 ? dec(netRealized / closed) : '0',
        // TRUE closed-equity-curve max drawdown (not the worst single trade).
        maxDrawdown: dec(num(drawdownByGroup.get(groupKey)?.max_drawdown ?? 0)),
        maxAdverseExcursion: dec(num(r.max_mae)),
        maxFavorableExcursion: dec(num(r.max_mfe)),
        peakSurrender: dec(num(r.peak_surrender)),
        // Recovery stats reconciled to CONFIRMED executions (P1-2).
        recoveryTotal: recovery ? num(recovery.total) : 0,
        recoveryHarvestedConfirmed: recovery ? num(recovery.harvested_confirmed) : 0,
        recoveryClosedConfirmed: recovery ? num(recovery.closed_confirmed) : 0,
        rejectedOrders: num(r.rejected),
      };
    });

    const instrumentRows: Array<{
      engine: string;
      instrument: string;
      account_type: string;
      account_currency: string | null;
      trades: string;
      net_realized: string;
    }> = await this.dataSource.query(
      `SELECT COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
                t.instrument,
                bc.account_type AS account_type,
                t.account_currency AS account_currency,
                COUNT(*)::text AS trades,
                (SUM(COALESCE(t.realised_pnl, 0))
                 - SUM(COALESCE(t.commission, 0) + COALESCE(t.swap, 0)))::text AS net_realized
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.user_id = $1 AND t.status = 'CLOSED' ${accountFilter}
          GROUP BY 1, 2, 3, 4
          ORDER BY 1, 6 ASC
          LIMIT 60`,
      params,
    );

    return {
      rows: outRows,
      instruments: instrumentRows.map((r) => ({
        engine: r.engine,
        instrument: r.instrument,
        accountType: r.account_type as 'DEMO' | 'LIVE',
        accountCurrency: r.account_currency ?? 'UNKNOWN',
        trades: num(r.trades),
        netRealized: dec(num(r.net_realized)),
      })),
      // Honest only when every open trade had a live mark (P1-2).
      combinedFloatingIncluded: floatingBasis === 'LIVE_MARKS',
      floatingPnlBasis: floatingBasis,
      generatedAt: new Date().toISOString(),
    };
  }
}
