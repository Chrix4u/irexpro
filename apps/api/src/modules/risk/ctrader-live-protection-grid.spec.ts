import { ExactDecimal } from '../../common/utils/exact-decimal';
import { normalizeCtraderLiveProtectionGrid as normalize } from './ctrader-live-protection-grid';

describe('LIVE cTrader broker grid normalization before risk approval', () => {
  it('normalizes a fractional BUY without increasing original stop distance', () => {
    expect(
      normalize({
        direction: 'BUY',
        entry: ExactDecimal.parse('0.70100'),
        stopLoss: '0.700445',
        takeProfit: '0.701745',
        digits: 5,
      }),
    ).toEqual({ stopLoss: '0.70045', takeProfit: '0.70175', changed: true });
  });
  it('normalizes a fractional SELL without increasing original stop distance', () => {
    expect(
      normalize({
        direction: 'SELL',
        entry: ExactDecimal.parse('1.20100'),
        stopLoss: '1.201555',
        takeProfit: '1.200255',
        digits: 5,
      }),
    ).toEqual({ stopLoss: '1.20155', takeProfit: '1.20025', changed: true });
  });
  it('respects a coarser broker-native symbol grid', () => {
    expect(
      normalize({
        direction: 'BUY',
        entry: ExactDecimal.parse('150.100'),
        stopLoss: '150.0455',
        takeProfit: '150.1895',
        digits: 3,
      }),
    ).toEqual({ stopLoss: '150.046', takeProfit: '150.19', changed: true });
  });
  it('preserves already-executable levels verbatim', () => {
    expect(
      normalize({
        direction: 'SELL',
        entry: ExactDecimal.parse('1.20100'),
        stopLoss: '1.20150',
        takeProfit: '1.20025',
        digits: 5,
      }),
    ).toEqual({ stopLoss: '1.20150', takeProfit: '1.20025', changed: false });
  });
  it.each([
    { stopLoss: '1.20101' },
    { stopLoss: '1.200999' },
    { takeProfit: '1.20099' },
    { entry: ExactDecimal.parse('1.201001') },
    { digits: NaN },
    { digits: -1 },
  ])('refuses invalid or collapsed protection: %o', (change) => {
    expect(
      normalize({
        direction: 'BUY',
        entry: ExactDecimal.parse('1.20100'),
        stopLoss: '1.20045',
        takeProfit: '1.20175',
        digits: 5,
        ...change,
      }),
    ).toBeNull();
  });
});
