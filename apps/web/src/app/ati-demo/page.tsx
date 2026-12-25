'use client';

/**
 * IREX-ATI-001 §9 — Adaptive Trading Intelligence screenshot harness.
 *
 * A dedicated, clearly-labeled demo route that renders the REAL panel with a
 * MOCKED status payload (synthetic values, no live account data) so the
 * dashboard documentation and visual regression have stable screenshots
 * without a running API. Not linked from the trading page; never an execution
 * surface. The banner states the data is mocked.
 */
import { AdaptiveTradingIntelligencePanel } from '@/components/trading/AdaptiveTradingIntelligencePanel';

const MOCK_STATUS = {
  operatingMode: { demo: 'SHADOW', live: 'DISABLED' },
  mhpe: {
    mode: 'SHADOW',
    tier: 'EMPIRICAL_GBT',
    registryVersion: 'ati-mhpe-20261225',
    horizons: [1, 2, 3, 5, 10, 15, 20, 30, 60, 120],
  },
  counterEngine: { demoMode: 'SHADOW', liveMode: 'DISABLED', liveExecutionPossible: false },
  liveReachable: false,
  families: {},
  userPreference: { demo: 'INTELLIGENT_AUTOMATIC', live: 'INTELLIGENT_AUTOMATIC' },
  researchMode: 'SHADOW',
  positions: [
    {
      positionId: 'POS-4821',
      accountType: 'DEMO',
      family: 'ATH',
      lifecycleState: 'PROFIT_ACCUMULATING',
      currentNetR: 0.42,
      peakNetR: 0.8,
      profitRetention: 0.525,
      recommendedAction: 'TIGHTEN_STOP',
      decisionExplanation:
        'ATH managing: trail 1.5×ATR15 at 0.35R, retention floor 0.48R engaged.',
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
    {
      positionId: 'POS-4822',
      accountType: 'DEMO',
      family: 'PST',
      lifecycleState: 'TREND_CONTINUATION',
      currentNetR: 1.12,
      peakNetR: 1.31,
      profitRetention: 0.855,
      recommendedAction: 'HOLD',
      decisionExplanation:
        'PST holding: HTF trend ALIGNED (1.24×ATR over 120m), wide trail at 0.61R; no forced time exit.',
      reason: 'PST_HTF_ALIGNED_HOLD',
      executed: false,
      mode: 'SHADOW',
      dominantDirection: 'BULLISH',
      dominantConfidence: 0.66,
      expectedNetR: { h5: 0.03, h15: 0.11, h30: 0.18 },
      continuationProbability30: 0.64,
      reversalProbability30: 0.19,
      counterEvaluation: { kind: 'TEMPORARY_PULLBACK', qualified: false },
      observedAtISO: '2026-12-25T09:00:00Z',
    },
  ],
  forecasts: [
    {
      instrument: 'EURUSD',
      observedAtISO: '2026-12-25T09:00:00Z',
      dominantDirection: 'BULLISH',
      dominantConfidence: 0.61,
      horizons: [
        { horizonMinutes: 1, bullishProbability: 0.41, bearishProbability: 0.33, neutralProbability: 0.26, expectedMovePips: 0.3, expectedNetReturnR: 0.0, moveSigmaPips: 1.9, reversalProbability: 0.04, continuationProbability: 0.05, expectedMfeAtr: 0.14, expectedMaeAtr: 0.14, source: 'GBT' },
        { horizonMinutes: 2, bullishProbability: 0.43, bearishProbability: 0.32, neutralProbability: 0.25, expectedMovePips: 0.5, expectedNetReturnR: 0.01, moveSigmaPips: 2.7, reversalProbability: 0.07, continuationProbability: 0.09, expectedMfeAtr: 0.2, expectedMaeAtr: 0.2, source: 'GBT' },
        { horizonMinutes: 3, bullishProbability: 0.44, bearishProbability: 0.31, neutralProbability: 0.25, expectedMovePips: 0.7, expectedNetReturnR: 0.01, moveSigmaPips: 3.3, reversalProbability: 0.1, continuationProbability: 0.12, expectedMfeAtr: 0.25, expectedMaeAtr: 0.25, source: 'GBT' },
        { horizonMinutes: 5, bullishProbability: 0.48, bearishProbability: 0.3, neutralProbability: 0.22, expectedMovePips: 1.4, expectedNetReturnR: 0.04, moveSigmaPips: 4.2, reversalProbability: 0.16, continuationProbability: 0.3, expectedMfeAtr: 0.5, expectedMaeAtr: 0.5, source: 'GBT' },
        { horizonMinutes: 10, bullishProbability: 0.51, bearishProbability: 0.29, neutralProbability: 0.2, expectedMovePips: 2.6, expectedNetReturnR: 0.07, moveSigmaPips: 6.0, reversalProbability: 0.28, continuationProbability: 0.43, expectedMfeAtr: 0.83, expectedMaeAtr: 0.8, source: 'GBT' },
        { horizonMinutes: 15, bullishProbability: 0.52, bearishProbability: 0.28, neutralProbability: 0.2, expectedMovePips: 3.7, expectedNetReturnR: 0.09, moveSigmaPips: 7.3, reversalProbability: 0.37, continuationProbability: 0.5, expectedMfeAtr: 1.09, expectedMaeAtr: 1.05, source: 'GBT' },
        { horizonMinutes: 20, bullishProbability: 0.5, bearishProbability: 0.28, neutralProbability: 0.22, expectedMovePips: 4.4, expectedNetReturnR: 0.08, moveSigmaPips: 8.5, reversalProbability: 0.44, continuationProbability: 0.52, expectedMfeAtr: 1.32, expectedMaeAtr: 1.3, source: 'GBT' },
        { horizonMinutes: 30, bullishProbability: 0.49, bearishProbability: 0.29, neutralProbability: 0.22, expectedMovePips: 5.6, expectedNetReturnR: 0.07, moveSigmaPips: 10.4, reversalProbability: 0.55, continuationProbability: 0.53, expectedMfeAtr: 1.71, expectedMaeAtr: 1.75, source: 'GBT' },
        { horizonMinutes: 60, bullishProbability: 0.47, bearishProbability: 0.3, neutralProbability: 0.23, expectedMovePips: 8.1, expectedNetReturnR: 0.05, moveSigmaPips: 14.6, reversalProbability: 0.72, continuationProbability: 0.57, expectedMfeAtr: 2.53, expectedMaeAtr: 2.75, source: 'GBT' },
        { horizonMinutes: 120, bullishProbability: 0.45, bearishProbability: 0.32, neutralProbability: 0.23, expectedMovePips: 11.4, expectedNetReturnR: 0.02, moveSigmaPips: 20.7, reversalProbability: 0.87, continuationProbability: 0.66, expectedMfeAtr: 3.71, expectedMaeAtr: 4.31, source: 'GBT' },
      ],
    },
  ],
  stats: { decisions: 1284, idempotentSkips: 3710, containedErrors: 0 },
};

// Install the fetch mock at MODULE scope: child effects run before parent
// effects, so an in-component mock would install too late for the panel's
// first status poll.
if (typeof window !== 'undefined') {
  const originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/v1/trading/ati/status')) {
      return Promise.resolve(
        new Response(JSON.stringify(MOCK_STATUS), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (url.includes('/api/v1/trading/ati/preferences')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ demoStrategyMode: 'QUICK_PROFIT', liveStrategyMode: 'INTELLIGENT_AUTOMATIC', revision: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }
    return originalFetch(input as never, init);
  }) as typeof window.fetch;
}

export default function AtiDemoPage() {

  return (
    <main style={{ background: '#0b0e14', minHeight: '100vh', padding: 24, color: '#e8eaf0', fontFamily: 'system-ui, sans-serif' }}>
      <p style={{ color: '#f0b45a', fontSize: 13, maxWidth: 900 }}>
        Screenshot harness — the panel below is the real component rendering a
        MOCKED status payload (synthetic values, no live account data).
      </p>
      <div style={{ maxWidth: 980 }}>
        <AdaptiveTradingIntelligencePanel accountType="DEMO" />
      </div>
    </main>
  );
}
