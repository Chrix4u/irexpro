/**
 * NATIVE ORDER-ID vs POSITION-ID IDENTITY — reconciliation regression proof
 * (PR #917 directive, 2026-12-02).
 *
 * INVESTIGATION FINDING (the reconciliation warning): cTrader assigns a
 * native ORDER id at placement and a DISTINCT native POSITION id when the
 * market order fills, and the authenticated closing-deal list is keyed by
 * the POSITION id (`BrokerClosedTrade.externalOrderId` — the adapter's
 * mapClosedDeal writes `String(deal.positionId)` into it). The durable
 * trade rows have TWO populations:
 *   (a) newer execution rows carry the ENTRY ORDER id in `externalOrderId`
 *       plus the separate `externalPositionId` column — for these, matching
 *       the position-keyed deal list by the ENTRY ORDER id finds NOTHING
 *       even when the economics are identical: the exact identity mismatch
 *       behind the deferred-settlement warnings (NO_EXACT_PROVIDER_POSITION /
 *       PROVIDER_DEAL_ABSENT / "Late cTrader DEMO settlement proof deferred");
 *   (b) older runner rows carry the native position ref itself in
 *       `externalOrderId` (the trade entity documents external_order_id as
 *       the broker order/position ref) with `externalPositionId` null —
 *       the proofs key on that durable ref directly.
 *
 * The reconciliation system correctly FAILS CLOSED on the mismatch and
 * recovers ONLY through exact identity proofs:
 *   1. proveCtraderEntryOrderPositionRef — a provider-authoritative FILLED
 *      entry ORDER row proves the ORDER→POSITION mapping (geometry-exact);
 *   2. the durable stored position ref (a FILLED MARKET order row carrying
 *      both native ids with exact owner/volume/price);
 *   3. the complete-history opening-deal recovery (#925
 *      getDemoOpeningPositionRef — adapter-level, covered in
 *      ctrader.adapter.spec.ts).
 *
 * This suite pins the exact identity and economic-proof invariants of the
 * pure proof core: the ORDER-id and POSITION-id namespaces are NEVER
 * interchangeable, identifiers are NEVER fabricated or zero-placeholder
 * accepted (native ids are positive integers — adapter parity with
 * `positionId <= 0` rejection), existing financial settlements are NEVER
 * altered (proofs return evidence only — booking goes through the
 * exact-decimal domain CAS), and every ambiguous case defers (matched:false)
 * instead of guessing.
 */
import type {
  BrokerClosedTrade,
  BrokerOrderState,
} from '../../broker/interfaces/broker-adapter.interface';
import {
  proveCtraderEntryOrderPositionRef,
  proveUniqueCtraderDemoSettlement,
  type UnsettledDemoTradeFingerprint,
} from './closed-demo-settlement-proof';
import { provePepperstoneDemoClosedOrderFill } from './closed-demo-order-deal-proof';
import { OrderStatus, OrderKind } from '../orders/order.enums';
import { TradeStatus } from '../entities/trade.entity';
import type { Order } from '../orders/order.entity';
import type { Trade } from '../entities/trade.entity';

const userId = '11111111-1111-1111-1111-111111111111';
const connectionId = '22222222-2222-2222-2222-222222222222';

/** The exact native identity pair of one cTrader DEMO position. */
const ENTRY_ORDER_ID = '28202854';
const POSITION_ID = '28202855';
const CLOSING_ORDER_ID = '28202856';
const CLOSING_DEAL_ID = '28202857';

function baseTrade(
  overrides: Partial<UnsettledDemoTradeFingerprint> = {},
): UnsettledDemoTradeFingerprint {
  return {
    externalOrderId: ENTRY_ORDER_ID,
    externalPositionId: POSITION_ID,
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '0.30',
    fillPrice: '1.08500',
    openedAt: new Date('2026-11-20T10:00:00Z'),
    closedAt: new Date('2026-11-20T11:00:00Z'),
    ...overrides,
  };
}

function closedDeal(overrides: Partial<BrokerClosedTrade> = {}): BrokerClosedTrade {
  return {
    // The closing-deal list is keyed by the POSITION id.
    externalOrderId: POSITION_ID,
    instrument: 'EURUSD',
    direction: 'SELL',
    lotSize: '0.30',
    openPrice: '1.08500',
    closePrice: '1.09200',
    stopLoss: '',
    takeProfit: '',
    realisedPnl: '-12.40',
    openedAt: new Date('2026-11-20T10:00:00Z'),
    closedAt: new Date('2026-11-20T11:00:00Z'),
    commission: '-4.20',
    swap: '-0.35',
    closeReason: 'TP',
    providerDealId: CLOSING_DEAL_ID,
    providerNativeOrderId: CLOSING_ORDER_ID,
    ...overrides,
  };
}

function providerEntryOrder(overrides: Partial<BrokerOrderState> = {}): BrokerOrderState {
  return {
    providerOrderId: ENTRY_ORDER_ID,
    providerPositionId: POSITION_ID,
    status: 'FILLED',
    instrument: 'EURUSD',
    direction: 'BUY',
    filledQuantity: '0.30',
    avgFillPrice: '1.08500',
    ...overrides,
  } as BrokerOrderState;
}

describe('native order-id / position-id identity — reconciliation regression proof', () => {
  // ── 1. The ORDER→POSITION mapping proof. ────────────────────────────────

  describe('proveCtraderEntryOrderPositionRef (the identity bridge)', () => {
    it('a provider-authoritative FILLED entry order proves the native position id with exact geometry', () => {
      expect(proveCtraderEntryOrderPositionRef(baseTrade(), providerEntryOrder())).toBe(
        POSITION_ID,
      );
    });

    it('the ORDER id and POSITION id namespaces are NEVER interchangeable — a missing/zero/non-numeric position id proves nothing', () => {
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ providerPositionId: undefined }),
        ),
      ).toBeNull();
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ providerPositionId: '0' }),
        ),
      ).toBeNull();
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ providerPositionId: 'not-native' }),
        ),
      ).toBeNull();
    });

    it("a provider order for a DIFFERENT native order id never proves this trade's position id", () => {
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ providerOrderId: '99999999' }),
        ),
      ).toBeNull();
    });

    it('an unfilled or geometry-mismatched entry order never proves the position id (no price/volume guessing)', () => {
      expect(
        proveCtraderEntryOrderPositionRef(baseTrade(), providerEntryOrder({ status: 'WORKING' })),
      ).toBeNull();
      expect(
        proveCtraderEntryOrderPositionRef(baseTrade(), providerEntryOrder({ direction: 'SELL' })),
      ).toBeNull();
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ filledQuantity: '0.10' }),
        ),
      ).toBeNull();
      expect(
        proveCtraderEntryOrderPositionRef(
          baseTrade(),
          providerEntryOrder({ avgFillPrice: '1.09000' }),
        ),
      ).toBeNull();
    });
  });

  // ── 2. The settlement proof is keyed by the POSITION id. ────────────────

  describe('proveUniqueCtraderDemoSettlement (the identity-mismatch warning source)', () => {
    const now = new Date('2026-11-20T12:00:00Z');

    it('a trade WITH its native position id settles exactly from the position-keyed deal list', () => {
      const proof = proveUniqueCtraderDemoSettlement(
        baseTrade(),
        [closedDeal()],
        'pepperstone-ctrader',
        'DEMO',
        now,
      );
      expect(proof.matched).toBe(true);
    });

    it('THE WARNING SCENARIO: a trade carrying only its native ENTRY ORDER id matches NO closing deal even with identical economics — the order-id namespace never settles a position-keyed deal', () => {
      // The exact identity mismatch behind the deferred-settlement
      // warnings: externalOrderId holds the ENTRY ORDER id and no position
      // id has been proven yet.
      const proof = proveUniqueCtraderDemoSettlement(
        baseTrade({ externalPositionId: null }),
        [closedDeal()],
        'pepperstone-ctrader',
        'DEMO',
        now,
      );
      expect(proof).toMatchObject({ matched: false, reason: 'NO_EXACT_PROVIDER_POSITION' });
    });

    it('after the position id is PROVEN (the identity bridge), the SAME deal list settles exactly — the full recovery chain', () => {
      const tradeWithOnlyOrderId = baseTrade({ externalPositionId: null });
      // Step 1: prove the position id from the provider's entry order row.
      const provenPositionId = proveCtraderEntryOrderPositionRef(
        tradeWithOnlyOrderId,
        providerEntryOrder(),
      );
      expect(provenPositionId).toBe(POSITION_ID);
      // Step 2: settle with the proven identity.
      const proof = proveUniqueCtraderDemoSettlement(
        { ...tradeWithOnlyOrderId, externalPositionId: provenPositionId },
        [closedDeal()],
        'pepperstone-ctrader',
        'DEMO',
        now,
      );
      expect(proof.matched).toBe(true);
    });

    it('multiple closing deals on one position are UNSAFE — never book one as the terminal outcome', () => {
      const proof = proveUniqueCtraderDemoSettlement(
        baseTrade(),
        [closedDeal(), closedDeal({ closeReason: 'MANUAL', realisedPnl: '-1.00' })],
        'pepperstone-ctrader',
        'DEMO',
        now,
      );
      expect(proof).toMatchObject({ matched: false, reason: 'MULTIPLE_CLOSING_DEALS_UNSAFE' });
    });

    it('exact economics are mandatory — entry price, full volume, close price and fee signs never guessed', () => {
      expect(
        proveUniqueCtraderDemoSettlement(
          baseTrade(),
          [closedDeal({ openPrice: '1.09000' })],
          'pepperstone-ctrader',
          'DEMO',
          now,
        ),
      ).toMatchObject({ matched: false, reason: 'ENTRY_PRICE_OR_FULL_VOLUME_MISMATCH' });
      expect(
        proveUniqueCtraderDemoSettlement(
          baseTrade(),
          [closedDeal({ commission: '4.20' })],
          'pepperstone-ctrader',
          'DEMO',
          now,
        ),
      ).toMatchObject({ matched: false, reason: 'UNVERIFIED_FINANCIAL_SIGN_OR_VALUE' });
      expect(
        proveUniqueCtraderDemoSettlement(
          baseTrade(),
          [closedDeal({ swap: null as unknown as string })],
          'pepperstone-ctrader',
          'DEMO',
          now,
        ),
      ).toMatchObject({ matched: false, reason: 'UNVERIFIED_FINANCIAL_SIGN_OR_VALUE' });
    });
  });

  // ── 3. Closing-order identity attribution — three separate namespaces. ──

  describe('provePepperstoneDemoClosedOrderFill (three namespaces, never cross-substituted)', () => {
    function orderFixture(overrides: Partial<Order> = {}): Order {
      return {
        userId,
        brokerConnectionId: connectionId,
        tradeId: 'trade-1',
        status: OrderStatus.RECONCILIATION_PENDING,
        providerOrderId: null,
        orderKind: OrderKind.MARKET,
        instrument: 'EURUSD',
        direction: 'SELL',
        requestedQuantity: '0.30',
        filledQuantity: '0',
        avgFillPrice: null,
        createdAt: new Date('2026-11-20T10:58:00Z'),
        submittedAt: new Date('2026-11-20T10:59:00Z'),
        ...overrides,
      } as Order;
    }

    function tradeFixture(overrides: Partial<Trade> = {}): Trade {
      return {
        id: 'trade-1',
        userId,
        brokerConnectionId: connectionId,
        status: TradeStatus.CLOSED,
        instrument: 'EURUSD',
        direction: 'BUY',
        externalPositionId: POSITION_ID,
        externalOrderId: ENTRY_ORDER_ID,
        lotSize: '0.30',
        openedAt: new Date('2026-11-20T10:00:00Z'),
        closedAt: new Date('2026-11-20T11:00:00Z'),
        exitPrice: '1.09200',
        realisedPnl: '-12.40',
        ...overrides,
      } as Trade;
    }

    const input = (
      overrides: {
        order?: Partial<Order>;
        trade?: Partial<Trade>;
        deals?: BrokerClosedTrade[];
      } = {},
    ) => ({
      brokerId: 'pepperstone-ctrader',
      accountType: 'DEMO',
      accountUserId: userId,
      accountConnectionId: connectionId,
      order: orderFixture(overrides.order),
      trade: tradeFixture(overrides.trade),
      providerClosedDeals: overrides.deals ?? [closedDeal()],
      observedAt: new Date('2026-11-20T12:00:00Z'),
    });

    it("returns the closing order's OWN native order id, the position id and the deal id — three separate fields", () => {
      const proof = provePepperstoneDemoClosedOrderFill(input());
      expect(proof.matched).toBe(true);
      if (proof.matched) {
        expect(proof.orderId).toBe(CLOSING_ORDER_ID);
        expect(proof.positionRef).toBe(POSITION_ID);
        expect(proof.dealId).toBe(CLOSING_DEAL_ID);
        // Never the entry order's id, never cross-substituted.
        expect(proof.orderId).not.toBe(ENTRY_ORDER_ID);
        expect(proof.positionRef).not.toBe(CLOSING_ORDER_ID);
      }
    });

    it('an absent native closing order id stays ABSENT — never synthesized from the position or entry ids', () => {
      const proof = provePepperstoneDemoClosedOrderFill(
        input({ deals: [closedDeal({ providerNativeOrderId: undefined })] }),
      );
      expect(proof.matched).toBe(true);
      if (proof.matched) {
        expect(proof.orderId).toBeUndefined();
        expect(proof.positionRef).toBe(POSITION_ID);
        expect(proof.dealId).toBe(CLOSING_DEAL_ID);
      }
    });

    it("the proof keys EXACTLY on the trade's proven position ref — a deal keyed by any other native id never books a fill", () => {
      // externalPositionId: null → the durable externalOrderId IS the
      // trade's proven position ref for the runner population (the trade
      // entity documents external_order_id as the broker order/POSITION
      // ref; the aged sweep and the settlement proof key on it). A closing
      // deal keyed by a DIFFERENT native id (any other position) proves
      // nothing — zero fills booked.
      const proof = provePepperstoneDemoClosedOrderFill(
        input({
          trade: tradeFixture({ externalPositionId: null }),
          deals: [closedDeal({ externalOrderId: '99999999' })],
        }),
      );
      expect(proof).toMatchObject({ matched: false, reason: 'PROVIDER_DEAL_ABSENT' });
      // And the entry ORDER id itself is never the closing key on the
      // position-keyed deal list (the namespace mismatch behind the
      // deferred-settlement warnings): the entry order id differs from the
      // position key, so the same list defers.
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({
            trade: tradeFixture({ externalPositionId: null }),
            deals: [closedDeal()],
          }),
        ),
      ).toMatchObject({ matched: false, reason: 'PROVIDER_DEAL_ABSENT' });
    });

    it('a ZERO position ref is not a plausible native identity — never books a fill (adapter parity: positionId <= 0 is invalid)', () => {
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({ trade: tradeFixture({ externalPositionId: '0' }) }),
        ),
      ).toMatchObject({ matched: false, reason: 'PROVIDER_POSITION_ID_UNPROVEN' });
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({ trade: tradeFixture({ externalPositionId: null, externalOrderId: '000000' }) }),
        ),
      ).toMatchObject({ matched: false, reason: 'PROVIDER_POSITION_ID_UNPROVEN' });
    });

    it('exact close economics are mandatory — lot size, exit price, gross P&L and the 999ms close-time window', () => {
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({ deals: [closedDeal({ closePrice: '1.09000' })] }),
        ),
      ).toMatchObject({ matched: false, reason: 'EXACT_BROKER_CLOSE_DEAL_ECONOMICS_MISMATCH' });
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({ deals: [closedDeal({ realisedPnl: '-1.00' })] }),
        ),
      ).toMatchObject({ matched: false, reason: 'EXACT_BROKER_CLOSE_DEAL_ECONOMICS_MISMATCH' });
      expect(
        provePepperstoneDemoClosedOrderFill(
          input({
            deals: [closedDeal({ closedAt: new Date('2026-11-20T11:00:02Z') })],
          }),
        ),
      ).toMatchObject({ matched: false, reason: 'EXACT_BROKER_CLOSE_DEAL_ECONOMICS_MISMATCH' });
    });
  });
});
