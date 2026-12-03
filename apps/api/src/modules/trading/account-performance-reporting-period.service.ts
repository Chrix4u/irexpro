import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AccountPerformanceReportingPeriod {
  brokerConnectionId: string;
  periodId: string | null;
  startsAt: string | null;
  reportOnly: true;
}

type PeriodRow = {
  connection_id: string;
  period_id: string | null;
  starts_at: Date | string | null;
};

/**
 * A reporting preference only. Never consumes this period in a risk, billing,
 * order, account-balance or session query. The server chooses the cutoff.
 */
@Injectable()
export class AccountPerformanceReportingPeriodService {
  constructor(private readonly dataSource: DataSource) {}

  private assertScope(userId: string, connectionId: string): void {
    if (!UUID.test(userId) || !UUID.test(connectionId)) {
      throw new BadRequestException('Valid owned broker connection required');
    }
  }

  private async read(
    manager: Pick<EntityManager, 'query'>,
    userId: string,
    connectionId: string,
  ): Promise<AccountPerformanceReportingPeriod> {
    const rows: PeriodRow[] = await manager.query(
      `SELECT c.id::text AS connection_id, p.id::text AS period_id, p.starts_at
       FROM broker.broker_connections c
       LEFT JOIN LATERAL (
         SELECT id,starts_at FROM trading.account_performance_reporting_periods
         WHERE user_id=c.user_id AND broker_connection_id=c.id
         ORDER BY starts_at DESC,id DESC LIMIT 1
       ) p ON true
       WHERE c.id=$1 AND c.user_id=$2 AND c.deleted_at IS NULL`,
      [connectionId, userId],
    );
    if (rows.length !== 1) throw new NotFoundException('Broker connection not found');
    const row = rows[0]!;
    return {
      brokerConnectionId: row.connection_id,
      periodId: row.period_id,
      startsAt: row.starts_at === null ? null : new Date(row.starts_at).toISOString(),
      reportOnly: true,
    };
  }

  async get(userId: string, connectionId: string): Promise<AccountPerformanceReportingPeriod> {
    this.assertScope(userId, connectionId);
    return this.read(this.dataSource, userId, connectionId);
  }

  async start(
    userId: string,
    connectionId: string,
    requestId: string,
  ): Promise<AccountPerformanceReportingPeriod> {
    this.assertScope(userId, connectionId);
    if (typeof requestId !== 'string' || !UUID.test(requestId)) {
      throw new BadRequestException('Valid reporting request id required');
    }
    return this.dataSource.transaction(async (manager) => {
      // Serialize starts per connection and re-check ownership in the same
      // transaction. An HTTP retry with the same request ID is idempotent.
      const owned: Array<{ id: string }> = await manager.query(
        `SELECT id FROM broker.broker_connections
         WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
        [connectionId, userId],
      );
      if (owned.length !== 1) throw new NotFoundException('Broker connection not found');
      await manager.query(
        `INSERT INTO trading.account_performance_reporting_periods
           (user_id,broker_connection_id,request_id)
         VALUES ($1,$2,$3)
         ON CONFLICT (user_id,broker_connection_id,request_id) DO NOTHING`,
        [userId, connectionId, requestId],
      );
      return this.read(manager, userId, connectionId);
    });
  }
}
