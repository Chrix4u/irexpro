import type { LivePositionRowView } from '@irexpro/types/live-account';

export type PositionFeedStatus = 'PENDING' | 'CURRENT' | 'STALE';

type DisplayRow = Pick<LivePositionRowView, 'accountCurrency' | 'markIsStale'>;

/** A failed read is not an empty position snapshot. Never combine unknown currencies. */
export function describeOpenPositionFeed(
  rows: readonly DisplayRow[],
  status: PositionFeedStatus,
) {
  const current = status === 'CURRENT';
  const currencies = rows.map((row) => row.accountCurrency?.trim() || null);
  const currency =
    currencies.length > 0 &&
    currencies[0] !== null &&
    currencies.every((value) => value === currencies[0])
      ? currencies[0]
      : null;
  return {
    emptyConfirmed: current && rows.length === 0,
    currency,
    lastKnown: !current || rows.some((row) => row.markIsStale),
    countLabel: current
      ? `${rows.length} open`
      : rows.length > 0
        ? `${rows.length} last known`
        : status === 'PENDING'
          ? 'Checking'
          : 'Unverified',
  };
}

/** Fingerprint position membership and size, not its moving marks. A report
 * spanning an entry/close/partial close must catch up before combining P&L. */
export function positionSetIdentity(rows: readonly LivePositionRowView[], brokerId: string) {
  return JSON.stringify(rows.filter(row => row.brokerConnectionId === brokerId)
    .map(row => JSON.stringify([row.id, row.status, row.direction, row.lotSize]))
    .sort());
}
