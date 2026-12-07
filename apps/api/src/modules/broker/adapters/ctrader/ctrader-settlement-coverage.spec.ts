import { describeSettlementCoverage, SettlementCoverageInput } from './ctrader-settlement-coverage';
import { CTRADER_PAYLOAD_TYPE } from './ctrader-message-types';

// Entirely synthetic; no credentials, actual accounts or broker calls.
function fixture(
  environment: 'DEMO' | 'LIVE',
  fee: { pnlConversionFee?: unknown } = { pnlConversionFee: 0 },
): SettlementCoverageInput {
  const accountId = environment === 'DEMO' ? 100 : 200;
  const entry = {
    positionId: 10,
    orderId: 20,
    dealId: 21,
    symbolId: 30,
    tradeSide: 1,
    volume: 1000000,
    filledVolume: 1000000,
    dealStatus: 2,
    executionPrice: 1.1,
    executionTimestamp: 1000,
    commission: -7,
    moneyDigits: 2,
  };
  const closing = {
    ...entry,
    orderId: 40,
    dealId: 41,
    tradeSide: 2,
    executionPrice: 1.2,
    executionTimestamp: 90000,
    commission: -13,
    closePositionDetail: {
      closedVolume: 1000000,
      entryPrice: 1.1,
      grossProfit: 200,
      commission: -20,
      swap: 0,
      moneyDigits: 2,
      ...fee,
    },
  };
  const openingOrder = {
    positionId: 10,
    orderId: 20,
    orderStatus: 2,
    orderType: 1,
    executedVolume: 1000000,
    executionPrice: 1.1,
    utcLastUpdateTimestamp: 1000,
    tradeData: { symbolId: 30, tradeSide: 1 },
  };
  const closingOrder = {
    ...openingOrder,
    orderId: 40,
    closingOrder: true,
    executionPrice: 1.2,
    utcLastUpdateTimestamp: 90000,
    tradeData: { symbolId: 30, tradeSide: 2 },
  };
  return {
    expectedEnvironment: environment,
    expectedAccountId: accountId,
    expectedCurrency: 'USD',
    anchor: {
      positionId: 10,
      openingOrderId: 20,
      symbolId: 30,
      openingSide: 1,
      volumeCents: 1000000,
      entryPrice: '1.1',
      observedAt: 100000,
      localClosedAt: 90000,
      economics: { exitPrice: '1.20000', realisedPnl: null, commission: null, swap: null },
    },
    scope: { accountId, positionId: 10, fromTimestamp: 1000, toTimestamp: 100000 },
    capture: {
      environment,
      accountId,
      currency: 'USD',
      capturedAt: 100000,
      dealPage: {
        payloadType: CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_RES,
        payload: { ctidTraderAccountId: accountId, hasMore: false, deal: [entry, closing] },
      },
      orderPage: {
        payloadType: CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_RES,
        payload: {
          ctidTraderAccountId: accountId,
          hasMore: false,
          order: [openingOrder, closingOrder],
        },
      },
    },
  };
}
describe.each(['DEMO', 'LIVE'] as const)('%s offline settlement coverage', (environment) => {
  it('reports missing fields without modifying the original record or authorizing accounting', () => {
    const input = fixture(environment);
    const before = JSON.stringify(input);
    expect(describeSettlementCoverage(input)).toMatchObject({
      environment,
      state: 'PARTIAL',
      missingFields: ['realisedPnl', 'commission', 'swap'],
      observationDelayMs: 10000,
      within60SecondObservationTarget: true,
      accountingWriteAuthorized: false,
    });
    expect(JSON.stringify(input)).toBe(before);
  });
  it.each([
    [0, '0.00', false],
    [17, '0.17', true],
    [-17, '-0.17', true],
  ])('reports an explicit conversion fee separately (%s)', (amount, expected, nonZero) => {
    const input = fixture(environment, { pnlConversionFee: amount });
    input.anchor.economics = {
      exitPrice: '1.2',
      realisedPnl: '2.00',
      commission: '-0.20',
      swap: '0.00',
    };
    const before = JSON.stringify(input);
    expect(describeSettlementCoverage(input)).toMatchObject({
      state: 'COMPLETE',
      pnlConversionFee: expected,
      hasNonZeroPnlConversionFee: nonZero,
      accountingWriteAuthorized: false,
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  it.each([{}, { pnlConversionFee: null }, { pnlConversionFee: '0' }, { pnlConversionFee: 0.5 }])(
    'does not represent missing or invalid conversion-fee evidence as zero (%j)',
    (fee) => {
      expect(describeSettlementCoverage(fixture(environment, fee))).toMatchObject({
        state: 'INCOMPLETE',
        reason: 'NATIVE_ECONOMICS_INCOMPLETE',
        pnlConversionFee: null,
        hasNonZeroPnlConversionFee: null,
        accountingWriteAuthorized: false,
      });
    },
  );
  it('refuses incomplete history and leaves the latency unmeasured', () => {
    const input = fixture(environment);
    input.capture.dealPage.payload = { ...input.capture.dealPage.payload, hasMore: true };
    expect(describeSettlementCoverage(input)).toMatchObject({
      state: 'INCOMPLETE',
      reason: 'HISTORY_PAGE_INCOMPLETE',
      observationDelayMs: null,
      within60SecondObservationTarget: null,
      accountingWriteAuthorized: false,
    });
  });
  it('reports a conflicting known value rather than treating it as missing', () => {
    const input = fixture(environment);
    input.anchor.economics = { ...input.anchor.economics, exitPrice: '1.3' };
    expect(describeSettlementCoverage(input)).toMatchObject({
      state: 'CONFLICT',
      conflictingFields: ['exitPrice'],
      accountingWriteAuthorized: false,
    });
  });
  it.each(['environment', 'account', 'currency', 'position', 'time'] as const)(
    'refuses mismatched capture scope: %s',
    (kind) => {
      const input = fixture(environment);
      if (kind === 'environment')
        input.capture.environment = environment === 'DEMO' ? 'LIVE' : 'DEMO';
      if (kind === 'account') input.capture.accountId += 1;
      if (kind === 'currency') input.capture.currency = 'EUR';
      if (kind === 'position') input.scope.positionId += 1;
      if (kind === 'time') input.capture.capturedAt += 1;
      expect(describeSettlementCoverage(input)).toMatchObject({
        state: 'INCOMPLETE',
        reason: 'CAPTURE_SCOPE_UNVERIFIED',
        accountingWriteAuthorized: false,
      });
    },
  );
  it('distinguishes late observation from missing local economics', () => {
    const input = fixture(environment);
    input.anchor.observedAt = 151000;
    input.capture.capturedAt = 151000;
    input.scope.toTimestamp = 151000;
    input.anchor.economics = {
      exitPrice: '1.2',
      realisedPnl: '2.00',
      commission: '-0.20',
      swap: '0.00',
    };
    expect(describeSettlementCoverage(input)).toMatchObject({
      state: 'COMPLETE',
      observationDelayMs: 61000,
      within60SecondObservationTarget: false,
      accountingWriteAuthorized: false,
    });
  });
});
