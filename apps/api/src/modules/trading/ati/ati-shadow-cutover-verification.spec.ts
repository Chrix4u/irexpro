/**
 * IREX telemetry recovery (2026-12-30) — reviewed SHADOW-only configuration
 * transition for ATI and ATI Counter, with post-cutover startup/runtime
 * verification (architect review of PR #1105, P0 finding 1).
 *
 * WHY A TRANSITION AT ALL: read-only production inspection confirmed BOTH
 * IREXPRO_ATI_LIVE_MODE and IREXPRO_ATI_COUNTER_LIVE_MODE are EXPLICITLY
 * DISABLED in production. Correcting the UNSET default to SHADOW (PR #1105
 * head f3033bb4) cannot recover telemetry on that configuration — an
 * explicit DISABLED stays DISABLED by design. Recovery therefore requires a
 * reviewed, explicit configuration transition of those two settings to
 * SHADOW (docs/operations/ati-shadow-cutover-20261230.md), with:
 *   - explicit-disable semantics preserved (rollback = flip back to DISABLED),
 *   - a startup log line stating every effective mode,
 *   - a runtime status projection (telemetryRecovery block),
 *   - and the structural prohibition on LIVE execution unchanged
 *     (AtiLiveOperatingMode has no executing value; liveExecutionPossible is
 *     a constant false).
 */
import 'reflect-metadata';
import { AtiOrchestratorService } from './ati-orchestrator.service';
import { AtiRuntimeSettings } from './ati-contracts';
import {
  atiEffectiveModeReport,
  atiEffectiveModeReportFromSettings,
  atiSettingsFromEnv,
} from './ati-settings';
import { AtiStatusController } from './ati-status.controller';
import type { ApgObserveInput } from '../apg/apg-integration.service';
import { Logger } from '@nestjs/common';

const OPENED_AT = new Date('2026-12-29T09:00:00Z');
const MIN = 60_000;

function candleRows(bars: number, from = new Date('2026-12-29T08:00:00Z')) {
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

function liveInput(): ApgObserveInput {
  return {
    tradeId: '33333333-3333-4333-8333-333333333333',
    userId: '44444444-4444-4444-8444-444444444444',
    brokerConnectionId: 'conn-live-2',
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
    positionId: 'synthetic-live-position-2',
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
      profitGiveback: 0.0,
      observationCount: 24,
      peakObservedAt: new Date('2026-12-29T09:01:30Z'),
      lastObservedAt: new Date('2026-12-29T09:02:00Z'),
    },
    observedAt: new Date('2026-12-29T09:02:00Z'),
  };
}

function makeDataSource(rows: Array<Record<string, unknown>>) {
  return { query: async () => rows } as never;
}

/** The exact production pre-cutover posture: both LIVE modes explicitly DISABLED. */
const PRE_CUTOVER_ENV = {
  IREXPRO_ATI_MODE: 'SHADOW',
  IREXPRO_ATI_LIVE_MODE: 'DISABLED',
  IREXPRO_ATI_COUNTER_MODE: 'SHADOW',
  IREXPRO_ATI_COUNTER_LIVE_MODE: 'DISABLED',
} as NodeJS.ProcessEnv;

/** The reviewed transition: both explicit settings flipped to SHADOW. */
const POST_CUTOVER_ENV = {
  IREXPRO_ATI_MODE: 'SHADOW',
  IREXPRO_ATI_LIVE_MODE: 'SHADOW',
  IREXPRO_ATI_COUNTER_MODE: 'SHADOW',
  IREXPRO_ATI_COUNTER_LIVE_MODE: 'SHADOW',
} as NodeJS.ProcessEnv;

describe('ATI SHADOW-only configuration transition — post-cutover verification', () => {
  it('PRE-cutover posture: explicit DISABLED is honored and telemetry is NOT recovered (why the default fix alone is insufficient)', () => {
    const report = atiEffectiveModeReport(PRE_CUTOVER_ENV);
    expect(report.orchestrator.live).toBe('DISABLED');
    expect(report.counterEngine.live).toBe('DISABLED');
    expect(report.liveTelemetryRecovered).toBe(false);
    expect(report.explicitDisabled).toEqual([
      'IREXPRO_ATI_LIVE_MODE',
      'IREXPRO_ATI_COUNTER_LIVE_MODE',
    ]);
  });

  it('POST-cutover posture: both settings flipped to SHADOW recover LIVE telemetry', () => {
    const report = atiEffectiveModeReport(POST_CUTOVER_ENV);
    expect(report.orchestrator.live).toBe('SHADOW');
    expect(report.counterEngine.live).toBe('SHADOW');
    expect(report.liveTelemetryRecovered).toBe(true);
    expect(report.explicitDisabled).toEqual([]);
  });

  it('the transition itself: DISABLED → SHADOW turns LIVE decisions on; rollback DISABLEs them again', async () => {
    // Before: the exact production posture produces zero LIVE decisions.
    const before = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv(PRE_CUTOVER_ENV),
    );
    await before.observePosition(liveInput());
    expect(before.ownerStats(liveInput().userId, 'conn-live-2').decisions).toBe(0);

    // After the reviewed transition: the same LIVE trade produces decisions.
    const after = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv(POST_CUTOVER_ENV),
    );
    await after.observePosition(liveInput());
    expect(after.ownerStats(liveInput().userId, 'conn-live-2').decisions).toBeGreaterThanOrEqual(1);

    // Rollback (flip back to explicit DISABLED): decisions stop immediately —
    // the explicit-disable semantics are preserved end-to-end.
    const rolledBack = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv(PRE_CUTOVER_ENV),
    );
    await rolledBack.observePosition(liveInput());
    expect(rolledBack.ownerStats(liveInput().userId, 'conn-live-2').decisions).toBe(0);
    const rollbackReport = atiEffectiveModeReport(PRE_CUTOVER_ENV);
    expect(rollbackReport.liveTelemetryRecovered).toBe(false);
  });

  it('LIVE execution stays structurally prohibited across the entire transition', () => {
    for (const env of [PRE_CUTOVER_ENV, POST_CUTOVER_ENV, {} as NodeJS.ProcessEnv]) {
      const report = atiEffectiveModeReport(env);
      expect(report.liveExecutionPossible).toBe(false);
      // No value in the LIVE type space can execute: only DISABLED/SHADOW
      // parse, and neither dispatches an execution delegate.
      const settings = atiSettingsFromEnv(env);
      expect(['DISABLED', 'SHADOW']).toContain(settings.orchestratorLive);
      expect(['DISABLED', 'SHADOW']).toContain(settings.counterEngineLive);
    }
  });

  it('startup verification: the orchestrator logs every effective mode at construction', () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      const settings: AtiRuntimeSettings = atiSettingsFromEnv(POST_CUTOVER_ENV);
      new AtiOrchestratorService(makeDataSource(candleRows(75)), null, null, settings);
      const line = logSpy.mock.calls
        .map((args) => String(args[0]))
        .find((message) => message.includes('ATI effective modes:'));
      expect(line).toBeDefined();
      expect(line).toContain('live=SHADOW');
      expect(line).toContain('liveTelemetryRecovered=true');
      expect(line).toContain('liveExecutionPossible=false');
      // The pre-cutover posture is equally visible (explicit DISABLED named).
      new AtiOrchestratorService(
        makeDataSource(candleRows(75)),
        null,
        null,
        atiSettingsFromEnv(PRE_CUTOVER_ENV),
      );
      const preLine = logSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((message) => message.includes('ATI effective modes:'))
        .pop();
      expect(preLine).toContain('liveTelemetryRecovered=false');
      expect(preLine).toContain(
        'explicitDisabled=IREXPRO_ATI_LIVE_MODE,IREXPRO_ATI_COUNTER_LIVE_MODE',
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('runtime verification: the status endpoint exposes the telemetryRecovery block', async () => {
    const orchestrator = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv(POST_CUTOVER_ENV),
    );
    const controller = new AtiStatusController(orchestrator, {
      findOne: async () => null,
    } as never);
    const status = await controller.status(
      { userId: '44444444-4444-4444-8444-444444444444' } as never,
      undefined,
    );
    expect(status.telemetryRecovery).toMatchObject({
      liveTelemetryRecovered: true,
      liveExecutionPossible: false,
      explicitDisabled: [],
    });
    expect(status.telemetryRecovery.envVarNames).toMatchObject({
      orchestratorLive: 'IREXPRO_ATI_LIVE_MODE',
      counterLive: 'IREXPRO_ATI_COUNTER_LIVE_MODE',
    });
    expect(status.liveReachable).toBe(false);
    expect(status.counterEngine.liveExecutionPossible).toBe(false);

    // Pre-cutover posture is equally diagnosable at runtime.
    const preOrchestrator = new AtiOrchestratorService(
      makeDataSource(candleRows(75)),
      null,
      null,
      atiSettingsFromEnv(PRE_CUTOVER_ENV),
    );
    const preController = new AtiStatusController(preOrchestrator, {
      findOne: async () => null,
    } as never);
    const preStatus = await preController.status(
      { userId: '44444444-4444-4444-8444-444444444444' } as never,
      undefined,
    );
    expect(preStatus.telemetryRecovery.liveTelemetryRecovered).toBe(false);
    expect(preStatus.telemetryRecovery.explicitDisabled).toEqual([
      'IREXPRO_ATI_LIVE_MODE',
      'IREXPRO_ATI_COUNTER_LIVE_MODE',
    ]);
  });

  it('settings-derived and env-derived reports agree (single source of truth)', () => {
    const settings = atiSettingsFromEnv(POST_CUTOVER_ENV);
    expect(atiEffectiveModeReportFromSettings(settings)).toEqual(
      atiEffectiveModeReport(POST_CUTOVER_ENV),
    );
  });
});
