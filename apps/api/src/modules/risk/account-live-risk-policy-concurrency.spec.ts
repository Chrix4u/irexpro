import { createHash } from 'node:crypto';
import {
  liveRiskProposalFingerprint,
  readAccountLiveRiskPolicy,
  readReviewableLiveRiskProposal,
  resolveApprovedLiveExecutionPolicy,
  validateAccountLiveRiskPolicy,
} from './account-live-risk-policy';
import {
  LIVE_CONCURRENT_POSITIONS_CEILING,
  PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS,
} from '../execution/services/pepperstone-live-micro-risk';

/**
 * LIVE concurrent-position policy (maxConcurrentPositions) — the review-only
 * capacity knob for the Pepperstone LIVE micro pilot.
 *
 * CONTRACT UNDER TEST:
 *   - The certified default capacity is 1 and it is what absent/legacy
 *     values always normalize to; nothing above the platform ceiling
 *     (LIVE_CONCURRENT_POSITIONS_CEILING) is validatable.
 *   - FINGERPRINT COMPATIBILITY: absent and explicit 1 hash with the EXACT
 *     legacy v1 tuple (operator-pinned fingerprints stay valid); a reviewed
 *     capacity above 1 switches to the v2-concurrency domain and cannot
 *     collide with any v1 fingerprint.
 *   - An approved record carries the capacity through resolution; a legacy
 *     stored record without the field resolves to the certified 1.
 */

const draft = {
  maxTradeRiskPercent: '10',
  maxDailyLossPercent: '10',
  maxEffectiveLeverage: 500,
  preferredLots: '0.10',
};

const scope = {
  userId: '11111111-1111-4111-8111-111111111111',
  connectionId: '22222222-2222-4222-8222-222222222222',
  logicalAccountKey: 'ctrader|pepperstone|live|usd|acct',
  profileRevision: 7,
};

describe('LIVE concurrent-position policy validation', () => {
  it('defaults to the certified single position and keeps the platform ceiling at 5', () => {
    expect(PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS).toBe(1);
    expect(LIVE_CONCURRENT_POSITIONS_CEILING).toBe(5);
    expect(validateAccountLiveRiskPolicy(draft).maxConcurrentPositions).toBe(1);
    expect(
      validateAccountLiveRiskPolicy({ ...draft, maxConcurrentPositions: 1 }).maxConcurrentPositions,
    ).toBe(1);
  });

  it.each([1, 2, 3, 4, 5])('accepts a reviewed capacity of %i', (capacity) => {
    expect(
      validateAccountLiveRiskPolicy({ ...draft, maxConcurrentPositions: capacity })
        .maxConcurrentPositions,
    ).toBe(capacity);
  });

  it.each([0, 6, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid capacity %p',
    (capacity) => {
      expect(() =>
        validateAccountLiveRiskPolicy({ ...draft, maxConcurrentPositions: capacity }),
      ).toThrow('ACCOUNT_RISK_POLICY_CONCURRENCY_OUT_OF_RANGE');
    },
  );

  it('reads a legacy persisted record without the field as the certified 1', () => {
    expect(readAccountLiveRiskPolicy({ ...draft, version: 1 })?.maxConcurrentPositions).toBe(1);
    expect(
      readAccountLiveRiskPolicy({
        ...draft,
        version: 1,
        maxConcurrentPositions: 3,
      })?.maxConcurrentPositions,
    ).toBe(3);
    // A non-numeric persisted field is unprovable, never defaulted upward.
    expect(
      readAccountLiveRiskPolicy({ ...draft, version: 1, maxConcurrentPositions: '3' }),
    ).toBeNull();
    expect(
      readAccountLiveRiskPolicy({ ...draft, version: 1, maxConcurrentPositions: 9 }),
    ).toBeNull();
  });
});

describe('LIVE concurrent-position fingerprint compatibility', () => {
  const reviewable = (maxConcurrentPositions?: number) =>
    readReviewableLiveRiskProposal({
      ...draft,
      version: 1 as const,
      ...(maxConcurrentPositions !== undefined ? { maxConcurrentPositions } : {}),
      currencyExposureReducePercent: 8,
      currencyExposureBlockPercent: 12,
      acknowledgeRisk: true,
    })!;

  /** The exact legacy v1 tuple, computed independently of the implementation. */
  const legacyFingerprint = () =>
    createHash('sha256')
      .update(
        JSON.stringify([
          'account-live-risk-policy-review-v1',
          scope.userId,
          scope.connectionId,
          scope.logicalAccountKey,
          scope.profileRevision,
          draft.maxTradeRiskPercent,
          draft.maxDailyLossPercent,
          draft.maxEffectiveLeverage,
          '0.1',
          8,
          12,
          true,
        ]),
      )
      .digest('hex');

  it('keeps absent and explicit 1 fingerprints byte-identical to the legacy v1 tuple', () => {
    const legacy = legacyFingerprint();
    expect(liveRiskProposalFingerprint(scope, reviewable())).toBe(legacy);
    expect(liveRiskProposalFingerprint(scope, reviewable(1))).toBe(legacy);
  });

  it('switches to the v2-concurrency domain for reviewed capacities above 1', () => {
    const legacy = legacyFingerprint();
    const two = liveRiskProposalFingerprint(scope, reviewable(2));
    const five = liveRiskProposalFingerprint(scope, reviewable(5));
    expect(two).not.toBe(legacy);
    expect(five).not.toBe(legacy);
    expect(two).not.toBe(five);
    // The v2 fingerprint is also independent of the legacy tuple for the
    // same scope: it embeds the capacity itself.
    expect(liveRiskProposalFingerprint(scope, reviewable(3))).not.toBe(two);
  });
});

describe('approved LIVE policy carries the reviewed capacity', () => {
  const connection = {
    id: scope.connectionId,
    userId: scope.userId,
    logicalAccountKey: scope.logicalAccountKey,
    brokerId: 'pepperstone-ctrader',
    providerBrokerIdentity: 'pepperstone',
    accountType: 'LIVE' as never,
    accountCurrency: 'USD',
    accountLeverage: 300,
  };
  const profileFor = (policy: unknown) => ({
    userId: scope.userId,
    revision: 7,
    riskAcknowledgementAccepted: true,
    approvedLiveRiskPolicy: {
      brokerConnectionId: connection.id,
      logicalAccountKey: connection.logicalAccountKey,
      profileRevision: 7,
      policy,
      currencyExposureReducePercent: 8,
      currencyExposureBlockPercent: 12,
    },
  });

  it('resolves a reviewed multi-position capacity exactly as approved', () => {
    const resolved = resolveApprovedLiveExecutionPolicy(
      profileFor(validateAccountLiveRiskPolicy({ ...draft, maxConcurrentPositions: 5 })),
      connection,
      'USD',
    );
    expect(resolved).toMatchObject({ maxConcurrentPositions: 5, profileRevision: 7 });
  });

  it('resolves a legacy approved record (no field) to the certified single position', () => {
    const legacyRecord = validateAccountLiveRiskPolicy(draft) as unknown as Record<string, unknown>;
    delete legacyRecord.maxConcurrentPositions;
    const resolved = resolveApprovedLiveExecutionPolicy(
      profileFor(legacyRecord),
      connection,
      'USD',
    );
    expect(resolved?.maxConcurrentPositions).toBe(1);
  });

  it('fails closed on an out-of-range capacity inside a stored record', () => {
    expect(() =>
      resolveApprovedLiveExecutionPolicy(
        profileFor({ ...draft, version: 1, maxConcurrentPositions: 6 }),
        connection,
        'USD',
      ),
    ).toThrow('APPROVED_LIVE_POLICY_UNPROVABLE');
  });
});
