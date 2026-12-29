/**
 * IREX-ATI-001 §9 — AdaptiveTradingIntelligencePanel tests.
 */
import '@testing-library/jest-dom';
import { setAccessToken } from '@/lib/api';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdaptiveTradingIntelligencePanel } from './AdaptiveTradingIntelligencePanel';

Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value(this: HTMLDialogElement) { this.setAttribute('open', ''); } },
  close: { configurable: true, value(this: HTMLDialogElement) { this.removeAttribute('open'); } },
});

function mockFetch(body: unknown, ok = true) {
  const globalRef = globalThis as { fetch?: unknown };
  globalRef.fetch = jest.fn(async (_url, init?: RequestInit) => ({
    ok,
    status: ok ? 200 : 500,
    statusText: ok ? 'OK' : 'Internal Server Error',
    json: async () => init?.method === 'PUT' ? { demoStrategyMode: 'QUICK_PROFIT', liveStrategyMode: 'INTELLIGENT_AUTOMATIC', revision: 1 } : body,
  }));
}

const STATUS = {
  operatingMode: { demo: 'SHADOW', live: 'DISABLED' },
  mhpe: { mode: 'SHADOW', tier: 'EMPIRICAL_GBT', registryVersion: 'ati-mhpe-20261225', horizons: [1, 2, 3, 5, 10, 15, 20, 30, 60, 120] },
  counterEngine: { demoMode: 'SHADOW', liveMode: 'DISABLED', liveExecutionPossible: false },
  liveReachable: false,
  families: {},
  userPreference: { demo: 'INTELLIGENT_AUTOMATIC', live: 'INTELLIGENT_AUTOMATIC' },
  researchMode: 'SHADOW',
  positions: [
    {
      positionId: 'pos-1',
      accountType: 'DEMO',
      family: 'ATH',
      lifecycleState: 'PROFIT_ACCUMULATING',
      currentNetR: 0.42,
      peakNetR: 0.8,
      profitRetention: 0.525,
      recommendedAction: 'TIGHTEN_STOP',
      decisionExplanation: 'ATH managing: trail 1.5×ATR15 at 0.35R.',
      reason: 'ATH_PULLBACK_HOLD',
      executed: false,
      mode: 'SHADOW',
      dominantDirection: 'BULLISH',
      dominantConfidence: 0.61,
      expectedNetR: { h5: 0.04, h15: 0.09, h30: 0.02 },
      continuationProbability30: 0.58,
      reversalProbability30: 0.22,
      counterEvaluation: null,
      observedAtISO: '2026-12-25T09:00:00Z',
    },
  ],
  forecasts: [
    {
      instrument: 'EURUSD',
      accountType: 'DEMO',
      observedAtISO: '2026-12-25T09:00:00Z',
      dominantDirection: 'BULLISH',
      dominantConfidence: 0.61,
      horizons: [
        { horizonMinutes: 5, bullishProbability: 0.48, bearishProbability: 0.3, neutralProbability: 0.22, expectedMovePips: 1.4, expectedNetReturnR: 0.04, moveSigmaPips: 4.2, reversalProbability: 0.2, continuationProbability: 0.3, expectedMfeAtr: 0.5, expectedMaeAtr: 0.5, source: 'GBT' },
      ],
    },
  ],
  stats: { decisions: 12, idempotentSkips: 30, containedErrors: 0 },
};

describe('AdaptiveTradingIntelligencePanel', () => {
  beforeEach(() => setAccessToken('test-bearer'));
  afterEach(() => {
    setAccessToken(null);
    jest.restoreAllMocks();
  });

  test('renders the compact section: modes, engine tier, LIVE structural note', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="DEMO" brokerConnectionId="conn-1" />);
    expect(await screen.findByTestId('ati-status-mode')).toHaveTextContent('SHADOW');
    expect(screen.getByTestId('ati-status-engine')).toHaveTextContent('EMPIRICAL_GBT');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      `${process.env.NEXT_PUBLIC_API_BASE_URL}/trading/ati/status?brokerConnectionId=conn-1`,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-bearer' }), cache: 'no-store' }),
    );
    expect(screen.getByTestId('ati-status-mode')).toHaveTextContent(
      /LIVE execution is structurally unavailable/i,
    );
  });

  test('renders per-position intelligence: profit retention, probabilities, recommended action, explanation', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="DEMO" />);
    expect(await screen.findByTestId('ati-position-pos-1')).toHaveTextContent('ATH');
    expect(screen.getByTestId('ati-position-pos-1')).toHaveTextContent('+0.42R');
    expect(screen.getByTestId('ati-position-pos-1')).toHaveTextContent('53%'); // retention
    expect(screen.getByTestId('ati-position-pos-1')).toHaveTextContent('Tighten protective stop');
    expect(screen.getByTestId('ati-position-pos-1')).toHaveTextContent(/trail 1\.5×ATR15/);
    expect(screen.getByTestId('ati-position-pos-1')).toHaveTextContent('continuation 58%');
  });

  test('filters positions by account type (DEMO vs LIVE independent)', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="LIVE" />);
    await waitFor(() => expect(screen.getByTestId('ati-positions-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('ati-position-pos-1')).toBeNull();
    fireEvent.click(screen.getByTestId('ati-forecast-toggle'));
    expect(screen.queryByTestId('ati-forecast-table-EURUSD')).toBeNull();
  });

  test('the multi-horizon forecast panel is collapsed by default and expands', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="DEMO" />);
    await screen.findByTestId('ati-status-mode');
    expect(screen.queryByTestId('ati-forecast-panel')).toBeNull();
    const toggle = screen.getByTestId('ati-forecast-toggle');
    expect(toggle).toHaveAccessibleName('Show multi-horizon forecasts');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const region = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(region).toHaveAttribute('hidden');
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Hide multi-horizon forecasts');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(region).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ati-forecast-panel')).toBeInTheDocument();
    expect(screen.getByTestId('ati-forecast-table-EURUSD')).toHaveTextContent('5m');
    expect(screen.getByTestId('ati-forecast-table-EURUSD')).toHaveTextContent('48%');
    expect(screen.getByTestId('ati-forecast-panel')).toHaveTextContent(/risk of loss/i);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('ati-forecast-panel')).toBeNull();
  });

  test('configuration uses an accessible modal and cancel restores focus without saving', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="LIVE" />);
    const trigger = await screen.findByTestId('ati-settings-open');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: /Adaptive Trading Intelligence configuration — LIVE/ });
    expect(dialog).toHaveAttribute('open');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    fireEvent.click(screen.getByTestId('ati-mode-TREND_TRADING'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('ati-status-preference')).toHaveTextContent('Intelligent Automatic');
    expect((globalThis.fetch as jest.Mock).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  test('the settings modal edits the per-account-type strategy preference (§9)', async () => {
    mockFetch(STATUS);
    render(<AdaptiveTradingIntelligencePanel accountType="DEMO" />);
    await screen.findByTestId('ati-status-preference');
    fireEvent.click(screen.getByTestId('ati-settings-open'));
    expect(screen.getByTestId('ati-settings-modal')).toBeInTheDocument();
    expect(screen.getByTestId('ati-mode-QUICK_PROFIT')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ati-mode-QUICK_PROFIT'));
    fireEvent.click(screen.getByTestId('ati-settings-save'));
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        `${process.env.NEXT_PUBLIC_API_BASE_URL}/trading/ati/preferences`,
        expect.objectContaining({ method: 'PUT', headers: expect.objectContaining({ Authorization: 'Bearer test-bearer' }), body: JSON.stringify({ accountType: 'DEMO', strategyMode: 'QUICK_PROFIT' }) }),
      );
    });
  });

  test.each([
    {},
    null,
    { ...STATUS, positions: [null] },
    { ...STATUS, positions: [{ ...STATUS.positions[0], expectedNetR: null }] },
    { ...STATUS, mhpe: { ...STATUS.mhpe, horizons: null } },
    { ...STATUS, forecasts: [{ instrument: 'EURUSD', horizons: [{ horizonMinutes: 5 }] }] },
  ])('contains an invalid successful status response (%j)', async (body) => {
    mockFetch(body);
    render(<><button>Start AI Trading</button><AdaptiveTradingIntelligencePanel /></>);
    expect(await screen.findByTestId('ati-status-error')).toHaveTextContent('Status unavailable');
    expect(screen.getByRole('button', { name: 'Start AI Trading' })).toBeEnabled();
    expect(screen.queryByTestId('ati-status-mode')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ati-settings-open')).not.toBeInTheDocument();
  });

  test('unavailability degrades honestly without claiming system failure', async () => {
    mockFetch({}, false);
    render(<AdaptiveTradingIntelligencePanel accountType="DEMO" />);
    expect(await screen.findByTestId('ati-status-error')).toHaveTextContent('Status unavailable');
  });
});
