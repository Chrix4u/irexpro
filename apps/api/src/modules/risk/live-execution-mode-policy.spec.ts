import { AllowedTradingMode } from './entities/risk-profile.entity';
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import { allowsLiveExecutionMode } from './live-execution-mode-policy';

describe('LIVE execution permission ceiling', () => {
  it.each([
    [AllowedTradingMode.PAPER_ONLY, false, false],
    [AllowedTradingMode.SEMI_AUTO, true, false],
    [AllowedTradingMode.FULL_AUTO, true, true],
    [undefined, false, false],
    ['UNKNOWN', false, false],
  ])('applies permission %s to confirmed and automatic LIVE exposure', (mode, semi, full) => {
    expect(allowsLiveExecutionMode(mode, ExecutionMode.SEMI_AUTO)).toBe(semi);
    expect(allowsLiveExecutionMode(mode, ExecutionMode.FULL_AUTO)).toBe(full);
    expect(allowsLiveExecutionMode(mode, ExecutionMode.PAPER_ONLY)).toBe(true);
  });
});
