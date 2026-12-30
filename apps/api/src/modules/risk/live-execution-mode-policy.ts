import { AllowedTradingMode } from './entities/risk-profile.entity';
import { ExecutionMode } from '../execution/interfaces/execution-authority';

/**
 * The saved risk-profile mode is the ceiling for LIVE exposure, not a session
 * or broker authorization. Provider DEMO and internal paper remain independent.
 * Unknown/missing modes never authorize real-money execution.
 */
export function allowsLiveExecutionMode(
  allowedMode: unknown,
  requestedMode: ExecutionMode,
): boolean {
  if (requestedMode === ExecutionMode.PAPER_ONLY) return true;
  if (requestedMode === ExecutionMode.SEMI_AUTO) {
    return (
      allowedMode === AllowedTradingMode.SEMI_AUTO || allowedMode === AllowedTradingMode.FULL_AUTO
    );
  }
  return requestedMode === ExecutionMode.FULL_AUTO && allowedMode === AllowedTradingMode.FULL_AUTO;
}

export const LIVE_MODE_PERMISSION_MESSAGE =
  'The saved LIVE trading mode does not authorize this execution mode. ' +
  'Review AI Protection and explicitly save the required LIVE permission. ' +
  'DEMO trading is independent; no new LIVE exposure was authorized.';
