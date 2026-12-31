import { ConfigService } from '@nestjs/config';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { BrokerAdapterRegistry } from './broker-adapter.registry';
import { BrokerMode, IBrokerAdapter } from '../interfaces/broker-adapter.interface';
import { BrokerModule } from '../broker.module';
import { MetaTraderAdapter } from './metatrader.adapter';
import { PaperBrokerAdapter } from './paper-broker.adapter';
import { CTraderAdapter } from './ctrader/ctrader.adapter';
import { DirectMt5Adapter } from './direct-mt5/direct-mt5.adapter';
import { CTraderClientService } from './ctrader/ctrader-client.service';
import { OandaAdapter } from './oanda/oanda.adapter';
import { MetaApiClientService } from '../services/metaapi-client.service';
import { LivePaperMarketDataService } from '../services/live-paper-market-data.service';

const makeAdapter = (brokerId: string, brokerName: string): IBrokerAdapter => ({
  brokerId,
  brokerName,
  supportsDemo: true,
  setMode: jest.fn(),
  connect: jest.fn(),
  disconnect: jest.fn(),
  testConnection: jest.fn(),
  isConnected: jest.fn().mockReturnValue(false),
  getAccountInfo: jest.fn(),
  getAccountBalance: jest.fn(),
  getOpenPositions: jest.fn(),
  getPositionById: jest.fn(),
  getInstrumentList: jest.fn(),
  getCurrentPrice: jest.fn(),
  getOHLCV: jest.fn(),
  placeOrder: jest.fn(),
  modifyOrder: jest.fn(),
  closeOrder: jest.fn(),
  closeAllOrders: jest.fn(),
  getClosedTrades: jest.fn(),
  // Sprint 50 PR-4: provider order-state read surface
  listOrders: jest.fn(),
  getOrderById: jest.fn(),
  // Sprint 32 Gate 2: required margin capability
  getRequiredMargin: jest.fn().mockResolvedValue(null),
  // Round 6 §7: the declared order capability contract
  getOrderCapabilities: jest.fn().mockReturnValue({
    brokerId,
    supportedOrderKinds: ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'],
    requirements: {
      MARKET: { limitPriceRequired: false, stopPriceRequired: false },
      LIMIT: { limitPriceRequired: true, stopPriceRequired: false },
      STOP: { limitPriceRequired: false, stopPriceRequired: true },
      STOP_LIMIT: { limitPriceRequired: true, stopPriceRequired: true },
    },
    marketSlTpAttachedAtPlacement: true,
  }),
});

describe('BrokerAdapterRegistry', () => {
  let registry: BrokerAdapterRegistry;

  beforeEach(() => {
    registry = new BrokerAdapterRegistry();
  });

  it('requires the installed mutation guard for all connection-scoped writes, but not native reads', async () => {
    const raw = makeAdapter('ctrader', 'cTrader session');
    const authorize = jest.fn().mockRejectedValue(new Error('not owner'));
    const guarded = new BrokerAdapterRegistry({ authorize });
    guarded.register(makeAdapter('ctrader', 'cTrader'), () => raw);
    const adapter = guarded.getAdapterForConnection('fixture-connection', 'ctrader');
    await adapter.getOpenPositions();
    expect(raw.getOpenPositions).toHaveBeenCalledTimes(1);
    const calls = [
      () => adapter.placeOrder({} as never),
      () => adapter.modifyOrder('p', {}),
      () => adapter.closeOrder('p'),
      () => adapter.closeAllOrders(),
    ];
    for (const call of calls) await expect(call()).rejects.toThrow('not owner');
    expect(authorize.mock.calls).toEqual([
      ['fixture-connection', 'placeOrder', [{}]],
      ['fixture-connection', 'modifyOrder', ['p', {}]],
      ['fixture-connection', 'closeOrder', ['p']],
      ['fixture-connection', 'closeAllOrders', []],
    ]);
    for (const method of [raw.placeOrder, raw.modifyOrder, raw.closeOrder, raw.closeAllOrders])
      expect(method).not.toHaveBeenCalled();
    authorize.mockResolvedValue(undefined);
    await adapter.closeOrder('p');
    expect(raw.closeOrder).toHaveBeenCalledTimes(1);
  });

  it('does not pass changed order terms to the broker after the asynchronous guard check', async () => {
    const raw = makeAdapter('ctrader', 'cTrader session');
    let release!: () => void;
    const authorize = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const guarded = new BrokerAdapterRegistry({ authorize });
    guarded.register(makeAdapter('ctrader', 'cTrader'), () => raw);
    const adapter = guarded.getAdapterForConnection('fixture-connection', 'ctrader');
    const request = { lotSize: '0.05' } as never as { lotSize: string };
    const result = adapter.placeOrder(request as never);
    request.lotSize = '5.00';
    release();
    await result;
    expect(authorize.mock.calls).toHaveLength(1);
    expect(raw.placeOrder).toHaveBeenCalledWith({ lotSize: '0.05' });
  });

  it('denies unscoped mutation on root and ephemeral adapters when a guard is installed', async () => {
    const root = makeAdapter('ctrader', 'cTrader');
    const raw = makeAdapter('ctrader', 'ephemeral');
    const authorize = jest.fn().mockRejectedValue(new Error('unscoped'));
    const guarded = new BrokerAdapterRegistry({ authorize });
    guarded.register(root, () => raw);
    await expect(guarded.getAdapter('ctrader').closeAllOrders()).rejects.toThrow('unscoped');
    await expect(guarded.createEphemeralAdapter('ctrader').closeOrder('p')).rejects.toThrow(
      'unscoped',
    );
    expect(authorize.mock.calls).toEqual([
      [null, 'closeAllOrders', []],
      [null, 'closeOrder', ['p']],
    ]);
    expect(root.closeAllOrders).not.toHaveBeenCalled();
    expect(raw.closeOrder).not.toHaveBeenCalled();
  });

  it('registers and retrieves an adapter by brokerId', () => {
    const adapter = makeAdapter('metatrader5', 'MetaTrader 5');
    registry.register(adapter);

    const retrieved = registry.getAdapter('metatrader5');
    expect(retrieved).toBe(adapter);
  });

  it('throws NotFoundException for unknown brokerId', () => {
    expect(() => registry.getAdapter('unknown_broker')).toThrow(NotFoundException);
  });

  it('isSupported() returns true for registered brokers', () => {
    registry.register(makeAdapter('metatrader5', 'MT5'));
    expect(registry.isSupported('metatrader5')).toBe(true);
    expect(registry.isSupported('oanda')).toBe(false);
  });

  it('getSupportedBrokers() returns summary of all registered adapters', () => {
    registry.register(makeAdapter('metatrader5', 'MetaTrader 5'));
    registry.register(makeAdapter('oanda', 'OANDA'));

    const brokers = registry.getSupportedBrokers();
    expect(brokers).toHaveLength(2);
    expect(brokers.map((b) => b.brokerId)).toContain('metatrader5');
    expect(brokers.map((b) => b.brokerId)).toContain('oanda');
  });

  it('registering the same brokerId twice overwrites the adapter', () => {
    const adapterV1 = makeAdapter('metatrader5', 'MT5 v1');
    const adapterV2 = makeAdapter('metatrader5', 'MT5 v2');

    registry.register(adapterV1);
    registry.register(adapterV2);

    const retrieved = registry.getAdapter('metatrader5');
    expect(retrieved.brokerName).toBe('MT5 v2');
  });

  it('falls back to a plain no-op when the alias equals the canonical brokerId', () => {
    const root = makeAdapter('ctrader', 'cTrader');
    registry.register(root, () => makeAdapter('ctrader', 'cTrader session'));
    // Same-id alias is a no-op registration (compatibility path).
    registry.registerBrokerAlias('ctrader', root);

    expect(registry.isSupported('ctrader')).toBe(true);
    expect(registry.getAdapter('ctrader')).toBe(root);
    expect(registry.getSupportedBrokerIds()).toEqual(['ctrader']);
  });

  // ─── #291 / Sprint 56 correction round 3: connection-scoped sessions ────────

  it('fails closed for account-scoped operations when no isolation factory is registered', () => {
    registry.register(makeAdapter('custom', 'Custom metadata adapter'));

    expect(() => registry.createEphemeralAdapter('custom')).toThrow(ConflictException);
    expect(() => registry.getAdapterForConnection('connection-a', 'custom')).toThrow(
      ConflictException,
    );
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('rejects an isolation factory that returns the registered root singleton', () => {
    const root = makeAdapter('metatrader5', 'MT5 root');
    registry.register(root, () => root);

    expect(() => registry.getAdapterForConnection('connection-a', 'metatrader5')).toThrow(
      ConflictException,
    );
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('rejects an isolation factory that returns the wrong provider adapter', () => {
    registry.register(makeAdapter('oanda', 'OANDA root'), () => makeAdapter('metatrader5', 'MT5'));

    expect(() => registry.createEphemeralAdapter('oanda')).toThrow(ConflictException);
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('rejects a factory that reuses one mutable adapter across independent connections', () => {
    const shared = makeAdapter('metatrader5', 'MT5 incorrectly shared');
    registry.register(makeAdapter('metatrader5', 'MT5 root'), () => shared);

    const first = registry.getAdapterForConnection('connection-a', 'metatrader5');
    expect(first).toBe(shared);
    expect(() => registry.getAdapterForConnection('connection-b', 'metatrader5')).toThrow(
      ConflictException,
    );
    expect(registry.getActiveConnectionSessionCount()).toBe(1);
  });

  it('isolates mutable adapters by persisted broker connection id', () => {
    const root = makeAdapter('metatrader5', 'MT5 root');
    let sequence = 0;
    registry.register(root, () => makeAdapter('metatrader5', `MT5 session ${++sequence}`));

    const a1 = registry.getAdapterForConnection('connection-a', 'metatrader5');
    const a2 = registry.getAdapterForConnection('connection-a', 'metatrader5');
    const b = registry.getAdapterForConnection('connection-b', 'metatrader5');

    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(root);
    expect(b).not.toBe(root);
    expect(registry.getActiveConnectionSessionCount()).toBe(2);
  });

  it('keeps two accounts and mixed DEMO/LIVE modes isolated under adversarial async interleaving', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sequence = 0;

    const factory = (): IBrokerAdapter => {
      const adapter = makeAdapter('metatrader5', `MT5 concurrent session ${++sequence}`);
      let mode = BrokerMode.DEMO;
      let accountId = '';

      adapter.setMode = jest.fn((nextMode: BrokerMode) => {
        mode = nextMode;
      });
      adapter.connect = jest.fn(async (credentials) => {
        accountId = credentials.accountId;
        await gate;
        return {
          success: true,
          accountId,
          accountType: mode,
          currency: 'USD',
          serverTime: new Date(),
        };
      });
      adapter.getAccountInfo = jest.fn(async () => ({
        accountId,
        currency: 'USD',
        leverage: 100,
        balance: '1000.00',
        equity: '1000.00',
        margin: '0.00',
        freeMargin: '1000.00',
        marginLevel: '0.00',
      }));
      return adapter;
    };

    registry.register(makeAdapter('metatrader5', 'MT5 root'), factory);
    const userA = registry.getAdapterForConnection('user-a-connection', 'metatrader5');
    const userB = registry.getAdapterForConnection('user-b-connection', 'metatrader5');

    userA.setMode(BrokerMode.DEMO);
    userB.setMode(BrokerMode.LIVE);
    const pendingA = userA.connect({ accountId: 'account-a' });
    const pendingB = userB.connect({ accountId: 'account-b' });

    // Both connect calls are now suspended after mutating their own session.
    // Releasing them together reproduces the race a singleton adapter cannot survive.
    release();
    const [connectedA, connectedB] = await Promise.all([pendingA, pendingB]);
    const [accountA, accountB] = await Promise.all([
      userA.getAccountInfo(),
      userB.getAccountInfo(),
    ]);

    expect(connectedA).toMatchObject({
      accountId: 'account-a',
      accountType: BrokerMode.DEMO,
    });
    expect(connectedB).toMatchObject({
      accountId: 'account-b',
      accountType: BrokerMode.LIVE,
    });
    expect(accountA.accountId).toBe('account-a');
    expect(accountB.accountId).toBe('account-b');
    expect(userA).not.toBe(userB);
  });

  it('creates uncached ephemeral adapters for pre-persistence credential tests', () => {
    const root = makeAdapter('oanda', 'OANDA root');
    let sequence = 0;
    registry.register(root, () => makeAdapter('oanda', `OANDA test ${++sequence}`));

    const first = registry.createEphemeralAdapter('oanda');
    const second = registry.createEphemeralAdapter('oanda');

    expect(first).not.toBe(second);
    expect(first).not.toBe(root);
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('releases a connection session so reconnect gets a fresh mutable context', () => {
    const root = makeAdapter('metatrader5', 'MT5 root');
    registry.register(root, () => makeAdapter('metatrader5', 'MT5 session'));

    const before = registry.getAdapterForConnection('connection-a', 'metatrader5');
    registry.releaseAdapterForConnection('connection-a');
    const after = registry.getAdapterForConnection('connection-a', 'metatrader5');

    expect(after).not.toBe(before);
    expect(registry.getActiveConnectionSessionCount()).toBe(1);
  });

  it('releaseAdapterForConnection is idempotent', () => {
    registry.register(makeAdapter('metatrader5', 'MT5'), () =>
      makeAdapter('metatrader5', 'MT5 session'),
    );
    registry.getAdapterForConnection('connection-a', 'metatrader5');
    registry.releaseAdapterForConnection('connection-a');
    registry.releaseAdapterForConnection('connection-a');

    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('fails closed if one persisted connection id is rebound to another provider', () => {
    registry.register(makeAdapter('metatrader5', 'MT5'), () =>
      makeAdapter('metatrader5', 'MT5 session'),
    );
    registry.register(makeAdapter('oanda', 'OANDA'), () => makeAdapter('oanda', 'OANDA session'));

    registry.getAdapterForConnection('connection-a', 'metatrader5');

    expect(() => registry.getAdapterForConnection('connection-a', 'oanda')).toThrow(
      ConflictException,
    );
  });

  it('resolves aliases through the canonical factory without storing shared adapter instances', () => {
    const root = makeAdapter('ctrader', 'cTrader root');
    let sequence = 0;
    registry.register(root, () => makeAdapter('ctrader', `cTrader session ${++sequence}`));
    // Compatibility with Sprint 56: alias registration may pass the root adapter.
    registry.registerBrokerAlias('pepperstone-ctrader', root);
    registry.registerBrokerAlias('icmarkets-ctrader', root);

    const pepperstone = registry.getAdapterForConnection(
      'pepperstone-connection',
      'pepperstone-ctrader',
    );
    const icMarkets = registry.getAdapterForConnection('icmarkets-connection', 'icmarkets-ctrader');

    expect(pepperstone).not.toBe(icMarkets);
    expect(pepperstone).not.toBe(root);
    expect(icMarkets).not.toBe(root);
    expect(registry.getAdapter('pepperstone-ctrader')).toBe(root);
    expect(registry.getAdapter('icmarkets-ctrader')).toBe(root);
    expect(registry.getAdapter('pepperstone-ctrader').brokerId).toBe('ctrader');
    expect(registry.isSupported('pepperstone-ctrader')).toBe(true);
    expect(registry.isSupported('icmarkets-ctrader')).toBe(true);
    expect(registry.getSupportedBrokerIds()).toEqual(
      expect.arrayContaining(['ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader']),
    );
    // Aliases stay catalog identities: one provider summary, never per-alias
    // adapter duplicates.
    expect(registry.getSupportedBrokers()).toHaveLength(1);
  });

  it('passes the requested alias broker id into the canonical isolation factory', () => {
    const root = makeAdapter('ctrader', 'cTrader root');
    const requestedBrokerIds: string[] = [];
    registry.register(root, (requestedBrokerId) => {
      requestedBrokerIds.push(requestedBrokerId);
      return makeAdapter('ctrader', `cTrader session for ${requestedBrokerId}`);
    });
    registry.registerBrokerAlias('pepperstone-ctrader', root);
    registry.registerBrokerAlias('icmarkets-ctrader', root);

    registry.createEphemeralAdapter('pepperstone-ctrader');
    registry.getAdapterForConnection('icmarkets-connection', 'icmarkets-ctrader');

    expect(requestedBrokerIds).toEqual(['pepperstone-ctrader', 'icmarkets-ctrader']);
  });

  it('keeps aliases fail-closed when the canonical provider has no isolation factory', () => {
    const root = makeAdapter('ctrader', 'cTrader metadata only');
    registry.register(root);
    registry.registerBrokerAlias('pepperstone-ctrader', 'ctrader');

    expect(() => registry.createEphemeralAdapter('pepperstone-ctrader')).toThrow(ConflictException);
    expect(() => registry.getAdapterForConnection('connection-a', 'pepperstone-ctrader')).toThrow(
      ConflictException,
    );
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
  });

  it('refuses alias rebinding and adapter-identity mismatch', () => {
    const ctrader = makeAdapter('ctrader', 'cTrader');
    const oanda = makeAdapter('oanda', 'OANDA');
    registry.register(ctrader, () => makeAdapter('ctrader', 'cTrader session'));
    registry.register(oanda, () => makeAdapter('oanda', 'OANDA session'));
    registry.registerBrokerAlias('pepperstone-ctrader', ctrader);

    expect(() => registry.registerBrokerAlias('pepperstone-ctrader', oanda)).toThrow(
      ConflictException,
    );
    expect(() =>
      registry.registerBrokerAlias(
        'icmarkets-ctrader',
        makeAdapter('ctrader', 'unregistered cTrader object'),
      ),
    ).toThrow(ConflictException);
  });

  it('refuses to register an alias before its canonical provider is registered', () => {
    expect(() => registry.registerBrokerAlias('pepperstone-ctrader', 'ctrader')).toThrow(
      NotFoundException,
    );
  });

  it('a later primary registration replaces the alias mapping (operator-controlled init only)', () => {
    // #291 register semantics: registering a PRIMARY adapter whose id is
    // currently an alias key replaces the mapping (module-init code path,
    // operator-controlled — never user input). Alias-over-primary stays a
    // Conflict (previous test).
    const root = makeAdapter('ctrader', 'cTrader');
    registry.register(root, () => makeAdapter('ctrader', 'cTrader session'));
    registry.registerBrokerAlias('pepperstone-ctrader', root);

    const dedicated = makeAdapter('pepperstone-ctrader', 'Pepperstone dedicated');
    registry.register(dedicated, () => makeAdapter('pepperstone-ctrader', 'Pepperstone session'));

    expect(registry.getAdapter('pepperstone-ctrader')).toBe(dedicated);
    // The alias MAPPING is gone: the id resolves to the primary registration,
    // and a supported-id listing contains it exactly once.
    expect(registry.isSupported('pepperstone-ctrader')).toBe(true);
    expect(
      registry.getSupportedBrokerIds().filter((id) => id === 'pepperstone-ctrader'),
    ).toHaveLength(1);
  });
});

// ─── REAL wiring: the production BrokerModule factory contract (cTrader) ─────

describe('BrokerModule — connection-scoped cTrader adapter factory wiring', () => {
  let registry: BrokerAdapterRegistry;
  let ctraderClientStub: CTraderClientService;

  beforeEach(() => {
    // The REAL BrokerModule class with its REAL onModuleInit wiring — exactly
    // the registration the production Nest graph performs (direct construction
    // avoids dragging the DB/queue infrastructure into a unit spec; the
    // registration logic itself is the unit under test).
    registry = new BrokerAdapterRegistry();
    ctraderClientStub = { isAvailable: () => false } as unknown as CTraderClientService;
    const configService = new ConfigService();
    const metaApiClient = {} as unknown as MetaApiClientService;
    const directMt5Commands = {} as any;
    const brokerModule = new BrokerModule(
      registry,
      new MetaTraderAdapter(metaApiClient),
      new PaperBrokerAdapter(),
      new OandaAdapter(configService),
      new CTraderAdapter(ctraderClientStub),
      new DirectMt5Adapter(directMt5Commands),
      directMt5Commands,
      metaApiClient,
      configService,
      ctraderClientStub,
      new LivePaperMarketDataService(),
    );
    brokerModule.onModuleInit();
  });

  it('registers every canonical provider WITH an isolation factory (no metadata-only gaps)', () => {
    for (const brokerId of ['metatrader5', 'direct-mt5', 'paper-broker', 'oanda', 'ctrader']) {
      expect(() => registry.createEphemeralAdapter(brokerId)).not.toThrow();
    }
  });

  it('isolates ordinary native reads, never exposes adapter mutation or a live escaped callback', async () => {
    const identity = {
      connectionId: 'conn-read',
      providerAccountId: '123456',
      accountMode: 'LIVE' as const,
    };
    const connect = jest.spyOn(CTraderAdapter.prototype, 'connect').mockResolvedValue({
      success: true,
      accountId: '123456',
      accountType: BrokerMode.LIVE,
      currency: 'USD',
      serverTime: new Date(),
    });
    const read = jest.spyOn(CTraderAdapter.prototype, 'getOpenPositions').mockResolvedValue([]);
    const dispose = jest.spyOn(CTraderAdapter.prototype, 'disconnect').mockResolvedValue(undefined);
    const cached = registry.getAdapterForConnection('conn-read', 'pepperstone-ctrader');
    let escaped: (() => Promise<unknown>) | undefined;
    try {
      await expect(
        registry.readIsolatedCTrader(
          'pepperstone-ctrader',
          identity,
          'USD',
          { accountId: '123456' },
          async (capability) => {
            expect(Object.isFrozen(capability)).toBe(true);
            expect('placeOrder' in capability).toBe(false);
            expect('connect' in capability).toBe(false);
            expect('disconnect' in capability).toBe(false);
            escaped = capability.getOpenPositions;
            return capability.getOpenPositions();
          },
        ),
      ).resolves.toEqual([]);
      expect(registry.getAdapterForConnection('conn-read', 'pepperstone-ctrader')).toBe(cached);
      expect(dispose).toHaveBeenCalledTimes(1);
      await expect(escaped!()).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      connect.mockResolvedValueOnce({
        success: true,
        accountId: 'other',
        accountType: BrokerMode.LIVE,
        currency: 'USD',
        serverTime: new Date(),
      });
      await expect(
        registry.readIsolatedCTrader(
          'pepperstone-ctrader',
          identity,
          'USD',
          { accountId: '123456' },
          (capability) => capability.getOpenPositions(),
        ),
      ).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(2);
    } finally {
      connect.mockRestore();
      read.mockRestore();
      dispose.mockRestore();
    }
  });

  it('native handover proof uses a new transport per read, preserves cached execution session and always disposes', async () => {
    const identity = {
      connectionId: 'conn-proof',
      providerAccountId: '123456',
      accountMode: 'LIVE' as const,
    };
    const contextClients: unknown[] = [];
    const connect = jest
      .spyOn(CTraderAdapter.prototype, 'connect')
      .mockImplementation(async function (this: CTraderAdapter) {
        contextClients.push((this as unknown as { client: unknown }).client);
        return {
          success: true,
          accountId: '123456',
          accountType: BrokerMode.LIVE,
          currency: 'USD',
          serverTime: new Date(),
        };
      });
    const proof = { digest: 'a'.repeat(64), positionCount: 1, observedAt: new Date() };
    const read = jest
      .spyOn(CTraderAdapter.prototype, 'readNativeHandoverProof')
      .mockResolvedValue(proof);
    const dispose = jest.spyOn(CTraderAdapter.prototype, 'disconnect').mockResolvedValue(undefined);
    const cached = registry.getAdapterForConnection('conn-proof', 'pepperstone-ctrader');
    try {
      await expect(
        registry.readCTraderHandoverProof('pepperstone-ctrader', identity, 'USD', {
          accountId: '123456',
          apiKey: 'synthetic',
        }),
      ).resolves.toEqual(proof);
      await expect(
        registry.readCTraderHandoverProof('pepperstone-ctrader', identity, 'USD', {
          accountId: '123456',
          apiKey: 'synthetic',
        }),
      ).resolves.toEqual(proof);
      expect(contextClients).toHaveLength(2);
      expect(contextClients[0]).not.toBe(ctraderClientStub);
      expect(contextClients[1]).not.toBe(contextClients[0]);
      expect(registry.getAdapterForConnection('conn-proof', 'pepperstone-ctrader')).toBe(cached);
      expect(read).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(2);
      connect.mockResolvedValueOnce({
        success: true,
        accountId: 'wrong',
        accountType: BrokerMode.LIVE,
        currency: 'USD',
        serverTime: new Date(),
      });
      await expect(
        registry.readCTraderHandoverProof('pepperstone-ctrader', identity, 'USD', {
          accountId: '123456',
          apiKey: 'synthetic',
        }),
      ).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(3);
      read.mockRejectedValueOnce(new Error('synthetic proof unavailable'));
      await expect(
        registry.readCTraderHandoverProof('pepperstone-ctrader', identity, 'USD', {
          accountId: '123456',
          apiKey: 'synthetic',
        }),
      ).rejects.toThrow();
      expect(dispose).toHaveBeenCalledTimes(4);
    } finally {
      connect.mockRestore();
      read.mockRestore();
      dispose.mockRestore();
    }
  });

  it('cTrader family aliases share the canonical factory, NEVER a mutable adapter object', () => {
    const root = registry.getAdapter('ctrader');
    expect(root).toBeInstanceOf(CTraderAdapter);

    const direct = registry.getAdapterForConnection('conn-direct', 'ctrader');
    const pepperstone = registry.getAdapterForConnection('conn-pepperstone', 'pepperstone-ctrader');
    const icmarkets = registry.getAdapterForConnection('conn-icmarkets', 'icmarkets-ctrader');

    // Architect finding 1: three distinct mutable adapter contexts — one per
    // persisted BrokerConnection.id, none of them the root/metadata instance.
    expect(direct).toBeInstanceOf(CTraderAdapter);
    expect(pepperstone).toBeInstanceOf(CTraderAdapter);
    expect(icmarkets).toBeInstanceOf(CTraderAdapter);
    expect(direct).not.toBe(pepperstone);
    expect(pepperstone).not.toBe(icmarkets);
    expect(direct).not.toBe(root);
    expect(pepperstone).not.toBe(root);
    expect(icmarkets).not.toBe(root);
    // Canonical provider id preserved on every isolated instance.
    expect(direct.brokerId).toBe('ctrader');
    expect(pepperstone.brokerId).toBe('ctrader');
    expect(icmarkets.brokerId).toBe('ctrader');
    expect(registry.getActiveConnectionSessionCount()).toBe(3);
  });

  it('isolated cTrader adapters wrap the SHARED provider client (infrastructure stays shared)', () => {
    // Finding 1: one mutable adapter context per connection, but the
    // lower-level provider infrastructure (client/env connections) is shared
    // where safe — every isolated adapter must be built on the SAME client
    // instance the platform owns.
    const a = registry.getAdapterForConnection('conn-shared-a', 'ctrader') as CTraderAdapter;
    const b = registry.getAdapterForConnection('conn-shared-b', 'ctrader') as CTraderAdapter;
    const clientOf = (adapter: CTraderAdapter): unknown =>
      (adapter as unknown as { client: CTraderClientService }).client;
    expect(clientOf(a)).toBe(ctraderClientStub);
    expect(clientOf(b)).toBe(ctraderClientStub);
  });

  it('preserves the requested alias brokerId on the isolated adapter (broker-specific verification)', () => {
    // Architect finding 2: the factory receives the REQUESTED id — the alias
    // identity survives into the isolated context for broker-specific
    // verification, while brokerId stays canonical.
    const pepperstone = registry.getAdapterForConnection(
      'conn-pepperstone-2',
      'pepperstone-ctrader',
    ) as CTraderAdapter;
    const icmarkets = registry.getAdapterForConnection(
      'conn-icmarkets-2',
      'icmarkets-ctrader',
    ) as CTraderAdapter;
    const generic = registry.getAdapterForConnection('conn-generic', 'ctrader') as CTraderAdapter;
    const ephemeral = registry.createEphemeralAdapter('icmarkets-ctrader') as CTraderAdapter;

    expect(pepperstone.requestedBrokerId).toBe('pepperstone-ctrader');
    expect(icmarkets.requestedBrokerId).toBe('icmarkets-ctrader');
    expect(generic.requestedBrokerId).toBe('ctrader');
    expect(ephemeral.requestedBrokerId).toBe('icmarkets-ctrader');
    // Ephemeral credential-test adapters are uncached.
    expect(registry.getActiveConnectionSessionCount()).toBe(3);
  });

  it('the metadata root cTrader adapter stays the documented default identity (agnostic)', () => {
    const root = registry.getAdapter('ctrader') as CTraderAdapter;
    expect(root.requestedBrokerId).toBe('ctrader');
  });

  it('releases connection sessions through the module-wired registry', () => {
    registry.getAdapterForConnection('conn-release', 'ctrader');
    expect(registry.getActiveConnectionSessionCount()).toBe(1);
    registry.releaseAdapterForConnection('conn-release');
    expect(registry.getActiveConnectionSessionCount()).toBe(0);
    // A fresh context after release is a NEW adapter object.
    const fresh = registry.getAdapterForConnection('conn-release', 'ctrader');
    expect(fresh).toBeInstanceOf(CTraderAdapter);
    expect(fresh.brokerId).toBe('ctrader');
  });

  it('all other production consumers keep working through the metadata surface', () => {
    // getAdapter remains a metadata/root lookup (brokerName for connection
    // records, catalog summaries) — unchanged behavior for metadata reads.
    expect(registry.getAdapter('metatrader5')).toBeInstanceOf(MetaTraderAdapter);
    expect(registry.getAdapter('paper-broker')).toBeInstanceOf(PaperBrokerAdapter);
    expect(registry.getAdapter('oanda')).toBeInstanceOf(OandaAdapter);
    expect(
      registry
        .getSupportedBrokers()
        .map((b) => b.brokerId)
        .sort(),
    ).toEqual(['ctrader', 'direct-mt5', 'metatrader5', 'oanda', 'paper-broker']);
  });
});

describe('managed PAPER adapter cache generation', () => {
  it('blocks unowned and stale cached reads before simulator mutation, creates a fresh cache on generation advance', async () => {
    let generation: number | null = null;
    const guard = { authorize: jest.fn() };
    const operation = {
      guard,
      requireCurrentAccountWork: jest.fn((id: string) => {
        if (generation === null || id !== 'paper-connection') throw new Error('not owner');
        return { connectionId: id, generation };
      }),
    };
    const registry = new BrokerAdapterRegistry(guard as never, operation as never);
    const readA = jest.fn().mockResolvedValue([]);
    const readB = jest.fn().mockResolvedValue([]);
    const make = jest
      .fn()
      .mockImplementationOnce(() => ({
        ...makeAdapter('paper-broker', 'PAPER'),
        getOpenPositions: readA,
      }))
      .mockImplementationOnce(() => ({
        ...makeAdapter('paper-broker', 'PAPER'),
        getOpenPositions: readB,
      }));
    registry.register(makeAdapter('paper-broker', 'PAPER'), make);
    expect(() => registry.getAdapterForConnection('paper-connection', 'paper-broker')).toThrow();
    expect(make).not.toHaveBeenCalled();
    generation = 1;
    const wrongGuard = new BrokerAdapterRegistry(
      { authorize: jest.fn() } as never,
      operation as never,
    );
    wrongGuard.register(makeAdapter('paper-broker', 'PAPER'), make);
    expect(() => wrongGuard.getAdapterForConnection('paper-connection', 'paper-broker')).toThrow();
    expect(make).not.toHaveBeenCalled();
    const first = registry.getAdapterForConnection('paper-connection', 'paper-broker');
    await first.getOpenPositions();
    expect(readA).toHaveBeenCalledTimes(1);
    generation = null;
    expect(() => first.getOpenPositions()).toThrow();
    generation = 2;
    const second = registry.getAdapterForConnection('paper-connection', 'paper-broker');
    expect(second).not.toBe(first);
    expect(() => first.getOpenPositions()).toThrow();
    await second.getOpenPositions();
    expect(readA).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(1);
  });
});
