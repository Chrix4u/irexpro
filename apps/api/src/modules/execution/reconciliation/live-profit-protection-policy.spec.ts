import {
  evaluateLiveProfitProtection,
  isFreshLiveProtectionMark,
  liveBarrierPointTolerance,
  verifyLiveProtectionBarriers,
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

describe('verifyLiveProtectionBarriers (V1 stabilization — broker-native vs locally stored SL/TP)', () => {
  const base = {
    direction: 'BUY' as const,
    tradeLotSize: 0.01,
    positionLotSize: 0.01,
    modelEntryFill: 1.113,
    positionOpenPrice: 1.113,
    modelStopLoss: 1.1125,
    modelTakeProfit: 1.1138,
    nativeStopLoss: 1.1125,
    nativeTakeProfit: 1.1138,
  };
  const point = 1e-5;

  it('accepts exact broker-native barriers equal to the locally stored model values', () => {
    expect(verifyLiveProtectionBarriers(base)).toEqual({ ok: true, reason: null });
  });

  it('refuses an unproven SYMMETRIC slippage shift — the broker anchored the relative distances at the actual fill', () => {
    // Entry slippage of 3 points: both native barriers move by the same offset.
    const out = verifyLiveProtectionBarriers({
      ...base,
      nativeStopLoss: 1.1125 - 3 * point,
      nativeTakeProfit: 1.1138 - 3 * point,
      positionOpenPrice: 1.113,
    });
    expect(out).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
  });

  it('accepts wire-double formatting artifacts below one point (no exact float equality)', () => {
    const out = verifyLiveProtectionBarriers({
      ...base,
      // e.g. String(fill - points/1e5) produced a 16-digit double repr.
      nativeStopLoss: 1.1125 - 4e-10,
      nativeTakeProfit: 1.1138 - 4e-10,
    });
    expect(out).toEqual({ ok: true, reason: null });
  });

  it('refuses a material symmetric shift without a dispatch receipt', () => {
    const out = verifyLiveProtectionBarriers({
      ...base,
      nativeStopLoss: 1.11251, // +1 point on a 5-digit symbol
      nativeTakeProfit: 1.11381,
    });
    // Offsets +1pt/+1pt agree → atomic placement; geometry still protective.
    expect(out).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
  });

  it('refuses a SINGLE-SIDED barrier shift (stop moved, target intact)', () => {
    const out = verifyLiveProtectionBarriers({
      ...base,
      nativeStopLoss: 1.112, // 5 points away, target unchanged
    });
    expect(out).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
  });

  it('refuses a missing native barrier (removed at the broker)', () => {
    expect(verifyLiveProtectionBarriers({ ...base, nativeStopLoss: 0 })).toEqual({
      ok: false,
      reason: 'BARRIER_VALUE_UNPROVEN',
    });
    expect(verifyLiveProtectionBarriers({ ...base, nativeTakeProfit: null })).toEqual({
      ok: false,
      reason: 'BARRIER_VALUE_UNPROVEN',
    });
  });

  it('refuses a symmetric shift beyond the 1% entry-deviation bound', () => {
    // Wide model geometry so the shift stays geometrically valid and ONLY the
    // bound check can fire (2% — beyond anything the entry gates tolerate).
    const shift = 1.1 * 0.02;
    const out = verifyLiveProtectionBarriers({
      ...base,
      modelStopLoss: 1.05,
      modelTakeProfit: 1.2,
      nativeStopLoss: 1.05 - shift,
      nativeTakeProfit: 1.2 - shift,
      // open/fill identity stays intact (echo vs echo of the same fill);
      // only the barriers moved away from the model placement.
      positionOpenPrice: 1.113,
    });
    expect(out).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
    // The same wide geometry with a sub-1% symmetric shift also remains unproven.
    const small = 1.1 * 0.005;
    expect(
      verifyLiveProtectionBarriers({
        ...base,
        modelStopLoss: 1.05,
        modelTakeProfit: 1.2,
        nativeStopLoss: 1.05 - small,
        nativeTakeProfit: 1.2 - small,
        positionOpenPrice: 1.113,
      }),
    ).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
  });

  it('refuses wrong-side geometry against the position open price', () => {
    const out = verifyLiveProtectionBarriers({
      ...base,
      nativeStopLoss: 1.114, // stop ABOVE the open for a BUY
      nativeTakeProfit: 1.1138,
    });
    expect(out).toEqual({ ok: false, reason: 'BARRIER_GEOMETRY_UNPROVEN' });
  });

  it('refuses lot and fill identity breaks', () => {
    expect(verifyLiveProtectionBarriers({ ...base, positionLotSize: 0.02 })).toEqual({
      ok: false,
      reason: 'LOT_IDENTITY_MISMATCH',
    });
    expect(verifyLiveProtectionBarriers({ ...base, positionOpenPrice: 1.114 })).toEqual({
      ok: false,
      reason: 'FILL_IDENTITY_MISMATCH',
    });
  });

  it('verifies SELL geometry with the same rules', () => {
    const sellBase = {
      ...base,
      direction: 'SELL' as const,
      modelEntryFill: 1.113,
      positionOpenPrice: 1.113,
      modelStopLoss: 1.1138,
      modelTakeProfit: 1.1125,
      nativeStopLoss: 1.1138,
      nativeTakeProfit: 1.1125,
    };
    expect(verifyLiveProtectionBarriers(sellBase)).toEqual({ ok: true, reason: null });
    expect(
      verifyLiveProtectionBarriers({
        ...sellBase,
        nativeStopLoss: 1.1138 - 2 * point,
        nativeTakeProfit: 1.1125 - 2 * point,
      }),
    ).toEqual({ ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' });
    expect(verifyLiveProtectionBarriers({ ...sellBase, nativeTakeProfit: 1.114 })).toEqual({
      ok: false,
      reason: 'BARRIER_GEOMETRY_UNPROVEN',
    });
  });

  it('uses storage-scale tolerance only', () => {
    expect(liveBarrierPointTolerance(1.1125)).toBeCloseTo(5e-9, 12);
    expect(liveBarrierPointTolerance(155.5)).toBeCloseTo(5e-9, 12);
  });
});
