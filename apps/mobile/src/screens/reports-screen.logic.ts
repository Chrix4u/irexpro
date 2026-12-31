import type { ClosedTradeReportQuery, ClosedTradeOutcomeFilter, TradeExecutionDirection, TradeExecutionCloseReason } from '@irexpro/types/execution';

export type ReportFilters = { from: string; to: string; instrument: string; direction: '' | TradeExecutionDirection;
  outcome: ClosedTradeOutcomeFilter; closeReason?: TradeExecutionCloseReason };
export const emptyReportFilters: ReportFilters = { from: '', to: '', instrument: '', direction: '', outcome: 'ALL' };
export const closeReasons: TradeExecutionCloseReason[] = ['STOP_LOSS_HIT', 'TAKE_PROFIT_HIT', 'MANUAL_CLOSE', 'AI_CLOSE_SIGNAL', 'TIME_TO_WORK', 'PROFIT_PROTECTION', 'KILL_SWITCH_FORCE_CLOSE', 'BROKER_CLOSE', 'STRATEGY_CUTOVER', 'RECONCILIATION'];

export function reportDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

export function reportQuery(brokerConnectionId: string, page: number, filters: ReportFilters): ClosedTradeReportQuery | null {
  const from = filters.from.trim(), to = filters.to.trim(), instrument = filters.instrument.trim().toUpperCase();
  if (!brokerConnectionId || (from && !reportDate(from)) || (to && !reportDate(to)) ||
      (from && to && from > to) || (instrument && !/^[A-Z0-9._/-]{1,30}$/.test(instrument))) return null;
  return {
    brokerConnectionId, page: Math.max(1, page), pageSize: 25,
    from: from ? from + 'T00:00:00.000Z' : undefined, to: to ? to + 'T23:59:59.999Z' : undefined,
    instrument: instrument || undefined, direction: filters.direction || undefined, outcome: filters.outcome, closeReason: filters.closeReason,
  };
}
