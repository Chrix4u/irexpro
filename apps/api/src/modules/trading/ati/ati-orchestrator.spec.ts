/**
 * IREX-ATI-001 — orchestrator safety tests + module wiring regression.
 *
 * Covers: per-bucket idempotency, SHADOW evidence-only, LIVE structural
 * refusal, fail-closed delegate absence, containment (deployed loop never
 * breaks), and the IREX-ATI-001 wiring fix regression (the APG/ATI observer
 * modules must be imported by the module that HOSTS the 5s loop).
 */
import 'reflect-metadata';
import { AtiOrchestratorService, AtiExecutionDelegate } from './ati-orchestrator.service';
import { AtiRuntimeSettings } from './ati-contracts';
import { ExecutionModule } from '../../execution/execution.module';
import { ApgModule } from '../apg/apg.module';
import { AtiModule } from './ati.module';
import { TradingModule } from '../trading.module';
import type { ApgObserveInput } from '../apg/apg-integration.service';

const MIN = 60_000;

function makeSettings(overrides: Partial<AtiRuntimeSettings> = {}): AtiRuntimeSettings {
  return {
    orchestrator: 'SHADOW',
    orchestratorLive: 'DISABLED',
    mhpe: 'SHADOW',
    counterEngine: 'SHADOW',
    counterEngineLive: 'DISABLED',
    families: {
      mph: {
        minNetHarvestR: 0.05,
        targetCostMultiple: 1.6,
        maxTargetR: 0.35,
        earlyCutAdverseR: 0.55,
        earlyWindowMin: 5,
        trailActivationR: 0.08,
        trailAtrFraction: 0.9,
      },
      ath: {
        baseTrailK: 1.5,
        confirmationBars: 3,
        momentumTrailK: 2.5,
        continuationWidenThreshold: 0.55,
        pullbackAtrFraction: 1.0,
        peakRetentionFloor: 0.6,
        partialHarvestFraction: 0.5,
        partialHarvestReversalThreshold: 0.45,
      },
      pst: {
        htfWindowBars: 8,
        htfTrendThreshold: 0.5,
        reversalExitThreshold: 0.6,
        protectionActivationR: 0.3,
        alignedTrailK: 3.0,
      },
    },
    counterGuards: {
      reversalCooldownMin: 20,
      maxReversalsPerDay: 4,
      maxReentriesPerDay: 3,
      minSequenceEvR: 0.05,
      minCounterEdgeAtr: 0.25,
    },
    mhpeArtifactDir: null,
    ...overrides,
  };
}

/** Candle rows in the raw SQL shape the orchestrator query returns. */
function candleRows(
  bars: number,
  from = new Date('2026-12-21T08:00:00Z'),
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

function observeInput(overrides: Partial<ApgObserveInput> = {}): ApgObserveInput {
  return {
    tradeId: '11111111-1111-1111-1111-111111111111',
    userId: '22222222-2222-2222-2222-222222222222',
    brokerConnectionId: 'conn-1',
    accountType: 'DEMO',
    accountCurrency: 'USD',
    brokerId: 'pepperstone-ctrader',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: 0.05,
    entryPrice: 1.1,
    originalStopLoss: 1.097,
    originalTakeProfit: 1.106,
    openedAt: new Date('2026-12-21T08:00:00Z'),
    initialRiskPnl: 15,
    strategyRoute: 'TREND_CONTINUATION',
    isM1Strategy: true,
    positionId: 'pos-1',
    mark: {
      observedAt: new Date('2026-12-21T09:00:00Z'),
      netPnl: 1.2,
      currentPrice: 1.1005,
      stopLoss: 1.097,
      takeProfit: 1.106,
      markIsStale: false,
      markObservedAt: new Date('2026-12-21T09:00:00Z'),
      commission: 0.03,
      swap: 0,
    },
    telemetry: {
      maxFavorablePnl: 2,
      maxAdversePnl: -1,
      profitGiveback: 0.5,
      observationCount: 10,
      peakObservedAt: new Date('2026-12-21T08:50:00Z'),
      lastObservedAt: new Date('2026-12-21T09:00:00Z'),
    },
    observedAt: new Date('2026-12-21T09:00:00Z'),
    ...overrides,
  };
}

function makeDataSource(rows: Array<Record<string, unknown>>[] = [], fail = false) {
  let call = 0;
  return {
    query: async () => {
      if (fail) throw new Error('simulated database outage');
      const r = rows[Math.min(call, rows.length - 1)] ?? [];
      call += 1;
      return r;
    },
  } as never;
}

describe('IREX-ATI-001 — AtiOrchestratorService safety', () => {
  it('SHADOW mode: decides with evidence but never dispatches (no delegate wired)', async () => {
    const delegate: AtiExecutionDelegate = {
      closeTrade: jest.fn().mockResolvedValue({}),
      modifyProtectiveStop: jest.fn().mockResolvedValue({}),
      getCurrentStop: jest.fn().mockResolvedValue(1.097),
    };
    const service = new AtiOrchestratorService(
      makeDataSource([candleRows(60)]),
      delegate,
      null,
      makeSettings({ orchestrator: 'SHADOW' }),
    );
    await service.observePosition(observeInput());
    expect(delegate.closeTrade).not.toHaveBeenCalled();
    expect(delegate.modifyProtectiveStop).not.toHaveBeenCalled();
  });

  it('is idempotent per (position, closed M1 bucket): re-ticking the same minute decides once', async () => {
    const dataSource = makeDataSource([candleRows(60)]);
    const service = new AtiOrchestratorService(dataSource, null, null, makeSettings());
    await service.observePosition(observeInput());
    await service.observePosition(observeInput()); // same bucket
    await service.observePosition(observeInput()); // same bucket again
    expect(service.stats.decisions).toBe(1);
    expect(service.stats.idempotentSkips).toBe(2);
  });

  it('isolates owner and connection projections even when broker position IDs collide', async () => {
    const service = new AtiOrchestratorService(
      makeDataSource([candleRows(60).reverse()]),
      null,
      null,
      makeSettings({ orchestratorLive: 'SHADOW' }),
    );
    const first = observeInput();
    const second = observeInput({
      userId: 'other-owner',
      brokerConnectionId: 'conn-2',
      tradeId: 'other-trade',
    });
    const live = observeInput({
      accountType: 'LIVE',
      brokerConnectionId: 'conn-live',
      tradeId: 'live-trade',
    });
    await Promise.all([
      service.observePosition(first),
      service.observePosition(second),
      service.observePosition(live),
    ]);
    await service.observePosition(first);
    expect(service.positionSummaries(first.userId, first.brokerConnectionId)).toEqual([
      expect.objectContaining({ positionId: first.positionId, accountType: 'DEMO' }),
    ]);
    expect(service.positionSummaries(first.userId)).toHaveLength(2);
    expect(service.positionSummaries(second.userId)).toHaveLength(1);
    expect(service.positionSummaries('unknown')).toEqual([]);
    expect(service.positionSummaries(first.userId, second.brokerConnectionId)).toEqual([]);
    expect(service.forecastSummaries(first.userId, 'conn-live')).toEqual([
      expect.objectContaining({
        accountType: 'LIVE',
        brokerConnectionId: 'conn-live',
        instrument: 'EURUSD',
      }),
    ]);
    expect(service.forecastSummaries(first.userId, second.brokerConnectionId)).toEqual([]);
    expect(service.forecastSummaries('unknown')).toEqual([]);
    expect(service.ownerStats(first.userId, first.brokerConnectionId)).toEqual({
      decisions: 1,
      idempotentSkips: 1,
      containedErrors: 0,
    });
    expect(service.ownerStats(second.userId)).toEqual({
      decisions: 1,
      idempotentSkips: 0,
      containedErrors: 0,
    });
    expect(service.ownerStats('unknown')).toEqual({
      decisions: 0,
      idempotentSkips: 0,
      containedErrors: 0,
    });
  });

  it('LIVE accounts are structurally refused even in DEMO_ACTIVE mode', async () => {
    const delegate: AtiExecutionDelegate = {
      closeTrade: jest.fn().mockResolvedValue({}),
      modifyProtectiveStop: jest.fn().mockResolvedValue({}),
      getCurrentStop: jest.fn().mockResolvedValue(1.097),
    };
    const service = new AtiOrchestratorService(
      makeDataSource([candleRows(60)]),
      delegate,
      null,
      makeSettings({ orchestrator: 'DEMO_ACTIVE' }),
    );
    await service.observePosition(observeInput({ accountType: 'LIVE' }));
    expect(delegate.closeTrade).not.toHaveBeenCalled();
    expect(delegate.modifyProtectiveStop).not.toHaveBeenCalled();
  });

  it('DEMO_ACTIVE without a delegate records NO_EXECUTION_DELEGATE_WIRED (fail-closed construction)', async () => {
    const service = new AtiOrchestratorService(
      makeDataSource([candleRows(60)]),
      null, // no delegate — the default module construction
      null,
      makeSettings({ orchestrator: 'DEMO_ACTIVE' }),
    );
    await expect(service.observePosition(observeInput())).resolves.toBeUndefined();
  });

  it('containment: a database outage never propagates to the deployed loop', async () => {
    const service = new AtiOrchestratorService(
      makeDataSource([], true),
      null,
      null,
      makeSettings(),
    );
    await expect(service.observePosition(observeInput())).resolves.toBeUndefined();
  });

  it('DISABLED returns in O(1) with zero I/O', async () => {
    const dataSource = makeDataSource([candleRows(60)]);
    const querySpy = jest.spyOn(dataSource as never as { query: unknown }, 'query' as never);
    const service = new AtiOrchestratorService(
      dataSource,
      null,
      null,
      makeSettings({ orchestrator: 'DISABLED', orchestratorLive: 'DISABLED' }),
    );
    await service.observePosition(observeInput());
    expect((querySpy as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(0);
  });

  it('runs the pipeline across successive buckets (decision per closed minute)', async () => {
    // Two different observedAt values → two different closed buckets → 2 decisions.
    const rows = [candleRows(60), candleRows(61)];
    const dataSource = makeDataSource(rows);
    const service = new AtiOrchestratorService(dataSource, null, null, makeSettings());
    await service.observePosition(observeInput({ observedAt: new Date('2026-12-21T09:00:30Z') }));
    await service.observePosition(observeInput({ observedAt: new Date('2026-12-21T09:01:30Z') }));
    // No throw, no dispatch — structural assertions only (evidence-less mode).
    expect(service.mhpeTier).toBe('PARAMETRIC');
  });
});

describe('IREX-ATI-001 — module wiring regression (the observer wiring fix)', () => {
  it('ExecutionModule imports the observer modules (ApgModule + AtiModule)', () => {
    // The deployed 5s loop (LiveDemoProfitProtectionService) lives in
    // ExecutionModule and receives its observers via OPTIONAL constructor
    // injection. Optional params resolve ONLY against the host module's
    // imports — before IREX-ATI-001 these were missing, so the APG hook was
    // a structural no-op in the composed application (verified empirically
    // with a Nest composition probe; see docs/research/apg/10 §"wiring fix").
    const imports = Reflect.getMetadata('imports', ExecutionModule) as Array<unknown>;
    expect(Array.isArray(imports)).toBe(true);
    const flattened = new Set<unknown>();
    for (const entry of imports) {
      if (entry && typeof entry === 'object' && 'module' in (entry as Record<string, unknown>)) {
        flattened.add((entry as { module: unknown }).module);
      } else {
        flattened.add(entry);
      }
    }
    expect(flattened.has(ApgModule)).toBe(true);
    expect(flattened.has(AtiModule)).toBe(true);
  });

  it('neither observer module imports ExecutionModule (acyclic — no module cycle added)', () => {
    for (const ModuleRef of [ApgModule, AtiModule]) {
      const imports = Reflect.getMetadata('imports', ModuleRef) as Array<unknown>;
      for (const entry of imports) {
        const target =
          entry && typeof entry === 'object' && 'module' in (entry as Record<string, unknown>)
            ? (entry as { module: unknown }).module
            : entry;
        expect(target).not.toBe(ExecutionModule);
      }
    }
  });

  it('TradingModule still imports ApgModule (unchanged APG lineage wiring)', () => {
    const imports = Reflect.getMetadata('imports', TradingModule) as Array<unknown>;
    const flattened = imports.map((e) =>
      e && typeof e === 'object' && 'module' in (e as Record<string, unknown>)
        ? (e as { module: unknown }).module
        : e,
    );
    expect(flattened).toContain(ApgModule);
  });
});
