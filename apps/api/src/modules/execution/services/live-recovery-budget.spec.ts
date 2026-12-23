import { isWithinLiveRecoveryBudget } from './live-recovery-budget';

describe('LIVE recovery allowance at allocation', () => {
  it('permits a documented candidate within precisely the remaining limit', () => {
    expect(isWithinLiveRecoveryBudget('7.58', '5.10', '3', '0.52')).toBe(true);
  });
  it.each([
    ['7.58', '5.10', '3', '0.5201'],
    ['7.58', '5.10', '3', 'unavailable'],
    ['7.58', '5.10', '3', '0'],
    ['7.58', '5.10', '3', '-1'],
    ['4.99', '5.10', '3', '0.01'],
    ['7.58', '-1', '3', '0.01'],
    ['7.58', '5.10', '0', '0.01'],
  ])('refuses malformed, unprovable or exhausted allowance (%s, %s, %s, %s)', (...args) => {
    expect(isWithinLiveRecoveryBudget(...(args as [string, string, string, string]))).toBe(false);
  });
});
