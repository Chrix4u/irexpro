import { ConfigService } from '@nestjs/config';
import { CTraderAdapter } from './ctrader.adapter';
import { CTraderClientService } from './ctrader-client.service';
import { CtraderTransport } from './ctrader-transport';
import { FakeCtraderTransport, ScriptedCtraderServer } from './ctrader.fake-transport';
import { BrokerMode, BrokerConnectionResult } from '../../interfaces/broker-adapter.interface';
import { BrokerAdapterError, BrokerErrorCode } from '../../interfaces/broker-adapter.errors';
import { ProviderDispatchCertainty } from '../../interfaces/provider-dispatch-certainty';
import {
  CTRADER_ENVIRONMENT_URLS,
  CTRADER_PAYLOAD_TYPE,
  CtraderMessageEnvelope,
} from './ctrader-message-types';

const ACCOUNT_ID = '1234567';
const SECOND_ACCOUNT_ID = '7654321';
const ACCESS_TOKEN = 'test-access-token';
const SECRET_MARKER = 'SK_CTRADER_ADAPTER_LEAK_9f8e7d6c';

function fakeConfigService(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: string) => values[key] ?? defaultValue ?? '',
  } as unknown as ConfigService;
}

/** Testable client: shadows the transport factory with the fake transport. */
class TestableCtraderClient extends CTraderClientService {
  readonly createdTransports: FakeCtraderTransport[] = [];

  constructor(server: ScriptedCtraderServer) {
    super(
      fakeConfigService({
        'broker.ctraderClientId': 'test-client-id',
        'broker.ctraderClientSecret': 'test-client-secret',
      }),
    );
    this.server = server;
  }

  private readonly server: ScriptedCtraderServer;

  protected createTransport(): CtraderTransport {
    const transport = new FakeCtraderTransport(this.server);
    this.createdTransports.push(transport);
    return transport;
  }
}

function buildHarness(): {
  server: ScriptedCtraderServer;
  client: TestableCtraderClient;
  adapter: CTraderAdapter;
} {
  const server = new ScriptedCtraderServer();
  const client = new TestableCtraderClient(server);
  const adapter = new CTraderAdapter(client);
  return { server, client, adapter };
}

function findRequest(
  server: ScriptedCtraderServer,
  payloadType: number,
): CtraderMessageEnvelope | undefined {
  return server.requests.find((r) => r.payloadType === payloadType);
}

function echo(
  payloadType: number,
  payload: Record<string, unknown>,
  envelope: CtraderMessageEnvelope,
): CtraderMessageEnvelope {
  return { clientMsgId: envelope.clientMsgId, payloadType, payload };
}

describe('CTraderAdapter', () => {
  let server: ScriptedCtraderServer;
  let client: TestableCtraderClient;
  let adapter: CTraderAdapter;

  beforeEach(() => {
    ({ server, client, adapter } = buildHarness());
  });

  afterEach(async () => {
    await client.onModuleDestroy();
  });

  async function connectDemo(accountId = ACCOUNT_ID): Promise<BrokerConnectionResult> {
    return adapter.connect({ apiKey: ACCESS_TOKEN, accountId });
  }

  // ─── Connection lifecycle ───────────────────────────────────────────────────

  describe('connect / disconnect', () => {
    it('connects DEMO mode to the DEMO host (hard URL isolation) and returns account info', async () => {
      const result = await connectDemo();

      expect(result.success).toBe(true);
      expect(result.accountId).toBe(ACCOUNT_ID);
      expect(result.accountType).toBe(BrokerMode.DEMO);
      expect(result.currency).toBe('USD');
      expect(result.serverTime).toBeInstanceOf(Date);
      expect(client.createdTransports[0].connectedUrl).toBe(CTRADER_ENVIRONMENT_URLS.DEMO);
      // App auth (2100) → account auth (2102) → discovery (2149) → trader (2121)
      // → asset list (2112) all happened on the demo connection.
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.TRADER_REQ)).toBeDefined();
      expect(adapter.isConnected()).toBe(true);
    });

    it('connects LIVE mode to the LIVE host and never the demo host', async () => {
      // The scripted server derives isLive from the host the transport
      // connected to — the LIVE connection serves a live account.
      adapter.setMode(BrokerMode.LIVE);

      const result = await connectDemo();

      expect(result.accountType).toBe(BrokerMode.LIVE);
      expect(client.createdTransports[0].connectedUrl).toBe(CTRADER_ENVIRONMENT_URLS.LIVE);
      expect(client.createdTransports[0].connectedUrl).not.toBe(CTRADER_ENVIRONMENT_URLS.DEMO);
    });

    it('fails closed when the account isLive flag mismatches the selected environment', async () => {
      // Script a DEMO account while LIVE mode (and the live host) is selected.
      server.on(CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_RES,
          {
            accessToken: payload.accessToken,
            ctidTraderAccount: [
              { ctidTraderAccountId: Number(ACCOUNT_ID), isLive: false, traderLogin: 1234567 },
            ],
          },
          envelope,
        ),
      );
      adapter.setMode(BrokerMode.LIVE);
      await expect(connectDemo()).rejects.toMatchObject({
        code: BrokerErrorCode.AUTHENTICATION_FAILED,
        message: expect.stringContaining('DEMO'),
      });
    });

    it('fails closed when the account is not granted to the access token', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_RES,
          {
            accessToken: payload.accessToken,
            ctidTraderAccount: [
              { ctidTraderAccountId: 4242424, isLive: false, traderLogin: 4242424 },
            ],
          },
          envelope,
        ),
      );
      await expect(connectDemo()).rejects.toMatchObject({
        code: BrokerErrorCode.AUTHENTICATION_FAILED,
        message: expect.stringContaining('not granted'),
      });
    });

    it('fails closed without an access token (credentials.apiKey)', async () => {
      await expect(adapter.connect({ accountId: ACCOUNT_ID })).rejects.toMatchObject({
        code: BrokerErrorCode.AUTHENTICATION_FAILED,
        message: expect.stringContaining('access token'),
      });
    });

    it('fails closed on an int64 account id outside the safe-integer range', async () => {
      await expect(
        adapter.connect({ apiKey: ACCESS_TOKEN, accountId: '9007199254740993' }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.BROKER_SERVER_ERROR });
    });

    it('maps connect failures to a sanitized testConnection result', async () => {
      const result = await adapter.testConnection({ accountId: ACCOUNT_ID });
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe(BrokerErrorCode.AUTHENTICATION_FAILED);
      expect(result.errorMessage).not.toContain(ACCESS_TOKEN);
    });

    it('testConnection succeeds through the normal connect path', async () => {
      const result = await adapter.testConnection({ apiKey: ACCESS_TOKEN, accountId: ACCOUNT_ID });
      expect(result).toMatchObject({
        success: true,
        accountId: ACCOUNT_ID,
        accountType: BrokerMode.DEMO,
        currency: 'USD',
      });
    });

    it('isConnected flips false after disconnect', async () => {
      await connectDemo();
      expect(adapter.isConnected()).toBe(true);
      await adapter.disconnect();
      expect(adapter.isConnected()).toBe(false);
    });

    it('fails closed with NOT_CONNECTED for every trading call before connect()', async () => {
      await expect(adapter.getAccountInfo()).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k1',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.1',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.NOT_CONNECTED });
      await expect(adapter.closeOrder('123')).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
      await expect(adapter.getClosedTrades(new Date(), new Date())).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
    });
  });

  // ─── certification-only native ORDER ID read from DealList ────────────────

  describe('findOpeningOrderIdForPosition — read-only identity proof', () => {
    function openingDeal(positionId: number, orderId: number): Record<string, unknown> {
      return {
        dealId: 7001,
        orderId,
        positionId,
        volume: 100_000,
        filledVolume: 100_000,
        symbolId: 101,
        createTimestamp: Date.now() - 1_000,
        executionTimestamp: Date.now() - 500,
        executionPrice: 1.0865,
        tradeSide: 1,
        dealStatus: 2,
      };
    }

    function scriptDeals(deals: Record<string, unknown>[], hasMore: boolean | undefined) {
      server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            deal: deals,
            ...(hasMore === undefined ? {} : { hasMore }),
          },
          envelope,
        ),
      );
    }

    it('resolves exactly one native opening ORDER ID without sending any broker order', async () => {
      scriptDeals([openingDeal(669256554, 669256548)], false);
      await connectDemo();
      const native = await adapter.findOpeningOrderIdForPosition('669256554');
      expect(native).toBe('669256548');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeDefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
    });

    it.each([
      ['wrong position', [openingDeal(669256553, 669256548)], false],
      [
        'multiple opening orders',
        [openingDeal(669256554, 669256548), openingDeal(669256554, 669256549)],
        false,
      ],
      ['incomplete history', [openingDeal(669256554, 669256548)], true],
      ['unmarked history completeness', [openingDeal(669256554, 669256548)], undefined],
      [
        'closing-only deal',
        [{ ...openingDeal(669256554, 669256548), closePositionDetail: { entryPrice: 1.08 } }],
        false,
      ],
      ['invalid order id', [openingDeal(669256554, 0)], false],
    ] as const)(
      'refuses %s rather than inferring or fabricating an ORDER ID',
      async (_name, deals, hasMore) => {
        scriptDeals([...deals], hasMore);
        await connectDemo();
        expect(await adapter.findOpeningOrderIdForPosition('669256554')).toBeNull();
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      },
    );
  });

  // ─── placeOrder: 2106 wire building ─────────────────────────────────────────

  describe('placeOrder — MARKET order building', () => {
    it('builds ProtoOANewOrderReq with orderType/tradeSide/volume cents and idempotency everywhere', async () => {
      await connectDemo();

      const result = await adapter.placeOrder({
        idempotencyKey: 'idem-key-001',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.10',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'MARKET',
      });

      const newOrder = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!;
      expect(newOrder.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        symbolId: 101,
        orderType: 1, // MARKET
        tradeSide: 1, // BUY
        volume: 1_000_000, // 0.10 lots × 10 000 000 cents/lot
        timeInForce: 3, // IMMEDIATE_OR_CANCEL for MARKET
        clientOrderId: 'idem-key-001',
        label: 'idem-key-001',
        comment: 'idem-key-001',
      });
      // No protection fields on the MARKET wire request (proto forbids them).
      expect(newOrder.payload).not.toHaveProperty('stopLoss');
      expect(newOrder.payload).not.toHaveProperty('takeProfit');
      expect(newOrder.payload).not.toHaveProperty('limitPrice');

      expect(result.success).toBe(true);
      expect(result.status).toBe('FILLED');
      expect(result.externalOrderId).toBe('7654321'); // actual POSITION identity
      expect(result.brokerNativeOrderId).toBe('7654322'); // separate ORDER identity
      expect(result.filledPrice).toBe('1.08651');
      expect(result.filledQuantity).toBe('0.1'); // deal.filledVolume as lots
      expect(result.filledAt).toEqual(new Date(1757000000123));
    });

    it('puts Spotware relativeStopLoss in the ORIGINAL MARKET order request (atomic protection)', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'atomic-sl-001',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        relativeStopLoss: '50',
        orderKind: 'MARKET',
      });
      const request = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!;
      expect(request.payload?.relativeStopLoss).toBe(50);
      expect(request.payload).not.toHaveProperty('stopLoss');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)).toBeUndefined();
    });

    it('places LIVE MARKET SL and TP atomically from fresh broker-native pricing', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'live-atomic-1',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '1.08650',
        takeProfit: '1.08800',
        orderKind: 'MARKET',
      });
      const request = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!;
      expect(request.payload).toMatchObject({
        relativeStopLoss: 50,
        relativeTakeProfit: 100,
      });
      expect(request.payload).not.toHaveProperty('stopLoss');
      expect(request.payload).not.toHaveProperty('takeProfit');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ)).toBeDefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)).toBeUndefined();
    });

    it('places LIVE SELL with correctly directed atomic relative SL and TP', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'live-atomic-sell-1',
        instrument: 'EUR/USD',
        direction: 'SELL',
        lotSize: '0.01',
        stopLoss: '1.08700',
        takeProfit: '1.08550',
        orderKind: 'MARKET',
      });
      const request = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!;
      expect(request.payload).toMatchObject({
        relativeStopLoss: 50,
        relativeTakeProfit: 100,
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)).toBeUndefined();
    });

    it.each([
      { stopLoss: '0', takeProfit: '1.08800' },
      { stopLoss: '1.08650', takeProfit: '0' },
      { stopLoss: '1.08800', takeProfit: '1.08900' },
      { stopLoss: '1.08650', takeProfit: '1.08600' },
    ])(
      'refuses unprotected or invalid LIVE BUY MARKET before NEW_ORDER_REQ (%p)',
      async (fields) => {
        adapter.setMode(BrokerMode.LIVE);
        await connectDemo();
        await expect(
          adapter.placeOrder({
            idempotencyKey: 'live-atomic-invalid',
            instrument: 'EUR/USD',
            direction: 'BUY',
            lotSize: '0.01',
            orderKind: 'MARKET',
            ...fields,
          }),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/INVALID_REQUEST|INVALID_PRICE/),
          dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        });
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      },
    );

    it.each([
      { relativeStopLoss: '0', stopLoss: '0', takeProfit: '0' },
      { relativeStopLoss: '-50', stopLoss: '0', takeProfit: '0' },
      { relativeStopLoss: '5.5', stopLoss: '0', takeProfit: '0' },
      { relativeStopLoss: '9007199254740993', stopLoss: '0', takeProfit: '0' },
      { relativeStopLoss: '50', stopLoss: '1.085', takeProfit: '0' },
      { relativeStopLoss: '50', stopLoss: '0', takeProfit: '1.1' },
    ])(
      'refuses malformed or ambiguous MARKET relative stop before 2106 dispatch (%p)',
      async (fields) => {
        await connectDemo();
        await expect(
          adapter.placeOrder({
            idempotencyKey: 'atomic-sl-invalid',
            instrument: 'EUR/USD',
            direction: 'BUY',
            lotSize: '0.01',
            orderKind: 'MARKET',
            ...fields,
          }),
        ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_REQUEST });
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      },
    );

    it('maps timeInForce FOK to FILL_OR_KILL (4) on the wire', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k-fok',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'MARKET',
        timeInForce: 'FOK',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
        timeInForce: 4,
      });
    });

    it('maps timeInForce DAY to GOOD_TILL_DATE (1) with an end-of-day expirationTimestamp', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k-day',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'LIMIT',
        limitPrice: '1.085',
        timeInForce: 'DAY',
      });
      const payload = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload;
      expect(payload).toMatchObject({ timeInForce: 1 });
      const expiration = (payload as { expirationTimestamp?: number }).expirationTimestamp;
      expect(expiration).toBeGreaterThan(Date.now());
      // Next UTC midnight — at most 24h away.
      expect(expiration!).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
      expect(new Date(expiration!).toISOString().endsWith('T00:00:00.000Z')).toBe(true);
    });

    it('routes a caller-supplied clientOrderId into the proto clientOrderId field', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'idem-key-002',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'LIMIT',
        limitPrice: '1.085',
        clientOrderId: 'stable-caller-order-id-42',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
        clientOrderId: 'stable-caller-order-id-42',
        label: 'idem-key-002', // idempotency key still on label/comment
        comment: 'idem-key-002',
      });
    });

    it.each(['LONG', 'SHORT', 'buy', '', undefined, null])(
      'rejects malformed direction %s before sending a broker request',
      async (badDirection) => {
        await connectDemo();
        await expect(
          adapter.placeOrder({
            idempotencyKey: 'direction-fail-closed',
            instrument: 'EUR/USD',
            direction: badDirection as 'BUY',
            lotSize: '0.01',
            stopLoss: '0',
            takeProfit: '0',
          }),
        ).rejects.toMatchObject({
          code: BrokerErrorCode.INVALID_REQUEST,
          dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT,
        });
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      },
    );

    it('maps SELL direction to tradeSide 2', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k',
        instrument: 'EUR/USD',
        direction: 'SELL',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
        tradeSide: 2,
        volume: 100_000,
      });
    });

    it('attaches MARKET-order SL/TP to the filled position via 2110 (proto: unsupported on 2106)', async () => {
      await connectDemo();

      await adapter.placeOrder({
        idempotencyKey: 'k-protected',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.10',
        stopLoss: '1.08000',
        takeProfit: '1.11000',
        orderKind: 'MARKET',
      });

      const amend = findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)!;
      expect(amend.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        positionId: 7654321, // the position from the execution event
        stopLoss: 1.08,
        takeProfit: 1.11,
      });
    });

    it('resolves instruments by normalized name (EURUSD, EUR/USD, eur-usd are the same symbol)', async () => {
      await connectDemo();
      for (const alias of ['EURUSD', 'EUR/USD', 'eur-usd']) {
        await adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: alias,
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        });
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
          symbolId: 101,
        });
      }
    });

    it('fails closed with INVALID_INSTRUMENT before any order request for an unknown symbol', async () => {
      await connectDemo();
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'NOPE/XXX',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_INSTRUMENT });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it('fails closed with INVALID_LOT_SIZE for volumes not representable in whole cents', async () => {
      await connectDemo();
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.00000005',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_LOT_SIZE });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it('routes the request to the connectionReference account when provided', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_RES,
          {
            accessToken: payload.accessToken,
            ctidTraderAccount: [
              { ctidTraderAccountId: 1234567, isLive: false, traderLogin: 1234567 },
              { ctidTraderAccountId: 7654321, isLive: false, traderLogin: 7654321 },
            ],
          },
          envelope,
        ),
      );
      await connectDemo(ACCOUNT_ID);
      await connectDemo(SECOND_ACCOUNT_ID);

      await adapter.placeOrder({
        idempotencyKey: 'k',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        connectionReference: SECOND_ACCOUNT_ID,
      });

      const newOrder = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!;
      expect(newOrder.payload).toMatchObject({ ctidTraderAccountId: 7654321 });
    });
  });

  describe('placeOrder — LIMIT / STOP / STOP_LIMIT wire building', () => {
    it('builds a LIMIT order with limitPrice + absolute SL/TP + GOOD_TILL_CANCEL', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k-limit',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.10',
        stopLoss: '1.08000',
        takeProfit: '1.11000',
        orderKind: 'LIMIT',
        limitPrice: '1.08500',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
        orderType: 2, // LIMIT
        limitPrice: 1.085,
        timeInForce: 2, // GOOD_TILL_CANCEL
        stopLoss: 1.08,
        takeProfit: 1.11,
      });
    });

    it('builds a STOP order with stopPrice and no limitPrice', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k-stop',
        instrument: 'EUR/USD',
        direction: 'SELL',
        lotSize: '0.10',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'STOP',
        stopPrice: '1.09500',
      });
      const payload = findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload;
      expect(payload).toMatchObject({ orderType: 3, stopPrice: 1.095 });
      expect(payload).not.toHaveProperty('limitPrice');
    });

    it('builds a STOP_LIMIT order with both stopPrice and limitPrice', async () => {
      await connectDemo();
      await adapter.placeOrder({
        idempotencyKey: 'k-stoplimit',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.10',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'STOP_LIMIT',
        stopPrice: '1.09000',
        limitPrice: '1.09500',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)!.payload).toMatchObject({
        orderType: 6, // STOP_LIMIT
        stopPrice: 1.09,
        limitPrice: 1.095,
      });
    });

    it('fails closed with INVALID_PRICE when prices are missing (guard)', async () => {
      await connectDemo();
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
          orderKind: 'LIMIT',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_PRICE });
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
          orderKind: 'STOP',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_PRICE });
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
          orderKind: 'STOP_LIMIT',
          stopPrice: '1.09',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_PRICE });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });
  });

  // ─── placeOrder: execution event mapping (the ASYNC order response) ─────────

  describe('placeOrder — ProtoOAExecutionEvent mapping', () => {
    async function scriptExecution(executionType: number): Promise<void> {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType,
            order: { orderId: 888, orderType: payload.orderType, orderStatus: 2 },
          },
          envelope,
        ),
      );
      await connectDemo();
    }

    it('maps ORDER_PARTIAL_FILL (11) to a FILLED result', async () => {
      await scriptExecution(11);
      const result = await adapter.placeOrder({
        idempotencyKey: 'k',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
      });
      expect(result.status).toBe('FILLED');
      expect(result.success).toBe(true);
      expect(result.brokerMessage).toContain('partially filled');
    });

    it('maps ORDER_ACCEPTED (2) to a PENDING result with the orderId', async () => {
      await scriptExecution(2);
      const result = await adapter.placeOrder({
        idempotencyKey: 'k',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'LIMIT',
        limitPrice: '1.085',
      });
      expect(result).toMatchObject({ status: 'PENDING', success: true, externalOrderId: '888' });
    });

    it('reconciles an accepted MARKET order to FILLED when cTrader already exposes the open position', async () => {
      const reference = 'market-fill-key';
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 2,
            order: { orderId: 888, orderType: payload.orderType, orderStatus: 2 },
          },
          envelope,
        ),
      );
      scriptReconcile(
        [
          {
            ...SAMPLE_POSITION,
            positionId: 999,
            tradeData: {
              ...SAMPLE_POSITION.tradeData,
              volume: 100_000,
              label: reference,
              comment: reference,
            },
            price: 1.0865,
          },
        ],
        [],
      );
      await connectDemo();

      const result = await adapter.placeOrder({
        idempotencyKey: reference,
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'MARKET',
      });

      expect(result).toMatchObject({
        status: 'FILLED',
        success: true,
        externalOrderId: '999',
        brokerNativeOrderId: '888',
        filledPrice: '1.0865',
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.RECONCILE_REQ)).toBeDefined();
    });

    it('keeps an accepted MARKET order PENDING when reconciliation cannot yet prove a position', async () => {
      await scriptExecution(2);
      scriptReconcile([], []);

      const result = await adapter.placeOrder({
        idempotencyKey: 'market-still-pending',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
        orderKind: 'MARKET',
      });

      expect(result).toMatchObject({ status: 'PENDING', success: true, externalOrderId: '888' });
      expect(
        server.requests.filter(
          (request) => request.payloadType === CTRADER_PAYLOAD_TYPE.RECONCILE_REQ,
        ),
      ).toHaveLength(3);
    });

    it('maps ORDER_REJECTED (7) to a REJECTED result with the errorCode message', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 7,
            errorCode: 'TRADING_BAD_VOLUME',
            order: { orderId: 889, orderStatus: 3 },
          },
          envelope,
        ),
      );
      await connectDemo();
      const result = await adapter.placeOrder({
        idempotencyKey: 'k',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.01',
        stopLoss: '0',
        takeProfit: '0',
      });
      expect(result).toMatchObject({
        status: 'REJECTED',
        success: false,
        brokerMessage: 'TRADING_BAD_VOLUME',
      });
    });

    it('reports filledQuantity for a PARTIAL fill (Sprint 50 PR-3)', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 11, // ORDER_PARTIAL_FILL
            order: {
              orderId: 890,
              orderType: payload.orderType,
              orderStatus: 1,
              executedVolume: 300_000, // 0.03 of the requested 0.10 lots
            },
            deal: {
              dealId: 891,
              orderId: 890,
              positionId: 892,
              volume: 1_000_000,
              filledVolume: 300_000,
              symbolId: payload.symbolId,
              createTimestamp: 1757000000000,
              executionTimestamp: 1757000000123,
              executionPrice: 1.08651,
              tradeSide: payload.tradeSide,
              dealStatus: 3, // PARTIALLY_FILLED
            },
          },
          envelope,
        ),
      );
      await connectDemo();

      const result = await adapter.placeOrder({
        idempotencyKey: 'k-partial',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.10',
        stopLoss: '0',
        takeProfit: '0',
      });

      expect(result.success).toBe(true);
      expect(result.status).toBe('FILLED');
      expect(result.brokerMessage).toContain('partially filled');
      expect(result.filledQuantity).toBe('0.03'); // 300 000 cents as lots
      expect(result.filledPrice).toBe('1.08651');
    });

    it('fails closed with a typed protocol error when an account event answers an order request', async () => {
      await scriptExecution(10); // DEPOSIT_WITHDRAW — never a new-order response
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.BROKER_SERVER_ERROR });
    });
  });

  // ─── placeOrder: provider error mapping ────────────────────────────────────

  describe('placeOrder — provider error mapping', () => {
    it.each([
      ['NOT_ENOUGH_MONEY', BrokerErrorCode.INSUFFICIENT_MARGIN],
      ['TRADING_BAD_VOLUME', BrokerErrorCode.INVALID_LOT_SIZE],
      ['SYMBOL_NOT_FOUND', BrokerErrorCode.INVALID_INSTRUMENT],
      ['MARKET_CLOSED', BrokerErrorCode.MARKET_CLOSED],
      ['CH_CLIENT_AUTH_FAILURE', BrokerErrorCode.AUTHENTICATION_FAILED],
      ['REQUEST_FREQUENCY_EXCEEDED', BrokerErrorCode.RATE_LIMITED],
      ['PROTECTION_IS_TOO_CLOSE_TO_MARKET', BrokerErrorCode.INVALID_REQUEST],
    ])('maps the ProtoOAOrderErrorEvent errorCode %s to %s', async (errorCode, expected) => {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT,
          { ctidTraderAccountId: payload.ctidTraderAccountId, errorCode, description: 'rejected' },
          envelope,
        ),
      );
      await connectDemo();
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: expected });
    });

    it('maps a ProtoOAErrorRes (2142) answer to a typed error', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.OA_ERROR_RES,
          { errorCode: 'NOT_ENOUGH_MONEY', description: 'insufficient funds' },
          envelope,
        ),
      );
      await connectDemo();
      await expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INSUFFICIENT_MARGIN });
    });

    it('never leaks credential-shaped raw provider text (redaction)', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            errorCode: 'CH_CLIENT_AUTH_FAILURE',
            description: `apiKey=${SECRET_MARKER} rejected by provider`,
          },
          envelope,
        ),
      );
      await connectDemo();
      const assertion = expect(
        adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        }),
      ).rejects.toThrow(BrokerAdapterError);
      await assertion;
      // The error message must carry the redacted form, never the marker.
      try {
        await adapter.placeOrder({
          idempotencyKey: 'k',
          instrument: 'EUR/USD',
          direction: 'BUY',
          lotSize: '0.01',
          stopLoss: '0',
          takeProfit: '0',
        });
      } catch (err) {
        const message = (err as BrokerAdapterError).message;
        expect(message).not.toContain(SECRET_MARKER);
        expect(message).toContain('[REDACTED]');
        expect((err as BrokerAdapterError).brokerMessage ?? '').not.toContain(SECRET_MARKER);
      }
    });
  });

  // ─── Reconciliation mapping (2124) ─────────────────────────────────────────

  function scriptReconcile(positions: unknown[], orders: unknown[]): void {
    server.on(CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, (payload, envelope) =>
      echo(
        CTRADER_PAYLOAD_TYPE.RECONCILE_RES,
        { ctidTraderAccountId: payload.ctidTraderAccountId, position: positions, order: orders },
        envelope,
      ),
    );
  }

  const SAMPLE_POSITION = {
    positionId: 7654321,
    tradeData: {
      symbolId: 101,
      volume: 1_000_000,
      tradeSide: 1,
      openTimestamp: 1757000000000,
      label: 'irexpro',
    },
    positionStatus: 1, // OPEN
    swap: -120,
    price: 1.0865,
    stopLoss: 1.08,
    takeProfit: 1.1,
    usedMargin: 300_000,
    commission: 250,
    moneyDigits: 2,
  };

  describe('getOpenPositions / getPositionById', () => {
    it.each([
      { position: null },
      { position: {} },
      { order: null },
      { position: [{ ...SAMPLE_POSITION, positionStatus: 999 }] },
      { position: [{ ...SAMPLE_POSITION, positionId: 0 }] },
      { position: [SAMPLE_POSITION, SAMPLE_POSITION] },
      { ctidTraderAccountId: 999999999 },
      { ctidTraderAccountId: undefined },
    ])('rejects an invalid snapshot rather than reporting a missing position', async (patch) => {
      await connectDemo();
      server.on(CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.RECONCILE_RES,
          { ctidTraderAccountId: payload.ctidTraderAccountId, position: [], order: [], ...patch },
          envelope,
        ),
      );
      await expect(adapter.getPositionById('7654321')).rejects.toThrow(BrokerAdapterError);
    });

    it('preserves legitimate empty repeated fields from the authorized account', async () => {
      await connectDemo();
      server.on(CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.RECONCILE_RES,
          { ctidTraderAccountId: payload.ctidTraderAccountId },
          envelope,
        ),
      );
      await expect(adapter.getPositionById('7654321')).resolves.toBeNull();
    });

    it('returns independently observed broker P&L while refreshing a cold display quote', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [
              { positionId: 7654321, grossUnrealizedPnL: 15000, netUnrealizedPnL: 12345 },
            ],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();
      expect(await adapter.getOpenPositionDisplay()).toEqual([
        expect.objectContaining({
          externalOrderId: '7654321',
          currentPrice: null,
          unrealisedPnl: '123.45',
          markSource: 'PROVIDER',
          markObservedAt: expect.any(Date),
        }),
      ]);
      // Join the existing read-only flight, not a new order request.
      await adapter['fetchSpotQuote'](
        adapter['requireCurrentSession'](),
        SAMPLE_POSITION.tradeData.symbolId,
      );
      expect(await adapter.getOpenPositionDisplay()).toEqual([
        expect.objectContaining({
          externalOrderId: '7654321',
          currentPrice: '1.08675',
          unrealisedPnl: '123.45',
        }),
      ]);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ)).toBeDefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it('refreshes distinct cold symbols across display reads without duplicating same-symbol subscriptions', async () => {
      scriptReconcile(
        [
          SAMPLE_POSITION,
          {
            ...SAMPLE_POSITION,
            positionId: 7654322,
            tradeData: { ...SAMPLE_POSITION.tradeData, symbolId: 102 },
          },
          { ...SAMPLE_POSITION, positionId: 7654323 },
        ],
        [],
      );
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [
              { positionId: 7654321, grossUnrealizedPnL: 15000, netUnrealizedPnL: 12345 },
              { positionId: 7654322, grossUnrealizedPnL: -4000, netUnrealizedPnL: -4567 },
              { positionId: 7654323, grossUnrealizedPnL: 200, netUnrealizedPnL: 0 },
            ],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();
      const session = adapter['requireCurrentSession']();
      const subscriptions = () =>
        server.requests
          .filter((request) => request.payloadType === CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ)
          .map((request) => request.payload?.symbolId);
      const initial = await adapter.getOpenPositionDisplay();
      expect(initial.map((position) => position.unrealisedPnl)).toEqual([
        '123.45',
        '-45.67',
        '0.00',
      ]);
      // Wait for the display-started flight only; never prime a second symbol here.
      const firstFlight = adapter['spotQuoteFlights'].get(
        `${session.env}:${session.accountId}:101`,
      );
      if (firstFlight) await firstFlight;
      expect(subscriptions()).toEqual([[101]]);
      const second = await adapter.getOpenPositionDisplay();
      expect(second[0].currentPrice).toBe('1.08675');
      expect(second[2].currentPrice).toBe('1.08675');
      expect(second[1].currentPrice).toBeNull();
      const secondFlight = adapter['spotQuoteFlights'].get(
        `${session.env}:${session.accountId}:102`,
      );
      if (secondFlight) await secondFlight;
      expect(subscriptions()).toEqual([[101], [102]]);
      const final = await adapter.getOpenPositionDisplay();
      expect(final.map((position) => position.currentPrice)).toEqual([
        '1.08675',
        '1.08675',
        '1.08675',
      ]);
      expect(final.map((position) => position.unrealisedPnl)).toEqual(['123.45', '-45.67', '0.00']);
      expect(subscriptions()).toEqual([[101], [102]]);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it.each([
      { entries: [], expected: null },
      {
        entries: [{ positionId: 7654321, grossUnrealizedPnL: 0, netUnrealizedPnL: 0 }],
        expected: '0.00',
      },
    ])(
      'keeps absent broker P&L distinct from an observed zero: $expected',
      async ({ entries, expected }) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              positionUnrealizedPnL: entries,
              moneyDigits: 2,
            },
            envelope,
          ),
        );
        await connectDemo();
        const [mark] = await adapter.getOpenPositionDisplay();
        expect(mark.unrealisedPnl).toBe(expected);
      },
    );

    it('maps reconciled positions to BrokerPosition (lots, prices, PnL, commission, swap)', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [
              { positionId: 7654321, grossUnrealizedPnL: 15000, netUnrealizedPnL: 12345 },
            ],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();

      const positions = await adapter.getOpenPositions();
      expect(positions).toHaveLength(1);
      expect(positions[0]).toMatchObject({
        externalOrderId: '7654321',
        instrument: 'EUR/USD',
        direction: 'BUY',
        lotSize: '0.1',
        openPrice: '1.0865',
        currentPrice: '1.08675', // mid of scripted spot 108650/108700
        stopLoss: '1.08',
        takeProfit: '1.1',
        unrealisedPnl: '123.45',
        openedAt: new Date(1757000000000),
        commission: '2.50',
        swap: '-1.20',
      });
    });

    it.each([
      { entries: [] },
      {
        entries: [
          { positionId: 7654321, grossUnrealizedPnL: 100, netUnrealizedPnL: 100 },
          { positionId: 7654321, grossUnrealizedPnL: 200, netUnrealizedPnL: 200 },
        ],
      },
    ])(
      'does not provide executable mark evidence for missing or duplicate broker P&L: %j',
      async ({ entries }) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              positionUnrealizedPnL: entries,
              moneyDigits: 2,
            },
            envelope,
          ),
        );
        await connectDemo();
        const [mapped] = await adapter.getOpenPositions();
        expect(mapped).toMatchObject({ markSource: null, markObservedAt: null, markIsStale: true });
      },
    );

    it.each(['foreign-account', 'malformed-duplicate'] as const)(
      'does not treat %s P&L as a verified mark or display value',
      async (kind) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
            {
              ctidTraderAccountId:
                kind === 'foreign-account'
                  ? Number(payload.ctidTraderAccountId) + 1
                  : payload.ctidTraderAccountId,
              positionUnrealizedPnL: [
                { positionId: 7654321, grossUnrealizedPnL: 100, netUnrealizedPnL: 100 },
                ...(kind === 'malformed-duplicate'
                  ? [{ positionId: 7654321, netUnrealizedPnL: 'invalid' }]
                  : []),
              ],
              moneyDigits: 2,
            },
            envelope,
          ),
        );
        await connectDemo();
        const [position] = await adapter.getOpenPositions();
        expect(position).toMatchObject({
          unrealisedPnl: '0.00',
          markSource: null,
          markIsStale: true,
        });
        const [display] = await adapter.getOpenPositionDisplay();
        expect(display.unrealisedPnl).toBeNull();
      },
    );

    it('finds an open position by the exact iRexPro client reference carried in label/comment', async () => {
      const reference = 'harness-exact-correlation-123';
      scriptReconcile(
        [
          {
            ...SAMPLE_POSITION,
            tradeData: {
              ...SAMPLE_POSITION.tradeData,
              label: reference,
              comment: reference,
            },
          },
        ],
        [],
      );
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();

      await expect(adapter.findPositionByClientReference(reference)).resolves.toMatchObject({
        externalOrderId: '7654321',
        instrument: 'EUR/USD',
        direction: 'BUY',
      });
      await expect(
        adapter.findPositionByClientReference('different-reference'),
      ).resolves.toBeNull();
    });

    it('ignores non-OPEN positions (CLOSED/CREATED) and returns null for unknown ids', async () => {
      scriptReconcile(
        [
          { ...SAMPLE_POSITION, positionId: 111, positionStatus: 2 },
          { ...SAMPLE_POSITION, positionId: 222, positionStatus: 3 },
        ],
        [],
      );
      await connectDemo();

      expect(await adapter.getOpenPositions()).toHaveLength(0);
      expect(await adapter.getPositionById('111')).toBeNull();
    });

    it('returns a single mapped position by id', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();

      const position = await adapter.getPositionById('7654321');
      expect(position?.externalOrderId).toBe('7654321');
      expect(position?.instrument).toBe('EUR/USD');
      expect(position?.unrealisedPnl).toBe('0.00');
    });
  });

  describe('listOrders (Sprint 50 PR-4 — provider order state)', () => {
    it('maps WORKING orders from reconciliation into BrokerOrderState and filters non-contract types', async () => {
      scriptReconcile(
        [],
        [
          {
            orderId: 555,
            tradeData: {
              symbolId: 101,
              volume: 1_000_000,
              tradeSide: 2,
              openTimestamp: 1757000000000,
            },
            orderType: 2, // LIMIT
            orderStatus: 1, // ACCEPTED (working)
            limitPrice: 1.09,
            stopLoss: 1.08,
            takeProfit: 1.1,
            executedVolume: 0,
            clientOrderId: 'caller-order-id-555',
            timeInForce: 2, // GOOD_TILL_CANCEL
            utcLastUpdateTimestamp: 1757000009999,
          },
          {
            orderId: 556,
            tradeData: {
              symbolId: 101,
              volume: 1_000_000,
              tradeSide: 1,
              openTimestamp: 1757000000000,
            },
            orderType: 4, // STOP_LOSS_TAKE_PROFIT — outside the normalized contract
            orderStatus: 1,
          },
          {
            orderId: 557,
            tradeData: {
              symbolId: 101,
              volume: 1_000_000,
              tradeSide: 1,
              openTimestamp: 1757000000000,
            },
            orderType: 2,
            orderStatus: 2, // FILLED — not working
          },
        ],
      );
      await connectDemo();

      const orders = await adapter.listOrders();
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({
        providerOrderId: '555',
        clientOrderId: 'caller-order-id-555',
        status: 'WORKING',
        instrument: 'EUR/USD',
        direction: 'SELL',
        requestedQuantity: '0.1',
        filledQuantity: '0',
        orderKind: 'LIMIT',
        limitPrice: '1.09',
        stopPrice: null,
        avgFillPrice: null,
        timeInForce: 'GTC',
        placedAt: new Date(1757000000000),
        updatedAt: new Date(1757000009999),
      });
    });

    it('maps a partially executed WORKING order to PARTIALLY_FILLED', async () => {
      scriptReconcile(
        [],
        [
          {
            orderId: 558,
            tradeData: {
              symbolId: 101,
              volume: 1_000_000,
              tradeSide: 1,
              openTimestamp: 1757000000000,
            },
            orderType: 2, // LIMIT
            orderStatus: 1, // ACCEPTED — still working
            limitPrice: 1.09,
            executedVolume: 400_000, // 0.04 of the requested 0.10
            executionPrice: 1.0866,
            timeInForce: 3, // IOC
          },
        ],
      );
      await connectDemo();

      const orders = await adapter.listOrders();
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({
        providerOrderId: '558',
        status: 'PARTIALLY_FILLED',
        requestedQuantity: '0.1',
        filledQuantity: '0.04',
        avgFillPrice: '1.0866',
        timeInForce: 'IOC',
      });
    });

    it('fails closed with NOT_CONNECTED before connect()', async () => {
      await expect(adapter.listOrders()).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
    });
  });

  describe('native exposure counts for policy review', () => {
    it('counts every native pending row, even unrecognized or unnormalizable rows', async () => {
      scriptReconcile([], [{ orderId: 999, orderType: 999, orderStatus: 999 }]);
      await connectDemo();
      expect(await adapter.readNativeExposureCounts()).toEqual({
        positionCount: 0,
        pendingOrderCount: 1,
      });
    });
    it('requires a native empty response before reporting no exposure', async () => {
      scriptReconcile([], []);
      await connectDemo();
      expect(await adapter.readNativeExposureCounts()).toEqual({
        positionCount: 0,
        pendingOrderCount: 0,
      });
    });
    it('rejects a disconnected adapter', async () => {
      await expect(adapter.readNativeExposureCounts()).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
    });
  });

  describe('native read-only open-position handover proof', () => {
    const connectionId = '9a2d306e-1e7c-45ef-859a-ff7ee3180300';
    const expected = { connectionId, providerAccountId: ACCOUNT_ID, accountMode: 'DEMO' as const };
    beforeEach(() => {
      adapter = new CTraderAdapter(client, 'ctrader', connectionId);
    });
    it('reads a real-shaped native protected position without sending a provider mutation', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();
      const first = await adapter.readNativeHandoverProof(expected);
      expect(first).toMatchObject({
        positionCount: 1,
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(
        server.requests.filter(
          (r) =>
            r.payloadType === CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ ||
            r.payloadType === CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ ||
            r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ,
        ),
      ).toHaveLength(0);
      scriptReconcile([{ ...SAMPLE_POSITION, trailingStopLoss: true }], []);
      expect((await adapter.readNativeHandoverProof(expected)).digest).not.toBe(first.digest);
    });
    it('reads fresh exact protection from raw native reconcile, including missing stop and independent readback', async () => {
      await connectDemo();
      scriptReconcile([{ ...SAMPLE_POSITION, stopLoss: undefined }], []);
      const first = await adapter.readNativeProtectionPosition(expected, '7654321');
      expect(first).toMatchObject({
        ...expected,
        positionId: '7654321',
        instrument: 'EUR/USD',
        nativeSymbolId: '101',
        nativeVolume: '1000000',
        direction: 'BUY',
        lotSize: '0.1',
        openPrice: '1.0865',
        stopLoss: '0',
        takeProfit: '1.1',
        trailingStop: false,
        guaranteedStop: false,
        observedAt: expect.any(Date),
      });
      scriptReconcile([SAMPLE_POSITION], []);
      const after = await adapter.readNativeProtectionPosition(expected, '7654321');
      expect(after?.stopLoss).toBe('1.08');
      expect(
        server.requests.filter(
          (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ,
        ),
      ).toHaveLength(0);
    });
    it('refuses wrong native identity and malformed target; absent position is not proof of amendment', async () => {
      await connectDemo();
      scriptReconcile([SAMPLE_POSITION], []);
      await expect(
        adapter.readNativeProtectionPosition(
          { ...expected, providerAccountId: SECOND_ACCOUNT_ID },
          '7654321',
        ),
      ).rejects.toThrow();
      await expect(
        adapter.readNativeProtectionPosition({ ...expected, accountMode: 'LIVE' }, '7654321'),
      ).rejects.toThrow();
      expect(await adapter.readNativeProtectionPosition(expected, '123')).toBeNull();
      for (const bad of [
        { ...SAMPLE_POSITION, stopLoss: -1 },
        { ...SAMPLE_POSITION, tradeData: { ...SAMPLE_POSITION.tradeData, volume: 0 } },
        { ...SAMPLE_POSITION, tradeData: { ...SAMPLE_POSITION.tradeData, tradeSide: 999 } },
      ]) {
        scriptReconcile([bad], []);
        await expect(adapter.readNativeProtectionPosition(expected, '7654321')).rejects.toThrow();
      }
    });
    it('managed repair refuses a changed native stop or a same-ID pending order instead of amending it', async () => {
      await connectDemo();
      scriptReconcile([SAMPLE_POSITION], []);
      const before = (await adapter.readNativeProtectionPosition(expected, '7654321'))!;
      const changes = { newStopLoss: '1.081', newTakeProfit: '1.1' };
      scriptReconcile([{ ...SAMPLE_POSITION, stopLoss: 1.082 }], []);
      await expect(adapter.modifyOrder('7654321', changes, before)).rejects.toThrow();
      scriptReconcile(
        [],
        [
          {
            orderId: 7654321,
            orderType: 2,
            orderStatus: 1,
            tradeData: SAMPLE_POSITION.tradeData,
            limitPrice: 1.08,
          },
        ],
      );
      await expect(adapter.modifyOrder('7654321', changes, before)).rejects.toThrow();
      expect(
        server.requests.filter(
          (r) =>
            r.payloadType === CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ ||
            r.payloadType === CTRADER_PAYLOAD_TYPE.AMEND_ORDER_REQ,
        ),
      ).toHaveLength(0);
    });
    it('managed repair emits exactly one native position amendment only for unchanged exact proof and prices', async () => {
      await connectDemo();
      scriptReconcile([SAMPLE_POSITION], []);
      const before = (await adapter.readNativeProtectionPosition(expected, '7654321'))!;
      await expect(
        adapter.modifyOrder('7654321', { newStopLoss: '1.0810001', newTakeProfit: '1.1' }, before),
      ).rejects.toThrow();
      const result = await adapter.modifyOrder(
        '7654321',
        { newStopLoss: '1.081', newTakeProfit: '1.1' },
        before,
      );
      expect(result.success).toBe(true);
      const writes = server.requests.filter(
        (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ,
      );
      expect(writes).toHaveLength(1);
      expect(writes[0].payload).toMatchObject({
        ctidTraderAccountId: Number(ACCOUNT_ID),
        positionId: 7654321,
        stopLoss: 1.081,
        takeProfit: 1.1,
      });
    });
    it('managed entry refuses a different provider account or environment before sending', async () => {
      await connectDemo();
      const order = {
        idempotencyKey: 'fixture',
        instrument: 'EUR/USD',
        direction: 'BUY' as const,
        lotSize: '0.1',
        stopLoss: '1.08',
        takeProfit: '1.1',
        connectionReference: ACCOUNT_ID,
      };
      await expect(
        adapter.placeOrder(order, { ...expected, providerAccountId: SECOND_ACCOUNT_ID }),
      ).rejects.toThrow();
      await expect(
        adapter.placeOrder(order, { ...expected, accountMode: 'LIVE' }),
      ).rejects.toThrow();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });
    it('managed close rejects partial sized or wrong native account/side/symbol and submits exact full volume only', async () => {
      await connectDemo();
      scriptReconcile([SAMPLE_POSITION], []);
      const close = {
        ...expected,
        positionId: '7654321',
        instrument: 'EUR/USD',
        direction: 'BUY' as const,
        lotSize: '0.1',
      };
      await expect(
        adapter.closeOrder('7654321', '0.01', { ...close, lotSize: '0.01' }),
      ).rejects.toThrow();
      await expect(
        adapter.closeOrder('7654321', '0.1', { ...close, providerAccountId: SECOND_ACCOUNT_ID }),
      ).rejects.toThrow();
      await expect(
        adapter.closeOrder('7654321', '0.1', { ...close, direction: 'SELL' }),
      ).rejects.toThrow();
      await expect(
        adapter.closeOrder('7654321', '0.1', { ...close, instrument: 'GBPUSD' }),
      ).rejects.toThrow();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
      await adapter.closeOrder('7654321', '0.1', close);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)?.payload).toMatchObject({
        positionId: 7654321,
        volume: 1000000,
        ctidTraderAccountId: Number(ACCOUNT_ID),
      });
    });
    it('rejects raw working orders, even those omitted by normalized listOrders', async () => {
      scriptReconcile([SAMPLE_POSITION], [{ orderId: 999, orderType: 999, orderStatus: 999 }]);
      await connectDemo();
      await expect(adapter.readNativeHandoverProof(expected)).rejects.toThrow(
        'PENDING_ORDER_HANDOVER_UNCERTIFIED',
      );
    });
    it('rejects raw incomplete position fields, unprotected positions, and unknown position shells', async () => {
      await connectDemo();
      for (const row of [
        { ...SAMPLE_POSITION, stopLoss: undefined },
        {
          ...SAMPLE_POSITION,
          tradeData: { ...SAMPLE_POSITION.tradeData, openTimestamp: undefined },
        },
        { ...SAMPLE_POSITION, tradeData: { ...SAMPLE_POSITION.tradeData, volume: 0 } },
        { ...SAMPLE_POSITION, tradeData: { ...SAMPLE_POSITION.tradeData, tradeSide: 99 } },
        { ...SAMPLE_POSITION, positionStatus: 2 },
      ]) {
        scriptReconcile([row], []);
        await expect(adapter.readNativeHandoverProof(expected)).rejects.toThrow();
      }
    });
    it('rejects cross-connection, native account and environment mismatches', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();
      for (const input of [
        { ...expected, connectionId: 'wrong' },
        { ...expected, providerAccountId: SECOND_ACCOUNT_ID },
        { ...expected, accountMode: 'LIVE' as const },
      ])
        await expect(adapter.readNativeHandoverProof(input)).rejects.toThrow();
    });
  });

  describe('getOrderById (2181 — including completed orders)', () => {
    it('maps a ProtoOAOrderDetailsRes into BrokerOrderState', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            order: {
              orderId: 555,
              tradeData: {
                symbolId: 101,
                volume: 1_000_000,
                tradeSide: 2,
                openTimestamp: 1757000000000,
              },
              orderType: 2, // LIMIT
              orderStatus: 1, // ACCEPTED
              limitPrice: 1.09,
              executedVolume: 0,
              clientOrderId: 'caller-order-id-555',
              timeInForce: 2,
              utcLastUpdateTimestamp: 1757000009999,
            },
            deal: [],
          },
          envelope,
        ),
      );
      await connectDemo();

      const order = await adapter.getOrderById('555');
      expect(order).toMatchObject({
        providerOrderId: '555',
        clientOrderId: 'caller-order-id-555',
        status: 'WORKING',
        instrument: 'EUR/USD',
        direction: 'SELL',
        requestedQuantity: '0.1',
        filledQuantity: '0',
        orderKind: 'LIMIT',
        limitPrice: '1.09',
        timeInForce: 'GTC',
        placedAt: new Date(1757000000000),
        updatedAt: new Date(1757000009999),
      });
      expect(order?.raw).toMatchObject({ orderId: 555 });
    });

    it('maps terminal (history) orders — FILLED with avgFillPrice', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            order: {
              orderId: 777,
              tradeData: {
                symbolId: 101,
                volume: 1_000_000,
                tradeSide: 1,
                openTimestamp: 1757000000000,
              },
              orderType: 1, // MARKET
              orderStatus: 2, // FILLED (history)
              executionPrice: 1.08651,
              executedVolume: 1_000_000,
            },
            deal: [
              {
                dealId: 9001,
                orderId: 777,
                positionId: 7001,
                volume: 1_000_000,
                filledVolume: 1_000_000,
                symbolId: 101,
                createTimestamp: 1757000001000,
                executionTimestamp: 1757000002000,
                executionPrice: 1.08651,
                tradeSide: 1,
                dealStatus: 1,
              },
            ],
          },
          envelope,
        ),
      );
      await connectDemo();

      const order = await adapter.getOrderById('777');
      expect(order).toMatchObject({
        providerOrderId: '777',
        providerPositionId: '7001',
        status: 'FILLED',
        orderKind: 'MARKET',
        requestedQuantity: '0.1',
        filledQuantity: '0.1',
        avgFillPrice: '1.08651',
      });
    });

    it.each([
      'account',
      'missing-account',
      'order',
      'related-order',
      'multiple-positions',
      'zero-position',
    ])('rejects inconsistent order-details identity: %s', async (fault) => {
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES,
          {
            ctidTraderAccountId:
              fault === 'missing-account'
                ? undefined
                : fault === 'account'
                  ? Number(payload.ctidTraderAccountId) + 1
                  : payload.ctidTraderAccountId,
            order: { orderId: fault === 'order' ? 778 : 777 },
            deal: [
              {
                orderId: fault === 'related-order' ? 778 : 777,
                positionId: fault === 'zero-position' ? 0 : 7001,
              },
              { orderId: 777, positionId: fault === 'multiple-positions' ? 7002 : 7001 },
            ],
          },
          envelope,
        ),
      );
      await connectDemo();
      await expect(adapter.getOrderById('777')).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
      });
    });

    it('returns null ONLY for a legitimate ORDER_NOT_FOUND answer', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) => ({
        clientMsgId: envelope.clientMsgId,
        payloadType: CTRADER_PAYLOAD_TYPE.OA_ERROR_RES,
        payload: {
          ctidTraderAccountId: payload.ctidTraderAccountId,
          errorCode: 'ORDER_NOT_FOUND',
          description: 'No such order',
        },
      }));
      await connectDemo();

      expect(await adapter.getOrderById('999999')).toBeNull();
      // A non-numeric id is passed through verbatim — the provider rules.
      expect(await adapter.getOrderById('contract-nonexistent-order')).toBeNull();
      // The request went to the wire in both cases.
      expect(
        server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ),
      ).toHaveLength(2);
    });

    it('fails closed with BROKER_SERVER_ERROR when the order payload is missing', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) =>
        echo(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES, { deal: [] }, envelope),
      );
      await connectDemo();

      await expect(adapter.getOrderById('555')).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
      });
    });

    it('fails closed with NOT_CONNECTED before connect()', async () => {
      await expect(adapter.getOrderById('555')).rejects.toMatchObject({
        code: BrokerErrorCode.NOT_CONNECTED,
      });
    });
  });

  // ─── Order lifecycle operations ────────────────────────────────────────────

  describe('closeOrder (2111)', () => {
    it('closes the full position volume by default', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();

      const result = await adapter.closeOrder('7654321');
      expect(result.success).toBe(true);
      expect(result.status).toBe('FILLED');
      expect(result.brokerNativeOrderId).toBe('7654398');
      expect(result.brokerNativeDealId).toBe('7654399');
      expect(result.externalOrderId).toBe('7654321');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)!.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        positionId: 7654321,
        volume: 1_000_000,
      });
    });

    it('does not attribute an accepted close to a position that subsequently disappears', async () => {
      let positions = [SAMPLE_POSITION];
      server.on(CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.RECONCILE_RES,
          { ctidTraderAccountId: payload.ctidTraderAccountId, position: positions, order: [] },
          envelope,
        ),
      );
      server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) => {
        positions = [];
        return echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 2, // ORDER_ACCEPTED: successful close acknowledgement
            position: { positionId: payload.positionId },
          },
          envelope,
        );
      });
      await connectDemo();

      await expect(adapter.closeOrder('7654321')).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
        dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
        isRetryable: false,
      });
      expect(
        server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
      ).toHaveLength(1);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ)).toBeUndefined();
    });

    it('polls read-only order details until the acknowledged close is provably filled', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 2,
            order: { orderId: 7654398, orderType: 1, positionId: payload.positionId },
          },
          envelope,
        ),
      );
      let reads = 0;
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) => {
        reads += 1;
        // First read: the provider has accepted but not yet processed the fill.
        // Second read: the terminal deal is visible.
        const filled = reads >= 2;
        return echo(
          CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            order: {
              orderId: payload.orderId,
              orderType: 1,
              orderStatus: filled ? 2 : 1,
              positionId: 7654321,
              closingOrder: true,
              tradeData: { symbolId: 101, tradeSide: 2, volume: 1000000 },
              executedVolume: filled ? 1000000 : 0,
              executionPrice: filled ? 1.087 : 0,
            },
            deal: filled
              ? [
                  {
                    dealId: 7654399,
                    orderId: payload.orderId,
                    positionId: 7654321,
                    symbolId: 101,
                    tradeSide: 2,
                    dealStatus: 2,
                    volume: 1000000,
                    filledVolume: 1000000,
                    executionPrice: 1.087,
                    executionTimestamp: 1757000000456,
                    closePositionDetail: { closedVolume: 1000000 },
                  },
                ]
              : [],
          },
          envelope,
        );
      });
      await connectDemo();
      await expect(adapter.closeOrder('7654321')).resolves.toMatchObject({
        status: 'FILLED',
        brokerNativeOrderId: '7654398',
        brokerNativeDealId: '7654399',
      });
      expect(
        server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
      ).toHaveLength(1);
      expect(reads).toBe(2);
    });

    it.each(['market', 'protective', 'foreign-account', 'missing-deal', 'wrong-volume'])(
      'requires exact native order details for an acknowledged close: %s',
      async (kind) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              executionType: 2,
              order: { orderId: 7654398, orderType: 1, positionId: payload.positionId },
            },
            envelope,
          ),
        );
        server.on(CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_RES,
            {
              ctidTraderAccountId: kind === 'foreign-account' ? 123 : payload.ctidTraderAccountId,
              order: {
                orderId: payload.orderId,
                orderType: kind === 'protective' ? 4 : 1,
                orderStatus: 2,
                positionId: 7654321,
                closingOrder: true,
                tradeData: { symbolId: 101, tradeSide: 2, volume: 1000000 },
                executedVolume: 1000000,
                executionPrice: 1.087,
              },
              deal:
                kind === 'missing-deal'
                  ? []
                  : [
                      {
                        dealId: 7654399,
                        orderId: payload.orderId,
                        positionId: 7654321,
                        symbolId: 101,
                        tradeSide: 2,
                        dealStatus: 2,
                        volume: 1000000,
                        filledVolume: 1000000,
                        executionPrice: 1.087,
                        executionTimestamp: 1757000000456,
                        closePositionDetail: {
                          closedVolume: kind === 'wrong-volume' ? 500000 : 1000000,
                        },
                      },
                    ],
            },
            envelope,
          ),
        );
        await connectDemo();
        if (kind === 'market') {
          await expect(adapter.closeOrder('7654321')).resolves.toMatchObject({
            status: 'FILLED',
            externalOrderId: '7654321',
            brokerNativeOrderId: '7654398',
            brokerNativeDealId: '7654399',
            filledPrice: '1.087',
          });
        } else {
          await expect(adapter.closeOrder('7654321')).rejects.toMatchObject({
            dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
            isRetryable: false,
          });
        }
        expect(
          server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
        ).toHaveLength(1);
        expect(
          server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_DETAILS_REQ),
        ).not.toHaveLength(0);
      },
    );

    it.each(['account', 'missing-account', 'position', 'order', 'deal'])(
      'refuses to attribute a mismatched close response: %s',
      async (fault) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
            {
              ctidTraderAccountId:
                fault === 'missing-account'
                  ? undefined
                  : fault === 'account'
                    ? Number(payload.ctidTraderAccountId) + 1
                    : payload.ctidTraderAccountId,
              executionType: 3,
              position:
                fault === 'position' ? { positionId: Number(payload.positionId) + 1 } : undefined,
              order: fault === 'order' ? { positionId: Number(payload.positionId) + 1 } : undefined,
              deal: fault === 'deal' ? { positionId: Number(payload.positionId) + 1 } : undefined,
            },
            envelope,
          ),
        );
        await connectDemo();
        await expect(adapter.closeOrder('7654321')).rejects.toMatchObject({
          code: BrokerErrorCode.BROKER_SERVER_ERROR,
          dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
          isRetryable: false,
        });
        expect(
          server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
        ).toHaveLength(1);
      },
    );

    it('retains uncertainty when an accepted close has no native order identity', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 2,
            position: { positionId: payload.positionId },
          },
          envelope,
        ),
      );
      await connectDemo();
      await expect(adapter.closeOrder('7654321')).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
        dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
        isRetryable: false,
      });
      expect(
        server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
      ).toHaveLength(1);
    }, 15000);

    it.each(['partial-event', 'short-volume', 'missing-deal', 'wrong-order', 'server-event'])(
      'keeps incomplete native close evidence unresolved: %s',
      async (fault) => {
        scriptReconcile([SAMPLE_POSITION], []);
        server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              executionType: fault === 'partial-event' ? 11 : 3,
              isServerEvent: fault === 'server-event',
              order: fault === 'wrong-order' ? { orderId: 7654397 } : undefined,
              deal:
                fault === 'missing-deal'
                  ? undefined
                  : {
                      dealId: 7654399,
                      orderId: 7654398,
                      positionId: payload.positionId,
                      symbolId: 101,
                      tradeSide: 2,
                      dealStatus: 2,
                      volume: payload.volume,
                      filledVolume: fault === 'short-volume' ? 500_000 : payload.volume,
                      executionPrice: 1.087,
                      executionTimestamp: 1757000000456,
                    },
            },
            envelope,
          ),
        );
        await connectDemo();
        await expect(adapter.closeOrder('7654321')).rejects.toMatchObject({
          code: BrokerErrorCode.BROKER_SERVER_ERROR,
          dispatchCertainty: ProviderDispatchCertainty.MAY_HAVE_REACHED_PROVIDER,
          isRetryable: false,
        });
        expect(
          server.requests.filter((r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ),
        ).toHaveLength(1);
      },
    );

    it('converts partial close lot sizes into cents', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();

      await adapter.closeOrder('7654321', '0.05');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)!.payload).toMatchObject({
        positionId: 7654321,
        volume: 500_000,
      });
    });

    it('fails closed with INVALID_LOT_SIZE when the partial close exceeds the position volume', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();

      await expect(adapter.closeOrder('7654321', '2')).rejects.toMatchObject({
        code: BrokerErrorCode.INVALID_LOT_SIZE,
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
    });

    it('fails closed with POSITION_NOT_FOUND for unknown ids', async () => {
      scriptReconcile([], []);
      await connectDemo();
      await expect(adapter.closeOrder('123')).rejects.toMatchObject({
        code: BrokerErrorCode.POSITION_NOT_FOUND,
      });
    });

    it('maps an ORDER_REJECTED close execution to a REJECTED result', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 7, // ORDER_REJECTED
            errorCode: 'POSITION_NOT_OPEN',
          },
          envelope,
        ),
      );
      await connectDemo();

      const result = await adapter.closeOrder('7654321');
      expect(result).toMatchObject({
        success: false,
        status: 'REJECTED',
        brokerMessage: 'POSITION_NOT_OPEN',
      });
    });
  });

  describe('modifyOrder (2110 positions / 2109 orders)', () => {
    it('amends an open POSITION via ProtoOAAmendPositionSLTPReq with absolute prices', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();

      const result = await adapter.modifyOrder('7654321', {
        newStopLoss: '1.075',
        newTakeProfit: '1.11',
      });
      expect(result.success).toBe(true);
      expect(
        findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)!.payload,
      ).toMatchObject({
        ctidTraderAccountId: 1234567,
        positionId: 7654321,
        stopLoss: 1.075,
        takeProfit: 1.11,
      });
    });

    it('normalizes position SL/TP to the cTrader symbol precision before amendment', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      await connectDemo();

      const result = await adapter.modifyOrder('7654321', {
        newStopLoss: '0.702765',
        newTakeProfit: '0.704065',
      });

      expect(result.success).toBe(true);
      expect(
        findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ)!.payload,
      ).toMatchObject({
        ctidTraderAccountId: 1234567,
        positionId: 7654321,
        stopLoss: 0.70277,
        takeProfit: 0.70407,
      });
    });

    it('amends a WORKING ORDER via ProtoOAAmendOrderReq (SL/TP fields)', async () => {
      scriptReconcile(
        [],
        [
          {
            orderId: 555,
            tradeData: {
              symbolId: 101,
              volume: 1_000_000,
              tradeSide: 1,
              openTimestamp: 1757000000000,
            },
            orderType: 2,
            orderStatus: 1,
            limitPrice: 1.00324,
          },
        ],
      );
      await connectDemo();

      const result = await adapter.modifyOrder('555', { newStopLoss: '1.07' });
      expect(result.success).toBe(true);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.AMEND_ORDER_REQ)!.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        orderId: 555,
        volume: 1_000_000,
        limitPrice: 1.00324,
        stopLoss: 1.07,
      });
    });

    it('fails closed with POSITION_NOT_FOUND when neither a position nor an order matches', async () => {
      scriptReconcile([], []);
      await connectDemo();
      await expect(adapter.modifyOrder('123', { newStopLoss: '1.07' })).rejects.toMatchObject({
        code: BrokerErrorCode.POSITION_NOT_FOUND,
      });
    });
  });

  describe('cancelOrder (2108)', () => {
    const WORKING_ORDER = [
      {
        orderId: 555,
        tradeData: { symbolId: 101, volume: 1_000_000, tradeSide: 1, openTimestamp: 1757000000000 },
        orderType: 2,
        orderStatus: 1,
      },
    ];

    it('cancels a working order through ProtoOACancelOrderReq', async () => {
      scriptReconcile([], WORKING_ORDER);
      await connectDemo();

      const result = await adapter.cancelOrder('555');
      expect(result.success).toBe(true);
      expect(result.status).toBe('FILLED');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CANCEL_ORDER_REQ)!.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        orderId: 555,
      });
    });

    it('fails closed with POSITION_NOT_FOUND for unknown order ids', async () => {
      scriptReconcile([], []);
      await connectDemo();
      await expect(adapter.cancelOrder('123')).rejects.toMatchObject({
        code: BrokerErrorCode.POSITION_NOT_FOUND,
      });
    });

    it('maps ORDER_CANCEL_REJECTED (8) to a REJECTED result', async () => {
      scriptReconcile([], WORKING_ORDER);
      server.on(CTRADER_PAYLOAD_TYPE.CANCEL_ORDER_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXECUTION_EVENT,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            executionType: 8,
            errorCode: 'UNABLE_TO_CANCEL_ORDER',
          },
          envelope,
        ),
      );
      await connectDemo();

      const result = await adapter.cancelOrder('555');
      expect(result).toMatchObject({ success: false, status: 'REJECTED' });
    });
  });

  describe('cleanupDemoValidationExposure', () => {
    it('closes and cancels only stale harness-labelled DEMO exposure', async () => {
      await connectDemo();

      const harnessPosition = {
        ...SAMPLE_POSITION,
        positionId: 7001,
        tradeData: {
          ...SAMPLE_POSITION.tradeData,
          label: 'harness-old-validation-position',
          comment: 'harness-old-validation-position',
        },
      };
      const unrelatedPosition = {
        ...SAMPLE_POSITION,
        positionId: 7002,
        tradeData: {
          ...SAMPLE_POSITION.tradeData,
          label: 'irexpro-ai-position',
          comment: 'normal-user-exposure',
        },
      };
      const harnessOrder = {
        orderId: 8001,
        tradeData: {
          symbolId: 101,
          volume: 1_000_000,
          tradeSide: 1,
          openTimestamp: 1757000000000,
          label: 'harness-old-validation-order',
          comment: 'harness-old-validation-order',
        },
        orderType: 2,
        orderStatus: 1,
        limitPrice: 1.00324,
      };
      const unrelatedOrder = {
        ...harnessOrder,
        orderId: 8002,
        tradeData: {
          ...harnessOrder.tradeData,
          label: 'irexpro-ai-order',
          comment: 'normal-user-order',
        },
      };

      const fetchReconcile = jest
        .fn()
        .mockResolvedValueOnce({
          positions: [harnessPosition, unrelatedPosition],
          orders: [harnessOrder, unrelatedOrder],
        })
        .mockResolvedValueOnce({
          positions: [unrelatedPosition],
          orders: [unrelatedOrder],
        });
      Object.defineProperty(adapter, 'fetchReconcile', { value: fetchReconcile });
      const closeSpy = jest.spyOn(adapter, 'closeOrder').mockResolvedValue({
        success: true,
        externalOrderId: '7001',
        status: 'FILLED',
      });
      const cancelSpy = jest.spyOn(adapter, 'cancelOrder').mockResolvedValue({
        success: true,
        externalOrderId: '8001',
        status: 'FILLED',
      });

      await expect(adapter.cleanupDemoValidationExposure()).resolves.toEqual({
        positionsClosed: 1,
        ordersCancelled: 1,
        remainingPositions: 0,
        remainingOrders: 0,
      });
      expect(fetchReconcile).toHaveBeenCalledTimes(2);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledWith('7001');
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith('8001');
      expect(closeSpy).not.toHaveBeenCalledWith('7002');
      expect(cancelSpy).not.toHaveBeenCalledWith('8002');
    });

    it('fails closed outside DEMO mode', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await expect(adapter.cleanupDemoValidationExposure()).rejects.toMatchObject({
        code: BrokerErrorCode.INVALID_REQUEST,
      });
    });

    it('fails when tagged validation exposure remains after cleanup', async () => {
      await connectDemo();
      const harnessPosition = {
        ...SAMPLE_POSITION,
        positionId: 7003,
        tradeData: {
          ...SAMPLE_POSITION.tradeData,
          label: 'harness-still-open',
          comment: 'harness-still-open',
        },
      };
      const fetchReconcile = jest
        .fn()
        .mockResolvedValue({ positions: [harnessPosition], orders: [] });
      Object.defineProperty(adapter, 'fetchReconcile', { value: fetchReconcile });
      jest.spyOn(adapter, 'closeOrder').mockResolvedValue({
        success: true,
        externalOrderId: '7003',
        status: 'FILLED',
      });

      await expect(adapter.cleanupDemoValidationExposure()).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
        message: expect.stringContaining('still present'),
      });
    });
  });

  describe('closeAllOrders', () => {
    it('closes every open position sequentially and reports counts', async () => {
      scriptReconcile([SAMPLE_POSITION, { ...SAMPLE_POSITION, positionId: 7654399 }], []);
      await connectDemo();

      const result = await adapter.closeAllOrders();
      expect(result.closedCount).toBe(2);
      expect(result.failedCount).toBe(0);
      expect(result.errors).toHaveLength(0);
      const closes = server.requests.filter(
        (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ,
      );
      expect(closes).toHaveLength(2);
    });

    it('counts per-position failures honestly', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_ERROR_EVENT,
          { errorCode: 'POSITION_LOCKED', description: 'cannot close' },
          envelope,
        ),
      );
      await connectDemo();

      const result = await adapter.closeAllOrders();
      expect(result.closedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(result.errors[0]).toContain('7654321');
    });
  });

  // ─── Account state (2121 + 2187) ───────────────────────────────────────────

  describe('getAccountInfo / getAccountBalance', () => {
    it('maps the trader payload with moneyDigits + leverageInCents and computes equity/margin as decimal strings', async () => {
      scriptReconcile([SAMPLE_POSITION], []);
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();

      const info = await adapter.getAccountInfo();
      expect(info).toMatchObject({
        accountId: ACCOUNT_ID,
        currency: 'USD',
        leverage: 300, // 30000 cents → 1:300
        balance: '100.53099944', // 10 053 099 944 / 10^8 (documented example)
        equity: '100.53099944',
        margin: '3000.00', // position usedMargin 300 000 / 10^2
        freeMargin: '-2899.46900056',
        marginLevel: '3.35',
      });
    });

    it('sums unrealized PnL across positions into equity', async () => {
      scriptReconcile([], []);
      server.on(CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_POSITION_UNREALIZED_PNL_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            positionUnrealizedPnL: [
              { positionId: 1, grossUnrealizedPnL: 10000, netUnrealizedPnL: 10000 },
              { positionId: 2, grossUnrealizedPnL: 5000, netUnrealizedPnL: 5000 },
            ],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
      await connectDemo();

      const balance = await adapter.getAccountBalance();
      expect(balance.balance).toBe('100.53099944');
      expect(balance.equity).toBe('250.53099944'); // + 150.00 PnL (10 000 + 5 000 / 10^2)
      expect(balance.currency).toBe('USD');
      expect(balance.timestamp).toBeInstanceOf(Date);
    });
  });

  // ─── Margin (2139) ─────────────────────────────────────────────────────────

  describe('getRequiredMargin (2139)', () => {
    function scriptMargin(buyMargin: number, sellMargin: number): void {
      server.on(CTRADER_PAYLOAD_TYPE.EXPECTED_MARGIN_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.EXPECTED_MARGIN_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            margin: [{ volume: (payload.volume as number[])[0], buyMargin, sellMargin }],
            moneyDigits: 2,
          },
          envelope,
        ),
      );
    }

    it('uses the buy margin for BUY and the sell margin for SELL (moneyDigits applied)', async () => {
      scriptMargin(400_000, 600_000);
      await connectDemo();

      const buy = await adapter.getRequiredMargin({
        instrument: 'EUR/USD',
        lotSize: '0.10',
        direction: 'BUY',
      });
      expect(buy).toBe('4000.00');

      const sell = await adapter.getRequiredMargin({
        instrument: 'EUR/USD',
        lotSize: '0.10',
        direction: 'SELL',
      });
      expect(sell).toBe('6000.00');

      const request = findRequest(server, CTRADER_PAYLOAD_TYPE.EXPECTED_MARGIN_REQ)!;
      expect(request.payload).toMatchObject({
        ctidTraderAccountId: 1234567,
        symbolId: 101,
        volume: [1_000_000],
      });
    });

    it('returns null (Risk Engine fails closed) for unknown instruments', async () => {
      await connectDemo();
      const margin = await adapter.getRequiredMargin({
        instrument: 'NOPE/XXX',
        lotSize: '0.10',
        direction: 'BUY',
      });
      expect(margin).toBeNull();
    });
  });

  // ─── Market data (2114/2116, 2127→2131, 2137) ──────────────────────────────

  describe('getInstrumentList', () => {
    it('maps symbol details into min/max/step lots and contract size (batched 2116)', async () => {
      await connectDemo();
      const instruments = await adapter.getInstrumentList();

      expect(instruments).toHaveLength(2);
      const eurusd = instruments.find((i) => i.symbol === 'EUR/USD')!;
      expect(eurusd).toMatchObject({
        digits: 5,
        minLot: '0.0001', // 1 000 cents / 10 000 000
        maxLot: '10', // 100 000 000 cents
        lotStep: '0.0001',
        contractSize: '100000.00', // 10 000 000 cents = 100 000 units
      });
      // ONE batched SymbolById request for both symbols.
      const symbolById = findRequest(server, CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_REQ)!;
      expect(symbolById.payload?.symbolId).toEqual([101, 102]);
    });
  });

  describe('getInstrumentList minimum stop metadata', () => {
    it('passes through cTrader native slDistance and its declared point/percentage units', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_REQ, (payload, envelope) => {
        const ids = Array.isArray(payload.symbolId) ? (payload.symbolId as number[]) : [];
        return {
          clientMsgId: envelope.clientMsgId,
          payloadType: CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_RES,
          payload: {
            symbol: ids.map((symbolId) => ({
              symbolId,
              digits: 5,
              pipPosition: 4,
              minVolume: 1000,
              maxVolume: 100000000,
              stepVolume: 1000,
              lotSize: 10000000,
              slDistance: symbolId === 101 ? 25 : 2,
              distanceSetIn: symbolId === 101 ? 1 : 2,
            })),
          },
        };
      });
      await connectDemo();
      const items = await adapter.getInstrumentList();
      const major = items.find((i) => i.symbol === 'EUR/USD');
      expect(major).toMatchObject({
        minStopLossDistance: '25',
        minStopLossDistanceUnit: 'POINTS',
      });
      const other = items.find((i) => i.symbol !== 'EUR/USD');
      expect(other).toMatchObject({
        minStopLossDistance: '2',
        minStopLossDistanceUnit: 'PERCENTAGE',
      });
    });

    it('distinguishes explicit zero SL distance from missing optional provider distance', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_REQ, (payload, envelope) => {
        const ids = Array.isArray(payload.symbolId) ? (payload.symbolId as number[]) : [];
        return {
          clientMsgId: envelope.clientMsgId,
          payloadType: CTRADER_PAYLOAD_TYPE.SYMBOL_BY_ID_RES,
          payload: {
            symbol: ids.map((symbolId, index) => ({
              symbolId,
              digits: 5,
              pipPosition: 4,
              minVolume: 1000,
              maxVolume: 100000000,
              stepVolume: 1000,
              lotSize: 10000000,
              ...(index === 0 ? { slDistance: 0, distanceSetIn: 1 } : { distanceSetIn: 1 }),
            })),
          },
        };
      });
      await connectDemo();
      const specs = await adapter.getInstrumentList();
      const first = specs.find((i) => i.symbol === 'EUR/USD');
      expect(first).toMatchObject({
        minStopLossDistance: '0',
        minStopLossDistanceUnit: 'POINTS',
      });
      const second = specs.find((i) => i.symbol !== 'EUR/USD');
      expect(second?.minStopLossDistance).toBeUndefined();
      expect(second?.minStopLossDistanceUnit).toBeUndefined();
    });
  });

  describe('getCurrentPrice', () => {
    it('subscribes, consumes one spot event and unsubscribes (spot ÷ 100 000)', async () => {
      await connectDemo();
      const price = await adapter.getCurrentPrice('EUR/USD');

      expect(price).toMatchObject({
        instrument: 'EUR/USD',
        bid: '1.08650',
        ask: '1.08700',
        spread: '0.00050',
        timestamp: expect.any(Date),
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ)!.payload).toMatchObject({
        symbolId: [101],
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.UNSUBSCRIBE_SPOTS_REQ)).toBeDefined();
    });

    it('fails closed with INVALID_INSTRUMENT for unknown symbols', async () => {
      await connectDemo();
      await expect(adapter.getCurrentPrice('NOPE/XXX')).rejects.toMatchObject({
        code: BrokerErrorCode.INVALID_INSTRUMENT,
      });
    });
  });

  describe('getOHLCV (2137)', () => {
    it('maps trendbar deltas into exact OHLC decimal strings', async () => {
      await connectDemo();
      const bars = await adapter.getOHLCV('EUR/USD', 'M15', 10);

      const request = findRequest(server, CTRADER_PAYLOAD_TYPE.GET_TRENDBARS_REQ)!;
      expect(request.payload).toMatchObject({ symbolId: 101, period: 7 });

      expect(bars).toHaveLength(1);
      expect(bars[0]).toEqual({
        timestamp: new Date(29116666 * 60_000),
        open: '1.08610', // low 108600 + deltaOpen 10
        high: '1.08690', // low + deltaHigh 90
        low: '1.08600',
        close: '1.08660', // low + deltaClose 60
        volume: '100',
      });
    });

    it('fails closed with INVALID_REQUEST for unknown timeframes', async () => {
      await connectDemo();
      await expect(adapter.getOHLCV('EUR/USD', 'M7', 10)).rejects.toMatchObject({
        code: BrokerErrorCode.INVALID_REQUEST,
      });
    });
  });

  describe('broker-native historical tick research (DEMO-only, never an order)', () => {
    const start = new Date('2026-11-11T11:00:00Z');
    const end = new Date('2026-11-11T11:01:00Z');
    const startMs = start.getTime();

    it('reads both native BID and ASK sides from exact account and symbol via 2145', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_TICKDATA_RES,
          {
            ctidTraderAccountId: Number(ACCOUNT_ID),
            hasMore: false,
            tickData: [
              {
                timestamp: startMs + 10_000,
                tick: payload.type === 1 ? 110_010 : 110_018,
              },
            ],
          },
          envelope,
        ),
      );
      await connectDemo();
      const result = await adapter.getHistoricalBrokerTicksForResearch('EURUSD', start, end);
      expect(result.bidTicks).toEqual([{ atMs: startMs + 10_000, price: 1.1001 }]);
      expect(result.askTicks).toEqual([{ atMs: startMs + 10_000, price: 1.10018 }]);
      const requests = server.requests.filter(
        (x) => x.payloadType === CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ,
      );
      expect(requests).toHaveLength(2);
      expect(requests.map((x) => x.payload?.type)).toEqual([1, 2]);
      for (const r of requests)
        expect(r.payload).toMatchObject({
          ctidTraderAccountId: Number(ACCOUNT_ID),
          symbolId: 101,
          fromTimestamp: startMs,
          toTimestamp: end.getTime(),
        });
      expect(
        server.requests.some((r) =>
          [
            CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ,
            CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ,
            CTRADER_PAYLOAD_TYPE.AMEND_POSITION_SLTP_REQ,
          ].includes(r.payloadType as never),
        ),
      ).toBe(false);
    });

    it('rejects a historical response carrying another provider account ID', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_TICKDATA_RES,
          {
            ctidTraderAccountId: Number(SECOND_ACCOUNT_ID),
            hasMore: false,
            tickData: [{ timestamp: startMs + 10_000, tick: 110010 }],
          },
          envelope,
        ),
      );
      await connectDemo();
      await expect(
        adapter.getHistoricalBrokerTicksForResearch('EURUSD', start, end),
      ).rejects.toMatchObject({ code: BrokerErrorCode.BROKER_SERVER_ERROR });
      const reads = server.requests.filter(
        (x) => x.payloadType === CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ,
      );
      expect(reads).toHaveLength(1);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it('refuses a truncated provider page instead of treating incomplete history as a win', async () => {
      server.on(CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.GET_TICKDATA_RES,
          {
            hasMore: true,
            ctidTraderAccountId: Number(ACCOUNT_ID),
            tickData: [{ timestamp: startMs + 10_000, tick: 110010 }],
          },
          envelope,
        ),
      );
      await connectDemo();
      await expect(
        adapter.getHistoricalBrokerTicksForResearch('EURUSD', start, end),
      ).rejects.toThrow('INCOMPLETE_CTRADER_TICK_HISTORY_PAGE');
    });

    it('refuses LIVE sessions without sending historical requests', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await connectDemo();
      await expect(
        adapter.getHistoricalBrokerTicksForResearch('EURUSD', start, end),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_REQUEST });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ)).toBeUndefined();
    });

    it('refuses invalid or oversized historical windows', async () => {
      await connectDemo();
      await expect(
        adapter.getHistoricalBrokerTicksForResearch(
          'EURUSD',
          start,
          new Date(startMs + 13 * 60_000),
        ),
      ).rejects.toThrow('INVALID_BOUNDED_HISTORICAL_TICK_WINDOW');
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.GET_TICKDATA_REQ)).toBeUndefined();
    });
  });

  // ─── z.ai P1 DEMO: read-only deal + current position evidence ────────────

  describe('readDemoPartialCloseProviderEvidence', () => {
    const from = new Date(1_800_000_000_000);
    const to = new Date(1_800_000_060_000);
    const target = {
      accountId: ACCOUNT_ID,
      positionId: '7654321',
      dealId: '99221',
      from,
      to,
    };

    function closingDeal(): Record<string, unknown> {
      return {
        dealId: 99221,
        orderId: 99220,
        positionId: 7654321,
        volume: 100_000,
        filledVolume: 100_000,
        symbolId: 101,
        createTimestamp: 1_800_000_000_200,
        executionTimestamp: 1_800_000_000_500,
        executionPrice: 1.1,
        tradeSide: 2,
        dealStatus: 2,
        closePositionDetail: {
          entryPrice: 1.09,
          grossProfit: 850,
          swap: -10,
          commission: 30,
          balance: 10_000,
          closedVolume: 100_000,
          moneyDigits: 2,
        },
      };
    }

    function scriptDealPage(deals: Record<string, unknown>[], hasMore = false): void {
      server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            deal: deals,
            hasMore,
          },
          envelope,
        ),
      );
    }

    it('reads independent deal and remaining snapshot without granting fill proof or dispatch', async () => {
      scriptDealPage([closingDeal()]);
      scriptReconcile(
        [{ ...SAMPLE_POSITION, tradeData: { ...SAMPLE_POSITION.tradeData, volume: 100_000 } }],
        [],
      );
      await connectDemo();

      const observed = await adapter.readDemoPartialCloseProviderEvidence(target);
      expect(observed).toMatchObject({
        source: 'DEAL_LIST_AND_RECONCILE',
        accountId: ACCOUNT_ID,
        accountCurrency: 'USD',
        brokerPositionId: '7654321',
        providerDealId: '99221',
        providerOrderId: '99220',
        brokerFilledLots: '0.01',
        brokerLotsAfter: '0.01',
        brokerLotsBefore: null,
        grossRealisedPnlRaw: '8.50',
        commissionRaw: '0.30',
        swapRaw: '-0.10',
        feesSignVerified: false,
        canConfirm: false,
        canDispatchOrder: false,
      });
      const deals = server.requests.filter(
        (req) => req.payloadType === CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
      );
      expect(deals).toHaveLength(1);
      expect(deals[0].payload).toMatchObject({
        ctidTraderAccountId: Number(ACCOUNT_ID),
        maxRows: 200,
        fromTimestamp: from.getTime(),
        toTimestamp: to.getTime(),
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.RECONCILE_REQ)).toBeDefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
    });

    it('rejects any LIVE account before requesting history', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await connectDemo();
      await expect(adapter.readDemoPartialCloseProviderEvidence(target)).rejects.toMatchObject({
        code: BrokerErrorCode.ENVIRONMENT_MISMATCH,
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
    });

    it('rejects mismatched account identity before requesting history', async () => {
      await connectDemo();
      await expect(
        adapter.readDemoPartialCloseProviderEvidence({ ...target, accountId: SECOND_ACCOUNT_ID }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_REQUEST });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
    });

    it('rejects windows exceeding seven days', async () => {
      await connectDemo();
      await expect(
        adapter.readDemoPartialCloseProviderEvidence({
          ...target,
          to: new Date(from.getTime() + 8 * 86_400_000),
        }),
      ).rejects.toMatchObject({ code: BrokerErrorCode.INVALID_REQUEST });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
    });

    it('refuses truncated provider history rather than skipping equal-ms deals', async () => {
      scriptDealPage([closingDeal()], true);
      await connectDemo();
      await expect(adapter.readDemoPartialCloseProviderEvidence(target)).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
      });
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.RECONCILE_REQ)).toBeUndefined();
    });

    it('reports missing deal as null, never a successful reconciliation', async () => {
      scriptDealPage([]);
      await connectDemo();
      await expect(adapter.readDemoPartialCloseProviderEvidence(target)).resolves.toBeNull();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.RECONCILE_REQ)).toBeUndefined();
    });

    it('rejects duplicate or wrong-position deal identity', async () => {
      scriptDealPage([closingDeal(), closingDeal()]);
      await connectDemo();
      await expect(adapter.readDemoPartialCloseProviderEvidence(target)).rejects.toMatchObject({
        code: BrokerErrorCode.BROKER_SERVER_ERROR,
      });
    });

    it('keeps remaining volume unknown if cTrader no longer reports an open position', async () => {
      scriptDealPage([closingDeal()]);
      scriptReconcile([], []);
      await connectDemo();
      await expect(adapter.readDemoPartialCloseProviderEvidence(target)).resolves.toMatchObject({
        brokerLotsAfter: null,
        brokerLotsBefore: null,
        canConfirm: false,
      });
    });
  });

  // ─── Trade history (2133, hasMore pagination) ──────────────────────────────

  describe('getClosedTrades', () => {
    function closingDeal(positionId: number, executionTimestamp: number): Record<string, unknown> {
      return {
        dealId: positionId + 1,
        orderId: positionId + 2,
        positionId,
        volume: 1_000_000,
        filledVolume: 1_000_000,
        symbolId: 101,
        createTimestamp: executionTimestamp - 500,
        executionTimestamp,
        executionPrice: 1.09,
        tradeSide: 2,
        dealStatus: 2,
        closePositionDetail: {
          entryPrice: 1.0865,
          grossProfit: 12345,
          swap: -100,
          commission: 250,
          balance: 999,
          closedVolume: 1_000_000,
          moneyDigits: 2,
        },
      };
    }

    it('paginates through hasMore pages and maps closing deals to BrokerClosedTrade', async () => {
      let call = 0;
      server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) => {
        call += 1;
        if (call === 1) {
          return echo(
            CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              // A non-closing (opening) deal must be filtered out.
              deal: [
                {
                  dealId: 9,
                  orderId: 10,
                  positionId: 99,
                  volume: 1_000_000,
                  filledVolume: 1_000_000,
                  symbolId: 101,
                  executionTimestamp: 1757000000000,
                  tradeSide: 1,
                  dealStatus: 2,
                },
                closingDeal(7654321, 1757000100000),
              ],
              hasMore: true,
            },
            envelope,
          );
        }
        return echo(
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
          {
            ctidTraderAccountId: payload.ctidTraderAccountId,
            deal: [closingDeal(7654399, 1757000200000)],
            hasMore: false,
          },
          envelope,
        );
      });
      await connectDemo();

      const trades = await adapter.getClosedTrades(
        new Date(1757000000000),
        new Date(1757000300000),
      );

      expect(call).toBe(2);
      expect(trades).toHaveLength(2);
      expect(trades[0]).toMatchObject({
        externalOrderId: '7654321',
        instrument: 'EUR/USD',
        direction: 'SELL',
        lotSize: '0.1',
        openPrice: '1.0865',
        closePrice: '1.09',
        realisedPnl: '123.45',
        commission: '2.50',
        swap: '-1.00',
        closedAt: new Date(1757000100000),
        closeReason: 'UNKNOWN', // honest: cTrader deals carry no close reason
      });
      expect(trades[1].externalOrderId).toBe('7654399');
      // The second page advanced fromTimestamp past the last first-page deal.
      const pages = server.requests.filter(
        (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
      );
      expect(pages[1].payload).toMatchObject({ fromTimestamp: 1757000100001 });
    });

    it.each([true, false, undefined])(
      'strict history accepts only an explicit complete page (hasMore=%s)',
      async (hasMore) => {
        server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
            {
              ctidTraderAccountId: payload.ctidTraderAccountId,
              deal: [closingDeal(7654321, 1757000100000)],
              ...(hasMore === undefined ? {} : { hasMore }),
            },
            envelope,
          ),
        );
        await connectDemo();
        const result = adapter.getCompleteClosedTrades(
          new Date(1757000000000),
          new Date(1757000300000),
        );
        if (hasMore === false) {
          await expect(result).resolves.toMatchObject([
            { externalOrderId: '7654321', lotSize: '0.1' },
          ]);
        } else {
          await expect(result).rejects.toMatchObject({
            code: BrokerErrorCode.BROKER_SERVER_ERROR,
          });
        }
      },
    );

    describe('read-only exact LIVE terminal proof', () => {
      const position = 7654321;
      function fingerprint(openedAt: Date) {
        return {
          accountId: ACCOUNT_ID,
          currency: 'USD',
          positionId: String(position),
          openingReference: '7654330',
          instrument: 'EURUSD',
          direction: 'BUY' as const,
          lotSize: '0.1',
          fillPrice: '1.0865',
          openedAt,
        };
      }
      it.each(['complete', 'truncated', 'foreign', 'pending'] as const)(
        'checks native LIVE history and snapshot (%s)',
        async (scenario) => {
          adapter.setMode(BrokerMode.LIVE);
          await connectDemo();
          const openedAt = new Date(Date.now() - 120_000);
          const entry = {
            ...closingDeal(position, openedAt.getTime()),
            dealId: 7654331,
            orderId: 7654330,
            executionPrice: 1.0865,
            tradeSide: 1,
            closePositionDetail: undefined,
          };
          const close = closingDeal(position, openedAt.getTime() + 30_000);
          server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
            echo(
              CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
              {
                ctidTraderAccountId:
                  scenario === 'foreign'
                    ? Number(payload.ctidTraderAccountId) + 1
                    : payload.ctidTraderAccountId,
                deal: [entry, close],
                hasMore: scenario === 'truncated',
              },
              envelope,
            ),
          );
          server.on(CTRADER_PAYLOAD_TYPE.RECONCILE_REQ, (payload, envelope) =>
            echo(
              CTRADER_PAYLOAD_TYPE.RECONCILE_RES,
              {
                ctidTraderAccountId: payload.ctidTraderAccountId,
                position: [],
                order: scenario === 'pending' ? [{ orderId: 999 }] : [],
              },
              envelope,
            ),
          );
          const read = adapter.getVerifiedLiveTerminalClose(fingerprint(openedAt));
          if (scenario === 'complete')
            await expect(read).resolves.toMatchObject({
              externalOrderId: String(position),
              providerDealId: String(position + 1),
              providerNativeOrderId: String(position + 2),
              openedAt,
              closedAt: new Date(openedAt.getTime() + 30_000),
              lotSize: '0.1',
              realisedPnl: '123.45',
              commission: '2.50',
              swap: '-1.00',
            });
          else if (scenario === 'pending') await expect(read).resolves.toBeNull();
          else
            await expect(read).rejects.toMatchObject({ code: BrokerErrorCode.BROKER_SERVER_ERROR });
          expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
          expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
        },
      );
      it('never uses this LIVE proof path on DEMO or foreign account', async () => {
        await connectDemo();
        await expect(
          adapter.getVerifiedLiveTerminalClose(fingerprint(new Date(Date.now() - 120_000))),
        ).resolves.toBeNull();
        expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
      });
    });

    describe('legacy opening position identity proof', () => {
      const timestamp = 1757000100000;
      const entry = {
        ...closingDeal(7654321, timestamp),
        closePositionDetail: undefined,
        executionPrice: 1.0865,
        tradeSide: 1,
      };
      const request = {
        reference: '7654321',
        instrument: 'EURUSD',
        direction: 'BUY' as const,
        lotSize: '0.1',
        fillPrice: '1.0865',
        openedAt: new Date(timestamp),
      };
      function page(deals: Record<string, unknown>[], hasMore = false, foreign = false) {
        server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
          echo(
            CTRADER_PAYLOAD_TYPE.DEAL_LIST_RES,
            {
              ctidTraderAccountId: foreign
                ? Number(payload.ctidTraderAccountId) + 1
                : payload.ctidTraderAccountId,
              deal: deals,
              hasMore,
            },
            envelope,
          ),
        );
      }
      it.each(['7654321', '7654323'])(
        'proves the exact native position from legacy reference %s',
        async (reference) => {
          page([entry]);
          await connectDemo();
          await expect(adapter.getDemoOpeningPositionRef({ ...request, reference })).resolves.toBe(
            '7654321',
          );
        },
      );
      it.each([
        { executionPrice: 1.0866 },
        { filledVolume: 500_000 },
        { tradeSide: 2 },
        { dealStatus: 3 },
      ])('rejects mismatched or partial opening evidence %o', async (override) => {
        page([{ ...entry, ...override }]);
        await connectDemo();
        await expect(adapter.getDemoOpeningPositionRef(request)).resolves.toBeNull();
      });
      it('refuses an order/position namespace collision', async () => {
        page([entry, { ...entry, dealId: 999, orderId: 7654321, positionId: 987 }]);
        await connectDemo();
        await expect(adapter.getDemoOpeningPositionRef(request)).resolves.toBeNull();
      });
      it.each([
        [true, false],
        [false, true],
      ])('refuses incomplete or foreign account history', async (hasMore, foreign) => {
        page([entry], hasMore, foreign);
        await connectDemo();
        await expect(adapter.getDemoOpeningPositionRef(request)).rejects.toMatchObject({
          code: BrokerErrorCode.BROKER_SERVER_ERROR,
        });
      });
    });

    it('stops at the first page when hasMore is false', async () => {
      await connectDemo();
      const trades = await adapter.getClosedTrades(new Date(), new Date());
      expect(trades).toHaveLength(0);
      const pages = server.requests.filter(
        (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ,
      );
      expect(pages).toHaveLength(1);
    });
  });

  // ─── position-scoped legacy NULL-position identity proof (round 2) ─────────

  describe('position-scoped legacy position identity proof (broad deal history never requested)', () => {
    // Synthetic legacy-shape exception: external_position_id NULL while
    // external_order_id retains the broker POSITION reference (candidate =
    // the native position id). Every identifier below is synthetic.
    const position = 7654321;
    // Keep this single-window fixture relative to the test execution date.
    // Otherwise it eventually spans multiple provider history windows.
    const openedAt = Date.now() - 10 * 86_400_000;
    const openingOrderId = 7654330;
    const closingOrderId = 7654333;
    const entry = {
      dealId: 7654331,
      orderId: openingOrderId,
      positionId: position,
      volume: 1_000_000,
      filledVolume: 1_000_000,
      symbolId: 101,
      createTimestamp: openedAt - 500,
      executionTimestamp: openedAt,
      executionPrice: 1.0865,
      tradeSide: 1,
      dealStatus: 2,
    };
    const close = {
      ...entry,
      dealId: 7654332,
      orderId: closingOrderId,
      executionTimestamp: openedAt + 30_000,
      tradeSide: 2,
      closePositionDetail: {
        entryPrice: 1.0865,
        grossProfit: 12345,
        swap: -100,
        commission: 250,
        balance: 999,
        closedVolume: 1_000_000,
        moneyDigits: 2,
      },
    };
    const opening = {
      orderId: openingOrderId,
      positionId: position,
      utcLastUpdateTimestamp: openedAt,
    };
    const closing = {
      orderId: closingOrderId,
      positionId: position,
      utcLastUpdateTimestamp: openedAt + 30_000,
    };
    const request = {
      reference: String(position),
      instrument: 'EURUSD',
      direction: 'BUY' as const,
      lotSize: '0.1',
      fillPrice: '1.0865',
      openedAt: new Date(openedAt),
    };

    /** Scripts ONLY the position's OWN scoped pages (and nothing else). */
    function scriptScopedPages(options?: {
      deals?: Record<string, unknown>[];
      orders?: Record<string, unknown>[];
      dealHasMore?: boolean;
      foreign?: boolean;
      dealError?: boolean;
    }) {
      const foreign = options?.foreign ?? false;
      server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ, (payload, envelope) => {
        if (options?.dealError) {
          return echo(
            CTRADER_PAYLOAD_TYPE.OA_ERROR_RES,
            {
              errorCode: 'CH_NON_EXISTING_POSITION_ID',
              description: 'scripted: the candidate is not a position on this account',
            },
            envelope,
          );
        }
        return echo(
          CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_RES,
          {
            ctidTraderAccountId: foreign
              ? Number(payload.ctidTraderAccountId) + 1
              : payload.ctidTraderAccountId,
            hasMore: options?.dealHasMore ?? false,
            deal: options?.deals ?? [],
          },
          envelope,
        );
      });
      server.on(CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_RES,
          {
            ctidTraderAccountId: foreign
              ? Number(payload.ctidTraderAccountId) + 1
              : payload.ctidTraderAccountId,
            hasMore: false,
            order: options?.orders ?? [],
          },
          envelope,
        ),
      );
    }

    /** The previously refused broad opening-deal history request, scripted REFUSED. */
    function refuseBroadDealHistory() {
      server.on(CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ, (payload, envelope) =>
        echo(
          CTRADER_PAYLOAD_TYPE.OA_ERROR_RES,
          {
            errorCode: 'CH_PERMISSION_DENIED',
            description: 'scripted: broad deal history request refused',
          },
          envelope,
        ),
      );
    }

    it('proves the candidate from the strictly position-scoped pages while the broad opening-deal history request is refused', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      refuseBroadDealHistory();
      await connectDemo();
      const beforeProof = Date.now();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toMatchObject({
        positionId: position,
        openingOrderId,
      });
      const afterProof = Date.now();
      // Spotware rejects future history boundaries. Both scoped requests
      // must use the same present-time upper bound, without a future buffer.
      const historyRequests = server.requests.filter(
        (r) =>
          r.payloadType === CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ ||
          r.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ,
      );
      expect(historyRequests).toHaveLength(2);
      const toTimestamp = Number(historyRequests[0].payload?.toTimestamp);
      expect(toTimestamp).toBeGreaterThanOrEqual(beforeProof);
      expect(toTimestamp).toBeLessThanOrEqual(afterProof);
      expect(historyRequests[1].payload?.toTimestamp).toBe(toTimestamp);
      // The broad DEAL_LIST_REQ was NEVER sent — the proof came entirely
      // from the position's own scoped pages.
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
      // No order was ever placed and nothing was closed by this proof.
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.NEW_ORDER_REQ)).toBeUndefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.CLOSE_POSITION_REQ)).toBeUndefined();
      // Exactly the two strictly position-scoped page reads happened.
      expect(
        server.requests.filter(
          (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ,
        ),
      ).toHaveLength(1);
      expect(
        server.requests.filter(
          (r) => r.payloadType === CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ,
        ),
      ).toHaveLength(1);
    });

    it('treats a candidate that is not a position on the account — or a malformed reference — as unproven (null), not an error', async () => {
      // The provider refuses the unknown position reference outright.
      scriptScopedPages({ dealError: true });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
      // An empty but complete scoped page proves nothing either.
      scriptScopedPages({ deals: [], orders: [] });
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
      // Malformed candidate references are refused before ANY request.
      const requestsBefore = server.requests.length;
      for (const reference of ['', '0', '-5', 'abc', '7654321.5']) {
        await expect(
          adapter.proveDemoPositionScopedIdentity({ ...request, reference }),
        ).resolves.toBeNull();
      }
      expect(server.requests.length).toBe(requestsBefore);
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
    });

    it('refuses a mismatched instrument', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      await connectDemo();
      await expect(
        adapter.proveDemoPositionScopedIdentity({ ...request, instrument: 'GBPUSD' }),
      ).resolves.toBeNull();
    });

    it('refuses a mismatched direction', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      await connectDemo();
      await expect(
        adapter.proveDemoPositionScopedIdentity({ ...request, direction: 'SELL' }),
      ).resolves.toBeNull();
    });

    it('refuses a mismatched volume', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      await connectDemo();
      await expect(
        adapter.proveDemoPositionScopedIdentity({ ...request, lotSize: '0.2' }),
      ).resolves.toBeNull();
    });

    it('refuses a mismatched entry price', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      await connectDemo();
      await expect(
        adapter.proveDemoPositionScopedIdentity({ ...request, fillPrice: '1.0866' }),
      ).resolves.toBeNull();
    });

    it('refuses an opening outside the ±60 s local window', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing] });
      await connectDemo();
      await expect(
        adapter.proveDemoPositionScopedIdentity({
          ...request,
          openedAt: new Date(openedAt + 90_000),
        }),
      ).resolves.toBeNull();
    });

    it('refuses a partial opening deal (filled below ordered volume)', async () => {
      scriptScopedPages({
        deals: [{ ...entry, filledVolume: 500_000 }, close],
        orders: [opening, closing],
      });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a non-filled opening deal', async () => {
      scriptScopedPages({
        deals: [{ ...entry, dealStatus: 3 }, close],
        orders: [opening, closing],
      });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a multi-entry position', async () => {
      scriptScopedPages({
        deals: [entry, { ...entry, dealId: 7654341, orderId: 7654342 }, close],
        orders: [opening, { ...opening, orderId: 7654342 }, closing],
      });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses missing closing evidence', async () => {
      scriptScopedPages({ deals: [entry], orders: [opening] });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a closing deal unlinked from the scoped order page', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening] });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a truncated scoped page', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing], dealHasMore: true });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a foreign-account scoped page', async () => {
      scriptScopedPages({ deals: [entry, close], orders: [opening, closing], foreign: true });
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).resolves.toBeNull();
    });

    it('refuses a non-DEMO session with INVALID_REQUEST and never reads any page', async () => {
      adapter.setMode(BrokerMode.LIVE);
      await connectDemo();
      await expect(adapter.proveDemoPositionScopedIdentity(request)).rejects.toMatchObject({
        code: BrokerErrorCode.INVALID_REQUEST,
      });
      expect(
        findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_REQ),
      ).toBeUndefined();
      expect(
        findRequest(server, CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_REQ),
      ).toBeUndefined();
      expect(findRequest(server, CTRADER_PAYLOAD_TYPE.DEAL_LIST_REQ)).toBeUndefined();
    });
  });
});
