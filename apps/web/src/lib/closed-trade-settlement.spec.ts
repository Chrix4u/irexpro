import { closedTradeCurrencyCoverage, hasPendingClosedTradeSettlement, missingClosedTradeSettlementFields, isSettlementDecimal } from './closed-trade-settlement';

const complete = {
  status: 'CLOSED',
  exitPrice: '0.67390000',
  realisedPnl: '12.04',
  commission: '-10.32',
  swap: '0',
  accountCurrency: 'USD',
};

describe('broker-closed positions with pending financial settlement', () => {
  it('flags the real Pepperstone missing-exit and missing-financials case', () => {
    expect(hasPendingClosedTradeSettlement({
      ...complete,exitPrice:null,realisedPnl:null,commission:null,swap:null,
    })).toBe(true);
  });
  it.each(['exitPrice', 'realisedPnl', 'commission', 'swap'] as const)(
    'does not silently convert missing %s to zero', (key) => {
      expect(hasPendingClosedTradeSettlement({...complete,[key]:null})).toBe(true);
    },
  );
  it('displays settled zero and negative results without pending banner', () => {
    expect(hasPendingClosedTradeSettlement({...complete,realisedPnl:'0',commission:'0'})).toBe(false);
    expect(hasPendingClosedTradeSettlement({...complete,realisedPnl:'-120.81'})).toBe(false);
  });
  it('does not label open or reconciliation-pending trades broker settled', () => {
    for(const status of ['OPEN','RECONCILIATION_PENDING','PENDING']) {
      expect(hasPendingClosedTradeSettlement({
        ...complete,status,exitPrice:null,realisedPnl:null,commission:null,
      })).toBe(false);
    }
  });
});

describe('missingClosedTradeSettlementFields', () => {
  it('lists only missing broker values', () => {
    expect(missingClosedTradeSettlementFields({
      ...complete,
      exitPrice: null,
      swap: null,
    })).toEqual(['exit price', 'swap']);
  });

  it('distinguishes genuine zero amounts from missing values', () => {
    expect(missingClosedTradeSettlementFields({
      ...complete,
      realisedPnl: '0',
      commission: '0',
    })).toEqual([]);
  });

  it('does not report pending settlement for an open trade', () => {
    expect(missingClosedTradeSettlementFields({
      ...complete,
      status: 'OPEN',
      exitPrice: null,
    })).toEqual([]);
  });
});

describe('closed trade currency breakdown coverage', () => {
  it('does not display zero monetary totals for an entirely incomplete currency', () => {
    expect(closedTradeCurrencyCoverage({ pnlTradeCount: 0, totalTrades: 2 }))
      .toEqual({ hasKnownTotals: false, label: '0 of 2 records with complete settlement fields' });
  });

  it('shows totals for a separate complete currency and a partial cohort', () => {
    expect(closedTradeCurrencyCoverage({ pnlTradeCount: 1, totalTrades: 1 }).hasKnownTotals).toBe(true);
    expect(closedTradeCurrencyCoverage({ pnlTradeCount: 1, totalTrades: 3 }))
      .toEqual({ hasKnownTotals: true, label: '1 of 3 records with complete settlement fields' });
  });
});

describe('currency-bound settlement fields', () => {
  it.each([null, '', '   '])('flags absent currency (%p) even when all amounts exist', (accountCurrency) => {
    const trade = {...complete, accountCurrency};
    expect(hasPendingClosedTradeSettlement(trade)).toBe(true);
    expect(missingClosedTradeSettlementFields(trade)).toEqual(['account currency']);
  });

  it('does not flag currency-bound zero P&L, commission and swap', () => {
    expect(hasPendingClosedTradeSettlement({...complete, realisedPnl: '0', commission: '0', swap: '0'})).toBe(false);
  });

  it('does not treat an open record as an incomplete closed settlement', () => {
    expect(missingClosedTradeSettlementFields({...complete, status: 'OPEN', accountCurrency: null})).toEqual([]);
  });
});


describe('invalid broker settlement presentation', () => {
  it.each([undefined, '', ' ', 'NaN', 'Infinity', '0x10', '1e2', '1,00', 0])(
    'does not treat malformed or absent amount %p as a settled value',
    (value) => {
      expect(isSettlementDecimal(value)).toBe(false);
      const trade = { ...complete, realisedPnl: value as string | null };
      expect(hasPendingClosedTradeSettlement(trade)).toBe(true);
      expect(missingClosedTradeSettlementFields(trade)).toEqual(['realized P&L']);
    },
  );
  it.each(['0', '-0.000', '0.00', '-0.01', '+12.34'])(
    'preserves exact decimal amount %s',
    (value) => {
      expect(isSettlementDecimal(value)).toBe(true);
      expect(hasPendingClosedTradeSettlement({ ...complete, realisedPnl: value })).toBe(false);
    },
  );
  it('identifies the manual-close partial record without estimating its economics', () => {
    expect(missingClosedTradeSettlementFields({
      ...complete, realisedPnl: null, commission: null, swap: null,
    })).toEqual(['realized P&L', 'commission', 'swap']);
  });
});


describe.each(['DEMO', 'LIVE'] as const)('%s settlement display parity', (accountType) => {
  it('retains the same pending state for a partial manual close in either environment', () => {
    const trade = {
      ...complete, accountType, realisedPnl: null, commission: null, swap: null,
    };
    expect(missingClosedTradeSettlementFields(trade)).toEqual(['realized P&L', 'commission', 'swap']);
    expect(hasPendingClosedTradeSettlement(trade)).toBe(true);
  });
  it('recognizes explicit complete zero-cost settlement without estimating anything', () => {
    const trade = { ...complete, accountType, realisedPnl: '0.00', commission: '0.00', swap: '0.00' };
    expect(hasPendingClosedTradeSettlement(trade)).toBe(false);
  });
});
