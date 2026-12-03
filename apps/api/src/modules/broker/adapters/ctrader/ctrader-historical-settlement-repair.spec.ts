import {
  historicalSettlementHash,
  HistoricalSettlementPlan,
  validateHistoricalSettlementPlan,
} from './ctrader-historical-settlement-repair';
import { historicalSettlementFixture } from './ctrader-historical-settlement-repair.fixture';

describe('historical DEMO settlement repair plan', () => {
  it('accepts a complete NULL-only protective settlement without order attribution', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    expect(validateHistoricalSettlementPlan(plan, approval, now)[0].proof).toMatchObject({
      matched: true,
      closeKind: 'PROTECTIVE',
      localCloseRequestAttribution: 'UNPROVEN',
      accountingWriteAuthorized: false,
    });
  });

  it('rejects stale and digest-mismatched plans', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    expect(() => validateHistoricalSettlementPlan(plan, approval, now + 60001)).toThrow(
      'SETTLEMENT_PLAN_STALE',
    );
    expect(() =>
      validateHistoricalSettlementPlan(plan, { ...approval, receiptHash: '0'.repeat(64) }, now),
    ).toThrow('SETTLEMENT_APPROVAL_MISMATCH');
  });

  it('rejects exposure and non-null economics even with a new digest', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const row = plan.rows[0];
    for (const changed of [
      { ...row, openPositions: 1 },
      { ...row, providerInstrument: 'GBPUSD' },
      { ...row, localOpenedAt: now - 700000 },
      {
        ...row,
        anchor: { ...row.anchor, economics: { ...row.anchor.economics, swap: '0' } },
      },
    ]) {
      const modified = { ...plan, rows: [changed] };
      expect(() =>
        validateHistoricalSettlementPlan(
          modified,
          { ...approval, receiptHash: historicalSettlementHash(modified) },
          now,
        ),
      ).toThrow('SETTLEMENT_');
    }
  });

  it('rejects incomplete commission evidence even when the receipt digest is recomputed', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const row = plan.rows[0];
    const page = row.dealPage.payload;
    if (!page || !Array.isArray(page.deal)) throw Error('invalid fixture');
    const deals = page.deal as Array<Record<string, unknown>>;
    const modified: HistoricalSettlementPlan = {
      ...plan,
      rows: [
        {
          ...row,
          dealPage: {
            ...row.dealPage,
            payload: { ...page, deal: [{ ...deals[0], commission: undefined }, deals[1]] },
          },
        },
      ],
    };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });

  it('rejects repeated trade/native evidence', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const modified = { ...plan, rows: [plan.rows[0], plan.rows[0]] };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, count: 2, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });
});
