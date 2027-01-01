import { useEffect, useState } from "react";
import type {
  ClosedTradeReportSummaryView,
  TradeExecutionView,
} from "@irexpro/types/execution";
import type { LiveAccountPositionsView } from "@irexpro/types/live-account";
import { api } from "../lib/api";
import { execution } from "../lib/execution";

async function positions(id: string) {
  const response = await api.request<LiveAccountPositionsView>(
    "/live-account/positions?connectionId=" + encodeURIComponent(id),
  );
  return Array.isArray(response?.positions) &&
    response.total === response.positions.length
    ? response.positions
    : null;
}

type Snapshot = {
  id: string;
  before: Awaited<ReturnType<typeof positions>>;
  after: Awaited<ReturnType<typeof positions>>;
  summary: ClosedTradeReportSummaryView | null;
  closed: TradeExecutionView[] | null;
  recent: TradeExecutionView[] | null;
};

export function useTradeAccountSnapshot(
  id: string | null,
  enabled: boolean,
  refresh: number,
) {
  const [current, setCurrent] = useState<Snapshot | null>(null);
  useEffect(() => {
    if (!id || !enabled) {
      setCurrent(null);
      return;
    }
    let mounted = true;
    let pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      try {
        const started = Date.now();
        const before = await positions(id).catch(() => null);
        if (!mounted) return;
        const to = Date.now();
        const [report, closed, recent] = await Promise.all([
          execution
            .getClosedTradeReport({
              brokerConnectionId: id,
              from: new Date(to - 86_400_000).toISOString(),
              to: new Date(to).toISOString(),
              pageSize: 1,
            })
            .catch(() => null),
          execution.listClosedExecutions(20, id).catch(() => null),
          execution.listRecentExecutions(10, id).catch(() => null),
        ]);
        if (!mounted) return;
        const after = await positions(id).catch(() => null);
        if (mounted)
          setCurrent({
            id,
            before: Date.now() - started <= 10_000 ? before : null,
            after,
            summary: report?.summary ?? null,
            closed: Array.isArray(closed) ? closed : null,
            recent: Array.isArray(recent) ? recent : null,
          });
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = setInterval(() => {
      void read();
    }, 15_000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [id, enabled, refresh]);
  return enabled && current?.id === id ? current : null;
}
