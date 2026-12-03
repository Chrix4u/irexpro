import { CTRADER_PAYLOAD_TYPE, CtraderMessageEnvelope } from './ctrader-message-types';

/**
 * Read-only DEMO position-history observation, not proof of local order
 * attribution, economics, absence of exposure, or permission to trade.
 * https://help.ctrader.com/open-api/messages/#protooadeallistbypositionidreq
 */
export interface PositionHistoryScope {
  accountId: number;
  positionId: number;
  fromTimestamp: number;
  toTimestamp: number;
}

type HistoryKind = 'deal' | 'order';
type ReadRequest = (
  environment: 'DEMO',
  payloadType: number,
  payload: Record<string, unknown>,
) => Promise<CtraderMessageEnvelope>;

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function validateScope(scope: PositionHistoryScope): void {
  if (
    !positiveId(scope.accountId) ||
    !positiveId(scope.positionId) ||
    !Number.isSafeInteger(scope.fromTimestamp) ||
    !Number.isSafeInteger(scope.toTimestamp) ||
    scope.fromTimestamp < 0 ||
    scope.toTimestamp < scope.fromTimestamp ||
    scope.toTimestamp > 8_640_000_000_000_000
  ) {
    throw new Error('POSITION_HISTORY_INVALID_SCOPE');
  }
}

/** Reject incomplete, duplicate, foreign or out-of-window history pages. */
export function validatePositionHistoryPage(
  kind: HistoryKind,
  scope: PositionHistoryScope,
  response: CtraderMessageEnvelope,
): ReadonlyArray<Record<string, unknown>> {
  validateScope(scope);
  const expected =
    kind === 'deal'
      ? CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_RES
      : CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_RES;
  const payload = response.payload;
  const rows = payload?.[kind];
  if (
    response.payloadType !== expected ||
    payload?.ctidTraderAccountId !== scope.accountId ||
    payload.hasMore !== false ||
    !Array.isArray(rows)
  ) {
    throw new Error('POSITION_HISTORY_INCOMPLETE');
  }

  const ids = new Set<number>();
  const idKey = kind === 'deal' ? 'dealId' : 'orderId';
  const timeKey = kind === 'deal' ? 'executionTimestamp' : 'utcLastUpdateTimestamp';
  for (const row of rows) {
    if (
      row === null ||
      typeof row !== 'object' ||
      !positiveId(row[idKey]) ||
      row.positionId !== scope.positionId ||
      (kind === 'deal' && !positiveId(row.orderId)) ||
      !Number.isSafeInteger(row[timeKey]) ||
      row[timeKey] < scope.fromTimestamp ||
      row[timeKey] > scope.toTimestamp ||
      ids.has(row[idKey])
    ) {
      throw new Error('POSITION_HISTORY_ROW_SCOPE');
    }
    ids.add(row[idKey]);
  }
  return rows;
}

/** The caller must supply an already authenticated, account-bound DEMO client. */
export async function readDemoPositionHistory(
  request: ReadRequest,
  scope: PositionHistoryScope,
): Promise<{
  deals: ReadonlyArray<Record<string, unknown>>;
  orders: ReadonlyArray<Record<string, unknown>>;
}> {
  validateScope(scope);
  const payload = {
    ctidTraderAccountId: scope.accountId,
    positionId: scope.positionId,
    fromTimestamp: scope.fromTimestamp,
    toTimestamp: scope.toTimestamp,
  };
  const deals = validatePositionHistoryPage(
    'deal',
    scope,
    await request('DEMO', CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ, payload),
  );
  const orders = validatePositionHistoryPage(
    'order',
    scope,
    await request('DEMO', CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ, payload),
  );
  const orderIds = new Set(orders.map((order) => order.orderId));
  if (deals.some((deal) => !orderIds.has(deal.orderId))) {
    throw new Error('POSITION_HISTORY_DEAL_ORDER_UNLINKED');
  }
  return { deals, orders };
}
