/**
 * Read-only local inventory. No broker requests, financial values, mutations,
 * certification or admission decisions. A single SELECT provides a consistent
 * snapshot of the two existing backlog predicates.
 */
export const HISTORICAL_ACCOUNTING_COUNTS_SQL = `
  WITH pending AS (
    SELECT o.broker_connection_id, o.user_id, 'pendingOrders' AS kind
    FROM trading.orders o WHERE o.status = 'RECONCILIATION_PENDING'
    UNION ALL
    SELECT t.broker_connection_id, t.user_id, 'closedWithoutEconomics' AS kind
    FROM trading.trades t WHERE t.status = 'CLOSED'
      AND t.exit_price IS NULL AND t.realised_pnl IS NULL
      AND t.commission IS NULL AND t.swap IS NULL
  ), attributed AS (
    SELECT p.kind,
      CASE WHEN c.user_id = p.user_id AND c.deleted_at IS NULL
        AND c.account_type IN ('DEMO', 'LIVE')
        THEN c.account_type::text ELSE 'UNATTRIBUTED' END AS domain
    FROM pending p LEFT JOIN broker.broker_connections c ON c.id = p.broker_connection_id
  )
  SELECT domain, kind, count(*)::text AS count
  FROM attributed GROUP BY domain, kind
`;

type Counts = { pendingOrders: number; closedWithoutEconomics: number };
export interface HistoricalAccountingCounts {
  status: 'LOCAL_COUNTS_ONLY';
  generatedAt: string;
  demo: Counts;
  live: Counts;
  unattributed: Counts;
}

export function mapHistoricalAccountingCounts(
  rows: unknown,
  now = new Date(),
): HistoricalAccountingCounts {
  if (!Array.isArray(rows)) throw new Error('Invalid local accounting counts');
  const empty = (): Counts => ({ pendingOrders: 0, closedWithoutEconomics: 0 });
  const groups = { demo: empty(), live: empty(), unattributed: empty() };
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      !row ||
      !['DEMO', 'LIVE', 'UNATTRIBUTED'].includes(row.domain) ||
      !['pendingOrders', 'closedWithoutEconomics'].includes(row.kind) ||
      typeof row.count !== 'string' ||
      !/^\d+$/.test(row.count) ||
      !Number.isSafeInteger(Number(row.count))
    ) {
      throw new Error('Invalid local accounting counts');
    }
    const key = row.domain + ':' + row.kind;
    if (seen.has(key)) throw new Error('Duplicate local accounting count');
    seen.add(key);
    groups[row.domain.toLowerCase() as keyof typeof groups][row.kind as keyof Counts] = Number(
      row.count,
    );
  }
  return { status: 'LOCAL_COUNTS_ONLY', generatedAt: now.toISOString(), ...groups };
}
