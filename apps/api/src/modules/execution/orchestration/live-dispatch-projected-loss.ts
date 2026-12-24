import { ExactDecimal } from '../../../common/utils/exact-decimal';

type DispatchRead = (sql: string, params: unknown[]) => Promise<unknown>;

interface ApprovedDispatchCandidate {
  orderId: string;
  grantId: string;
  sessionId: string;
  userId: string;
  brokerConnectionId: string;
  logicalAccountKey: string;
  currency: string;
  grantQuantity: string;
  instrument: string;
  direction: string;
  policyRevision: number;
}

/** Use only the cost envelope persisted by the matching server-side allocation. */
export async function readLiveDispatchProjectedLoss(
  query: DispatchRead,
  input: ApprovedDispatchCandidate,
): Promise<ExactDecimal | null> {
  const rows = (await query(
    `SELECT o.requested_quantity::text AS requested_quantity,
            a.allocated_lots::text AS allocated_lots,
            a.sizing_inputs #>> '{liveMicroPilotEnvelope,artifact}' AS artifact,
            a.sizing_inputs #>> '{liveMicroPilotEnvelope,approvedPolicyRevision}' AS policy_revision,
            a.sizing_inputs #>> '{liveMicroPilotEnvelope,projectedCostInclusiveRiskUsd}' AS projected
       FROM trading.orders o
       JOIN trading.trades t ON t.id=o.trade_id AND t.user_id=o.user_id
         AND t.broker_connection_id=o.broker_connection_id
       JOIN trading.capital_allocations a ON a.trade_intent_id=t.trade_intent_id
         AND a.user_id=t.user_id AND a.broker_connection_id=t.broker_connection_id
         AND a.logical_account_key=t.logical_account_key AND a.account_currency=t.account_currency
         AND a.instrument=o.instrument AND a.direction=o.direction
      WHERE o.id=$1 AND t.risk_grant_id=$2 AND t.trading_session_id=$3 AND o.user_id=$4
        AND o.broker_connection_id=$5 AND t.logical_account_key=$6 AND t.account_currency=$7
        AND o.instrument=$8 AND o.direction=$9
        AND o.status='SUBMITTED' AND t.status='PENDING' AND a.status='ACTIVE'
      LIMIT 2 FOR SHARE OF t, a`,
    [
      input.orderId,
      input.grantId,
      input.sessionId,
      input.userId,
      input.brokerConnectionId,
      input.logicalAccountKey,
      input.currency,
      input.instrument,
      input.direction,
    ],
  )) as Array<{
    requested_quantity: string;
    allocated_lots: string;
    artifact: string;
    policy_revision: string;
    projected: string;
  }>;
  if (!Array.isArray(rows) || rows.length !== 1 || input.currency !== 'USD') return null;
  const found = rows[0];
  if (
    found.artifact !== 'pepperstone-usd-live-micro-pilot-v1' ||
    found.policy_revision !== String(input.policyRevision)
  )
    return null;
  const requested = ExactDecimal.tryParse(found.requested_quantity ?? '');
  const granted = ExactDecimal.tryParse(input.grantQuantity);
  const allocated = ExactDecimal.tryParse(found.allocated_lots ?? '');
  if (
    !requested?.isPositive() ||
    !granted ||
    !allocated ||
    !requested.eq(granted) ||
    requested.gt(allocated)
  )
    return null;
  const projected = ExactDecimal.tryParse(found.projected ?? '');
  return projected?.isPositive() ? projected : null;
}

/** Same exact equality rule as the LIVE allocator. */
export function allowsLiveDailyLossCandidate(
  settled: ExactDecimal,
  candidate: ExactDecimal,
  cap: ExactDecimal,
): boolean {
  return settled.lt(cap) && settled.add(candidate).lte(cap);
}
