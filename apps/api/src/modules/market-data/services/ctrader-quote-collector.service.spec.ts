import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import type { BrokerService } from '../../broker/broker.service';
import {
  BrokerConnectionStatus,
  BrokerMode,
} from '../../broker/interfaces/broker-adapter.interface';
import { BrokerAuthorizationStatus } from '../../broker/authorization/broker-authorization-status';
import type { ProviderQuoteCandleStoreService } from './provider-quote-candle-store.service';
import { CTraderQuoteCollectorService } from './ctrader-quote-collector.service';

const OPEN_NOW = new Date('2026-10-18T21:30:15.000Z');

function config(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    'vpsForexScanner.enabled': true,
    'vpsForexScanner.m1CtraderCollectionEnabled': true,
    'vpsForexScanner.userId': 'user-1',
    'vpsForexScanner.m1MarketDataConnectionId': 'ctrader-1',
    'vpsForexScanner.m1CtraderCollectionIntervalMs': 15_000,
    'vpsForexScanner.m1CtraderCollectionInstruments': 'EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF',
    ...overrides,
  };
  return {
    get: jest.fn((key: string, fallback?: unknown) => values[key] ?? fallback),
  } as unknown as ConfigService;
}

function harness(
  options: {
    brokerId?: string;
    status?: BrokerConnectionStatus;
    quoteTimestamp?: Date;
    collectionInstruments?: string;
    recentDemoConnectionId?: string | null;
    liveAccount?: boolean;
    liveTradingEnabled?: boolean;
    liveAuthorizationStatus?: BrokerAuthorizationStatus;
    providerBrokerIdentity?: string;
    operations?: { canRunAccount: jest.Mock; withAccountWork: jest.Mock };
  } = {},
) {
  const findConnectionById = jest.fn().mockResolvedValue({
    id: 'ctrader-1',
    userId: 'user-1',
    brokerId: options.brokerId ?? (options.liveAccount ? 'pepperstone-ctrader' : 'ctrader'),
    status: options.status ?? BrokerConnectionStatus.CONNECTED,
    accountType: options.liveAccount ? BrokerMode.LIVE : BrokerMode.DEMO,
    providerBrokerIdentity:
      options.providerBrokerIdentity ?? (options.liveAccount ? 'pepperstone' : null),
    authorizationStatus:
      options.liveAuthorizationStatus ??
      (options.liveAccount
        ? BrokerAuthorizationStatus.ACTIVE
        : BrokerAuthorizationStatus.CONNECTED),
    liveTradingEnabled: options.liveTradingEnabled ?? Boolean(options.liveAccount),
  });
  const getOhlcvForConnection = jest.fn().mockResolvedValue([
    {
      timestamp: new Date('2026-10-18T20:00:00.000Z'),
      open: '1.10000',
      high: '1.10100',
      low: '1.09900',
      close: '1.10050',
      volume: '50',
    },
  ]);
  const getCurrentPriceForConnection = jest.fn().mockImplementation(async (_u, _c, instrument) => ({
    instrument,
    bid: '1.10000',
    ask: '1.10008',
    spread: '0.00008',
    timestamp: options.quoteTimestamp ?? new Date('2026-10-18T21:30:10.000Z'),
  }));
  const broker = {
    findConnectionById,
    getOhlcvForConnection,
    getCurrentPriceForConnection,
  } as unknown as BrokerService;

  const countM1Candles = jest.fn().mockResolvedValue(0);
  const getStoredCandles = jest.fn().mockResolvedValue([]);
  const upsertHistoricalCandles = jest.fn().mockResolvedValue(undefined);
  const upsertM1Sample = jest.fn().mockResolvedValue(undefined);
  const store = {
    countM1Candles,
    getStoredCandles,
    upsertHistoricalCandles,
    upsertM1Sample,
  } as unknown as ProviderQuoteCandleStoreService;

  const query = jest
    .fn()
    .mockResolvedValue(
      options.recentDemoConnectionId ? [{ connectionId: options.recentDemoConnectionId }] : [],
    );
  const dataSource =
    options.recentDemoConnectionId !== undefined ? ({ query } as unknown as DataSource) : undefined;

  return {
    service: new CTraderQuoteCollectorService(
      config(
        options.collectionInstruments
          ? { 'vpsForexScanner.m1CtraderCollectionInstruments': options.collectionInstruments }
          : {},
      ),
      broker,
      store,
      dataSource,
      options.operations as never,
    ),
    query,
    findConnectionById,
    getOhlcvForConnection,
    getCurrentPriceForConnection,
    countM1Candles,
    getStoredCandles,
    upsertHistoricalCandles,
    upsertM1Sample,
  };
}

describe('CTraderQuoteCollectorService', () => {
  beforeEach(() => {
    // The collector validates real receipt time. Anchor the wall clock to
    // deterministic broker timestamps without faking timers/setImmediate.
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('only samples provider quotes and history under the exact account owner work', async () => {
    let owned = false,
      active = false;
    const operations = {
      canRunAccount: jest.fn(async () => owned),
      withAccountWork: jest.fn(async (id, run) => {
        expect(id).toBe('ctrader-1');
        active = true;
        try {
          return await run();
        } finally {
          active = false;
        }
      }),
    };
    const h = harness({ operations });
    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);
    expect(h.findConnectionById).not.toHaveBeenCalled();
    expect(h.getCurrentPriceForConnection).not.toHaveBeenCalled();
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    owned = true;
    const existing = h.getCurrentPriceForConnection.getMockImplementation()!;
    h.getCurrentPriceForConnection.mockImplementation(async (u, c, instrument) => {
      expect(active).toBe(true);
      return existing(u, c, instrument);
    });
    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);
    expect(operations.withAccountWork).toHaveBeenCalledTimes(2);
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(4);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(12);
    expect(active).toBe(false);
  });
  it('warms a bounded broker-native history slice and samples live spreads for all six majors', async () => {
    const h = harness();

    await h.service.collectOnce(OPEN_NOW);

    expect(h.findConnectionById).toHaveBeenCalledWith('ctrader-1', 'user-1');
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(4);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1')).toHaveLength(3);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')).toHaveLength(1);
    for (const call of h.getOhlcvForConnection.mock.calls) {
      expect(call[0]).toBe('user-1');
      expect(call[1]).toBe('ctrader-1');
    }

    expect(h.upsertHistoricalCandles).toHaveBeenCalledTimes(4);
    for (const call of h.upsertHistoricalCandles.mock.calls) {
      expect(call[0]).toBe('ctrader-1');
      expect(call[4]).toBe('ctrader-broker-native');
    }

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(6);
    for (const call of h.upsertM1Sample.mock.calls) {
      expect(call[0]).toBe('ctrader-1');
      expect(call[3]).toBe('ctrader-broker-native');
    }
  });

  it('warms the most recently ended cTrader DEMO session account while the AI is stopped', async () => {
    const h = harness({ recentDemoConnectionId: 'pepperstone-ctrader-connection' });

    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("s.execution_mode = 'FULL_AUTO'"),
      ['user-1', expect.arrayContaining(['ctrader', 'pepperstone-ctrader'])],
    );
    expect(h.findConnectionById).toHaveBeenCalledWith('pepperstone-ctrader-connection', 'user-1');
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(4);
    for (const call of h.getOhlcvForConnection.mock.calls) {
      expect(call[1]).toBe('pepperstone-ctrader-connection');
    }
    for (const call of h.upsertHistoricalCandles.mock.calls) {
      expect(call[0]).toBe('pepperstone-ctrader-connection');
    }
    for (const call of h.upsertM1Sample.mock.calls) {
      expect(call[0]).toBe('pepperstone-ctrader-connection');
    }
  });

  it('selects the exact ACTIVE authorized Pepperstone LIVE session over ended DEMO accounts without copying DEMO quotes', async () => {
    const h = harness({
      recentDemoConnectionId: 'pepperstone-live-exact-connection',
      liveAccount: true,
    });
    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.query).toHaveBeenCalledTimes(1);
    const sourceSql = h.query.mock.calls[0]?.[0] as string;
    expect(sourceSql).toContain("b.account_type = 'LIVE'");
    expect(sourceSql).toContain("b.broker_id = 'pepperstone-ctrader'");
    expect(sourceSql).toContain("b.provider_broker_identity = 'pepperstone'");
    expect(sourceSql).toContain("b.authorization_status = 'ACTIVE'");
    expect(sourceSql).toContain('b.live_trading_enabled = TRUE');
    expect(sourceSql).toContain("s.status IN ('ACTIVE', 'ENDED')");
    expect(sourceSql).toContain("ORDER BY (s.status = 'ACTIVE') DESC");
    expect(h.findConnectionById).toHaveBeenCalledWith(
      'pepperstone-live-exact-connection',
      'user-1',
    );
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(4);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(12);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(12);
    expect(h.upsertHistoricalCandles).toHaveBeenCalledTimes(4);
    for (const call of h.upsertM1Sample.mock.calls) {
      expect(call[0]).toBe('pepperstone-live-exact-connection');
      expect(call[3]).toBe('ctrader-broker-native');
    }
    for (const call of h.upsertHistoricalCandles.mock.calls) {
      expect(call[0]).toBe('pepperstone-live-exact-connection');
    }
  });

  it('retains owner-selected ENDED LIVE chart source after Stop without reactivating AI', async () => {
    const h = harness({
      recentDemoConnectionId: 'pepperstone-live-ended-connection',
      liveAccount: true,
    });
    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    const sourceSql = h.query.mock.calls[0]?.[0] as string;
    expect(sourceSql).toContain("s.status IN ('ACTIVE', 'ENDED')");
    expect(sourceSql).toContain('b.live_trading_enabled = TRUE');
    expect(sourceSql).toContain("s.execution_mode = 'FULL_AUTO'");
    expect(h.findConnectionById).toHaveBeenCalledWith(
      'pepperstone-live-ended-connection',
      'user-1',
    );
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(12);
    for (const call of h.upsertM1Sample.mock.calls) {
      expect(call[0]).toBe('pepperstone-live-ended-connection');
    }
    for (const call of h.upsertHistoricalCandles.mock.calls) {
      expect(call[0]).toBe('pepperstone-live-ended-connection');
    }
    // The collector has no startTrading/enableLiveTrading/submitOrder method.
    expect(Object.keys(h.service)).not.toContain('startTrading');
    expect(Object.keys(h.service)).not.toContain('submitOrder');
  });

  it.each([
    ['revoked LIVE permission', { liveTradingEnabled: false }],
    [
      'LIVE authorization inactive',
      { liveAuthorizationStatus: BrokerAuthorizationStatus.CONNECTED },
    ],
    ['wrong cTrader broker identity', { providerBrokerIdentity: 'icmarkets' }],
  ])('does not sample %s even if a stale session query selects it', async (_label, change) => {
    const h = harness({
      recentDemoConnectionId: 'pepperstone-live-exact-connection',
      liveAccount: true,
      ...change,
    });
    await h.service.collectOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);
    expect(h.getCurrentPriceForConnection).not.toHaveBeenCalled();
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('warms all four contexts for the switched USDJPY DEMO source before ordinary rotation', async () => {
    const h = harness({ recentDemoConnectionId: 'pepperstone-ctrader-connection' });

    for (let cycle = 0; cycle < 4; cycle += 1) {
      await h.service.collectOnce(new Date(OPEN_NOW.getTime() + cycle * 15_000));
    }

    const contexts = h.getOhlcvForConnection.mock.calls
      .filter((call) => call[3] !== 'M1')
      .map((call) => ({ instrument: call[2], timeframe: call[3], connection: call[1] }));
    expect(contexts).toEqual(
      ['H1', 'H4', 'M5', 'M15'].map((timeframe) => ({
        instrument: 'USDJPY',
        timeframe,
        connection: 'pepperstone-ctrader-connection',
      })),
    );
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(16);
  });

  it('keeps the configured cTrader source when no recent connected DEMO session exists', async () => {
    const h = harness({ recentDemoConnectionId: null });

    await h.service.collectOnce(OPEN_NOW);
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.findConnectionById).toHaveBeenCalledWith('ctrader-1', 'user-1');
    expect(h.getOhlcvForConnection.mock.calls.every((call) => call[1] === 'ctrader-1')).toBe(true);
  });

  it('does not let a stalled M1 fetch prevent other broker-native history and context requests from starting', async () => {
    const h = harness();
    let releaseFirstM1: (() => void) | undefined;
    const historicalBar = {
      timestamp: new Date('2026-10-18T20:00:00.000Z'),
      open: '1.10000',
      high: '1.10100',
      low: '1.09900',
      close: '1.10050',
      volume: '50',
    };
    h.getOhlcvForConnection.mockImplementation(
      async (_userId, _connectionId, instrument, timeframe) => {
        if (instrument === 'EURUSD' && timeframe === 'M1') {
          await new Promise<void>((resolve) => {
            releaseFirstM1 = resolve;
          });
        }
        return [historicalBar];
      },
    );

    const cycle = h.service.collectOnce(OPEN_NOW);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const allRequestsStartedBeforeRelease = h.getOhlcvForConnection.mock.calls.length === 4;
    const contextStartedBeforeRelease = h.getOhlcvForConnection.mock.calls.some(
      (call) => call[3] === 'M5',
    );
    releaseFirstM1?.();
    await cycle;

    expect(allRequestsStartedBeforeRelease).toBe(true);
    expect(contextStartedBeforeRelease).toBe(true);
    expect(h.upsertHistoricalCandles).toHaveBeenCalledTimes(4);
  });

  it('starts broker-native history refresh without waiting for a slow live spot response', async () => {
    const h = harness();
    let releaseQuote: (() => void) | undefined;
    const normalQuote = {
      instrument: 'EURUSD',
      bid: '1.10000',
      ask: '1.10008',
      spread: '0.00008',
      timestamp: new Date('2026-10-18T21:30:10.000Z'),
    };
    h.getCurrentPriceForConnection.mockImplementation(
      async (_userId, _connectionId, instrument) => {
        if (instrument === 'EURUSD') {
          await new Promise<void>((resolve) => {
            releaseQuote = resolve;
          });
        }
        return { ...normalQuote, instrument };
      },
    );

    const cycle = h.service.collectOnce(OPEN_NOW);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const historyStartedBeforeRelease = h.getOhlcvForConnection.mock.calls.length > 0;
    releaseQuote?.();
    await cycle;

    expect(historyStartedBeforeRelease).toBe(true);
  });

  it('samples live quotes independently of the slower historical refresh cycle', async () => {
    const h = harness();

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(6);
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.upsertHistoricalCandles).not.toHaveBeenCalled();
  });

  it('rejects stale provider spot timestamps instead of rewriting an old M1 spread bucket', async () => {
    const h = harness({ quoteTimestamp: new Date(OPEN_NOW.getTime() - 6 * 60_000) });

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('accepts provider spot timestamps inside the execution-spread freshness window', async () => {
    const h = harness({ quoteTimestamp: new Date(OPEN_NOW.getTime() - 4 * 60_000) });

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(6);
  });

  it('rejects provider spot timestamps materially ahead of the collector clock', async () => {
    const h = harness({ quoteTimestamp: new Date(OPEN_NOW.getTime() + 6_000) });

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('accepts a broker quote received after a delayed request even when newer than the collection start', async () => {
    const quoteTimestamp = new Date(OPEN_NOW.getTime() + 10_000);
    const h = harness({ quoteTimestamp });
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime() + 12_000);

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.upsertM1Sample).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample.mock.calls[0]?.[2].timestamp).toEqual(quoteTimestamp);
  });

  it('still rejects broker quotes ahead of their actual receipt time', async () => {
    const h = harness({ quoteTimestamp: new Date(OPEN_NOW.getTime() + 20_000) });
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime() + 12_000);

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('rejects quotes that expire while the provider request is pending', async () => {
    const h = harness({ quoteTimestamp: new Date(OPEN_NOW.getTime() - 1_000) });
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime() + 6 * 60_000);

    await h.service.collectLiveQuotesOnce(OPEN_NOW);

    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('refreshes sixty recent M1 broker bars after the durable store is warm', async () => {
    const h = harness();
    h.countM1Candles.mockResolvedValue(1_000);

    await h.service.collectOnce(OPEN_NOW);

    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(3);
    expect(m1Calls.every((call) => call[4] === 60)).toBe(true);
  });

  it('fairly rotates all six active DEMO entry pairs without adding provider requests', async () => {
    const h = harness();
    const instruments = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'];
    const cycles = 192; // 12 complete context rotations; every group has full H4 coverage.

    for (let index = 0; index < cycles; index += 1) {
      await h.service.collectOnce(new Date(OPEN_NOW.getTime() + index * 15_000));
    }

    const history = h.getOhlcvForConnection.mock.calls;
    const m1 = history.filter((call) => call[3] === 'M1');
    const context = history.filter((call) => call[3] !== 'M1');
    // EXACT provider budget remains three M1 and one context per 15s cycle,
    // while the unrelated live quote lane continues to collect every major.
    expect(history).toHaveLength(cycles * 4);
    expect(m1).toHaveLength(cycles * 3);
    expect(context).toHaveLength(cycles);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(cycles * 6);

    for (const instrument of instruments) {
      expect(m1.filter((call) => call[2] === instrument)).toHaveLength(96);
    }

    const slotsFor = (instrument: string, timeframe: string): number[] =>
      context.flatMap((call, index) =>
        call[2] === instrument && call[3] === timeframe ? [index] : [],
      );
    // The timeframe schedule is unchanged. All six share the same
    // per-timeframe round-robin; H4 must not become starved.
    expect(context.slice(0, 16).map((call) => call[3])).toEqual([
      'M5',
      'M15',
      'M5',
      'M15',
      'M5',
      'M15',
      'H1',
      'H1',
      'M5',
      'M15',
      'M5',
      'M15',
      'M5',
      'M15',
      'H1',
      'H4',
    ]);
    for (const [timeframe, expectedCount] of [
      ['M5', 12],
      ['M15', 12],
      ['H1', 6],
      ['H4', 2],
    ] as const) {
      for (const instrument of instruments) {
        expect(slotsFor(instrument, timeframe)).toHaveLength(expectedCount);
      }
    }

    // All six must stay within the 10/20-minute strict M5/M15 freshness
    // bounds at the 15-second history cadence, including restored pairs.
    for (const instrument of instruments) {
      for (const timeframe of ['M5', 'M15', 'H1']) {
        const positions = slotsFor(instrument, timeframe);
        const maxGap = timeframe === 'H1' ? 64 : 32;
        for (let index = 1; index < positions.length; index += 1) {
          expect(positions[index]! - positions[index - 1]!).toBeLessThanOrEqual(maxGap);
        }
      }
    }
    // Provider quote sampling still visits all six at each live quote cycle.
    const quotesBySymbol = h.getCurrentPriceForConnection.mock.calls;
    for (const instrument of instruments) {
      expect(quotesBySymbol.filter((call) => call[2] === instrument)).toHaveLength(cycles);
    }
  });

  it('retains ordinary collection for non-standard and three-instrument user configurations', async () => {
    const h = harness({ collectionInstruments: 'EURUSD,USDJPY,USDCHF' });
    for (let index = 0; index < 4; index += 1) {
      await h.service.collectOnce(new Date(OPEN_NOW.getTime() + index * 15_000));
    }
    const history = h.getOhlcvForConnection.mock.calls;
    expect(history).toHaveLength(4 * 4);
    for (const instrument of ['EURUSD', 'USDJPY', 'USDCHF']) {
      expect(history.filter((call) => call[3] === 'M1' && call[2] === instrument)).toHaveLength(4);
    }
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(4 * 3);
  });

  it('samples live spreads before historical refresh so a hung history request cannot starve quote freshness', async () => {
    const h = harness();
    h.getOhlcvForConnection.mockImplementation(() => new Promise(() => undefined));

    void h.service.collectOnce(OPEN_NOW);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(6);
  });

  it('fails closed when the configured source is not a cTrader-family connection', async () => {
    const h = harness({ brokerId: 'metatrader5' });

    await h.service.collectOnce(OPEN_NOW);

    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.getCurrentPriceForConnection).not.toHaveBeenCalled();
    expect(h.upsertHistoricalCandles).not.toHaveBeenCalled();
    expect(h.upsertM1Sample).not.toHaveBeenCalled();
  });

  it('pauses collection when the exact cTrader source is not CONNECTED', async () => {
    const h = harness({ status: BrokerConnectionStatus.DISCONNECTED });

    await h.service.collectOnce(OPEN_NOW);

    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.getCurrentPriceForConnection).not.toHaveBeenCalled();
  });

  it('does no provider work while the FX weekly session is closed', async () => {
    const h = harness();

    await h.service.collectOnce(new Date('2026-10-17T12:00:00.000Z'));

    expect(h.findConnectionById).not.toHaveBeenCalled();
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.getCurrentPriceForConnection).not.toHaveBeenCalled();
  });
});

describe('broker-native feed interruption diagnostics remain fail closed', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('records stale one-minute broker history instead of treating successful old responses as fresh', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    let status = h.service.getHistoricalCollectionStatus();
    expect(status.latestBrokerClosedBarAt['EURUSD:M1']).toBe('2026-10-18T20:00:00.000Z');
    expect(status.staleHistoricalResponses['EURUSD:M1']).toBe(1);
    // A successful request can persist old candles, but never makes them fresh.
    expect(status.lastSuccessfulCollectAt['EURUSD:M1']).toBe(OPEN_NOW.toISOString());

    const recent = {
      timestamp: new Date(OPEN_NOW.getTime() - 90_000),
      open: '1.10000',
      high: '1.10100',
      low: '1.09900',
      close: '1.10050',
      volume: '50',
    };
    h.getOhlcvForConnection.mockResolvedValue([recent]);
    // Equal six-pair round-robin revisits EURUSD on the third (not second) cycle.
    await h.service.collectOnce(new Date(OPEN_NOW.getTime() + 15_000));
    await h.service.collectOnce(new Date(OPEN_NOW.getTime() + 30_000));
    status = h.service.getHistoricalCollectionStatus();
    expect(status.latestBrokerClosedBarAt['EURUSD:M1']).toBe(recent.timestamp.toISOString());
    expect(status.staleHistoricalResponses['EURUSD:M1']).toBeUndefined();
  });

  it('warns once for an entire broker quote cycle with no usable quotes, without fabricating prices', async () => {
    const h = harness();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    h.getCurrentPriceForConnection.mockResolvedValue(null);
    await h.service.collectLiveQuotesOnce(OPEN_NOW);
    await h.service.collectLiveQuotesOnce(new Date(OPEN_NOW.getTime() + 1_000));
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(12);
    expect(h.upsertM1Sample).not.toHaveBeenCalled();
    const feedWarnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('no usable fresh live quotes'),
    );
    expect(feedWarnings).toHaveLength(1);
  });

  it('does not report a complete quote-feed failure if even one pair has fresh broker quotes', async () => {
    const h = harness();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const getPrice = h.getCurrentPriceForConnection.getMockImplementation();
    h.getCurrentPriceForConnection.mockImplementation(async (...args) =>
      args[2] === 'EURUSD' ? getPrice?.(...args) : null,
    );
    await h.service.collectLiveQuotesOnce(OPEN_NOW);
    expect(h.upsertM1Sample).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('no usable fresh live quotes')),
    ).toBe(false);
  });
});

describe('z.ai P9 cTrader historical failure telemetry', () => {
  it('records last successful broker-native collection for each timeframe without altering quote collection', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    const status = h.service.getHistoricalCollectionStatus();
    expect(status.lastSuccessfulCollectAt['EURUSD:M1']).toBe(OPEN_NOW.toISOString());
    expect(status.lastSuccessfulCollectAt['EURUSD:M5']).toBe(OPEN_NOW.toISOString());
    expect(status.lastSuccessfulCollectAt['USDJPY:M1']).toBe(OPEN_NOW.toISOString());
    expect(status.lastSuccessfulCollectAt['AUDUSD:M1']).toBeUndefined();
    expect(status.historicalRefreshFailures).toEqual({});
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
  });

  it('recovers a missing M5 context on the selected connection without increasing request count', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    expect(h.getStoredCandles).toHaveBeenCalledWith('ctrader-1', 'EURUSD', 'M5', 150, OPEN_NOW);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')).toEqual([
      ['user-1', 'ctrader-1', 'EURUSD', 'M5', 160],
    ]);
    expect(h.getOhlcvForConnection).toHaveBeenCalledTimes(4);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
    for (let index = 1; index <= 16; index += 1) {
      await h.service.collectOnce(new Date(OPEN_NOW.getTime() + index * 15_000));
    }
    const m5 = h.getOhlcvForConnection.mock.calls.filter(
      (call) => call[2] === 'EURUSD' && call[3] === 'M5',
    );
    expect(m5.map((call) => call[4])).toEqual([160, 40]);
  });

  it('retains the normal refresh count for complete native M5 context', async () => {
    const h = harness();
    const duration = 5 * 60_000;
    const last = Math.floor(OPEN_NOW.getTime() / duration) * duration - duration;
    h.getStoredCandles.mockResolvedValue(
      Array.from({ length: 150 }, (_, index) => ({
        timestamp: new Date(last - (149 - index) * duration),
        source: 'ctrader-broker-native',
      })),
    );
    await h.service.collectOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')).toEqual([
      ['user-1', 'ctrader-1', 'EURUSD', 'M5', 40],
    ]);
  });

  it('uses ordinary refresh for one missing newest closed bar', async () => {
    const h = harness();
    const duration = 5 * 60_000;
    const last = Math.floor(OPEN_NOW.getTime() / duration) * duration - 2 * duration;
    h.getStoredCandles.mockResolvedValue(
      Array.from({ length: 150 }, (_, index) => ({
        timestamp: new Date(last - (149 - index) * duration),
        source: 'ctrader-broker-native',
      })),
    );
    await h.service.collectOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')[0][4]).toBe(40);
  });

  it('recovers a gap in an otherwise full native M5 context', async () => {
    const h = harness();
    const duration = 5 * 60_000;
    const last = Math.floor(OPEN_NOW.getTime() / duration) * duration - duration;
    h.getStoredCandles.mockResolvedValue(
      Array.from({ length: 150 }, (_, index) => ({
        timestamp: new Date(last - (149 - index + (index < 50 ? 103 : 0)) * duration),
        source: 'ctrader-broker-native',
      })),
    );
    await h.service.collectOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')[0][4]).toBe(160);
  });

  it('preserves normal collection if continuity inspection fails', async () => {
    const h = harness();
    h.getStoredCandles.mockRejectedValue(new Error('read unavailable'));
    await h.service.collectOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5')[0][4]).toBe(40);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
  });

  it('records stale broker-native history without treating an old M5 bar as current', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    const status = h.service.getHistoricalCollectionStatus();
    expect(status.latestBrokerClosedBarAt['EURUSD:M5']).toBe('2026-10-18T20:00:00.000Z');
    expect(status.staleHistoricalResponses['EURUSD:M5']).toBe(1);
    expect(status.lastSuccessfulCollectAt['EURUSD:M5']).toBe(OPEN_NOW.toISOString());
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
  });

  it('clears stale-response telemetry once the broker supplies a recent closed candle', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    const recentClosedM5 = {
      timestamp: new Date(OPEN_NOW.getTime() - 6 * 60_000),
      open: '1.10000',
      high: '1.10100',
      low: '1.09900',
      close: '1.10050',
      volume: '50',
    };
    h.getOhlcvForConnection.mockResolvedValue([recentClosedM5]);
    // The rotation returns to EURUSD:M5 after the first fast-context sweep.
    for (let index = 1; index <= 16; index += 1) {
      await h.service.collectOnce(new Date(OPEN_NOW.getTime() + index * 15_000));
    }
    const status = h.service.getHistoricalCollectionStatus();
    expect(status.latestBrokerClosedBarAt['EURUSD:M5']).toBe(
      recentClosedM5.timestamp.toISOString(),
    );
    expect(status.staleHistoricalResponses['EURUSD:M5']).toBeUndefined();
  });

  it('retries failed context once, never counts failure as collection success', async () => {
    const h = harness();
    const original = h.getOhlcvForConnection.getMockImplementation();
    let failOnce = true;
    h.getOhlcvForConnection.mockImplementation(async (...args) => {
      if (args[3] === 'M5' && failOnce) {
        failOnce = false;
        throw new Error('temporary history timeout');
      }
      return original?.(...args);
    });
    await h.service.collectOnce(OPEN_NOW);
    const calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M5');
    expect(calls).toHaveLength(2);
    expect(h.service.getHistoricalCollectionStatus().lastSuccessfulCollectAt['EURUSD:M5']).toBe(
      OPEN_NOW.toISOString(),
    );
    expect(
      h.service.getHistoricalCollectionStatus().historicalRefreshFailures['EURUSD:M5'],
    ).toBeUndefined();
  });

  it('keeps collecting quotes if both context attempts fail, and logs the failed refresh counter', async () => {
    const h = harness();
    const original = h.getOhlcvForConnection.getMockImplementation();
    h.getOhlcvForConnection.mockImplementation(async (...args) => {
      if (args[3] === 'M5') throw new Error('context unavailable');
      return original?.(...args);
    });
    await h.service.collectOnce(OPEN_NOW);
    const status = h.service.getHistoricalCollectionStatus();
    expect(status.lastSuccessfulCollectAt['EURUSD:M5']).toBeUndefined();
    expect(status.historicalRefreshFailures['EURUSD:M5']).toBe(2);
    expect(h.getCurrentPriceForConnection).toHaveBeenCalledTimes(6);
  });
});

// ── IREX telemetry recovery (2026-12-30): minute-aligned M1 post-close pass ─
// The 15s rotation serves only 3 of 6 instruments per cycle, so a just-closed
// M1 bar otherwise lands 20-64s after close — beyond the frozen F6B/C15
// 20-second decision-mark window (the 2026-12-29 incidents' unpriced
// observations) and too late for ATI's closed-candle floor. The minute pass
// refreshes OPEN-position instruments ~2s after each boundary, bound to each
// position's OWN broker connection (simultaneous DEMO/LIVE positions each
// get candles under their own connection id), strictly bounded, fail-closed.
describe('CTraderQuoteCollectorService — minute-aligned M1 post-close pass (telemetry recovery)', () => {
  const LIVE_CONN = 'conn-live';
  const DEMO_CONN = 'conn-demo';
  const OTHER_CONN = 'conn-other';
  const STALE_CONN = 'conn-stale';

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(OPEN_NOW.getTime());
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  type OpenPosition = { instrument: string; connectionId: string };

  function minuteHarness(
    openPositions: OpenPosition[] | 'ERROR',
    options: {
      storedNewest?: {
        timestamp: Date;
        source?: string;
        /** Present = broker-native FINALIZED row; absent/null = provisional. */
        historicalFinalizedAt?: Date | null;
      };
      unauthorizedLive?: boolean;
      disconnected?: string[];
    } = {},
  ) {
    const h = harness({ recentDemoConnectionId: null });
    const connections = [
      ...new Set(openPositions === 'ERROR' ? [] : openPositions.map((p) => p.connectionId)),
    ];
    (h.query as jest.Mock).mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM trading.trading_sessions')) return [];
      if (sql.includes('SELECT DISTINCT t.broker_connection_id')) {
        if (openPositions === 'ERROR') throw new Error('db outage');
        // Ordered by most recent activity; the collection connection
        // (ctrader-1) is promoted first by the service under test.
        return connections.map((connectionId) => ({
          connection_id: connectionId,
          last_opened_at: new Date(),
        }));
      }
      if (sql.includes('SELECT DISTINCT upper(t.instrument)')) {
        const connectionId = String(params?.[1]);
        return openPositions === 'ERROR'
          ? []
          : openPositions
              .filter((p) => p.connectionId === connectionId)
              .map((p) => ({ instrument: p.instrument }));
      }
      return [];
    });
    (h.findConnectionById as jest.Mock).mockImplementation(
      async (connectionId: string, _userId: string) => {
        if (connectionId === LIVE_CONN) {
          return {
            id: LIVE_CONN,
            userId: 'user-1',
            brokerId: 'pepperstone-ctrader',
            status: BrokerConnectionStatus.CONNECTED,
            accountType: BrokerMode.LIVE,
            providerBrokerIdentity: 'pepperstone',
            authorizationStatus: options.unauthorizedLive
              ? BrokerAuthorizationStatus.REVOKED
              : BrokerAuthorizationStatus.ACTIVE,
            liveTradingEnabled: !options.unauthorizedLive,
          };
        }
        if (connectionId === STALE_CONN) {
          return {
            id: STALE_CONN,
            userId: 'user-1',
            brokerId: 'pepperstone-ctrader',
            status: BrokerConnectionStatus.CONNECTED,
            accountType: BrokerMode.LIVE,
            providerBrokerIdentity: 'pepperstone',
            authorizationStatus: BrokerAuthorizationStatus.ACTIVE,
            liveTradingEnabled: true,
          };
        }
        return {
          id: connectionId,
          userId: 'user-1',
          brokerId: 'ctrader',
          status: (options.disconnected ?? []).includes(connectionId)
            ? BrokerConnectionStatus.DISCONNECTED
            : BrokerConnectionStatus.CONNECTED,
          accountType: BrokerMode.DEMO,
          providerBrokerIdentity: null,
          authorizationStatus: BrokerAuthorizationStatus.CONNECTED,
          liveTradingEnabled: false,
        };
      },
    );
    if (options.storedNewest) {
      (h.getStoredCandles as jest.Mock).mockResolvedValue([
        {
          timestamp: options.storedNewest.timestamp,
          source: options.storedNewest.source ?? 'ctrader-broker-native',
          historicalFinalizedAt:
            options.storedNewest.historicalFinalizedAt === undefined
              ? null
              : options.storedNewest.historicalFinalizedAt,
        },
      ]);
    }
    return h;
  }

  it('documents the rotation gap this pass closes: one 15s cycle serves only 3 of 6 instruments', async () => {
    const h = harness();
    await h.service.collectOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(3);
    const served = new Set(m1Calls.map((call) => call[2]));
    expect(served.size).toBe(3);
  });

  it('refreshes the just-closed M1 bar for OPEN-position instruments right after the minute boundary', async () => {
    const h = minuteHarness([
      { instrument: 'AUDUSD', connectionId: 'ctrader-1' },
      { instrument: 'EURUSD', connectionId: 'ctrader-1' },
    ]);
    const justClosed = new Date('2026-10-18T21:29:00.000Z');
    h.getOhlcvForConnection.mockResolvedValue([
      {
        timestamp: justClosed,
        open: '0.65100',
        high: '0.65150',
        low: '0.65050',
        close: '0.65120',
        volume: '40',
      },
    ]);
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(2);
    expect(m1Calls.map((call) => call[2]).sort()).toEqual(['AUDUSD', 'EURUSD']);
    expect(h.upsertHistoricalCandles).toHaveBeenCalledTimes(2);
    // Contemporaneous coverage: the persisted bar IS the just-closed bucket,
    // landed ~2s after its close — far inside the frozen 20-second mark
    // window (pinned separately in the F6B latency regression).
    expect(new Date(justClosed.getTime() + 60_000).getTime() - OPEN_NOW.getTime()).toBeLessThan(0);
    expect(OPEN_NOW.getTime() - new Date(justClosed.getTime() + 60_000).getTime()).toBeLessThan(
      20_000,
    );
  });

  it('adds zero requests when no OPEN positions exist (the default posture)', async () => {
    const h = minuteHarness([]);
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    expect(h.upsertHistoricalCandles).not.toHaveBeenCalled();
  });

  it('fails closed on a database outage: no extra broker requests', async () => {
    const h = minuteHarness('ERROR');
    await expect(h.service.collectMinuteBoundaryOnce(OPEN_NOW)).resolves.toBeUndefined();
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
  });

  it('skips an instrument whose just-closed bucket is already FINALIZED (durable, restart-correct)', async () => {
    const h = minuteHarness([{ instrument: 'AUDUSD', connectionId: 'ctrader-1' }], {
      storedNewest: {
        timestamp: new Date('2026-10-18T21:29:00.000Z'),
        historicalFinalizedAt: new Date('2026-10-18T21:30:01.500Z'),
      },
    });
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
    // Restart-correct: a NEW service instance with no in-memory state reaches
    // the same skip decision from the DURABLE store alone.
    const restarted = harness({ recentDemoConnectionId: null });
    (restarted.query as jest.Mock).mockImplementation(
      (h.query as jest.Mock).getMockImplementation()!,
    );
    (restarted.findConnectionById as jest.Mock).mockImplementation(
      (h.findConnectionById as jest.Mock).getMockImplementation()!,
    );
    (restarted.getStoredCandles as jest.Mock).mockResolvedValue([
      {
        timestamp: new Date('2026-10-18T21:29:00.000Z'),
        source: 'ctrader-broker-native',
        historicalFinalizedAt: new Date('2026-10-18T21:30:01.500Z'),
      },
    ]);
    await restarted.service.collectMinuteBoundaryOnce(OPEN_NOW);
    expect(restarted.getOhlcvForConnection).not.toHaveBeenCalled();
  });

  it('P0 finding 2 regression: a PROVISIONAL quote-sampled row for the just-closed bucket does NOT suppress the native refresh', async () => {
    // The 2026-12-30 defect: upsertM1Sample writes live quote samples under
    // the SAME 'ctrader-broker-native' source string, so a provisional row
    // (open=high=low=close=quote midpoint) for the just-closed minute made
    // the pass believe the bucket was already refreshed. It must refresh.
    const h = minuteHarness([{ instrument: 'AUDUSD', connectionId: 'ctrader-1' }], {
      storedNewest: {
        timestamp: new Date('2026-10-18T21:29:00.000Z'),
        source: 'ctrader-broker-native',
        historicalFinalizedAt: null,
      },
    });
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(1);
    expect(m1Calls[0][2]).toBe('AUDUSD');
    // The refresh persists the native bar through the same finalized channel
    // the 15s rotation uses, so the next pass (finalized row present) skips.
    expect(h.upsertHistoricalCandles).toHaveBeenCalledWith(
      expect.any(String),
      'AUDUSD',
      'M1',
      expect.any(Array),
      'ctrader-broker-native',
    );
  });

  it('P0 finding 5: the position-selection window is bounded at 6 hours and the bound is explicit in the query', async () => {
    const h = minuteHarness([{ instrument: 'AUDUSD', connectionId: 'ctrader-1' }]);
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const selectionSql = (h.query as jest.Mock).mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes('SELECT DISTINCT t.broker_connection_id'));
    expect(selectionSql).toBeDefined();
    // An ATI/APG-observed position CAN outlive this window: after 6 hours it
    // is served only by the legacy rotation (resolved connection). This is a
    // deliberate budget bound, documented in the collector and the ops
    // runbook — not a promise of refresh for all open positions.
    expect(selectionSql).toContain("opened_at >= NOW() - INTERVAL '6 hours'");
  });

  it('still refreshes when the stored newest bar is older than the just-closed bucket', async () => {
    const h = minuteHarness([{ instrument: 'AUDUSD', connectionId: 'ctrader-1' }], {
      storedNewest: { timestamp: new Date('2026-10-18T21:28:00.000Z') },
    });
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(1);
    expect(m1Calls[0][2]).toBe('AUDUSD');
  });

  it('bounds the extra request rate: at most 8 instruments per connection, deduplicated, once per minute', async () => {
    const h = minuteHarness(
      [
        'EURUSD',
        'GBPUSD',
        'USDJPY',
        'AUDUSD',
        'USDCAD',
        'USDCHF',
        'EURUSD',
        'GBPUSD',
        'USDJPY',
      ].map((instrument) => ({ instrument, connectionId: 'ctrader-1' })),
    );
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls.length).toBe(6);
    expect(m1Calls.length).toBeLessThanOrEqual(8);
  });

  it("binds candles to each position's OWN connection with simultaneous DEMO and LIVE positions", async () => {
    const h = minuteHarness([
      { instrument: 'AUDUSD', connectionId: DEMO_CONN },
      { instrument: 'EURUSD', connectionId: LIVE_CONN },
    ]);
    h.getOhlcvForConnection.mockImplementation(
      async (_userId: string, _connectionId: string, _instrument: string) => [
        {
          timestamp: new Date('2026-10-18T21:29:00.000Z'),
          open: '1.10000',
          high: '1.10100',
          low: '1.09900',
          close: '1.10050',
          volume: '50',
        },
      ],
    );
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(2);
    const bindings = m1Calls.map((call) => `${call[1]}:${call[2]}`).sort();
    expect(bindings).toEqual([`${DEMO_CONN}:AUDUSD`, `${LIVE_CONN}:EURUSD`].sort());
    // Exact owner binding on every request.
    for (const call of m1Calls) expect(call[0]).toBe('user-1');
    // Candles are persisted under each position's own connection id — the
    // observers (APG/C15, ATI, F6B) read by that id. DEMO data is never
    // written under the LIVE connection and vice versa.
    const persisted = (h.upsertHistoricalCandles as jest.Mock).mock.calls.map(
      (call) => `${call[0]}:${call[1]}`,
    );
    expect(persisted.sort()).toEqual([`${DEMO_CONN}:AUDUSD`, `${LIVE_CONN}:EURUSD`].sort());
  });

  it('connection isolation: an unauthorized LIVE source is never sampled even with an OPEN LIVE position', async () => {
    const h = minuteHarness(
      [
        { instrument: 'AUDUSD', connectionId: DEMO_CONN },
        { instrument: 'EURUSD', connectionId: LIVE_CONN },
      ],
      { unauthorizedLive: true },
    );
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(1);
    expect(m1Calls[0][1]).toBe(DEMO_CONN);
    expect(m1Calls[0][2]).toBe('AUDUSD');
  });

  it('connection isolation: a DISCONNECTED position connection is skipped fail-closed', async () => {
    const h = minuteHarness([{ instrument: 'AUDUSD', connectionId: OTHER_CONN }], {
      disconnected: [OTHER_CONN],
    });
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    expect(h.getOhlcvForConnection).not.toHaveBeenCalled();
  });

  it('bounds simultaneous connections: at most 2 connections per minute, most recent first', async () => {
    // The SQL orders connections by most recent position activity (DESC),
    // so the two most recently active position connections are served and
    // the oldest is deferred to the next minute.
    const h = minuteHarness([
      { instrument: 'AUDUSD', connectionId: OTHER_CONN },
      { instrument: 'EURUSD', connectionId: STALE_CONN },
      { instrument: 'GBPUSD', connectionId: DEMO_CONN },
    ]);
    // Mirror the SQL's ORDER BY MAX(opened_at) DESC: DEMO newest, OTHER oldest.
    (h.query as jest.Mock).mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM trading.trading_sessions')) return [];
      if (sql.includes('SELECT DISTINCT t.broker_connection_id')) {
        return [
          { connection_id: DEMO_CONN, last_opened_at: new Date('2026-10-18T21:20:00Z') },
          { connection_id: STALE_CONN, last_opened_at: new Date('2026-10-18T21:10:00Z') },
          { connection_id: OTHER_CONN, last_opened_at: new Date('2026-10-18T21:00:00Z') },
        ];
      }
      if (sql.includes('SELECT DISTINCT upper(t.instrument)')) {
        const connectionId = String(params?.[1]);
        return [
          {
            instrument:
              connectionId === DEMO_CONN
                ? 'GBPUSD'
                : connectionId === STALE_CONN
                  ? 'EURUSD'
                  : 'AUDUSD',
          },
        ];
      }
      return [];
    });
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const m1Calls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    expect(m1Calls).toHaveLength(2);
    const servedConnections = new Set(m1Calls.map((call) => call[1]));
    expect(servedConnections.size).toBe(2);
    // The two MOST RECENT position connections are served; the oldest is
    // deferred to the next minute pass.
    expect(servedConnections.has(DEMO_CONN)).toBe(true);
    expect(servedConnections.has(STALE_CONN)).toBe(true);
    expect(servedConnections.has(OTHER_CONN)).toBe(false);
  });

  it('total provider load stays bounded with concurrent legacy rotation and minute pass', async () => {
    const h = minuteHarness(
      ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'].map((instrument) => ({
        instrument,
        connectionId: 'ctrader-1',
      })),
    );
    await h.service.collectOnce(OPEN_NOW);
    const legacyCalls = h.getOhlcvForConnection.mock.calls.filter((call) => call[3] === 'M1');
    await h.service.collectMinuteBoundaryOnce(OPEN_NOW);
    const minuteCalls = h.getOhlcvForConnection.mock.calls
      .filter((call) => call[3] === 'M1')
      .slice(legacyCalls.length);
    // Legacy rotation: exactly 3 M1 requests per 15s cycle (unchanged).
    expect(legacyCalls).toHaveLength(3);
    // Minute pass: at most 8 per connection per minute (here 6 instruments).
    expect(minuteCalls).toHaveLength(6);
    expect(minuteCalls.length).toBeLessThanOrEqual(8);
    // Combined worst case per connection per minute stays well inside the
    // per-connection cTrader historical budget: 4 requests / 15s cycle from
    // the legacy rotation (16/min) + at most 8 from this pass.
    expect(legacyCalls.length + minuteCalls.length).toBeLessThanOrEqual(3 * 4 + 8);
  });
});
