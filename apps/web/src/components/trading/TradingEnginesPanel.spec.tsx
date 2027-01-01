import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TradingEnginesPanel } from './TradingEnginesPanel';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { request: jest.fn() },
}));

const ENGINES_BODY = {
  engines: [
    {
      code: 'STANDARD_AI',
      displayName: 'Standard AI Trading',
      harvestWindowSeconds: [],
      defaultEnabled: true,
      modeEnvVar: null,
      researchStatus: 'PRODUCTION_PIPELINE',
      liveExecutionPossible: false,
      configs: {
        DEMO: { enabled: true, config: { window: { harvestWindowSeconds: 0 } }, revision: 0 },
        LIVE: { enabled: true, config: { window: { harvestWindowSeconds: 0 } }, revision: 0 },
      },
    },
    {
      code: 'RAPID_SCALPING',
      displayName: 'Rapid AI Scalping',
      harvestWindowSeconds: [30, 60],
      defaultEnabled: false,
      modeEnvVar: 'IREXPRO_RSE_MODE',
      researchStatus: 'RESEARCH_SHADOW_ONLY',
      liveExecutionPossible: false,
      configs: {
        DEMO: {
          enabled: true,
          config: {
            window: { allowedHarvestWindowSeconds: [30, 60], harvestWindowSeconds: 30 },
            batch: { requestedConcurrentPositions: 3 },
            profitTarget: { mode: 'RISK_ADJUSTED', fixedNetTarget: '0.50', riskFraction: 0.6, adaptiveGivebackMultiple: 1 },
            apg: { profile: 'MICRO', enabled: true },
            recovery: { enabled: true, maxRecoverySeconds: 1800, maxConcurrentRecovery: 3 },
            risk: { maxConcurrentPositions: 3 },
          },
          revision: 2,
        },
        LIVE: { enabled: false, config: {}, revision: 0 },
      },
    },
    {
      code: 'EXTENDED_SCALPING',
      displayName: 'Extended AI Scalping',
      harvestWindowSeconds: [60, 120, 180, 300],
      defaultEnabled: false,
      modeEnvVar: 'IREXPRO_ESE_MODE',
      researchStatus: 'RESEARCH_SHADOW_ONLY',
      liveExecutionPossible: false,
      configs: {
        DEMO: { enabled: false, config: {}, revision: 0 },
        LIVE: { enabled: false, config: {}, revision: 0 },
      },
    },
  ],
};

const STATUS_BODY = {
  accountType: 'DEMO',
  operatingModes: { STANDARD_AI: 'INHERITED', RAPID_SCALPING: 'DEMO_ACTIVE', EXTENDED_SCALPING: 'DISABLED' },
  engines: [
    { engine: 'STANDARD_AI', userEnabled: true, operatingMode: 'INHERITED', effectiveStatus: 'ACTIVE', inactivityReasons: [], researchStatus: 'PRODUCTION_PIPELINE', liveExecutionPossible: false },
    { engine: 'RAPID_SCALPING', userEnabled: true, operatingMode: 'DEMO_ACTIVE', effectiveStatus: 'ACTIVE', inactivityReasons: [], researchStatus: 'RESEARCH_SHADOW_ONLY', liveExecutionPossible: false },
    { engine: 'EXTENDED_SCALPING', userEnabled: false, operatingMode: 'DISABLED', effectiveStatus: 'INACTIVE', inactivityReasons: ['ENGINE_DISABLED_BY_USER', 'OPERATING_MODE_DISABLED'], researchStatus: 'RESEARCH_SHADOW_ONLY', liveExecutionPossible: false },
  ],
};

const PERFORMANCE_BODY = {
  rows: [
    { engine: 'STANDARD_AI', accountType: 'DEMO', opened: 40, closed: 38, openNow: 2, netRealized: '12.50', floatingPnl: '-1.10', combinedRealizedPlusFloating: '11.40', winRate: '55', profitFactor: '1.4', expectancyPerTrade: '0.32', recoveryFrequency: '0', rejectedOrders: 1 },
    { engine: 'RAPID_SCALPING', accountType: 'DEMO', opened: 12, closed: 11, openNow: 1, netRealized: '2.10', floatingPnl: '0.30', combinedRealizedPlusFloating: '2.40', winRate: '63', profitFactor: '1.8', expectancyPerTrade: '0.19', recoveryFrequency: '18', rejectedOrders: 0 },
  ],
  instruments: [],
  floatingPnlBasis: 'UNPROVABLE_WITHOUT_LIVE_MARKS',
};

function mockApi() {
  (api.request as jest.Mock).mockImplementation((path: string, init?: { method?: string }) => {
    if (init?.method === 'PUT' && path === '/trading/engines') {
      return Promise.resolve({ ok: true, enabled: true, config: {}, revision: 1 });
    }
    if (path === '/trading/engines') return Promise.resolve(ENGINES_BODY);
    if (path.startsWith('/trading/engines/status')) return Promise.resolve(STATUS_BODY);
    if (path.startsWith('/trading/engines/performance')) return Promise.resolve(PERFORMANCE_BODY);
    return Promise.resolve({});
  });
}

describe('TradingEnginesPanel (three INDEPENDENT toggles, §10)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApi();
  });

  it('renders three engine cards with independent switches (never radio buttons)', async () => {
    render(<TradingEnginesPanel />);
    const switches = await screen.findAllByRole('switch');
    expect(switches).toHaveLength(3);
    // No radio group anywhere — engines are not mutually exclusive.
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByTestId('engine-card-STANDARD_AI')).toBeDefined();
    expect(screen.getByTestId('engine-card-RAPID_SCALPING')).toBeDefined();
    expect(screen.getByTestId('engine-card-EXTENDED_SCALPING')).toBeDefined();
  });

  it('shows effective status, research status, inactivity reasons and DEMO/LIVE independence', async () => {
    render(<TradingEnginesPanel />);
    expect((await screen.findByTestId('engine-status-RAPID_SCALPING')).textContent).toBe('ACTIVE');
    expect(screen.getByTestId('engine-status-EXTENDED_SCALPING').textContent).toBe('INACTIVE');
    const reasons = screen.getByTestId('engine-reasons-EXTENDED_SCALPING');
    expect(reasons.textContent).toContain('Disabled by you');
    expect(reasons.textContent).toContain('operating mode is disabled');
    // Switch to the LIVE tab — independent configuration surface.
    fireEvent.click(screen.getByRole('tab', { name: 'LIVE' }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith(
        expect.stringContaining('/trading/engines/status?accountType=LIVE'),
      ),
    );
  });

  it('toggling an engine issues a preference PUT (never an authority grant)', async () => {
    render(<TradingEnginesPanel />);
    const rseSwitch = await screen.findByRole('switch', { name: 'Enable Rapid AI Scalping' });
    expect((rseSwitch as HTMLInputElement).checked).toBe(true);
    fireEvent.click(rseSwitch);
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith('/trading/engines', {
        method: 'PUT',
        body: JSON.stringify({ accountType: 'DEMO', engine: 'RAPID_SCALPING', enabled: false }),
      }),
    );
  });

  it('Configure opens the per-engine dialog with window, batch, target, recovery and risk fields', async () => {
    render(<TradingEnginesPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Rapid AI Scalping' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Configure Rapid AI Scalping (DEMO)');
    expect(dialog.textContent).toContain('Harvest window');
    expect(dialog.textContent).toContain('Requested concurrent positions');
    expect(dialog.textContent).toContain('Net profit target');
    expect(dialog.textContent).toContain('Smart Recovery Manager');
    expect(dialog.textContent).toContain('concurrent-position limit');
  });

  it('saving the dialog sends the COMPLETE config payload with expectedRevision (P1-3 parity)', async () => {
    render(<TradingEnginesPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Rapid AI Scalping' }));
    await screen.findByRole('dialog');
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => {
      const calls = (api.request as jest.Mock).mock.calls.filter(
        ([path, init]: [string, { method?: string }]) =>
          init?.method === 'PUT' && path === '/trading/engines',
      );
      expect(calls.length).toBeGreaterThan(0);
      const body = JSON.parse((calls[calls.length - 1][1] as { body: string }).body);
      // Every schema field present — a save never resets unspecified parts.
      expect(Object.keys(body.config)).toEqual(
        expect.arrayContaining([
          'window', 'batch', 'profitTarget', 'lotSizing', 'apg', 'recovery', 'risk',
        ]),
      );
      expect(Object.keys(body.config.profitTarget)).toEqual(
        expect.arrayContaining(['mode', 'fixedNetTarget', 'riskFraction', 'adaptiveGivebackMultiple']),
      );
      expect(Object.keys(body.config.recovery)).toEqual(
        expect.arrayContaining(['enabled', 'maxRecoverySeconds', 'maxConcurrentRecovery']),
      );
      expect(Object.keys(body.config.lotSizing)).toEqual(
        expect.arrayContaining(['preference', 'fixedLots']),
      );
      // Optimistic concurrency travels with the write.
      expect(body).toHaveProperty('expectedRevision');
    });
  });

  it('renders per-engine performance with realized AND floating AND combined (losers never hidden)', async () => {
    render(<TradingEnginesPanel />);
    const table = await screen.findByTestId('trading-engines-performance');
    expect(table.textContent).toContain('Net realized');
    expect(table.textContent).toContain('Floating');
    expect(table.textContent).toContain('Combined');
    expect(table.textContent).toContain('UNPROVABLE_WITHOUT_LIVE_MARKS');
    expect(table.textContent).toContain('-1.10'); // floating loss shown, not hidden
  });
});
