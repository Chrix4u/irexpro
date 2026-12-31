import { projectNetProfit, reconcileProjectedVsRealized } from './net-profit-cost-model';

describe('net-profit cost model (§6.3 — cost-aware harvesting, no double counting)', () => {
  it('BUY exit uses the executable BID and subtracts every explicit cost once', () => {
    // 1 unit, entry 1.1000, bid 1.1012 → gross +0.0012; costs 0.0004 → net +0.0008
    const basis = projectNetProfit({
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '1',
      currentBid: '1.1012',
      currentAsk: '1.1014',
      commissionOpen: '0.0001',
      commissionCloseEstimate: '0.0001',
      slippageEstimate: '0.0001',
      financingEstimate: '0.0001',
    });
    expect(basis.executableExitPrice).toBe('1.1012');
    expect(basis.grossPnl).toBe('0.0012');
    expect(basis.totalCosts).toBe('0.0004');
    expect(basis.netPnl).toBe('0.0008');
    expect(basis.netProfitable).toBe(true);
  });

  it('SELL exit uses the executable ASK (spread embedded once via executable price)', () => {
    const basis = projectNetProfit({
      direction: 'SELL',
      entryPrice: '1.1012',
      units: '1',
      currentBid: '1.1000',
      currentAsk: '1.1002',
      commissionOpen: '0',
      commissionCloseEstimate: '0',
      slippageEstimate: '0',
      financingEstimate: '0',
    });
    expect(basis.executableExitPrice).toBe('1.1002');
    expect(basis.grossPnl).toBe('0.001');
    expect(basis.netPnl).toBe('0.001');
  });

  it('a mid-price "profit" that is not executable is honestly unprofitable (spread accounted)', () => {
    // Mid = entry → mid P&L 0, but BUY must exit at bid (below entry).
    const basis = projectNetProfit({
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '1',
      currentBid: '1.0998',
      currentAsk: '1.1002',
      commissionOpen: '0',
      commissionCloseEstimate: '0',
      slippageEstimate: '0',
      financingEstimate: '0',
    });
    expect(basis.netProfitable).toBe(false);
    expect(basis.netPnl).toBe('-0.0002');
  });

  it('slippage is ALWAYS subtracted — estimates can never inflate projected net', () => {
    const noSlip = projectNetProfit({
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '1',
      currentBid: '1.1010',
      currentAsk: '1.1012',
      commissionOpen: '0',
      commissionCloseEstimate: '0',
      slippageEstimate: '0',
      financingEstimate: '0',
    });
    const withSlip = projectNetProfit({
      direction: 'BUY',
      entryPrice: '1.1000',
      units: '1',
      currentBid: '1.1010',
      currentAsk: '1.1012',
      commissionOpen: '0',
      commissionCloseEstimate: '0',
      slippageEstimate: '0.0003',
      financingEstimate: '0',
    });
    expect(noSlip.netPnl).toBe('0.001');
    expect(withSlip.netPnl).toBe('0.0007');
  });

  it('applies the account-currency conversion exactly once', () => {
    const basis = projectNetProfit({
      direction: 'BUY',
      entryPrice: '150.00',
      units: '100',
      currentBid: '150.10',
      currentAsk: '150.12',
      commissionOpen: '0.50',
      commissionCloseEstimate: '0.50',
      slippageEstimate: '0.10',
      financingEstimate: '0',
      accountConversionRate: '0.0067',
    });
    // gross = 0.10 * 100 * 0.0067 = 0.067 ; costs 1.10 → net -1.033
    expect(basis.grossPnl).toBe('0.067');
    expect(basis.netPnl).toBe('-1.033');
  });

  it('§6.3 reconciliation flags projection overstatement beyond the slippage estimate', () => {
    const ok = reconcileProjectedVsRealized('1.00', '0.97', '0.05');
    expect(ok.variance).toBe('0.03');
    expect(ok.projectionOverstated).toBe(true);
    expect(ok.overstatedBeyondSlippageEstimate).toBe(false);

    const bad = reconcileProjectedVsRealized('1.00', '0.90', '0.05');
    expect(bad.variance).toBe('0.1'); // canonical ExactDecimal form (trailing zeros stripped)
    expect(bad.overstatedBeyondSlippageEstimate).toBe(true);

    const exact = reconcileProjectedVsRealized('1.00', '1.00', '0.05');
    expect(exact.projectionOverstated).toBe(false);
  });
});
