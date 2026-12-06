"use client";

import { useState } from 'react';
import { Button, Card } from '@/components/ui';
import { formatAdminTimestamp, loadAdminLocalAccountingCounts } from '@/lib/admin-live-ops';
import type { AdminLocalAccountingCounts } from '@irexpro/types/admin-live-account';

export function LocalAccountingCountsPanel() {
  const [report, setReport] = useState<AdminLocalAccountingCounts | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  async function refresh() {
    setLoading(true);
    setReport(null);
    setError(false);
    try {
      setReport(await loadAdminLocalAccountingCounts());
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card title="Local accounting backlog">
      <p className="muted text-sm">
        Local record counts, not broker-confirmed settlements or trading readiness.
        No financial records are changed by viewing this report.
      </p>
      <Button variant="secondary" size="sm" onClick={() => { void refresh(); }} disabled={loading}>
        {loading ? 'Loading local counts…' : 'View local accounting counts'}
      </Button>
      {error && <p role="alert">Local accounting counts unavailable. Unavailable does not mean zero.</p>}
      {report && (
        <div aria-live="polite">
          <p className="muted text-sm">Observed {formatAdminTimestamp(report.generatedAt)}</p>
          <div className="admin-table-scroll">
            <table className="admin-table" aria-label="Local accounting backlog counts">
              <thead><tr><th scope="col">Account type</th><th scope="col">Pending orders</th><th scope="col">Closed without economics</th></tr></thead>
              <tbody>
                {(['live', 'demo', 'unattributed'] as const).map(key => (
                  <tr key={key}>
                    <th scope="row">{key.toUpperCase()}</th>
                    <td>{report[key].pendingOrders}</td>
                    <td>{report[key].closedWithoutEconomics}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}
