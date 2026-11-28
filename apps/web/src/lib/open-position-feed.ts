import type { LivePositionRowView } from '@irexpro/types/live-account';

export type PositionFeedStatus = 'PENDING' | 'CURRENT' | 'STALE';

/** PAPER positions require a complete execution read for the active account
 * as well as the live-account position read. A stale or wrong-scope fallback
 * can enrich presentation, but cannot establish an empty current snapshot.
 */
export function effectiveOpenPositionFeedStatus(
  live: PositionFeedStatus,
  paper: { status: PositionFeedStatus; scopeMatches: boolean } | null,
): PositionFeedStatus {
  if (!paper) return live;
  if (live === 'STALE' || paper.status === 'STALE') return 'STALE';
  if (!paper.scopeMatches || live === 'PENDING' || paper.status === 'PENDING') {
    return 'PENDING';
  }
  return 'CURRENT';
}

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
