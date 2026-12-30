/**
 * IREX telemetry recovery (2026-12-30) — ATI LIVE SHADOW decision evidence.
 *
 * THE DEFECT THIS FILE FREEZES (2026-12-29 LIVE incidents, two verified LIVE
 * positions): both trades generated APG closure recommendations in SHADOW
 * mode but produced ZERO ATI decision evidence. Two independent,
 * code-verified mechanisms explain the gap, and both are pinned here so
 * neither can silently regress:
 *
 * GATE 1 (primary root cause — CORRECTED HERE) — ATI's former fail-closed
 * LIVE default. The ATI orchestrator is a SHADOW observer, but on LIVE
 * accounts its operating mode defaulted to DISABLED (`parseLiveMode`
 * treated anything other than the exact literal 'SHADOW' — including UNSET —
 * as DISABLED). Unless the deployment explicitly set
 * IREXPRO_ATI_LIVE_MODE=SHADOW, every LIVE position returned before a single
 * decision was counted or persisted. APG's LIVE default is SHADOW, which is
 * exactly why the same trades produced APG recommendations and no ATI
 * evidence. The correction: an unset or unparseable LIVE mode now defaults
 * to SHADOW — telemetry-only, identical refusal semantics to an explicit
 * opt-in, with NO executing value entering the LIVE type space. Only an
 * explicit DISABLED opts out of LIVE telemetry.
 *
 * GATE 2 (secondary) — the post-entry candle floor. Even with SHADOW
 * enabled, a position with fewer than TWO closed post-entry M1 candles is
 * skipped fail-closed with no evidence row: very short-lived positions
 * (the incident trades surrendered their peaks within a couple of minutes)
 * can close before ATI ever becomes decidable. This is a documented
 * fail-closed gate, not a bug: this spec records it so any future change to
 * it is a deliberate, reviewed decision.
 */
import 'reflect-metadata';
import { AtiOrchestratorService } from './ati-orchestrator.service';
import { AtiRuntimeSettings } from './ati-contracts';
import { atiSettingsFromEnv, effectiveMode } from './ati-settings';
import type { ApgObserveInput } from '../apg/apg-integration.service';

const MIN = 60_000;
const OPENED_AT = new Date('2026-12-29T09:00:00Z');

function liveSettings(orchestratorLive: 'SHADOW' | 'DISABLED'): AtiRuntimeSettings {
  return atiSettingsFromEnv({
    IREXPRO_ATI_MODE: 'SHADOW',
    IREXPRO_ATI_LIVE_MODE: orchestratorLive,
  });
}

function candleRows(
  bars: number,
  from = new Date('2026-12-29T08:00:00Z'),
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  let price = 1.1;
  for (let i = 0; i < bars; i++) {
    rows.push({
      bucket_time: new Date(from.getTime() + i * MIN),
      open: price,
      high: price + 0.00012,
      low: price - 0.00003,
      close: price + 0.0001,
      spread_close: 0.00008,
      sample_count: 12,
      positive_quote_sample_count: 12,
      last_quote_sample_at: new Date(from.getTime() + i * MIN + 30_000),
      source: 'ctrader-broker-native',
    });
    price += 0.0001;
  }
  return rows;
}

/** The incident trade profile: LIVE, fresh, verified, profitable then gone. */
function incidentInput(overrides: Partial<ApgObserveInput> = {}): ApgObserveInput {
  return {
    tradeId: '11111111-1111-1111-1111-111111111111',
    userId: '22222222-2222-2222-2222-222222222222',
    brokerConnectionId: 'conn-live',
    accountType: 'LIVE',
    accountCurrency: 'USD',
    brokerId: 'pepperstone-ctrader',
    instrument: 'AUDUSD',
    direction: 'BUY',
    lotSize: 0.01,
    entryPrice: 0.651,
    originalStopLoss: 0.6495,
    originalTakeProfit: 0.654,
    openedAt: OPENED_AT,
    initialRiskPnl: 1.5,
    strategyRoute: 'TREND_CONTINUATION',
    isM1Strategy: true,
    positionId: 'synthetic-live-position-1',
    mark: {
      observedAt: new Date('2026-12-29T09:02:00Z'),
      netPnl: 0.56,
      currentPrice: 0.6517,
      stopLoss: 0.6495,
      takeProfit: 0.654,
      markIsStale: false,
      markObservedAt: new Date('2026-12-29T09:02:00Z'),
      commission: 0.06,
      swap: 0,
    },
    telemetry: {
      maxFavorablePnl: 0.56,
      maxAdversePnl: -0.05,
      profitGiveback: 0.1,
      observationCount: 24,
      peakObservedAt: new Date('2026-12-29T09:01:30Z'),
      lastObservedAt: new Date('2026-12-29T09:02:00Z'),
    },
    observedAt: new Date('2026-12-29T09:02:00Z'),
    ...overrides,
  };
}

function makeDataSource(rows: Array<Record<string, unknown>>) {
  return { query: async () => rows } as never;
}

describe('IREX telemetry recovery — ATI LIVE SHADOW decision evidence', () => {
  it('GATE 1 (corrected default): an unset IREXPRO_ATI_LIVE_MODE now defaults to SHADOW telemetry', () => {
    const settings = atiSettingsFromEnv({}); // production posture: nothing set
    expect(settings.orchestratorLive).toBe('SHADOW');
    expect(settings.counterEngineLive).toBe('SHADOW');
    expect(effectiveMode(settings, 'LIVE', 'orchestrator')).toBe('SHADOW');
    expect(effectiveMode(settings, 'LIVE', 'counterEngine')).toBe('SHADOW');
    // Unparseable or executing attempts still cannot produce a LIVE executor.
    expect(atiSettingsFromEnv({ IREXPRO_ATI_LIVE_MODE: 'DEMO_ACTIVE' }).orchestratorLive).toBe(
      'SHADOW',
    );
    expect(atiSettingsFromEnv({ IREXPRO_ATI_LIVE_MODE: 'LIVE' }).orchestratorLive).toBe('SHADOW');
    expect(atiSettingsFromEnv({ IREXPRO_ATI_LIVE_MODE: 'garbage' }).orchestratorLive).toBe(
      'SHADOW',
    );
    // An explicit DISABLED remains an honored operator opt-out.
    expect(atiSettingsFromEnv({ IREXPRO_ATI_LIVE_MODE: 'DISABLED' }).orchestratorLive).toBe(
      'DISABLED',
    );
    expect(
      atiSettingsFromEnv({ IREXPRO_ATI_COUNTER_LIVE_MODE: 'DISABLED' }).counterEngineLive,
    ).toBe('DISABLED');
  });

  it('GATE 1 (former defect, now remediated): the production posture produces ATI decisions on LIVE', async () => {
    // Production posture: nothing set. Before the correction this returned
    // ZERO decisions; now the same LIVE trade is decided in SHADOW.
    const service = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv({}),
    );
    const input = incidentInput();
    await service.observePosition(input);
    const stats = service.ownerStats(input.userId, input.brokerConnectionId);
    expect(stats.decisions).toBeGreaterThanOrEqual(1);
    expect(stats.containedErrors).toBe(0);
  });

  it('GATE 1 (explicit DISABLED): the operator opt-out still produces ZERO LIVE decisions', async () => {
    const service = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      liveSettings('DISABLED'),
    );
    const input = incidentInput();
    await service.observePosition(input);
    expect(service.ownerStats(input.userId, input.brokerConnectionId).decisions).toBe(0);
    // DEMO behavior is unchanged by the LIVE default correction.
    const demoService = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      liveSettings('DISABLED'),
    );
    await demoService.observePosition(incidentInput({ accountType: 'DEMO' }));
    expect(demoService.ownerStats(incidentInput().userId).decisions).toBeGreaterThanOrEqual(1);
  });

  it('GATE 2: fewer than two closed post-entry candles is fail-closed undecidable (short-lived positions)', async () => {
    const rows = [...candleRows(61, new Date('2026-12-29T08:01:00Z'))];
    const service = new AtiOrchestratorService(
      makeDataSource(rows),
      null,
      null,
      liveSettings('SHADOW'),
    );
    const input = incidentInput({ observedAt: new Date('2026-12-29T09:02:30Z') });
    await service.observePosition(input);
    expect(service.ownerStats(input.userId, input.brokerConnectionId).decisions).toBe(0);
  });

  it('LIVE execution remains structurally refused: SHADOW never dispatches an execution delegate', async () => {
    const delegate = {
      getCurrentStop: jest.fn().mockResolvedValue(0.6495),
      tightenStop: jest.fn().mockResolvedValue({ accepted: true }),
      closePosition: jest.fn().mockResolvedValue({ accepted: true }),
    };
    // Correct slot order: (dataSource, delegate, evidenceService, settings).
    // The delegate is genuinely wired so the refusal below is meaningful.
    const service = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      delegate as never,
      null,
      atiSettingsFromEnv({}), // production posture: unset
    );
    const input = incidentInput();
    await service.observePosition(input);
    expect(
      service.ownerStats(input.userId, input.brokerConnectionId).decisions,
    ).toBeGreaterThanOrEqual(1);
    expect(delegate.tightenStop).not.toHaveBeenCalled();
    expect(delegate.closePosition).not.toHaveBeenCalled();
  });
});
