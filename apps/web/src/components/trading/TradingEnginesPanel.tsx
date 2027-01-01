'use client';

/**
 * Trading Engines panel (assignment §10) — three INDEPENDENT engine toggles
 * (never radio buttons / mutually-exclusive dropdowns), per-engine Configure
 * dialogs, and effective runtime status (configured mode vs execution
 * authority, active positions, P&L, research status, inactivity reasons).
 *
 * DEMO and LIVE configurations are independent tabs. Toggling an engine OFF
 * drains it: the card shows DRAINING while positions remain; other engines
 * are unaffected. Dark/light theme compatible via the existing design system.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { Button, Card } from '@/components/ui';
import './trading-engines.css';

type EngineCode = 'STANDARD_AI' | 'RAPID_SCALPING' | 'EXTENDED_SCALPING';
type AccountType = 'DEMO' | 'LIVE';

interface EngineConfigView {
  window: { allowedHarvestWindowSeconds: number[]; harvestWindowSeconds: number };
  batch: { requestedConcurrentPositions: number };
  profitTarget: { mode: string; fixedNetTarget: string; riskFraction: number; adaptiveGivebackMultiple: number };
  lotSizing: { preference: string; fixedLots: string };
  apg: { profile: string; enabled: boolean };
  recovery: { enabled: boolean; maxRecoverySeconds: number; maxConcurrentRecovery: number };
  risk: { maxConcurrentPositions: number };
}

interface EngineListView {
  engines: Array<{
    code: EngineCode;
    displayName: string;
    harvestWindowSeconds: number[];
    defaultEnabled: boolean;
    modeEnvVar: string | null;
    researchStatus: string;
    liveExecutionPossible: false;
    configs: Record<AccountType, { enabled: boolean; config: EngineConfigView; revision: number }>;
  }>;
}

interface EngineStatusResponse {
  accountType: AccountType;
  operatingModes: Record<EngineCode, string>;
  engines: Array<{
    engine: EngineCode;
    userEnabled: boolean;
    operatingMode: string;
    effectiveStatus: 'ACTIVE' | 'DRAINING' | 'SHADOW' | 'INACTIVE';
    inactivityReasons: string[];
    researchStatus: string;
    liveExecutionPossible: false;
  }>;
}

interface EnginePerformanceResponse {
  rows: Array<{
    engine: string;
    accountType: string;
    opened: number;
    closed: number;
    openNow: number;
    netRealized: string;
    floatingPnl: string;
    combinedRealizedPlusFloating: string;
    winRate: string;
    profitFactor: string;
    expectancyPerTrade: string;
    recoveryFrequency: string;
    rejectedOrders: number;
  }>;
  instruments: Array<{ engine: string; instrument: string; trades: number; netRealized: string }>;
  floatingPnlBasis: string;
}

const REASON_LABELS: Record<string, string> = {
  ENGINE_DISABLED_BY_USER: 'Disabled by you — no new entries (open positions are still managed)',
  OPERATING_MODE_DISABLED: 'Engine operating mode is disabled (deployment setting)',
  OPERATING_MODE_SHADOW: 'Shadow mode — evidence only, no orders',
  NO_ACTIVE_FULL_AUTO_SESSION: 'No active FULL_AUTO trading session',
  NO_BROKER_CONNECTION: 'No broker connection',
  RESEARCH_NOT_QUALIFIED: 'Research not yet qualified',
};

const RESEARCH_LABELS: Record<string, string> = {
  PRODUCTION_PIPELINE: 'Production pipeline',
  RESEARCH_SHADOW_ONLY: 'Research — SHADOW only',
  RESEARCH_NOT_QUALIFIED: 'Research — not qualified',
  DEMO_CANDIDATE: 'DEMO candidate',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEngineList(value: unknown): value is EngineListView {
  return isRecord(value) && Array.isArray(value.engines) &&
    value.engines.every((e) => isRecord(e) && typeof e.code === 'string' &&
      typeof e.displayName === 'string' && isRecord(e.configs));
}

function isEngineStatus(value: unknown): value is EngineStatusResponse {
  return isRecord(value) && Array.isArray(value.engines);
}

function isEnginePerformance(value: unknown): value is EnginePerformanceResponse {
  return isRecord(value) && Array.isArray(value.rows);
}


/** Defensive window read: an older/partial API payload must not crash the panel. */
function windowSecondsFor(
  engine: EngineListView['engines'][number],
  cfg: { config: EngineConfigView } | undefined,
): number {
  const fromConfig = cfg?.config?.window?.harvestWindowSeconds;
  return typeof fromConfig === 'number' && fromConfig > 0
    ? fromConfig
    : engine.harvestWindowSeconds[0] ?? 0;
}

export function TradingEnginesPanel() {
  const [accountType, setAccountType] = useState<AccountType>('DEMO');
  const [list, setList] = useState<EngineListView | null>(null);
  const [status, setStatus] = useState<EngineStatusResponse | null>(null);
  const [performance, setPerformance] = useState<EnginePerformanceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyEngine, setBusyEngine] = useState<EngineCode | null>(null);
  const [configureEngine, setConfigureEngine] = useState<EngineCode | null>(null);

  const load = useCallback(async () => {
    try {
      const [listBody, statusBody, perfBody] = await Promise.all([
        api.request<unknown>('/trading/engines'),
        api.request<unknown>(`/trading/engines/status?accountType=${accountType}`),
        api.request<unknown>(`/trading/engines/performance?accountType=${accountType}`),
      ]);
      if (!isEngineList(listBody)) throw new Error('Unexpected engines response');
      if (!isEngineStatus(statusBody)) throw new Error('Unexpected engine status response');
      setList(listBody);
      setStatus(statusBody);
      setPerformance(isEnginePerformance(perfBody) ? perfBody : null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unknown engines error');
    }
  }, [accountType]);

  useEffect(() => {
    void load();
    const interval = setInterval(() => void load(), 15_000);
    return () => clearInterval(interval);
  }, [load]);

  const toggle = useCallback(
    async (engine: EngineCode, nextEnabled: boolean) => {
      setBusyEngine(engine);
      try {
        await api.request('/trading/engines', {
          method: 'PUT',
          body: JSON.stringify({ accountType, engine, enabled: nextEnabled }),
        });
        await load();
      } catch (err) {
        setError(err instanceof Error && err.message ? err.message : 'Toggle failed');
      } finally {
        setBusyEngine(null);
      }
    },
    [accountType, load],
  );

  const statusByEngine = useMemo(() => {
    const map = new Map<EngineCode, EngineStatusResponse['engines'][number]>();
    for (const s of status?.engines ?? []) map.set(s.engine, s);
    return map;
  }, [status]);

  const perfByEngine = useMemo(() => {
    const map = new Map<string, EnginePerformanceResponse['rows'][number]>();
    for (const row of performance?.rows ?? []) map.set(`${row.engine}:${row.accountType}`, row);
    return map;
  }, [performance]);

  if (error && !list) {
    return (
      <Card className="trading-engines-panel">
        <p className="trading-engines-error" role="alert">Trading engines unavailable: {error}</p>
      </Card>
    );
  }

  return (
    <Card className="trading-engines-panel" data-testid="trading-engines-panel">
      <div className="trading-engines-header">
        <div>
          <h3>Trading Engines</h3>
          <p className="trading-engines-subtitle">
            Enable any combination — engines operate concurrently and independently.
            Disabling an engine stops its new entries while it keeps managing open positions.
          </p>
        </div>
        <div className="trading-engines-account-tabs" role="tablist" aria-label="Account type">
          {(['DEMO', 'LIVE'] as const).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={accountType === t}
              className={`trading-engines-tab ${accountType === t ? 'active' : ''}`}
              onClick={() => setAccountType(t)}
            >
              {t === 'DEMO' ? 'DEMO' : 'LIVE'}
            </button>
          ))}
        </div>
      </div>

      {error ? <p className="trading-engines-error" role="alert">{error}</p> : null}

      <div className="trading-engines-grid">
        {(list?.engines ?? []).map((engine) => {
          const cfg = engine.configs[accountType];
          const st = statusByEngine.get(engine.code);
          const perf = perfByEngine.get(`${engine.code}:${accountType}`);
          const isOn = cfg?.enabled ?? engine.defaultEnabled;
          const effective = st?.effectiveStatus ?? 'INACTIVE';
          return (
            <div
              key={engine.code}
              className={`trading-engine-card status-${effective.toLowerCase()}`}
              data-testid={`engine-card-${engine.code}`}
            >
              <div className="trading-engine-card-head">
                <div>
                  <strong>{engine.displayName}</strong>
                  <div className="trading-engine-research">{RESEARCH_LABELS[engine.researchStatus] ?? engine.researchStatus}</div>
                </div>
                <label className="trading-engine-toggle">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={`Enable ${engine.displayName}`}
                    checked={isOn}
                    disabled={busyEngine === engine.code}
                    onChange={(e) => void toggle(engine.code, e.target.checked)}
                  />
                  <span>{isOn ? 'On' : 'Off'}</span>
                </label>
              </div>

              <dl className="trading-engine-status">
                <div>
                  <dt>Effective status</dt>
                  <dd data-testid={`engine-status-${engine.code}`}>{effective}</dd>
                </div>
                <div>
                  <dt>Execution authority</dt>
                  <dd>
                    {engine.code === 'STANDARD_AI' ? 'Existing AI pipeline' : 'DEMO only — never LIVE'}
                  </dd>
                </div>
                <div>
                  <dt>Open positions</dt>
                  <dd data-testid={`engine-open-${engine.code}`}>{perf?.openNow ?? 0}</dd>
                </div>
                <div>
                  <dt>Net realized / floating</dt>
                  <dd>{perf ? `${perf.netRealized} / ${perf.floatingPnl}` : '—'}</dd>
                </div>
              </dl>

              {st && st.inactivityReasons.length > 0 ? (
                <ul className="trading-engine-reasons" data-testid={`engine-reasons-${engine.code}`}>
                  {st.inactivityReasons.map((reason) => (
                    <li key={reason}>{REASON_LABELS[reason] ?? reason}</li>
                  ))}
                </ul>
              ) : null}

              {engine.harvestWindowSeconds.length > 0 ? (
                <p className="trading-engine-window">
                  Window: {windowSecondsFor(engine, cfg)}s
                  {' · '}allowed: {engine.harvestWindowSeconds.join('/')}s
                </p>
              ) : null}

              <div className="trading-engine-actions">
                <Button
                  variant="secondary"
                  onClick={() => setConfigureEngine(engine.code)}
                  aria-label={`Configure ${engine.displayName}`}
                >
                  Configure
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {performance && performance.rows.length > 0 ? (
        <div className="trading-engines-performance" data-testid="trading-engines-performance">
          <h4>Performance by engine ({accountType})</h4>
          <p className="trading-engines-subtitle">
            Realized and floating P&amp;L reported separately and combined — unresolved losing
            positions are never excluded. Floating basis: {performance.floatingPnlBasis}.
          </p>
          <div className="trading-engines-table-wrap">
            <table className="trading-engines-table">
              <thead>
                <tr>
                  <th>Engine</th>
                  <th>Opened</th>
                  <th>Closed</th>
                  <th>Open</th>
                  <th>Net realized</th>
                  <th>Floating</th>
                  <th>Combined</th>
                  <th>Win rate</th>
                  <th>Profit factor</th>
                  <th>Expectancy</th>
                  <th>Recovery freq.</th>
                  <th>Rejected</th>
                </tr>
              </thead>
              <tbody>
                {performance.rows.map((row) => (
                  <tr key={`${row.engine}-${row.accountType}`}>
                    <td>{row.engine}</td>
                    <td>{row.opened}</td>
                    <td>{row.closed}</td>
                    <td>{row.openNow}</td>
                    <td>{row.netRealized}</td>
                    <td>{row.floatingPnl}</td>
                    <td>{row.combinedRealizedPlusFloating}</td>
                    <td>{row.winRate}%</td>
                    <td>{row.profitFactor}</td>
                    <td>{row.expectancyPerTrade}</td>
                    <td>{row.recoveryFrequency}%</td>
                    <td>{row.rejectedOrders}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {configureEngine ? (
        <EngineConfigDialog
          engineCode={configureEngine}
          accountType={accountType}
          list={list}
          onClose={() => setConfigureEngine(null)}
          onSaved={() => {
            setConfigureEngine(null);
            void load();
          }}
        />
      ) : null}
    </Card>
  );
}

function EngineConfigDialog({
  engineCode,
  accountType,
  list,
  onClose,
  onSaved,
}: {
  engineCode: EngineCode;
  accountType: AccountType;
  list: EngineListView | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const engine = list?.engines.find((e) => e.code === engineCode) ?? null;
  const initial = engine?.configs[accountType];
  const initialWindow = initial?.config?.window?.harvestWindowSeconds;
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [windowSeconds, setWindowSeconds] = useState(
    initialWindow && initialWindow > 0 ? initialWindow : engine?.harvestWindowSeconds[0] ?? 30,
  );
  const [batch, setBatch] = useState(initial?.config?.batch?.requestedConcurrentPositions ?? 3);
  const [targetMode, setTargetMode] = useState(initial?.config?.profitTarget?.mode ?? 'RISK_ADJUSTED');
  const [riskFraction, setRiskFraction] = useState(initial?.config?.profitTarget?.riskFraction ?? 0.6);
  const [fixedNetTarget, setFixedNetTarget] = useState(
    initial?.config?.profitTarget?.fixedNetTarget ?? '5.00',
  );
  const [adaptiveGiveback, setAdaptiveGiveback] = useState(
    initial?.config?.profitTarget?.adaptiveGivebackMultiple ?? 1.0,
  );
  const [lotPreference, setLotPreference] = useState(
    initial?.config?.lotSizing?.preference ?? 'RISK_BASED',
  );
  const [fixedLots, setFixedLots] = useState(initial?.config?.lotSizing?.fixedLots ?? '0.01');
  const [apgEnabled, setApgEnabled] = useState(initial?.config?.apg?.enabled ?? true);
  const [recoveryEnabled, setRecoveryEnabled] = useState(initial?.config?.recovery?.enabled ?? true);
  const [maxRecoverySeconds, setMaxRecoverySeconds] = useState(
    initial?.config?.recovery?.maxRecoverySeconds ?? 1800,
  );
  const [maxConcurrentRecovery, setMaxConcurrentRecovery] = useState(
    initial?.config?.recovery?.maxConcurrentRecovery ?? 2,
  );
  const [maxConcurrent, setMaxConcurrent] = useState(initial?.config?.risk?.maxConcurrentPositions ?? 3);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [revisionConflict, setRevisionConflict] = useState(false);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    setRevisionConflict(false);
    try {
      // COMPLETE config payload (P1-3): every field the engine config
      // schema defines, so a save never silently resets unspecified parts
      // to parser defaults. expectedRevision gives optimistic concurrency.
      await api.request('/trading/engines', {
        method: 'PUT',
        body: JSON.stringify({
          accountType,
          engine: engineCode,
          enabled,
          expectedRevision: initial?.revision,
          config: {
            window: { harvestWindowSeconds: windowSeconds },
            batch: { requestedConcurrentPositions: batch },
            profitTarget: {
              mode: targetMode,
              riskFraction,
              fixedNetTarget,
              adaptiveGivebackMultiple: adaptiveGiveback,
            },
            lotSizing: { preference: lotPreference, fixedLots },
            apg: { enabled: apgEnabled },
            recovery: {
              enabled: recoveryEnabled,
              maxRecoverySeconds,
              maxConcurrentRecovery,
            },
            risk: { maxConcurrentPositions: maxConcurrent },
          },
        }),
      });
      onSaved();
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Save failed';
      if (/409|conflict|concurrent/i.test(message)) {
        setRevisionConflict(true);
        setSaveError('Settings changed elsewhere — reloading latest values; review and save again.');
        await onSaved(); // reload latest list so the dialog re-opens with fresh values
      } else {
        setSaveError(message);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="trading-engine-dialog-backdrop" role="dialog" aria-modal="true" aria-label={`Configure ${engine?.displayName ?? engineCode}`}>
      <div className="trading-engine-dialog">
        <h3>Configure {engine?.displayName ?? engineCode} ({accountType})</h3>
        {saveError ? <p className="trading-engines-error" role="alert">{saveError}</p> : null}

        <label className="trading-engine-field">
          <input type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>Engine enabled (preference — never execution authority)</span>
        </label>

        {engine && engine.harvestWindowSeconds.length > 0 ? (
          <label className="trading-engine-field">
            <span>Harvest window</span>
            <select value={windowSeconds} onChange={(e) => setWindowSeconds(Number(e.target.value))}>
              {engine.harvestWindowSeconds.map((s) => (
                <option key={s} value={s}>{s} seconds</option>
              ))}
            </select>
          </label>
        ) : null}

        <label className="trading-engine-field">
          <span>Requested concurrent positions (3 / 5 / 10, subject to account limits)</span>
          <select value={batch} onChange={(e) => setBatch(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>

        <label className="trading-engine-field">
          <span>Net profit target</span>
          <select value={targetMode} onChange={(e) => setTargetMode(e.target.value)}>
            <option value="RISK_ADJUSTED">Risk-adjusted (fraction of stop distance)</option>
            <option value="FIXED_MONETARY">Fixed monetary</option>
            <option value="ADAPTIVE">Adaptive</option>
          </select>
        </label>

        {targetMode === 'RISK_ADJUSTED' ? (
          <label className="trading-engine-field">
            <span>Risk fraction ({riskFraction.toFixed(1)}× stop distance)</span>
            <input
              type="range" min="0.1" max="3" step="0.1" value={riskFraction}
              onChange={(e) => setRiskFraction(Number(e.target.value))}
            />
          </label>
        ) : null}
        {targetMode === 'FIXED_MONETARY' ? (
          <label className="trading-engine-field">
            <span>Fixed net target per position (account currency)</span>
            <input
              type="number" min="0.1" step="0.1" value={fixedNetTarget}
              onChange={(e) => setFixedNetTarget(e.target.value)}
            />
          </label>
        ) : null}
        {targetMode === 'ADAPTIVE' ? (
          <label className="trading-engine-field">
            <span>Adaptive giveback multiple ({adaptiveGiveback.toFixed(1)}×)</span>
            <input
              type="range" min="0.5" max="3" step="0.1" value={adaptiveGiveback}
              onChange={(e) => setAdaptiveGiveback(Number(e.target.value))}
            />
          </label>
        ) : null}

        <label className="trading-engine-field">
          <span>Lot sizing preference</span>
          <select value={lotPreference} onChange={(e) => setLotPreference(e.target.value)}>
            <option value="RISK_BASED">Risk-based (existing Risk Engine sizing)</option>
            <option value="FIXED_LOTS">Fixed lots</option>
          </select>
        </label>
        {lotPreference === 'FIXED_LOTS' ? (
          <label className="trading-engine-field">
            <span>Fixed lot size (preference — Risk Engine still enforces account limits)</span>
            <input
              type="number" min="0.01" step="0.01" value={fixedLots}
              onChange={(e) => setFixedLots(e.target.value)}
            />
          </label>
        ) : null}

        <label className="trading-engine-field">
          <input type="checkbox" role="switch" checked={apgEnabled} onChange={(e) => setApgEnabled(e.target.checked)} />
          <span>Strategy-aware APG profit protection for this engine</span>
        </label>

        <label className="trading-engine-field">
          <input type="checkbox" role="switch" checked={recoveryEnabled} onChange={(e) => setRecoveryEnabled(e.target.checked)} />
          <span>Smart Recovery Manager (bounded extended monitoring — never hold-until-profit)</span>
        </label>
        {recoveryEnabled ? (
          <>
            <label className="trading-engine-field">
              <span>Recovery duration cap (minutes, bounded)</span>
              <select value={maxRecoverySeconds} onChange={(e) => setMaxRecoverySeconds(Number(e.target.value))}>
                {[300, 900, 1800, 3600, 14400].map((sec) => (
                  <option key={sec} value={sec}>{sec / 60} minutes</option>
                ))}
              </select>
            </label>
            <label className="trading-engine-field">
              <span>Max positions simultaneously in recovery</span>
              <select value={maxConcurrentRecovery} onChange={(e) => setMaxConcurrentRecovery(Number(e.target.value))}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
          </>
        ) : null}

        <label className="trading-engine-field">
          <span>Engine concurrent-position limit</span>
          <select value={maxConcurrent} onChange={(e) => setMaxConcurrent(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>

        <p className="trading-engine-dialog-note">
          Preferences only — never execution authority. Sizing always flows through the existing
          Risk Engine; concurrent limits apply on top of account ceilings.
        </p>

        <div className="trading-engine-dialog-actions">
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </div>
  );
}
