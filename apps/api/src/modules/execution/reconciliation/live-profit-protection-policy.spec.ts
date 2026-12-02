import {
  evaluateLiveProfitProtection,
  isFreshLiveProtectionMark,
} from './live-profit-protection-policy';

describe('LIVE protective-close policy (synthetic normalized evidence)', () => {
  it.each([
    ['EARLY_TRANSITION', 0.98, 0.74],
    ['TREND_CONTINUATION', 1.08, 0.86],
    ['CONFIRMED_REVERSAL', 1.1, 0.88],
  ])('arms %s and uses existing retention tiers', (route, peak, floor) => {
    const input = {
      peak: peak as number,
      current: 0.1,
      initialRisk: 1,
      lots: 0.01,
      strategyRoute: route as string,
      isM1Strategy: true,
    };
    expect(evaluateLiveProfitProtection(input)).toMatchObject({
      armed: true,
      shouldClose: true,
      floor,
    });
    expect(evaluateLiveProfitProtection({ ...input, current: peak as number }).shouldClose).toBe(
      false,
    );
  });
  it.each([
    { peak: 0.49, strategyRoute: 'EARLY_TRANSITION' },
    { peak: 0.99, strategyRoute: 'CONFIRMED_REVERSAL' },
    { initialRisk: 0 },
    { current: NaN },
    { lots: 10 },
    { strategyRoute: null },
    { isM1Strategy: false },
  ])('refuses unsupported evidence or cost-dominated profit: %o', (change) => {
    expect(
      evaluateLiveProfitProtection({
        peak: 1,
        current: 0.1,
        initialRisk: 1,
        lots: 0.01,
        strategyRoute: 'TREND_CONTINUATION',
        isM1Strategy: true,
        ...change,
      }).shouldClose,
    ).toBe(false);
  });
  it('rejects missing, stale, future and non-provider marks', () => {
    const now = 1_000_000;
    const mark = {
      markSource: 'PROVIDER',
      markIsStale: false,
      markObservedAt: new Date(now - 500),
    };
    expect(isFreshLiveProtectionMark(mark, now)).toBe(true);
    expect(isFreshLiveProtectionMark({}, now)).toBe(false);
    expect(isFreshLiveProtectionMark({ ...mark, markIsStale: true }, now)).toBe(false);
    expect(isFreshLiveProtectionMark({ ...mark, markSource: 'REST_M5' }, now)).toBe(false);
    expect(
      isFreshLiveProtectionMark({ ...mark, markObservedAt: new Date(now - 10_001) }, now),
    ).toBe(false);
    expect(isFreshLiveProtectionMark({ ...mark, markObservedAt: new Date(now + 1) }, now)).toBe(
      false,
    );
  });
});
