'use client';

/**
 * IREX-ATI-001 §9 — Adaptive Trading Intelligence panel.
 *
 * Compact read-only projection of the ATI layer beside the APG panel:
 *  - active strategy + research/SHADOW/DEMO distinction (LIVE structurally
 *    not executing, matching the API)
 *  - current/peak net profit, profit retention, continuation/reversal
 *    probabilities, recommended next action + decision explanation per
 *    observed position
 *  - an EXPANDABLE multi-horizon forecast panel (all 10 horizons)
 *  - technical configuration and the §9 user strategy options inside an
 *    EDITABLE MODAL (Intelligent Automatic / Quick Profit / Trend Trading /
 *    Extended Trading) with INDEPENDENT DEMO and LIVE preference sets —
 *    the preference only narrows what the selector may choose.
 */
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';

export interface AtiHorizonView {
  horizonMinutes: number;
  bullishProbability: number;
  bearishProbability: number;
  neutralProbability: number;
  expectedMovePips: number;
  expectedNetReturnR: number;
  moveSigmaPips: number;
  reversalProbability: number;
  continuationProbability: number;
  expectedMfeAtr: number;
  expectedMaeAtr: number;
  source: string;
}

export interface AtiPositionSummary {
  positionId: string;
  accountType: 'DEMO' | 'LIVE';
  family: string | null;
  lifecycleState: string;
  currentNetR: number;
  peakNetR: number;
  profitRetention: number | null;
  recommendedAction: string;
  decisionExplanation: string;
  reason: string;
  executed: boolean;
  mode: string;
  dominantDirection: string | null;
  dominantConfidence: number | null;
  expectedNetR: { h5: number | null; h15: number | null; h30: number | null };
  continuationProbability30: number | null;
  reversalProbability30: number | null;
  counterEvaluation: { kind: string; qualified: boolean } | null;
  observedAtISO: string;
}

export interface AtiForecastSummary {
  instrument: string;
  accountType: 'DEMO' | 'LIVE';
  brokerConnectionId?: string;
  observedAtISO?: string;
  dominantDirection?: string;
  dominantConfidence?: number;
  horizons?: AtiHorizonView[];
}

export interface AtiStatusResponse {
  operatingMode: { demo: string; live: string };
  mhpe: { mode: string; tier: string; registryVersion: string | null; horizons: number[] };
  counterEngine: { demoMode: string; liveMode: string; liveExecutionPossible: false };
  liveReachable: false;
  families: Record<string, unknown>;
  userPreference: { demo: string; live: string };
  researchMode: 'RESEARCH' | 'SHADOW' | 'DEMO';
  positions: AtiPositionSummary[];
  forecasts: AtiForecastSummary[];
  stats: { decisions: number; idempotentSkips: number; containedErrors: number };
}

const STRATEGY_MODES = [
  { value: 'INTELLIGENT_AUTOMATIC', label: 'Intelligent Automatic', hint: 'The selector chooses MPH/ATH/PST from the multi-horizon evidence.' },
  { value: 'QUICK_PROFIT', label: 'Quick Profit', hint: 'Micro-profit harvesting band (1–5 min) with trend fallback.' },
  { value: 'TREND_TRADING', label: 'Trend Trading', hint: 'Adaptive trend harvesting band (5–30 min) with swing fallback.' },
  { value: 'EXTENDED_TRADING', label: 'Extended Trading', hint: 'Predictive swing band (30–120+ min).' },
] as const;

const ACTION_LABELS: Record<string, string> = {
  HOLD: 'Hold',
  TIGHTEN_STOP: 'Tighten protective stop',
  HARVEST_HALF: 'Harvest half position',
  HARVEST_FULL: 'Harvest full position',
  CLOSE_FULL: 'Close position',
  EVALUATE_COUNTER: 'Evaluate counter-position',
};

const pct = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : `${(v * 100).toFixed(0)}%`;

const r = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isNullableNumber = (value: unknown) => value === null || isFiniteNumber(value);
const isNullableString = (value: unknown) => value === null || typeof value === 'string';
const isStrategyMode = (value: unknown) => STRATEGY_MODES.some((mode) => mode.value === value);

function isPosition(value: unknown): value is AtiPositionSummary {
  return isRecord(value) &&
    typeof value.positionId === 'string' &&
    (value.accountType === 'DEMO' || value.accountType === 'LIVE') &&
    isNullableString(value.family) &&
    typeof value.lifecycleState === 'string' &&
    isFiniteNumber(value.currentNetR) && isFiniteNumber(value.peakNetR) &&
    isNullableNumber(value.profitRetention) &&
    typeof value.recommendedAction === 'string' &&
    typeof value.decisionExplanation === 'string' &&
    typeof value.reason === 'string' &&
    typeof value.executed === 'boolean' &&
    typeof value.mode === 'string' &&
    isNullableString(value.dominantDirection) &&
    isNullableNumber(value.dominantConfidence) &&
    isRecord(value.expectedNetR) &&
    ['h5', 'h15', 'h30'].every((key) => isNullableNumber((value.expectedNetR as Record<string, unknown>)[key])) &&
    isNullableNumber(value.continuationProbability30) &&
    isNullableNumber(value.reversalProbability30) &&
    (value.counterEvaluation === null || (isRecord(value.counterEvaluation) &&
      typeof value.counterEvaluation.kind === 'string' &&
      typeof value.counterEvaluation.qualified === 'boolean')) &&
    typeof value.observedAtISO === 'string';
}

function isForecast(value: unknown): value is AtiForecastSummary {
  return isRecord(value) && typeof value.instrument === 'string' &&
    (value.accountType === 'DEMO' || value.accountType === 'LIVE') &&
    (value.brokerConnectionId === undefined || typeof value.brokerConnectionId === 'string') &&
    (value.observedAtISO === undefined || typeof value.observedAtISO === 'string') &&
    (value.dominantDirection === undefined || typeof value.dominantDirection === 'string') &&
    (value.dominantConfidence === undefined || isFiniteNumber(value.dominantConfidence)) &&
    (value.horizons === undefined || (Array.isArray(value.horizons) &&
      value.horizons.every((horizon) => isRecord(horizon) &&
        [
          'horizonMinutes', 'bullishProbability', 'bearishProbability', 'neutralProbability',
          'expectedMovePips', 'expectedNetReturnR', 'moveSigmaPips', 'reversalProbability',
          'continuationProbability', 'expectedMfeAtr', 'expectedMaeAtr',
        ].every((key) => isFiniteNumber(horizon[key])) &&
        typeof horizon.source === 'string')));
}

// Keep this optional dashboard surface isolated from the trade workspace,
// including during rolling upgrades or malformed status responses.
function isAtiStatus(value: unknown): value is AtiStatusResponse {
  return isRecord(value) &&
    value.liveReachable === false &&
    isRecord(value.operatingMode) &&
    typeof value.operatingMode.demo === 'string' &&
    typeof value.operatingMode.live === 'string' &&
    isRecord(value.mhpe) &&
    typeof value.mhpe.mode === 'string' &&
    typeof value.mhpe.tier === 'string' &&
    isNullableString(value.mhpe.registryVersion) &&
    Array.isArray(value.mhpe.horizons) && value.mhpe.horizons.every(isFiniteNumber) &&
    isRecord(value.counterEngine) &&
    typeof value.counterEngine.demoMode === 'string' &&
    typeof value.counterEngine.liveMode === 'string' &&
    value.counterEngine.liveExecutionPossible === false &&
    isRecord(value.families) &&
    isRecord(value.userPreference) &&
    isStrategyMode(value.userPreference.demo) &&
    isStrategyMode(value.userPreference.live) &&
    (value.researchMode === 'RESEARCH' || value.researchMode === 'SHADOW' || value.researchMode === 'DEMO') &&
    Array.isArray(value.positions) && value.positions.every(isPosition) &&
    Array.isArray(value.forecasts) && value.forecasts.every(isForecast) &&
    isRecord(value.stats) &&
    isFiniteNumber(value.stats.decisions) &&
    isFiniteNumber(value.stats.idempotentSkips) &&
    isFiniteNumber(value.stats.containedErrors);
}

export function AdaptiveTradingIntelligencePanel({
  brokerConnectionId,
  previewStatus,
  accountType = 'DEMO',
}: {
  brokerConnectionId?: string;
  previewStatus?: AtiStatusResponse;
  accountType?: 'DEMO' | 'LIVE';
}) {
  const [status, setStatus] = useState<AtiStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forecastOpen, setForecastOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    if (previewStatus) {
      setStatus(previewStatus);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const query = brokerConnectionId ? `?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}` : '';
        const body = await api.request<unknown>(`/trading/ati/status${query}`);
        if (!isAtiStatus(body)) throw new Error('Unexpected intelligence status response');
        if (!cancelled) {
          setStatus(body);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setStatus(null);
          setForecastOpen(false);
          setSettingsOpen(false);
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
  }, [brokerConnectionId, previewStatus]);

  const positions = useMemo(
    () => (status?.positions ?? []).filter((p) => p.accountType === accountType),
    [status, accountType],
  );

  const forecasts = (status?.forecasts ?? []).filter((f) => f.accountType === accountType);
  return (
    <section
      aria-labelledby="ati-status-heading"
      data-testid="ati-status-panel"
      style={{
        border: '1px solid #2a2f3a',
        borderRadius: 10,
        padding: '14px 16px',
        background: '#141822',
        color: '#e8eaf0',
        fontSize: 14,
      }}
    >
      <h3 id="ati-status-heading" style={{ margin: '0 0 8px', fontSize: 15 }}>
        Adaptive Trading Intelligence
      </h3>

      {error && (
        <p data-testid="ati-status-error" style={{ color: '#f0b45a', margin: '4px 0' }}>
          Status unavailable ({error}). Trading behavior is unaffected — the ATI layer runs
          server-side and never bypasses the entry/exit pipelines.
        </p>
      )}

      {status && (
        <div>
          <p data-testid="ati-status-mode" style={{ margin: '4px 0' }}>
            {accountType} mode:{' '}
            <strong>
              {accountType === 'LIVE' ? status.operatingMode.live : status.operatingMode.demo}
            </strong>{' '}
            · research tier <strong>{status.researchMode}</strong> · LIVE execution is
            structurally unavailable from this subsystem.
          </p>
          <p data-testid="ati-status-engine" style={{ margin: '4px 0' }}>
            Prediction engine: <strong>{status.mhpe.tier}</strong>
            {status.mhpe.registryVersion ? ` (${status.mhpe.registryVersion})` : ''} · horizons{' '}
            {status.mhpe.horizons.join('/')} min · decisions so far {status.stats.decisions}.
          </p>
          <p data-testid="ati-status-preference" style={{ margin: '4px 0 10px' }}>
            Your {accountType} strategy preference:{' '}
            <strong>
              {STRATEGY_MODES.find((m) => m.value === (accountType === 'LIVE' ? status.userPreference.live : status.userPreference.demo))?.label ?? 'Intelligent Automatic'}
            </strong>{' '}
            <button
              type="button"
              data-testid="ati-settings-open"
              onClick={() => setSettingsOpen(true)}
              style={{ marginLeft: 8, fontSize: 13 }}
            >
              Configure…
            </button>
          </p>

          {positions.length > 0 ? (
            <div data-testid="ati-positions">
              {positions.map((p) => (
                <div
                  key={p.positionId}
                  data-testid={`ati-position-${p.positionId}`}
                  style={{
                    borderTop: '1px solid #232837',
                    paddingTop: 8,
                    marginTop: 8,
                  }}
                >
                  <p style={{ margin: '2px 0' }}>
                    <strong>{p.family ?? '—'}</strong> · state {p.lifecycleState} · net{' '}
                    <strong>{r(p.currentNetR)}</strong> (peak {r(p.peakNetR)}, retention{' '}
                    {p.profitRetention === null ? '—' : pct(p.profitRetention)})
                  </p>
                  <p style={{ margin: '2px 0' }}>
                    Market view {p.dominantDirection ?? '—'} ({pct(p.dominantConfidence)}) ·
                    continuation {pct(p.continuationProbability30)} · reversal{' '}
                    {pct(p.reversalProbability30)} · expected net 5/15/30m:{' '}
                    {r(p.expectedNetR.h5)} / {r(p.expectedNetR.h15)} / {r(p.expectedNetR.h30)}
                  </p>
                  <p style={{ margin: '2px 0' }}>
                    Recommended next action:{' '}
                    <strong>{ACTION_LABELS[p.recommendedAction] ?? p.recommendedAction}</strong>
                    {p.counterEvaluation ? ` · counter: ${p.counterEvaluation.kind}` : ''} —{' '}
                    {p.decisionExplanation}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p data-testid="ati-positions-empty" style={{ margin: '4px 0' }}>
              No {accountType} positions under adaptive management right now.
            </p>
          )}

          <button
            type="button"
            data-testid="ati-forecast-toggle"
            aria-expanded={forecastOpen}
            onClick={() => setForecastOpen((v) => !v)}
            style={{ marginTop: 10, fontSize: 13 }}
          >
            {forecastOpen ? 'Hide' : 'Show'} multi-horizon forecasts
          </button>

          {forecastOpen && (
            <div data-testid="ati-forecast-panel" style={{ marginTop: 8 }}>
              {forecasts.length === 0 && (
                <p style={{ color: '#9aa3b5', margin: '4px 0' }}>
                  No live forecasts yet (the engine computes one shared snapshot per instrument
                  per minute while positions are observed).
                </p>
              )}
              {forecasts.map((f) => (
                <div key={`${f.brokerConnectionId ?? ''}:${f.instrument}`} style={{ marginBottom: 10 }}>
                  <p style={{ margin: '2px 0' }}>
                    <strong>{f.instrument}</strong> · {f.dominantDirection ?? '—'} · as of{' '}
                    {f.observedAtISO ?? '—'}
                  </p>
                  <table
                    data-testid={`ati-forecast-table-${f.instrument}`}
                    style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}
                  >
                    <thead>
                      <tr style={{ textAlign: 'left', color: '#9aa3b5' }}>
                        <th style={{ padding: '2px 6px' }}>Horizon</th>
                        <th style={{ padding: '2px 6px' }}>Bull/Bear/Neutral</th>
                        <th style={{ padding: '2px 6px' }}>E[move]</th>
                        <th style={{ padding: '2px 6px' }}>E[net]</th>
                        <th style={{ padding: '2px 6px' }}>σ</th>
                        <th style={{ padding: '2px 6px' }}>Cont./Rev.</th>
                        <th style={{ padding: '2px 6px' }}>E[MFE]/E[MAE]</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(f.horizons ?? []).map((h) => (
                        <tr key={h.horizonMinutes} style={{ borderTop: '1px solid #232837' }}>
                          <td style={{ padding: '2px 6px' }}>{h.horizonMinutes}m</td>
                          <td style={{ padding: '2px 6px' }}>
                            {pct(h.bullishProbability)} / {pct(h.bearishProbability)} /{' '}
                            {pct(h.neutralProbability)}
                          </td>
                          <td style={{ padding: '2px 6px' }}>{h.expectedMovePips.toFixed(1)}p</td>
                          <td style={{ padding: '2px 6px' }}>{r(h.expectedNetReturnR)}</td>
                          <td style={{ padding: '2px 6px' }}>{h.moveSigmaPips.toFixed(1)}p</td>
                          <td style={{ padding: '2px 6px' }}>
                            {pct(h.continuationProbability)} / {pct(h.reversalProbability)}
                          </td>
                          <td style={{ padding: '2px 6px' }}>
                            {h.expectedMfeAtr.toFixed(2)} / {h.expectedMaeAtr.toFixed(2)} ATR
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
              <p style={{ color: '#9aa3b5', fontSize: 12, margin: '4px 0' }}>
                Forecasts are research projections (expected net return uses the reference
                1.5×ATR stop and full round-trip research costs). Past performance does not
                guarantee future results. Forex trading involves risk of loss.
              </p>
            </div>
          )}
        </div>
      )}

      {settingsOpen && status && (
        <AtiSettingsModal
          preview={Boolean(previewStatus)}
          onSaved={(value) => setStatus((previous) => previous ? { ...previous, userPreference: { ...previous.userPreference, [accountType === 'LIVE' ? 'live' : 'demo']: value } } : previous)}
          accountType={accountType}
          initial={
            accountType === 'LIVE' ? status.userPreference.live : status.userPreference.demo
          }
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </section>
  );
}

function AtiSettingsModal({
  preview,
  onSaved,
  accountType,
  initial,
  onClose,
}: {
  preview: boolean;
  onSaved: (value: string) => void;
  accountType: 'DEMO' | 'LIVE';
  initial: string;
  onClose: () => void;
}) {
  const [mode, setMode] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (!preview) {
        const response = await api.request<unknown>('/trading/ati/preferences', {
          method: 'PUT',
          body: JSON.stringify({ accountType, strategyMode: mode }),
        });
        if (!isRecord(response) || response[accountType === 'LIVE' ? 'liveStrategyMode' : 'demoStrategyMode'] !== mode) {
          throw new Error('Unexpected saved preference response');
        }
      }
      onSaved(mode);
      setSaved(true);
      setTimeout(onClose, 700);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid="ati-settings-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Adaptive Trading Intelligence configuration"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(6,8,12,0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 60,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          background: '#141822',
          border: '1px solid #2a2f3a',
          borderRadius: 10,
          padding: '18px 20px',
          width: 'min(560px, calc(100vw - 32px))',
          color: '#e8eaf0',
        }}
      >
        <h4 style={{ margin: '0 0 6px' }}>Adaptive Trading Intelligence — {accountType}</h4>
        <p style={{ color: '#9aa3b5', fontSize: 13, margin: '0 0 12px' }}>
          The strategy preference narrows what the selector may choose for {accountType}{' '}
          positions. Operational modes (research/SHADOW/DEMO) stay deploy-controlled; LIVE
          execution is never available from this panel.
        </p>
        <div role="radiogroup" aria-label={`Strategy mode for ${accountType}`}>
          {STRATEGY_MODES.map((m) => (
            <label
              key={m.value}
              data-testid={`ati-mode-${m.value}`}
              style={{
                display: 'block',
                padding: '8px 10px',
                margin: '6px 0',
                border: `1px solid ${mode === m.value ? '#4f7cff' : '#2a2f3a'}`,
                borderRadius: 8,
                cursor: 'pointer',
                fontSize: 13,
              }}
            >
              <input
                type="radio"
                name={`ati-mode-${accountType}`}
                value={m.value}
                checked={mode === m.value}
                onChange={() => setMode(m.value)}
              />{' '}
              <strong>{m.label}</strong>
              <span style={{ color: '#9aa3b5' }}> — {m.hint}</span>
            </label>
          ))}
        </div>
        {error && (
          <p data-testid="ati-settings-error" style={{ color: '#f0b45a', margin: '8px 0 0' }}>
            Save failed ({error}). Nothing changed.
          </p>
        )}
        <div style={{ marginTop: 14, display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            data-testid="ati-settings-save"
            onClick={() => void save()}
            disabled={saving || mode === initial}
          >
            {saved ? 'Saved' : saving ? 'Saving…' : 'Save preference'}
          </button>
        </div>
      </div>
    </div>
  );
}
