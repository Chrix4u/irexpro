import { evaluatePepperstoneDemoNetProfitLock } from './pepperstone-demo-net-profit-lock';
import { evaluatePepperstoneDemoPostPeakAdverseRescue } from './pepperstone-demo-post-peak-rescue';
import { evaluatePepperstoneDemoExitMonitor } from './pepperstone-demo-exit-signal-monitor';

// Synthetic normalized regression inspired by the observed 0.48R coverage gap.
// NOT a broker replay: quote geometry, fees and timing are illustrative.
// No private account/trade identifiers or financial records are embedded.
const at = new Date('2026-01-01T01:00:00Z');
const lock = {
  brokerId: 'pepperstone-ctrader',
  accountType: 'DEMO',
  tradeInstrument: 'AUDUSD',
  brokerInstrument: 'AUDUSD',
  tradeDirection: 'SELL' as const,
  brokerDirection: 'SELL' as const,
  tradeLotSize: 1,
  brokerLotSize: 1,
  isM1Strategy: true,
  strategyRoute: 'CONFIRMED_REVERSAL',
  initialRiskPnl: 100,
  brokerEntryPrice: 0.65,
  currentPrice: 0.6498,
  authoritativeStop: 0.651,
  brokerStop: 0.651,
  authoritativeTakeProfit: 0.648,
  brokerTakeProfit: 0.648,
  openedAt: new Date('2026-01-01T00:20:00Z'),
  previousObservationAt: new Date('2026-01-01T00:59:55Z'),
  observedAt: at,
  previousObservationCount: 100,
  previousObservedBrokerNetPnl: 48,
  maxFavorableBrokerNetPnl: 48,
  currentBrokerNetPnl: 20,
  conservativeExitReserve: 8,
  feeSampleCount: 10,
  feeEvidenceSource: 'SAME_SYMBOL' as const,
  tieredRetentionEnabled: true,
  progressiveTpRetentionEnabled: true,
};
const rescue = {
  enabled: true,
  brokerId: lock.brokerId,
  accountType: lock.accountType,
  accountCurrency: 'USD',
  ownerUserId: 'fixture-owner',
  userId: 'fixture-owner',
  strategyRoute: lock.strategyRoute,
  isM1Strategy: true,
  tradeInstrument: lock.tradeInstrument,
  brokerInstrument: lock.brokerInstrument,
  tradeDirection: lock.tradeDirection,
  brokerDirection: lock.brokerDirection,
  tradeLots: 1,
  brokerLots: 1,
  entryPrice: 0.65,
  currentPrice: 0.65038,
  originalStop: 0.651,
  brokerStop: 0.651,
  originalTakeProfit: 0.648,
  brokerTakeProfit: 0.648,
  initialRiskPnl: 100,
  peakBrokerNetPnl: 48,
  currentBrokerNetPnl: -38,
  previousObservationCount: 100,
  elapsedMinutes: 40,
  m1: {
    completedBars: 3,
    adverseBars: 3,
    liveQuoteBars: 3,
    consecutiveLiveQuoteBars: 3,
    alignedLatestBodyPressure: -0.15,
    alignedMomentum3: -0.61,
    latestAgeSeconds: 10,
    latestLiveSpreadPrice: 0.00002,
  },
};
describe('sub-0.50R protection gap: diagnostic regression, no new authority', () => {
  it('documents the sharp arming boundary despite otherwise valid synthetic inputs', () => {
    expect(evaluatePepperstoneDemoNetProfitLock(lock)).toMatchObject({
      shouldClose: false,
      reason: 'NO_MEANINGFUL_NET_PEAK',
      observedPeakR: 0.48,
    });
    expect(
      evaluatePepperstoneDemoNetProfitLock({ ...lock, maxFavorableBrokerNetPnl: 50 }),
    ).toMatchObject({ shouldClose: true, reason: 'PROTECTED_POSITIVE_NET_PROFIT' });
  });
  it('documents that a disabled rescue cannot act, even with qualified evidence', () => {
    const qualified = { ...rescue, m1: { ...rescue.m1, alignedLatestBodyPressure: -0.5 } };
    expect(evaluatePepperstoneDemoPostPeakAdverseRescue(qualified).shouldClose).toBe(true);
    expect(
      evaluatePepperstoneDemoPostPeakAdverseRescue({ ...qualified, enabled: false }).shouldClose,
    ).toBe(false);
  });
  it('does not infer rescue eligibility from three adverse bars alone', () => {
    expect(evaluatePepperstoneDemoPostPeakAdverseRescue(rescue)).toMatchObject({
      shouldClose: false,
      reason: 'INSUFFICIENT_NATIVE_M1_REVERSAL_PROOF',
    });
    expect(
      evaluatePepperstoneDemoPostPeakAdverseRescue({
        ...rescue,
        m1: { ...rescue.m1, adverseBars: 2, alignedLatestBodyPressure: -0.9 },
      }).shouldClose,
    ).toBe(false);
  });
  it('keeps a deterioration warning observational even when most profit is gone', () => {
    const verdict = evaluatePepperstoneDemoExitMonitor({
      enabled: true,
      ownerPepperstoneUsdDemoVerified: true,
      route: lock.strategyRoute,
      direction: lock.tradeDirection,
      brokerDirection: lock.brokerDirection,
      instrument: lock.tradeInstrument,
      brokerInstrument: lock.brokerInstrument,
      tradeLots: 1,
      brokerLots: 1,
      initialRiskPnl: 100,
      peakBrokerNetPnl: 48,
      currentBrokerNetPnl: 4,
      entryPrice: 0.65,
      brokerStop: 0.651,
      authoritativeStop: 0.651,
      brokerTakeProfit: 0.648,
      authoritativeTakeProfit: 0.648,
      currentPrice: 0.64996,
      observedAt: at,
      sameSideContinuationAt: null,
      oppositeExecutableReversal: false,
      m1: {
        completedBars: 3,
        liveQuoteBars: 3,
        consecutiveLiveQuoteBars: 3,
        latestAgeSeconds: 10,
        adverseBars: 1,
        alignedLatestBodyPressure: -0.97,
        alignedMomentum3: -0.19,
      },
    });
    expect(verdict).toMatchObject({
      recommendation: 'DETERIORATION_REVIEW_NOW',
      mode: 'SHADOW_ONLY',
      existingBrokerProfitStopVerified: false,
      closeOrders: 0,
      stopAmendments: 0,
      newOrders: 0,
      changesExecution: false,
      changesLive: false,
    });
  });
  it('keeps the LIVE fence even with otherwise eligible loss-rescue inputs', () => {
    expect(
      evaluatePepperstoneDemoPostPeakAdverseRescue({
        ...rescue,
        accountType: 'LIVE',
        m1: { ...rescue.m1, alignedLatestBodyPressure: -0.5 },
      }).shouldClose,
    ).toBe(false);
  });
});
