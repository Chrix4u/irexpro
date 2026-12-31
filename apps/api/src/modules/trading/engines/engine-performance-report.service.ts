/**
 * Per-strategy (per-engine) performance reporting (assignment §11).
 *
 * Realized metrics come from SQL over trading.trades with durable engine
 * attribution (engine_code, COALESCE('LEGACY_UNATTRIBUTED')). Floating P&L
 * requires live broker marks: the service accepts an optional per-trade
 * live net map; without it the field is reported as unprovable rather than
 * fabricated (losers never hide — open counts are always reported).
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
  opened: string;
  closed: string;
  open_now: string;
  gross_profit: string | null;
  gross_loss: string | null;
  net_realized: string | null;
  costs: string | null;
  wins: string | null;
  avg_hold_seconds: string | null;
  max_dd: string | null;
  max_mae: string | null;
  max_mfe: string | null;
  peak_surrender: string | null;
  rejected: string;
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
    combinedFloatingIncluded: true;
    floatingPnlBasis: 'LIVE_MARKS' | 'UNPROVABLE_WITHOUT_LIVE_MARKS';
    generatedAt: string;
  }> {
    const params: unknown[] = [query.userId];
    let accountFilter = '';
    if (query.accountType) {
      params.push(query.accountType);
      accountFilter = 'AND bc.account_type = $2';
    }

    const rows: TradeAgg[] = await this.dataSource.query(
      `SELECT
         COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
         bc.account_type AS account_type,
         COUNT(*)::text AS opened,
         COUNT(*) FILTER (WHERE t.status = 'CLOSED')::text AS closed,
         COUNT(*) FILTER (WHERE t.status IN ('PENDING','OPEN','RECONCILIATION_PENDING'))::text AS open_now,
         SUM(CASE WHEN t.realised_pnl > 0 THEN t.realised_pnl ELSE 0 END)::text AS gross_profit,
         SUM(CASE WHEN t.realised_pnl < 0 THEN t.realised_pnl ELSE 0 END)::text AS gross_loss,
         SUM(COALESCE(t.realised_pnl, 0))::text AS net_realized,
         SUM(COALESCE(t.commission, 0) + COALESCE(t.swap, 0))::text AS costs,
         COUNT(*) FILTER (WHERE t.status = 'CLOSED' AND t.realised_pnl > 0)::text AS wins,
         AVG(EXTRACT(EPOCH FROM (t.closed_at - t.opened_at)))::text AS avg_hold_seconds,
         MIN(COALESCE(t.realised_pnl, 0))::text AS max_dd,
         MIN(COALESCE(t.max_adverse_pnl, 0))::text AS max_mae,
         MAX(COALESCE(t.max_favorable_pnl, 0))::text AS max_mfe,
         MAX(COALESCE(t.profit_giveback, 0))::text AS peak_surrender,
         COUNT(*) FILTER (WHERE t.status = 'REJECTED' OR t.broker_rejection_reason IS NOT NULL)::text AS rejected
       FROM trading.trades t
       JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
       WHERE t.user_id = $1 ${accountFilter}
       GROUP BY 1, 2
       ORDER BY 1, 2`,
      params,
    );

    // Recovery stats per engine.
    const recoveryParams: unknown[] = [query.userId];
    let recoveryFilter = '';
    if (query.accountType) {
      recoveryParams.push(query.accountType);
      recoveryFilter = 'AND r2.account_type = $2';
    }
    const recoveryRows: Array<{ engine: string; total: string; harvested: string }> =
      await this.dataSource.query(
        `SELECT r.engine, COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE r.state = 'HARVESTED')::text AS harvested
           FROM trading.smart_recovery_states r
           JOIN trading.trades t ON t.id = r.trade_id
           JOIN broker.broker_connections r2 ON r2.id = t.broker_connection_id
          WHERE r.user_id = $1 ${recoveryFilter}
          GROUP BY r.engine`,
        recoveryParams,
      );
    const recoveryByEngine = new Map(recoveryRows.map((r) => [r.engine, r]));

    // Floating P&L per engine over OPEN engine trades (live marks optional).
    const openRows: Array<{ trade_id: string; engine: string; net: string | null }> =
      await this.dataSource.query(
        `SELECT t.id AS trade_id,
                COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.user_id = $1
            AND t.status IN ('PENDING','OPEN','RECONCILIATION_PENDING') ${accountFilter}`,
        params,
      );
    const floatingByEngine = new Map<string, number>();
    let floatingBasis: 'LIVE_MARKS' | 'UNPROVABLE_WITHOUT_LIVE_MARKS' =
      query.liveNetByTradeId && query.liveNetByTradeId.size > 0
        ? 'LIVE_MARKS'
        : 'UNPROVABLE_WITHOUT_LIVE_MARKS';
    for (const row of openRows) {
      const live = query.liveNetByTradeId?.get(row.trade_id);
      if (live === undefined) {
        floatingBasis = 'UNPROVABLE_WITHOUT_LIVE_MARKS';
      }
      floatingByEngine.set(row.engine, (floatingByEngine.get(row.engine) ?? 0) + num(live ?? 0));
    }

    const outRows = rows.map((r) => {
      const recovery = recoveryByEngine.get(r.engine);
      const closed = num(r.closed);
      const wins = num(r.wins);
      const grossProfit = num(r.gross_profit);
      const grossLoss = Math.abs(num(r.gross_loss));
      return {
        engine: r.engine,
        accountType: r.account_type as 'DEMO' | 'LIVE',
        opened: num(r.opened),
        closed,
        openNow: num(r.open_now),
        grossProfit: dec(grossProfit),
        grossLoss: dec(grossLoss),
        netRealized: dec(num(r.net_realized)),
        // Floating is reported SEPARATELY and (with realized) combined:
        floatingPnl: dec(floatingByEngine.get(r.engine) ?? 0),
        combinedRealizedPlusFloating: dec(
          num(r.net_realized) + (floatingByEngine.get(r.engine) ?? 0),
        ),
        transactionCosts: dec(num(r.costs)),
        winRate: closed > 0 ? dec((wins / closed) * 100) : '0',
        averageHoldSeconds: dec(num(r.avg_hold_seconds), 1),
        profitFactor: grossLoss > 0 ? dec(grossProfit / grossLoss) : grossProfit > 0 ? 'INF' : '0',
        expectancyPerTrade: closed > 0 ? dec(num(r.net_realized) / closed) : '0',
        maxDrawdown: dec(num(r.max_dd)),
        maxAdverseExcursion: dec(num(r.max_mae)),
        maxFavorableExcursion: dec(num(r.max_mfe)),
        peakSurrender: dec(num(r.peak_surrender)),
        recoveryFrequency: closed > 0 && recovery ? dec((num(recovery.total) / closed) * 100) : '0',
        recoveryHarvestRate:
          recovery && num(recovery.total) > 0
            ? dec((num(recovery.harvested) / num(recovery.total)) * 100)
            : '0',
        rejectedOrders: num(r.rejected),
      };
    });

    const instrumentRows: Array<{
      engine: string;
      instrument: string;
      trades: string;
      net_realized: string;
    }> = await this.dataSource.query(
      `SELECT COALESCE(t.engine_code, '${ENGINE_OWNERSHIP_LEGACY}') AS engine,
                t.instrument,
                COUNT(*)::text AS trades,
                SUM(COALESCE(t.realised_pnl, 0))::text AS net_realized
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.user_id = $1 AND t.status = 'CLOSED' ${accountFilter}
          GROUP BY 1, 2
          ORDER BY 1, 4 ASC
          LIMIT 60`,
      params,
    );

    return {
      rows: outRows,
      instruments: instrumentRows.map((r) => ({
        engine: r.engine,
        instrument: r.instrument,
        trades: num(r.trades),
        netRealized: dec(num(r.net_realized)),
      })),
      combinedFloatingIncluded: true as const,
      floatingPnlBasis: floatingBasis,
      generatedAt: new Date().toISOString(),
    };
  }
}
