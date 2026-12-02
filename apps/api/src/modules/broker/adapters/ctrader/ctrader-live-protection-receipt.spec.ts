import {
  captureRelativeProtectionReceipt,
  exactRelativeProtectionGeometry,
  verifyRelativeProtectionAgainstAllocation,
  type RelativeRequestEvidence,
} from './ctrader-live-protection-receipt';
import type { CtraderExecutionEventPayload } from './ctrader-message-types';

describe('exact LIVE relative protection receipt', () => {
  const now = 1_796_248_000_000;
  const at = (offset: number) => new Date(now + offset).toISOString();
  const request: RelativeRequestEvidence = {
    accountId: '1234',
    symbolId: '101',
    symbolDigits: 5,
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '0.1',
    quote: '1.10000',
    quoteObservedAt: at(-1000),
    requestObservedAt: at(0),
    modelStopLoss: '1.09900',
    modelTakeProfit: '1.10200',
    relativeStopPoints: '100',
    relativeTargetPoints: '200',
    volumeCents: 1000000,
    symbolLotSizeCents: 10000000,
    clientOrderId: 'client-1',
  };
  const tradeData = { symbolId: 101, volume: 1000000, tradeSide: 1, openTimestamp: now + 100 };
  const event: CtraderExecutionEventPayload = {
    ctidTraderAccountId: 1234,
    executionType: 3,
    deal: {
      dealId: 201,
      orderId: 301,
      positionId: 401,
      volume: 1000000,
      filledVolume: 1000000,
      symbolId: 101,
      createTimestamp: now,
      executionTimestamp: now + 100,
      executionPrice: 1.1002,
      tradeSide: 1,
      dealStatus: 2,
    },
    order: {
      orderId: 301,
      positionId: 401,
      tradeData,
      orderType: 1,
      orderStatus: 2,
      executedVolume: 1000000,
      clientOrderId: 'client-1',
    },
    position: {
      positionId: 401,
      tradeData,
      positionStatus: 1,
      swap: 0,
      price: 1.1002,
      stopLoss: 1.0992,
      takeProfit: 1.1022,
    },
  };
  const scope = {
    accountId: '1234',
    instrument: 'EUR/USD',
    direction: 'BUY' as const,
    positionId: '401',
    openingReference: '301',
    lotSize: '0.1000',
    fillPrice: '1.10020000',
    modelStopLoss: '1.099',
    modelTakeProfit: '1.102',
    nativeStopLoss: '1.0992',
    nativeTakeProfit: '1.1022',
    nativeFillPrice: '1.1002',
    nativeLotSize: '0.1',
    openedAt: new Date(now + 100),
    initialRisk: '10.00',
  };
  const sizing = {
    accountCurrency: 'USD',
    allocatedLots: '0.1000',
    stopLossDistance: '0.001',
    riskReferenceEntryPrice: '1.100',
    finalRiskAtStop: '10',
  };
  const receipt = () => captureRelativeProtectionReceipt(request, event)!;
  it('captures the exact correlated full fill and accepts its non-widened fill-relative barriers', () => {
    const r = receipt();
    expect(r).not.toBeNull();
    expect(exactRelativeProtectionGeometry(r)).toBe(true);
    expect(verifyRelativeProtectionAgainstAllocation(r, scope, sizing)).toBe(true);
  });
  it('supports SELL with the opposite fill-relative direction', () => {
    const sell = {
      ...request,
      direction: 'SELL' as const,
      modelStopLoss: '1.101',
      modelTakeProfit: '1.098',
    };
    const st = { ...tradeData, tradeSide: 2 };
    const ev = {
      ...event,
      deal: { ...event.deal!, tradeSide: 2 },
      order: { ...event.order!, tradeData: st },
      position: { ...event.position!, tradeData: st, stopLoss: 1.1012, takeProfit: 1.0982 },
    };
    const r = captureRelativeProtectionReceipt(sell, ev);
    expect(r).not.toBeNull();
    expect(exactRelativeProtectionGeometry(r!)).toBe(true);
  });
  it.each([
    { executionType: 11 },
    { ctidTraderAccountId: 987 },
    { deal: undefined },
    { position: undefined },
    { order: undefined },
    { deal: { ...event.deal!, filledVolume: 500000 } },
    { deal: { ...event.deal!, dealId: 0 } },
    { order: { ...event.order!, clientOrderId: 'other' } },
    { order: { ...event.order!, positionId: 402 } },
    { position: { ...event.position!, stopLoss: 1.0991, takeProfit: 1.1021 } },
    { position: { ...event.position!, takeProfit: undefined } },
    { position: { ...event.position!, tradeData: { ...tradeData, tradeSide: 2 } } },
  ])('refuses incomplete, ambiguous or contradictory echo %o', (patch) => {
    expect(captureRelativeProtectionReceipt(request, { ...event, ...patch })).toBeNull();
  });
  it.each([
    { relativeStopPoints: '101' },
    { quoteObservedAt: at(-10001) },
    { symbolDigits: 3 },
    { nativeStopLoss: '1.0991' },
    { nativeTakeProfit: '1.1021' },
    { quote: '1.1001' },
    { filledAt: at(31000) },
    { direction: 'SELL' as const },
  ])('refuses forged or off-grid request geometry %o', (patch) => {
    expect(exactRelativeProtectionGeometry({ ...receipt(), ...patch })).toBe(false);
  });
  it.each([
    { accountId: '987' },
    { positionId: '402' },
    { openingReference: '302' },
    { nativeLotSize: '0.2' },
    { fillPrice: '1.1003' },
    { nativeFillPrice: '1.1003' },
    { nativeStopLoss: '1.0991' },
    { nativeTakeProfit: '1.1021' },
    { modelStopLoss: '1.098' },
    { initialRisk: '11' },
    { openedAt: new Date(now - 120000) },
    { instrument: 'EUR.USD' },
  ])('refuses a mismatched durable or native identity %o', (patch) => {
    expect(
      verifyRelativeProtectionAgainstAllocation(receipt(), { ...scope, ...patch }, sizing),
    ).toBe(false);
  });
  it.each([
    { accountCurrency: 'EUR' },
    { allocatedLots: '0.2' },
    { finalRiskAtStop: '11' },
    { stopLossDistance: '0.0009', riskReferenceEntryPrice: '1.0999' },
    { stopLossDistance: '0.002' },
    { riskReferenceEntryPrice: null },
  ])('refuses changed or widened risk evidence %o', (patch) => {
    expect(
      verifyRelativeProtectionAgainstAllocation(receipt(), scope, { ...sizing, ...patch }),
    ).toBe(false);
  });
});
