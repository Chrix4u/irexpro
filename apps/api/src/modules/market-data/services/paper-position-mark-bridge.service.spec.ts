import { ConfigService } from '@nestjs/config';
import { BrokerAdapterRegistry } from '../../broker/adapters/broker-adapter.registry';
import { LivePaperMarketDataService } from '../../broker/services/live-paper-market-data.service';
import { PaperBrokerStateService } from '../../broker/services/paper-broker-state.service';
import { PaperPositionMarkBridgeService } from './paper-position-mark-bridge.service';
import { ProviderQuoteCandleStoreService } from './provider-quote-candle-store.service';

describe('PaperPositionMarkBridgeService', () => {
  function config(): ConfigService {
    return {
      get: jest.fn((key: string, fallback?: unknown) => {
        const values: Record<string, unknown> = {
          'vpsForexScanner.enabled': true,
          'vpsForexScanner.brokerConnectionId': 'paper-1',
          'multimodelBrokerExpert.sourceConnectionId': 'metaapi-1',
          METAAPI_QUOTE_COLLECTION_ENABLED: 'true',
        };
        return key in values ? values[key] : fallback;
      }),
    } as unknown as ConfigService;
  }

  function brokerAdapters(
    getOpenPositions = jest.fn().mockResolvedValue([]),
  ): BrokerAdapterRegistry {
    return {
      getAdapterForConnection: jest.fn().mockReturnValue({ getOpenPositions }),
    } as unknown as BrokerAdapterRegistry;
  }

  function executionQuote(instrument: string, observedAt = '2026-10-05T10:55:20.000Z') {
    return {
      instrument,
      bid: instrument === 'USDJPY' ? '149.1185' : '1.099995',
      ask: instrument === 'USDJPY' ? '149.1215' : '1.100005',
      spread: instrument === 'USDJPY' ? '0.003' : '0.00001',
      timestamp: new Date(observedAt),
      positiveSampleCount: 20,
      latestPositiveSampleAt: new Date(observedAt),
    };
  }

  function livePaper(updateProviderQuote = jest.fn()): LivePaperMarketDataService {
    return {
      instruments: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'],
      updateProviderQuote,
      prepareManagedGeneration: jest.fn(),
    } as unknown as LivePaperMarketDataService;
  }

  it('managed boot starts neither PAPER timer; nonowner cannot trigger side-effecting adapter reads or marks', async () => {
    const state = { load: jest.fn().mockResolvedValue({ positions: [{ instrument: 'EURUSD' }] }) };
    const store = { getLatestPositiveSpreadQuote: jest.fn().mockResolvedValue(null) };
    const getPositions = jest.fn().mockResolvedValue([]);
    const adapters = brokerAdapters(getPositions);
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(false),
      requireCurrentAccountWork: jest.fn().mockReturnValue({ generation: 1 }),
      withAccountWork: jest.fn().mockRejectedValue(new Error('not owner')),
    };
    const service = new PaperPositionMarkBridgeService(
      config(),
      state as never,
      store as never,
      livePaper(),
      adapters,
      runtime as never,
    );
    const timers = jest.spyOn(global, 'setInterval');
    try {
      service.onModuleInit();
      expect(timers).not.toHaveBeenCalled();
      await service.collectOnce();
      await service.protectOnce();
      expect(state.load).not.toHaveBeenCalled();
      expect(getPositions).not.toHaveBeenCalled();
      const cycles = service.getManagedCycles();
      expect(cycles.mark.intervalMs).toBe(5000);
      expect(cycles.protection.intervalMs).toBe(1000);
      runtime.canRunAccount.mockResolvedValue(true);
      runtime.withAccountWork.mockImplementation(async (_id, run) => run());
      await cycles.mark.run();
      await cycles.protection.run();
      expect(runtime.withAccountWork).toHaveBeenCalledWith('paper-1', expect.any(Function));
      expect(state.load).toHaveBeenCalledTimes(1);
      expect(getPositions).toHaveBeenCalledTimes(2);
    } finally {
      timers.mockRestore();
      service.onModuleDestroy();
    }
  });

  it('reapplies only fresh durable provider marks when the account returns at a new generation', async () => {
    const now = new Date('2026-10-05T10:55:30.000Z');
    const paperState = { load: jest.fn().mockResolvedValue({ positions: [] }) };
    const market = livePaper();
    const store = {
      getLatestPositiveSpreadQuote: jest
        .fn()
        .mockImplementation(async (_id, instrument) => executionQuote(instrument)),
    };
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(true),
      withAccountWork: jest.fn(async (_id, run) => run()),
      requireCurrentAccountWork: jest.fn().mockReturnValue({ generation: 1 }),
    };
    const service = new PaperPositionMarkBridgeService(
      config(),
      paperState as never,
      store as never,
      market,
      brokerAdapters(),
      runtime as never,
    );
    await service.collectOnce(now);
    await service.collectOnce(now);
    expect(market.updateProviderQuote).toHaveBeenCalledTimes(6);
    runtime.requireCurrentAccountWork.mockReturnValue({ generation: 3 });
    await service.collectOnce(now);
    expect(market.updateProviderQuote).toHaveBeenCalledTimes(12);
    expect(market.prepareManagedGeneration).toHaveBeenLastCalledWith('paper-1', 3);
  });

  it('primes executable provider quotes for all six PAPER instruments even with no open positions', async () => {
    const now = new Date('2026-10-05T10:55:30.000Z');
    const paperState = {
      load: jest.fn().mockResolvedValue({ positions: [] }),
    } as unknown as PaperBrokerStateService;
    const getLatestPositiveSpreadQuote = jest
      .fn()
      .mockImplementation(async (_connectionId: string, instrument: string) =>
        executionQuote(instrument),
      );
    const store = { getLatestPositiveSpreadQuote } as unknown as ProviderQuoteCandleStoreService;
    const updateProviderQuote = jest.fn();
    const getOpenPositions = jest.fn().mockResolvedValue([]);
    const service = new PaperPositionMarkBridgeService(
      config(),
      paperState,
      store,
      livePaper(updateProviderQuote),
      brokerAdapters(getOpenPositions),
    );

    await service.collectOnce(now);

    expect(getLatestPositiveSpreadQuote).toHaveBeenCalledTimes(6);
    expect(updateProviderQuote).toHaveBeenCalledTimes(6);
    expect(getOpenPositions).not.toHaveBeenCalled();
  });

  it('refreshes PAPER provider marks from the configured broker source when MetaAPI collection is disabled', async () => {
    const now = new Date('2026-10-05T10:55:30.000Z');
    const providerConfig = {
      get: jest.fn((key: string, fallback?: unknown) => {
        const values: Record<string, unknown> = {
          'vpsForexScanner.enabled': true,
          'vpsForexScanner.brokerConnectionId': 'paper-1',
          'multimodelBrokerExpert.sourceConnectionId': 'ctrader-1',
          METAAPI_QUOTE_COLLECTION_ENABLED: 'false',
        };
        return key in values ? values[key] : fallback;
      }),
    } as unknown as ConfigService;
    const paperState = {
      load: jest.fn().mockResolvedValue({ positions: [] }),
    } as unknown as PaperBrokerStateService;
    const getLatestPositiveSpreadQuote = jest
      .fn()
      .mockImplementation(async (_connectionId: string, instrument: string) =>
        executionQuote(instrument),
      );
    const updateProviderQuote = jest.fn();
    const service = new PaperPositionMarkBridgeService(
      providerConfig,
      paperState,
      { getLatestPositiveSpreadQuote } as unknown as ProviderQuoteCandleStoreService,
      livePaper(updateProviderQuote),
      brokerAdapters(),
    );

    await service.collectOnce(now);

    expect(getLatestPositiveSpreadQuote).toHaveBeenCalledTimes(6);
    expect(getLatestPositiveSpreadQuote).toHaveBeenCalledWith('ctrader-1', 'EURUSD', now);
    expect(updateProviderQuote).toHaveBeenCalledTimes(6);
  });

  it('deduplicates sampled provider timestamps while keeping protection heartbeat server-side', async () => {
    const now = new Date('2026-10-05T10:55:30.000Z');
    const paperState = {
      load: jest.fn().mockResolvedValue({ positions: [{ instrument: 'USDCAD' }] }),
    } as unknown as PaperBrokerStateService;
    const getLatestPositiveSpreadQuote = jest
      .fn()
      .mockImplementation(async (_connectionId: string, instrument: string) =>
        executionQuote(instrument),
      );
    const store = { getLatestPositiveSpreadQuote } as unknown as ProviderQuoteCandleStoreService;
    const updateProviderQuote = jest.fn();
    const getOpenPositions = jest.fn().mockResolvedValue([]);
    const adapters = brokerAdapters(getOpenPositions);
    const service = new PaperPositionMarkBridgeService(
      config(),
      paperState,
      store,
      livePaper(updateProviderQuote),
      adapters,
    );

    await service.collectOnce(now);
    await service.collectOnce(new Date('2026-10-05T10:55:35.000Z'));

    expect(getLatestPositiveSpreadQuote).toHaveBeenCalledTimes(12);
    expect(updateProviderQuote).toHaveBeenCalledTimes(6);
    expect(adapters.getAdapterForConnection).toHaveBeenCalledTimes(2);
    expect(getOpenPositions).toHaveBeenCalledTimes(2);
  });

  it('fails closed on stale or insufficient positive-spread evidence but still checks open-position protection', async () => {
    const paperState = {
      load: jest.fn().mockResolvedValue({ positions: [{ instrument: 'USDCAD' }] }),
    } as unknown as PaperBrokerStateService;
    const stale = executionQuote('USDCAD', '2026-10-05T10:53:00.000Z');
    stale.positiveSampleCount = 5;
    const store = {
      getLatestPositiveSpreadQuote: jest.fn().mockResolvedValue(stale),
    } as unknown as ProviderQuoteCandleStoreService;
    const updateProviderQuote = jest.fn();
    const getOpenPositions = jest.fn().mockResolvedValue([]);
    const service = new PaperPositionMarkBridgeService(
      config(),
      paperState,
      store,
      livePaper(updateProviderQuote),
      brokerAdapters(getOpenPositions),
    );

    await service.collectOnce(new Date('2026-10-05T10:55:30.000Z'));

    expect(updateProviderQuote).not.toHaveBeenCalled();
    expect(getOpenPositions).toHaveBeenCalledTimes(1);
  });

  it('runs protection independently of the 5-second provider refresh and MetaApi collection', async () => {
    const disabledProviderConfig = {
      get: jest.fn((key: string, fallback?: unknown) => {
        const values: Record<string, unknown> = {
          'vpsForexScanner.enabled': true,
          'vpsForexScanner.brokerConnectionId': 'paper-1',
          'multimodelBrokerExpert.sourceConnectionId': '',
          METAAPI_QUOTE_COLLECTION_ENABLED: 'false',
        };
        return key in values ? values[key] : fallback;
      }),
    } as unknown as ConfigService;
    const paperState = { load: jest.fn() } as unknown as PaperBrokerStateService;
    const store = {
      getLatestPositiveSpreadQuote: jest.fn(),
    } as unknown as ProviderQuoteCandleStoreService;
    const getOpenPositions = jest.fn().mockResolvedValue([]);
    const adapters = brokerAdapters(getOpenPositions);
    const service = new PaperPositionMarkBridgeService(
      disabledProviderConfig,
      paperState,
      store,
      livePaper(),
      adapters,
    );

    await service.protectOnce();

    expect(adapters.getAdapterForConnection).toHaveBeenCalledWith('paper-1', 'paper-broker');
    expect(getOpenPositions).toHaveBeenCalledTimes(1);
    expect(paperState.load).not.toHaveBeenCalled();
    expect(store.getLatestPositiveSpreadQuote).not.toHaveBeenCalled();
  });

  it('coalesces overlapping fast protection heartbeats', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getOpenPositions = jest.fn().mockImplementation(async () => pending);
    const service = new PaperPositionMarkBridgeService(
      config(),
      { load: jest.fn() } as unknown as PaperBrokerStateService,
      { getLatestPositiveSpreadQuote: jest.fn() } as unknown as ProviderQuoteCandleStoreService,
      livePaper(),
      brokerAdapters(getOpenPositions),
    );

    const first = service.protectOnce();
    const overlapping = service.protectOnce();
    expect(getOpenPositions).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([first, overlapping]);
    await service.protectOnce();
    expect(getOpenPositions).toHaveBeenCalledTimes(2);
  });

  it('schedules a 1-second protection heartbeat even when provider refresh is disabled', async () => {
    jest.useFakeTimers();
    try {
      const disabledProviderConfig = {
        get: jest.fn((key: string, fallback?: unknown) => {
          const values: Record<string, unknown> = {
            'vpsForexScanner.enabled': true,
            'vpsForexScanner.brokerConnectionId': 'paper-1',
            'multimodelBrokerExpert.sourceConnectionId': '',
            METAAPI_QUOTE_COLLECTION_ENABLED: 'false',
          };
          return key in values ? values[key] : fallback;
        }),
      } as unknown as ConfigService;
      const paperState = { load: jest.fn() } as unknown as PaperBrokerStateService;
      const store = {
        getLatestPositiveSpreadQuote: jest.fn(),
      } as unknown as ProviderQuoteCandleStoreService;
      const getOpenPositions = jest.fn().mockResolvedValue([]);
      const service = new PaperPositionMarkBridgeService(
        disabledProviderConfig,
        paperState,
        store,
        livePaper(),
        brokerAdapters(getOpenPositions),
      );

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(1_050);

      expect(getOpenPositions).toHaveBeenCalledTimes(1);
      expect(store.getLatestPositiveSpreadQuote).not.toHaveBeenCalled();
      service.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('never lets a temporary adapter/bootstrap failure stop the bridge loop', async () => {
    const paperState = {
      load: jest.fn().mockResolvedValue({ positions: [{ instrument: 'USDCAD' }] }),
    } as unknown as PaperBrokerStateService;
    const store = {
      getLatestPositiveSpreadQuote: jest
        .fn()
        .mockImplementation(async (_connectionId: string, instrument: string) =>
          executionQuote(instrument),
        ),
    } as unknown as ProviderQuoteCandleStoreService;
    const updateProviderQuote = jest.fn();
    const adapters = {
      getAdapterForConnection: jest.fn().mockReturnValue({
        getOpenPositions: jest.fn().mockRejectedValue(new Error('adapter not connected yet')),
      }),
    } as unknown as BrokerAdapterRegistry;
    const service = new PaperPositionMarkBridgeService(
      config(),
      paperState,
      store,
      livePaper(updateProviderQuote),
      adapters,
    );

    await expect(
      service.collectOnce(new Date('2026-10-05T10:55:30.000Z')),
    ).resolves.toBeUndefined();
    expect(updateProviderQuote).toHaveBeenCalledTimes(6);
  });
});
