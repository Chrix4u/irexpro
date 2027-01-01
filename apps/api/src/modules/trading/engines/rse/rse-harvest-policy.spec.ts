import { evaluateRseHarvest, resolveRseNetTarget } from './rse-harvest-policy';
import type { RsePositionState } from './rse-harvest-policy';

const position: RsePositionState = {
  tradeId: 't-1',
  direction: 'BUY',
  entryPrice: '1.1000',
  units: '10000',
  stopLoss: '1.0990',
  openedAtMs: 1_700_000_000_000,
};

const costs = {
  commissionOpen: '0.10',
  commissionCloseEstimate: '0.10',
  slippageEstimate: '0.05',
  financingEstimate: '0',
};

const riskAdjustedConfig = {
  mode: 'RISK_ADJUSTED' as const,
  fixedNetTarget: '0.50',
  riskFraction: 0.5,
  adaptiveGivebackMultiple: 1,
};
// Stop distance 0.0010 × 10000 units = 10 quote-ccy; riskFraction 0.5 → target 5.
const riskAdjustedTarget = '5';

describe('RSE harvest policy (cost-aware, window-aware)', () => {
  it('HARVEST when executable net clears the risk-adjusted target', () => {
    const now = position.openedAtMs + 10_000;
    const decision = evaluateRseHarvest(
      position,
      { bid: '1.1009', ask: '1.1011' }, // BUY exits at bid: gross 0.0009×10000 = 9
      costs,
      riskAdjustedConfig,
      30,
      now,
    );
    expect(decision.action).toBe('HARVEST');
    if (decision.action === 'HARVEST') {
      expect(decision.netBasis.netPnl).toBe('8.75'); // 9 − 0.25 costs
      expect(decision.targetNet).toBe(riskAdjustedTarget);
    }
  });

  it('HOLD when net is below target inside the window (mid-price illusion excluded)', () => {
    const now = position.openedAtMs + 10_000;
    const decision = evaluateRseHarvest(
      position,
      { bid: '1.1002', ask: '1.1004' },
      costs,
      riskAdjustedConfig,
      30,
      now,
    );
    expect(decision.action).toBe('HOLD');
  });

  it('window elapsed WITHOUT target → HANDOFF_RECOVERY, never an auto-close (§5)', () => {
    const now = position.openedAtMs + 31_000;
    const decision = evaluateRseHarvest(
      position,
      { bid: '1.1002', ask: '1.1004' },
      costs,
      riskAdjustedConfig,
      30,
      now,
    );
    expect(decision.action).toBe('HANDOFF_RECOVERY');
  });

  it('FIXED_MONETARY target uses the configured account-currency amount', () => {
    const target = resolveRseNetTarget(
      {
        mode: 'FIXED_MONETARY',
        fixedNetTarget: '0.75',
        riskFraction: 0.5,
        adaptiveGivebackMultiple: 1,
      },
      position,
      costs,
    );
    expect(target).toBe('0.75');
  });

  it('ADAPTIVE target is a bounded function of the stop distance (no look-ahead)', () => {
    const target = resolveRseNetTarget(
      {
        mode: 'ADAPTIVE',
        fixedNetTarget: '0.50',
        riskFraction: 0.5,
        adaptiveGivebackMultiple: 1.2,
      },
      position,
      costs,
    );
    // stop 0.0010 × 10000 = 10 × (1.2 × 0.5) = 6
    expect(Number(target)).toBeCloseTo(6, 6);
  });
});
