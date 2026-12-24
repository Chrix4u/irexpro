import { ExactDecimal } from '../../../common/utils/exact-decimal';

/**
 * Account-scoped Pepperstone LIVE range, defaulting to a 1.00-lot ceiling. The broker minimum
 * (currently 0.01) is the executable floor, not a forced preferred size.
 * Risk, actual free margin and stop+cost geometry always decide size.
 * This policy NEVER authorizes production-LIVE order execution.
 */
/** User-preferred AI size, NEVER a hard executable minimum. */
export const PEPPERSTONE_LIVE_PILOT_PREFERRED_MIN_LOTS = '0.10';
/** Broker executable floor (per-instrument broker minimum may be higher). */
export const PEPPERSTONE_LIVE_PILOT_MIN_LOTS = '0.01';
export const PEPPERSTONE_LIVE_PILOT_LOT_CEILING = '1';
export const PEPPERSTONE_LIVE_AUTHORIZED_LOT_CEILING = '10';

/** Only use a cap from resolved account authority, never from an order or signal. */
export function pepperstoneLiveLotCeiling(authorizedCap?: string): ExactDecimal {
  if (authorizedCap === undefined) return ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_LOT_CEILING);
  const cap = ExactDecimal.tryParse(authorizedCap);
  if (
    !cap ||
    cap.lt(ExactDecimal.ONE) ||
    cap.gt(ExactDecimal.parse(PEPPERSTONE_LIVE_AUTHORIZED_LOT_CEILING))
  ) {
    throw new Error('LIVE_LOT_INPUT_UNPROVABLE');
  }
  return cap;
}
export const PEPPERSTONE_LIVE_PILOT_EQUITY_RISK_PERCENT = '2';
/** Conservative screening estimate, not an attested broker commission tariff. */
export const PEPPERSTONE_LIVE_PILOT_COST_RESERVE_PER_LOT_USD = '8';
export const PEPPERSTONE_LIVE_PILOT_FIXED_SLIPPAGE_RESERVE_USD = '0.20';
export const PEPPERSTONE_LIVE_PILOT_STOP_BUFFER_MULTIPLIER = '1.20';
/**
 * Concurrent open/pending/in-flight position limit in force WITHOUT an
 * approved LIVE risk policy — the certified single-position micro pilot.
 * Raising it requires the independently reviewed account policy path
 * (maxConcurrentPositions on an approved record); it is never a default.
 */
export const PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS = 1;
/**
 * Platform ceiling for any reviewed LIVE concurrent-position policy. The
 * approved policy may choose 1..5 slots; nothing above 5 is validatable.
 */
export const LIVE_CONCURRENT_POSITIONS_CEILING = 5;
/**
 * Maximum age of the OBSERVATION INSTANT (provider_observed_at ?? accepted_at
 * of the latest counted authority snapshot) for a reviewed multi-position
 * LIVE admission. The state-reconciliation sweep that produces counted
 * snapshots runs on a 60s cadence (plus per-run duration), so the honest
 * observation instant is routinely older than the certified capacity-1
 * 45s-on-synced_at window — which the legacy compat view keeps refreshing
 * via health checks that carry no position count. 90s covers one full
 * reconciliation cycle plus run duration with margin; anything older fails
 * closed (ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE).
 */
export const LIVE_MULTI_POSITION_SNAPSHOT_MAX_AGE_MS = 90_000;
/**
 * Safety margin (ms) subtracted from the provider observation instant
 * before a local OPEN trade's fill time is accepted as PROOF that the
 * position was included in the provider's counted snapshot. opened_at and
 * provider_observed_at are both server-clock readings; the margin only has
 * to absorb clock wobble between the two readings (NTP discipline), NOT
 * network latency: the fill necessarily precedes the server's processing
 * of its notification, and the provider dispatch necessarily precedes the
 * provider's list computation. 1s is orders of magnitude beyond observed
 * NTP step corrections on a disciplined host.
 */
export const LIVE_MIRROR_PROOF_MARGIN_MS = 1_000;

export function pepperstoneLivePilotIsScoped(input: {
  brokerId: string;
  accountType: string;
  accountCurrency: string;
}): boolean {
  return (
    input.brokerId === 'pepperstone-ctrader' &&
    input.accountType === 'LIVE' &&
    input.accountCurrency === 'USD'
  );
}

export function evaluatePepperstoneLiveMicroRisk(input: {
  equityUsd: string;
  lots: string;
  brokerMinimumLots: string;
  grossRiskAtStopUsd: string;
  /** Only a server-resolved authority may supply this; omit for legacy certification. */
  approvedRiskPercent?: string;
  approvedMaxLotsPerOrder?: string;
}): {
  allowed: boolean;
  code:
    | 'LIVE_LOT_BROKER_MIN_TOO_LARGE'
    | 'LIVE_LOT_RANGE_LIMIT'
    | 'LIVE_MIN_LOT_NOT_AFFORDABLE'
    | 'LIVE_COST_INCLUSIVE_RISK_LIMIT'
    | null;
  projectedCostInclusiveRiskUsd: string;
  maximumRiskUsd: string;
} {
  const maxLot = pepperstoneLiveLotCeiling(input.approvedMaxLotsPerOrder);
  const requestedMinLot = ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_MIN_LOTS);
  const equity = ExactDecimal.parse(input.equityUsd);
  const lots = ExactDecimal.parse(input.lots);
  const brokerMin = ExactDecimal.parse(input.brokerMinimumLots);
  const grossRisk = ExactDecimal.parse(input.grossRiskAtStopUsd);
  if (
    !equity.isPositive() ||
    !lots.isPositive() ||
    !brokerMin.isPositive() ||
    !grossRisk.isPositive()
  ) {
    throw new Error('LIVE_LOT_INPUT_UNPROVABLE');
  }
  // Equity-proportional cap: $1 at $50 equity, $20 at $1,000 equity.
  const riskPercent = ExactDecimal.parse(
    input.approvedRiskPercent ?? PEPPERSTONE_LIVE_PILOT_EQUITY_RISK_PERCENT,
  );
  if (!riskPercent.isPositive() || riskPercent.gt(ExactDecimal.parse('10'))) {
    throw new Error('LIVE_LOT_INPUT_UNPROVABLE');
  }
  const riskCap = equity.mul(riskPercent).divByPowerOfTen(2);
  const projected = grossRisk
    .mul(ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_STOP_BUFFER_MULTIPLIER))
    .add(lots.mul(ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_COST_RESERVE_PER_LOT_USD)))
    .add(ExactDecimal.parse(PEPPERSTONE_LIVE_PILOT_FIXED_SLIPPAGE_RESERVE_USD));
  const code = brokerMin.gt(maxLot)
    ? 'LIVE_LOT_BROKER_MIN_TOO_LARGE'
    : lots.gt(maxLot) || lots.lt(brokerMin)
      ? 'LIVE_LOT_RANGE_LIMIT'
      : lots.lt(requestedMinLot)
        ? 'LIVE_MIN_LOT_NOT_AFFORDABLE'
        : projected.gt(riskCap)
          ? 'LIVE_COST_INCLUSIVE_RISK_LIMIT'
          : null;
  return {
    allowed: code === null,
    code,
    projectedCostInclusiveRiskUsd: projected.toString(),
    maximumRiskUsd: riskCap.toString(),
  };
}
