import { Controller, Get, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import { F6B_VERSION } from './f6b-shadow-policy';
import { F6bShadowObserverService } from './f6b-shadow-observer.service';

/** Owner + broker scoped aggregate only. No order authority, updates, or export. */
@UseGuards(JwtAuthGuard)
@Controller('trading/f6b')
export class F6bShadowStatusController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly observer: F6bShadowObserverService,
  ) {}

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query('brokerConnectionId', new ParseUUIDPipe()) brokerConnectionId: string,
  ) {
    const accounts = (await this.dataSource.query(
      `WITH cohort AS (
        SELECT a.account_type, a.payload AS admission, f.payload AS f6b, c.payload AS c15,
          t.status, t.closed_at, t.exit_price, t.realised_pnl, t.commission, t.swap,
          t.lot_size, t.account_currency
        FROM trading.f6b_shadow_evidence a
        JOIN broker.broker_connections b ON b.id = a.broker_connection_id
          AND b.user_id = a.user_id AND b.deleted_at IS NULL
        JOIN trading.trades t ON t.id = a.trade_id AND t.user_id = a.user_id
          AND t.broker_connection_id = a.broker_connection_id
        LEFT JOIN trading.f6b_shadow_evidence f ON f.trade_id = a.trade_id
          AND f.user_id = a.user_id AND f.broker_connection_id = a.broker_connection_id
          AND f.account_type = a.account_type AND f.phase = 'F6B'
        LEFT JOIN trading.f6b_shadow_evidence c ON c.trade_id = a.trade_id
          AND c.user_id = a.user_id AND c.broker_connection_id = a.broker_connection_id
          AND c.account_type = a.account_type AND c.phase = 'C15_REF'
        WHERE a.phase = 'ADMISSION' AND a.user_id = $1 AND a.broker_connection_id = $2
      ), priced AS (
        SELECT *, (f6b->'mark'->>'netR')::float8 AS f6b_r,
          (c15->'mark'->>'netR')::float8 AS c15_r,
          CASE WHEN status = 'CLOSED' AND closed_at IS NOT NULL AND exit_price IS NOT NULL
             AND realised_pnl IS NOT NULL AND commission IS NOT NULL AND swap IS NOT NULL
             AND lot_size = (admission->'admission'->>'lotSize')::numeric
             AND account_currency = admission->'admission'->>'currency'
             AND (f6b->'mark'->>'observedAtMs')::float8 <= extract(epoch FROM closed_at)*1000
            THEN (realised_pnl + commission + swap)::float8 /
              NULLIF((admission->'admission'->>'riskPnl')::float8, 0) END AS actual_r
        FROM cohort
      ) SELECT account_type AS "accountType", count(*)::int AS enrolled,
        count(*) FILTER (WHERE f6b IS NOT NULL)::int AS "f6bTerminal",
        count(*) FILTER (WHERE f6b_r IS NOT NULL)::int AS "f6bPricedMarks",
        count(*) FILTER (WHERE f6b IS NULL AND status <> 'OPEN')::int AS "closedBeforeObservedF6bExit",
        count(*) FILTER (WHERE f6b IS NOT NULL AND f6b_r IS NULL)::int AS "f6bUnpricedTerminal",
        count(*) FILTER (WHERE f6b_r IS NOT NULL AND c15_r IS NOT NULL)::int AS "pairedC15Marks",
        avg(f6b_r - c15_r) FILTER (WHERE f6b_r IS NOT NULL AND c15_r IS NOT NULL)::float8 AS "meanF6bMinusC15MarkR",
        count(*) FILTER (WHERE f6b_r IS NOT NULL AND actual_r IS NOT NULL)::int AS "pairedActualLedgerMarks",
        avg(f6b_r - actual_r) FILTER (WHERE f6b_r IS NOT NULL AND actual_r IS NOT NULL)::float8 AS "meanF6bMarkMinusActualLedgerR"
        FROM priced GROUP BY account_type ORDER BY account_type`,
      [principal.userId, brokerConnectionId],
    )) as Array<Record<string, unknown>>;
    return {
      version: F6B_VERSION,
      operatingMode: this.observer.mode,
      executionPossible: false,
      source: 'FORWARD_BROKER_POSITION',
      pricingBasis: 'BROKER_NET_UNREALISED_MARK_PROXY_NOT_EXECUTED_FILL',
      qualification: 'RESEARCH_ONLY_NOT_DOC19',
      accounts,
    };
  }
}
