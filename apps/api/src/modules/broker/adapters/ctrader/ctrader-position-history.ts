import { setTimeout as delay } from 'node:timers/promises';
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

// Provider history requests are bounded; preserve the entire caller scope.
// A finite cap prevents unbounded work on a corrupt or extreme local timestamp.
const MAX_WINDOW_MS = 25 * 86_400_000;
const MAX_WINDOWS = 16;
// Leave headroom under the existing five historical requests/second limit.
// This is pacing, not retry logic; transport refusals still propagate.
const CHUNK_REQUEST_SPACING_MS = 250;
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
  if (response.payloadType !== expected || payload?.ctidTraderAccountId !== scope.accountId) {
    throw new Error('POSITION_HISTORY_INCOMPLETE');
  }

  // The operator observed JSON empty pages omitting both the repeated
  // field and the false flag. Limit that compatibility case to an
  // account-only response of the expected type; do not discard unexpected
  // content or interpret a nonempty page with no flag as complete.
  // The published schema still marks hasMore required.
  const raw = payload[kind];
  const flag = payload.hasMore;
  const emptyEncoding =
    flag === undefined &&
    raw === undefined &&
    Object.keys(payload).every(
      (key) => key === 'ctidTraderAccountId' || key === 'hasMore' || key === kind,
    );
  const rows = (flag === false || emptyEncoding) && raw === undefined ? [] : raw;
  if (!Array.isArray(rows) || (flag !== false && !(flag === undefined && rows.length === 0))) {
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
  const windowCount = Math.ceil((scope.toTimestamp - scope.fromTimestamp + 1) / MAX_WINDOW_MS);
  if (windowCount > MAX_WINDOWS) throw new Error('POSITION_HISTORY_RANGE_TOO_LARGE');

  const read = async (payloadType: number, payload: Record<string, unknown>) => {
    const page = await request('DEMO', payloadType, payload);
    if (windowCount > 1) await delay(CHUNK_REQUEST_SPACING_MS);
    return page;
  };
  const deals: Record<string, unknown>[] = [];
  const orders: Record<string, unknown>[] = [];
  const dealIds = new Set<unknown>();
  const nativeOrderIds = new Set<unknown>();
  // Inclusive millisecond intervals: the next window begins exactly one
  // millisecond after the preceding end. No gap, overlap or omitted tail.
  for (let from = scope.fromTimestamp; from <= scope.toTimestamp; ) {
    const to = Math.min(from + MAX_WINDOW_MS - 1, scope.toTimestamp);
    const window = { ...scope, fromTimestamp: from, toTimestamp: to };
    const payload = {
      ctidTraderAccountId: scope.accountId,
      positionId: scope.positionId,
      fromTimestamp: from,
      toTimestamp: to,
    };
    const windowDeals = validatePositionHistoryPage(
      'deal',
      window,
      await read(CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ, payload),
    );
    const windowOrders = validatePositionHistoryPage(
      'order',
      window,
      await read(CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ, payload),
    );
    for (const deal of windowDeals) {
      if (dealIds.has(deal.dealId)) throw new Error('POSITION_HISTORY_DUPLICATE_ACROSS_WINDOWS');
      dealIds.add(deal.dealId);
      deals.push(deal);
    }
    for (const order of windowOrders) {
      if (nativeOrderIds.has(order.orderId))
        throw new Error('POSITION_HISTORY_DUPLICATE_ACROSS_WINDOWS');
      nativeOrderIds.add(order.orderId);
      orders.push(order);
    }
    from = to + 1;
  }
  const orderIds = new Set(orders.map((order) => order.orderId));
  if (deals.some((deal) => !orderIds.has(deal.orderId))) {
    throw new Error('POSITION_HISTORY_DEAL_ORDER_UNLINKED');
  }
  return { deals, orders };
}
