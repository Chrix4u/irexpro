import { api } from '@/lib/api';

export interface PerformanceReportingPeriod {
  brokerConnectionId: string;
  periodId: string | null;
  startsAt: string | null;
  reportOnly: true;
}

const path = (connectionId: string) =>
  `/trading/reports/performance-period/${encodeURIComponent(connectionId)}`;

function verifyPeriod(value: PerformanceReportingPeriod, connectionId: string) {
  if (
    value?.brokerConnectionId !== connectionId ||
    value.reportOnly !== true ||
    (value.startsAt !== null &&
      (typeof value.startsAt !== 'string' || !Number.isFinite(Date.parse(value.startsAt)))) ||
    ((value.periodId === null) !== (value.startsAt === null))
  ) {
    throw new Error('Invalid account reporting period response');
  }
  return value;
}

export async function loadPerformanceReportingPeriod(connectionId: string) {
  return verifyPeriod(await api.request<PerformanceReportingPeriod>(path(connectionId)), connectionId);
}

export async function startPerformanceReportingPeriod(connectionId: string, requestId: string) {
  return verifyPeriod(
    await api.request<PerformanceReportingPeriod>(path(connectionId), {
      method: 'POST',
      body: JSON.stringify({ requestId }),
    }),
    connectionId,
  );
}

/** Close-time report bound. Never used by risk or execution. */
export function reportingPeriodFrom(
  requestedFrom: string | undefined,
  periodFrom: string | null,
): string | undefined {
  if (!periodFrom) return requestedFrom;
  if (!requestedFrom) return periodFrom;
  return Date.parse(requestedFrom) > Date.parse(periodFrom) ? requestedFrom : periodFrom;
}
