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
import { TradingHelp } from "./TradingHelp";
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { RiskSettingsDialog } from './RiskSettingsDialog';
import './research-panels.css';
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
  const forecastId = useId();
  const headingId = useId();
  const settingsTrigger = useRef<HTMLButtonElement>(null);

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
      aria-labelledby={headingId}
      data-testid="ati-status-panel"
      className="research-panel ati-panel"
    >
      <div className="trade-help-line"><h3 id={headingId} className="research-panel__heading">Adaptive Trading Intelligence</h3><TradingHelp topic="ati" /></div>

      {error && (
        <p data-testid="ati-status-error" className="research-panel__error">
          Status unavailable ({error}). Trading behavior is unaffected — the ATI layer runs
          server-side and never bypasses the entry/exit pipelines.
        </p>
      )}

      {status && (
        <div className="ati-panel__body">
          <div className="ati-panel__overview">
            <p data-testid="ati-status-mode">
              {accountType} mode:{' '}
              <strong>
                {accountType === 'LIVE' ? status.operatingMode.live : status.operatingMode.demo}
              </strong>{' '}
              · research tier <strong>{status.researchMode}</strong> · LIVE execution is
              structurally unavailable from this subsystem.
            </p>
            <p data-testid="ati-status-engine" className="research-panel__muted">
              Prediction engine: <strong>{status.mhpe.tier}</strong>
              {status.mhpe.registryVersion ? ` (${status.mhpe.registryVersion})` : ''} · horizons{' '}
              {status.mhpe.horizons.join('/')} min · decisions so far {status.stats.decisions}.
            </p>
          </div>

          <div className="ati-panel__preference">
            <p data-testid="ati-status-preference">
              <span className="ati-panel__preference-label">Your {accountType} strategy preference:</span>{' '}
              <strong>
                {STRATEGY_MODES.find((m) => m.value === (accountType === 'LIVE' ? status.userPreference.live : status.userPreference.demo))?.label ?? 'Intelligent Automatic'}
              </strong>
            </p>
            <button
              ref={settingsTrigger}
              type="button"
              className="research-button research-button--secondary"
              data-testid="ati-settings-open"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen(true)}
            >
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                <path d="M4 7h8m4 0h4M4 12h3m4 0h9M4 17h12" />
                <circle cx="14" cy="7" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="18" cy="17" r="2" />
              </svg>
              Configure
            </button>
          </div>

          {positions.length > 0 ? (
            <div data-testid="ati-positions" className="ati-panel__positions">
              {positions.map((p) => (
                <div
                  key={p.positionId}
                  data-testid={`ati-position-${p.positionId}`}
                  className="ati-panel__position"
                >
                  <p>
                    <strong>{p.family ?? '—'}</strong> · state {p.lifecycleState} · net{' '}
                    <strong>{r(p.currentNetR)}</strong> (peak {r(p.peakNetR)}, retention{' '}
                    {p.profitRetention === null ? '—' : pct(p.profitRetention)})
                  </p>
                  <p>
                    Market view {p.dominantDirection ?? '—'} ({pct(p.dominantConfidence)}) ·
                    continuation {pct(p.continuationProbability30)} · reversal{' '}
                    {pct(p.reversalProbability30)} · expected net 5/15/30m:{' '}
                    {r(p.expectedNetR.h5)} / {r(p.expectedNetR.h15)} / {r(p.expectedNetR.h30)}
                  </p>
                  <p>
                    Recommended next action:{' '}
                    <strong>{ACTION_LABELS[p.recommendedAction] ?? p.recommendedAction}</strong>
                    {p.counterEvaluation ? ` · counter: ${p.counterEvaluation.kind}` : ''} —{' '}
                    {p.decisionExplanation}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p data-testid="ati-positions-empty" className="research-panel__muted">
              No {accountType} positions under adaptive management right now.
            </p>
          )}

          <button
            type="button"
            className="research-button ati-panel__forecast-toggle"
            data-testid="ati-forecast-toggle"
            aria-expanded={forecastOpen}
            aria-controls={forecastId}
            onClick={() => setForecastOpen((v) => !v)}
          >
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 3v18h18M6 15l4-5 4 3 6-7" />
            </svg>
            <span>{forecastOpen ? 'Hide' : 'Show'} multi-horizon forecasts</span>
            <svg className="ati-panel__chevron" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          <div id={forecastId} hidden={!forecastOpen}>
            {forecastOpen && (
              <div data-testid="ati-forecast-panel" className="ati-panel__forecasts">
                {forecasts.length === 0 && (
                  <p className="research-panel__muted">
                    No live forecasts yet (the engine computes one shared snapshot per instrument
                    per minute while positions are observed).
                  </p>
                )}
                {forecasts.map((f) => (
                  <div key={`${f.brokerConnectionId ?? ''}:${f.instrument}`} className="ati-panel__instrument">
                    <p>
                      <strong>{f.instrument}</strong> · {f.dominantDirection ?? '—'} · as of{' '}
                      {f.observedAtISO ?? '—'}
                    </p>
                    <div className="ati-panel__table-scroll" role="region" aria-label={`${f.instrument} multi-horizon forecasts`} tabIndex={0}>
                      <table data-testid={`ati-forecast-table-${f.instrument}`} className="ati-panel__table">
                        <thead>
                          <tr>
                            <th scope="col">Horizon</th>
                            <th scope="col">Bull/Bear/Neutral</th>
                            <th scope="col">E[move]</th>
                            <th scope="col">E[net]</th>
                            <th scope="col">σ</th>
                            <th scope="col">Cont./Rev.</th>
                            <th scope="col">E[MFE]/E[MAE]</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(f.horizons ?? []).map((h) => (
                            <tr key={h.horizonMinutes}>
                              <td>{h.horizonMinutes}m</td>
                              <td>
                                {pct(h.bullishProbability)} / {pct(h.bearishProbability)} /{' '}
                                {pct(h.neutralProbability)}
                              </td>
                              <td>{h.expectedMovePips.toFixed(1)}p</td>
                              <td>{r(h.expectedNetReturnR)}</td>
                              <td>{h.moveSigmaPips.toFixed(1)}p</td>
                              <td>
                                {pct(h.continuationProbability)} / {pct(h.reversalProbability)}
                              </td>
                              <td>{h.expectedMfeAtr.toFixed(2)} / {h.expectedMaeAtr.toFixed(2)} ATR</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
                <p className="research-panel__note">
                  Forecasts are research projections (expected net return uses the reference
                  1.5×ATR stop and full round-trip research costs). Past performance does not
                  guarantee future results. Forex trading involves risk of loss.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {settingsOpen && status && (
        <AtiSettingsModal
          preview={Boolean(previewStatus)}
          triggerRef={settingsTrigger}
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
  triggerRef,
  onSaved,
  accountType,
  initial,
  onClose,
}: {
  preview: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onSaved: (value: string) => void;
  accountType: 'DEMO' | 'LIVE';
  initial: string;
  onClose: () => void;
}) {
  const [mode, setMode] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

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
      closeTimer.current = setTimeout(onClose, 700);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <RiskSettingsDialog
      title={`Adaptive Trading Intelligence configuration — ${accountType}`}
      description={`The strategy preference narrows what the selector may choose for ${accountType} positions. Operational modes (research/SHADOW/DEMO) stay deploy-controlled; LIVE execution is never available from this panel.`}
      testId="ati-settings-modal"
      className="ati-settings-dialog"
      triggerRef={triggerRef}
      busy={saving}
      onClose={onClose}
    >
      <div className="ati-settings-dialog__content">
        <fieldset className="ati-settings-dialog__choices" disabled={saving || saved}>
          <legend>Strategy mode for {accountType}</legend>
          {STRATEGY_MODES.map((m) => (
            <label
              key={m.value}
              data-testid={`ati-mode-${m.value}`}
              data-selected={mode === m.value}
              className="ati-settings-dialog__choice"
            >
              <input
                type="radio"
                name={`ati-mode-${accountType}`}
                value={m.value}
                checked={mode === m.value}
                onChange={() => setMode(m.value)}
              />
              <span className="ati-settings-dialog__choice-copy">
                <strong>{m.label}</strong>
                <span>{m.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {error && (
          <p data-testid="ati-settings-error" className="research-panel__error" role="alert">
            Save failed ({error}). Nothing changed.
          </p>
        )}
        {saved && <p className="ati-settings-dialog__saved" role="status">Preference saved.</p>}
        <div className="ati-settings-dialog__actions">
          <button className="research-button research-button--secondary" type="button" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            className="research-button research-button--primary"
            type="button"
            data-testid="ati-settings-save"
            onClick={() => void save()}
            disabled={saving || saved || mode === initial}
          >
            {saved ? 'Saved' : saving ? 'Saving…' : 'Save preference'}
          </button>
        </div>
      </div>
    </RiskSettingsDialog>
  );
}
