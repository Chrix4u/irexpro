import { Controller, Get, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import { SPH_VERSION } from './sph-shadow-policy';
import { SphShadowObserverService } from './sph-shadow-observer.service';

/**
 * Owner + broker scoped aggregate only. No order authority, no amendment, no
 * export; the endpoint never returns raw identifiers or position rows.
 */
@UseGuards(JwtAuthGuard)
@Controller('trading/sph')
export class SphShadowStatusController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly observer: SphShadowObserverService,
  ) {}

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query('brokerConnectionId', new ParseUUIDPipe()) brokerConnectionId: string,
  ) {
    const accounts = (await this.dataSource.query(
      `WITH cohort AS (
        SELECT a.account_type,
          count(*) FILTER (WHERE d.phase = 'DECISION')::int AS decisions,
          count(*) FILTER (WHERE d.phase = 'DECISION'
            AND d.payload->>'reason' LIKE 'HARVEST_%')::int AS harvest_recommendations,
          count(*) FILTER (WHERE d.phase = 'DECISION'
            AND d.payload->>'reason' = 'ACTIVATED')::int AS activations,
          count(*) FILTER (WHERE d.phase = 'DECISION'
            AND d.payload->>'reason' = 'BREAK_EVEN_FEASIBLE')::int AS break_even_feasible,
          count(*) FILTER (WHERE d.phase = 'DECISION'
            AND d.payload->>'reason' = 'PARTIAL_HARVEST_FEASIBLE')::int AS partial_feasible,
          count(*) FILTER (WHERE d.phase = 'TERMINAL')::int AS terminals,
          max((d.payload->'state'->>'netHwmR')::float8) AS max_net_hwm_r
        FROM trading.sph_shadow_evidence a
        JOIN broker.broker_connections b ON b.id = a.broker_connection_id
          AND b.user_id = a.user_id AND b.deleted_at IS NULL
        LEFT JOIN trading.sph_shadow_evidence d ON d.trade_id = a.trade_id
          AND d.user_id = a.user_id AND d.broker_connection_id = a.broker_connection_id
          AND d.account_type = a.account_type AND d.phase <> 'ADMISSION'
        WHERE a.phase = 'ADMISSION' AND a.user_id = $1 AND a.broker_connection_id = $2
        GROUP BY a.account_type, a.trade_id, a.user_id, a.broker_connection_id
      ) SELECT account_type AS "accountType", count(*)::int AS enrolled,
        sum(decisions)::int AS "decisionRows",
        sum(harvest_recommendations)::int AS "harvestRecommendations",
        sum(activations)::int AS "activations",
        sum(break_even_feasible)::int AS "breakEvenFeasible",
        sum(partial_feasible)::int AS "partialHarvestFeasible",
        sum(terminals)::int AS "terminals",
        avg(max_net_hwm_r)::float8 AS "meanPeakNetHwmR"
        FROM cohort GROUP BY account_type ORDER BY account_type`,
      [principal.userId, brokerConnectionId],
    )) as Array<Record<string, unknown>>;
    return {
      version: SPH_VERSION,
      operatingMode: this.observer.mode,
      executionPossible: false,
      source: 'FORWARD_BROKER_POSITION',
      recommendationBasis: 'SHADOW_RECOMMENDATION_NOT_AN_ORDER',
      qualification: 'RESEARCH_ONLY_PENDING_INDEPENDENT_QUALIFICATION',
      accounts,
    };
  }
}
