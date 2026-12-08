import {
  HistoricalPositionAnchor,
  inspectHistoricalPositionSettlement,
} from './ctrader-historical-position-settlement';
import { CtraderMessageEnvelope } from './ctrader-message-types';
import { PositionHistoryScope, validatePositionHistoryPage } from './ctrader-position-history';

type Environment = 'DEMO' | 'LIVE';
type EvidenceField = keyof HistoricalPositionAnchor['economics'];
export interface SettlementCoverageInput {
  expectedEnvironment: Environment;
  expectedAccountId: number;
  expectedCurrency: string;
  anchor: HistoricalPositionAnchor;
  scope: PositionHistoryScope;
  capture: {
    environment: Environment;
    accountId: number;
    currency: string;
    capturedAt: number;
    dealPage: CtraderMessageEnvelope;
    orderPage: CtraderMessageEnvelope;
  };
}

export interface SettlementCoverageReport {
  environment: Environment;
  state: 'INCOMPLETE' | 'CONFLICT' | 'PARTIAL' | 'COMPLETE';
  reason: string;
  missingFields: EvidenceField[];
  conflictingFields: EvidenceField[];
  observationDelayMs: number | null;
  within60SecondObservationTarget: boolean | null;
  /** Separate evidence only; never netted into the existing accounting columns. */
  pnlConversionFee: string | null;
  /** Null means no verified fee evidence, not a verified zero. */
  hasNonZeroPnlConversionFee: boolean | null;
  accountingWriteAuthorized: false;
}

/**
 * Offline diagnostic only. No authentication, transport, repository, clock,
 * account mutation or order authority. Caller-supplied capture identity is
 * checked for consistency, NOT certified as authentic. Observation delay is
 * not accounting completion latency or a guarantee of broker deal arrival.
 * COMPLETE describes the four existing economics fields only, not a complete
 * net-P&L calculation. Nonzero conversion fees require independent review.
 * Never use this report as a write predicate or as trading authorization.
 */
export function describeSettlementCoverage(
  input: SettlementCoverageInput,
): SettlementCoverageReport {
  const { expectedEnvironment, expectedAccountId, expectedCurrency, scope, capture, anchor } =
    input;
  const base: SettlementCoverageReport = {
    environment: expectedEnvironment,
    state: 'INCOMPLETE',
    reason: 'CAPTURE_SCOPE_UNVERIFIED',
    missingFields: [],
    conflictingFields: [],
    observationDelayMs: null,
    within60SecondObservationTarget: null,
    pnlConversionFee: null,
    hasNonZeroPnlConversionFee: null,
    accountingWriteAuthorized: false,
  };
  if (
    !['DEMO', 'LIVE'].includes(expectedEnvironment) ||
    capture.environment !== expectedEnvironment ||
    !Number.isSafeInteger(expectedAccountId) ||
    expectedAccountId <= 0 ||
    scope.accountId !== expectedAccountId ||
    capture.accountId !== expectedAccountId ||
    !/^[A-Z]{3}$/.test(expectedCurrency) ||
    capture.currency !== expectedCurrency ||
    scope.positionId !== anchor.positionId ||
    !Number.isSafeInteger(capture.capturedAt) ||
    capture.capturedAt !== anchor.observedAt ||
    scope.toTimestamp > capture.capturedAt ||
    scope.fromTimestamp > anchor.localClosedAt
  )
    return base;

  let deals: ReadonlyArray<Record<string, unknown>>;
  let orders: ReadonlyArray<Record<string, unknown>>;
  try {
    // Require explicit complete-page flags in this diagnostic; absence is
    // never treated as evidence of a terminal settlement.
    if (
      capture.dealPage.payload?.hasMore !== false ||
      capture.orderPage.payload?.hasMore !== false
    ) {
      return { ...base, reason: 'HISTORY_PAGE_INCOMPLETE' };
    }
    deals = validatePositionHistoryPage('deal', scope, capture.dealPage);
    orders = validatePositionHistoryPage('order', scope, capture.orderPage);
  } catch {
    return { ...base, reason: 'HISTORY_PAGE_INCOMPLETE' };
  }
  const proof = inspectHistoricalPositionSettlement(anchor, deals, orders);
  if (!proof.matched) return { ...base, reason: proof.reason };
  const delay = capture.capturedAt - proof.brokerExecutedAt;
  return {
    ...base,
    state:
      proof.conflicting.length > 0 ? 'CONFLICT' : proof.missing.length > 0 ? 'PARTIAL' : 'COMPLETE',
    reason:
      proof.conflicting.length > 0
        ? 'LOCAL_VALUES_CONFLICT'
        : proof.missing.length > 0
          ? 'LOCAL_FIELDS_MISSING'
          : 'LOCAL_VALUES_MATCH',
    missingFields: proof.missing,
    conflictingFields: proof.conflicting,
    observationDelayMs: delay,
    within60SecondObservationTarget: delay <= 60_000,
    pnlConversionFee: proof.conversionFee,
    hasNonZeroPnlConversionFee: /[1-9]/.test(proof.conversionFee),
  };
}
