'use client';

/**
 * IREX-APG-001 — Adaptive Profit Guardian status panel (Phase 18).
 *
 * Read-only projection of the guardian's operating state: mode (SHADOW by
 * default), evidence counts, model registry. Never an execution surface.
 * The LIVE mode is displayed as structurally unreachable, matching the API.
 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface ApgStatusResponse {
  operatingMode: 'DISABLED' | 'SHADOW' | 'DEMO_ACTIVE' | 'LIVE_REVIEW_REQUIRED';
  liveReachable: false;
  evidence: Record<string, number>;
  models: Array<{ kind: string; version: string; qualification: string }>;
}

const MODE_LABELS: Record<ApgStatusResponse['operatingMode'], string> = {
  DISABLED: 'Disabled',
  SHADOW: 'Shadow (observation only)',
  DEMO_ACTIVE: 'DEMO active',
  LIVE_REVIEW_REQUIRED: 'LIVE — under separate review (unreachable from this subsystem)',
};

// Status is optional to the trading workspace. A successful HTTP response can
// still contain an older, incomplete or unexpected payload; never render it
// as evidence of operating mode or let it crash the surrounding controls.
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isApgStatus(value: unknown): value is ApgStatusResponse {
  return isRecord(value) &&
    typeof value.operatingMode === 'string' &&
    Object.prototype.hasOwnProperty.call(MODE_LABELS, value.operatingMode) &&
    value.liveReachable === false &&
    isRecord(value.evidence) &&
    Object.values(value.evidence).every((count) => typeof count === 'number' && Number.isFinite(count) && count >= 0) &&
    Array.isArray(value.models) &&
    value.models.every((model) => isRecord(model) &&
      typeof model.kind === 'string' &&
      typeof model.version === 'string' &&
      typeof model.qualification === 'string');
}

export function ApgStatusPanel({ brokerConnectionId }: { brokerConnectionId?: string }) {
  const [status, setStatus] = useState<ApgStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const query = brokerConnectionId ? `?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}` : '';
        const body = await api.request<unknown>(`/trading/apg/status${query}`);
        if (!isApgStatus(body)) throw new Error('Unexpected guardian status response');
        if (!cancelled) {
          setStatus(body);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setStatus(null);
          setError(err instanceof Error && err.message ? err.message : 'Unknown status error');
        }
      }
    };
    void load();
    const timer = setInterval(load, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [brokerConnectionId]);

  return (
    <section
      aria-labelledby="apg-status-heading"
      data-testid="apg-status-panel"
      style={{
        border: '1px solid #2a2f3a',
        borderRadius: 10,
        padding: '14px 16px',
        background: '#141822',
        color: '#e8eaf0',
        fontSize: 14,
      }}
    >
      <h3 id="apg-status-heading" style={{ margin: '0 0 8px', fontSize: 15 }}>
        Adaptive Profit Guardian
      </h3>
      {error && (
        <p data-testid="apg-status-error" style={{ color: '#f0b45a', margin: '4px 0' }}>
          Status unavailable ({error}). The guardian&apos;s trading behavior is unaffected —
          it runs server-side in Shadow mode by default.
        </p>
      )}
      {status && (
        <div>
          <p data-testid="apg-status-mode" style={{ margin: '4px 0' }}>
            Mode: <strong>{MODE_LABELS[status.operatingMode]}</strong>
            {status.operatingMode === 'SHADOW' && (
              <span style={{ color: '#8b93a7' }}> — decisions are recorded as evidence only; nothing executes.</span>
            )}
          </p>
          <p data-testid="apg-status-evidence" style={{ margin: '4px 0', color: '#8b93a7' }}>
            Recorded decisions:{' '}
            {Object.entries(status.evidence)
              .map(([mode, count]) => `${mode}: ${count}`)
              .join(' · ') || 'none yet'}
          </p>
          {status.models.length > 0 && (
            <p data-testid="apg-status-models" style={{ margin: '4px 0', color: '#8b93a7' }}>
              Models: {status.models.map((m) => `${m.version} (${m.qualification})`).join(', ')}
            </p>
          )}
          <p style={{ margin: '4px 0 0', color: '#8b93a7', fontSize: 12 }}>
            Entry logic, sizing and the deployed profit protections are unchanged. The
            guardian only observes exits; no LIVE activation path exists in this subsystem.
          </p>
        </div>
      )}
      {!status && !error && (
        <p data-testid="apg-status-loading" style={{ color: '#8b93a7', margin: '4px 0' }}>
          Loading guardian status…
        </p>
      )}
    </section>
  );
}
