import { mapProviderOrderResponse } from './provider-response.mapper';
import { BrokerOrderResult } from '../../broker/interfaces/broker-adapter.interface';

/**
 * Sprint 50 PR-3 — Directive PHASE D "response handling".
 * The pure mapping table from provider BrokerOrderResult to the
 * order-domain action. Single source of truth for every dispatch outcome.
 */
describe('mapProviderOrderResponse', () => {
  const base: BrokerOrderResult = {
    success: true,
    status: 'FILLED',
  };

  describe('FILLED results', () => {
    it('success + price → ACKNOWLEDGE_AND_FILL with provider id and quantities', () => {
      const action = mapProviderOrderResponse({
        ...base,
        externalOrderId: 'pos-1',
        filledPrice: '1.08500',
        filledQuantity: '0.05',
      });
      expect(action).toEqual({
        action: 'ACKNOWLEDGE_AND_FILL',
        providerOrderId: 'pos-1',
        fillQuantity: '0.05',
        fillPrice: '1.08500',
      });
    });

    it('native cTrader ids are separated: order id in providerOrderId, position id alongside', () => {
      const action = mapProviderOrderResponse({
        ...base,
        externalOrderId: 'pos-77', // POSITION id for a filled MARKET order
        brokerNativeOrderId: 'order-951', // native ORDER id
        filledPrice: '1.08500',
        filledQuantity: '0.05',
      });
      expect(action).toEqual({
        action: 'ACKNOWLEDGE_AND_FILL',
        providerOrderId: 'order-951',
        providerPositionId: 'pos-77',
        fillQuantity: '0.05',
        fillPrice: '1.08500',
      });
    });

    it('preserves a verified native deal instead of deduplicating only by order state', () => {
      expect(
        mapProviderOrderResponse({
          ...base,
          externalOrderId: '77',
          brokerNativeOrderId: '951',
          brokerNativeDealId: '952',
          filledPrice: '1.08500',
          filledQuantity: '0.05',
        }),
      ).toMatchObject({
        action: 'ACKNOWLEDGE_AND_FILL',
        providerOrderId: '951',
        providerPositionId: '77',
        providerDealId: '952',
      });
      expect(
        mapProviderOrderResponse({
          ...base,
          brokerNativeDealId: '952',
          filledPrice: '1.08500',
        }),
      ).toMatchObject({ action: 'RECONCILIATION_PENDING' });
    });

    it('retains a valid native deal timestamp but never promotes legacy observation times', () => {
      const filledAt = new Date('2026-11-25T12:00:00.123Z');
      const identified = {
        ...base,
        externalOrderId: '77',
        brokerNativeOrderId: '951',
        brokerNativeDealId: '952',
        filledPrice: '1.08500',
        filledQuantity: '0.05',
      };
      const action = mapProviderOrderResponse({ ...identified, filledAt });
      expect(action).toMatchObject({ nativeExecutedAt: filledAt });
      for (const invalid of [new Date(NaN), new Date(0), undefined]) {
        expect(
          mapProviderOrderResponse({ ...identified, filledAt: invalid }),
        ).not.toHaveProperty('nativeExecutedAt');
      }
      expect(
        mapProviderOrderResponse({ ...identified, brokerNativeDealId: undefined, filledAt }),
      ).not.toHaveProperty('nativeExecutedAt');
    });

    it('passes through synchronous close economics when the provider reports them', () => {
      const action = mapProviderOrderResponse({
        ...base,
        externalOrderId: 'pos-1',
        filledPrice: '1.09100',
        filledQuantity: '0.05',
        realisedPnl: '30.00',
        commission: '0.00',
        swap: '0.00',
      });

      expect(action).toEqual({
        action: 'ACKNOWLEDGE_AND_FILL',
        providerOrderId: 'pos-1',
        fillQuantity: '0.05',
        fillPrice: '1.09100',
        realisedPnl: '30.00',
        commission: '0.00',
        swap: '0.00',
      });
    });

    it('success + price, no provider id → fill allowed (id recorded if known later)', () => {
      const action = mapProviderOrderResponse({
        ...base,
        filledPrice: '1.08500',
      });
      expect(action.action).toBe('ACKNOWLEDGE_AND_FILL');
    });

    it('success but MISSING fill price → RECONCILIATION_PENDING (fail-closed: outcome unknown)', () => {
      const action = mapProviderOrderResponse({
        ...base,
        externalOrderId: 'pos-1',
        filledPrice: undefined,
      });
      expect(action).toEqual({
        action: 'RECONCILIATION_PENDING',
        reason: 'Provider reported FILLED without a fill price — outcome cannot be recorded',
      });
    });

    it('success=false → REJECT (definitive non-execution)', () => {
      const action = mapProviderOrderResponse({
        ...base,
        success: false,
        brokerMessage: 'retcode failure',
      });
      expect(action).toEqual({
        action: 'REJECT',
        reason: 'retcode failure',
      });
    });
  });

  describe('PENDING results', () => {
    it('success + provider id → ACKNOWLEDGE (working order at provider)', () => {
      const action = mapProviderOrderResponse({
        success: true,
        status: 'PENDING',
        externalOrderId: 'ord-77',
      });
      expect(action).toEqual({
        action: 'ACKNOWLEDGE',
        providerOrderId: 'ord-77',
      });
    });

    it('success but MISSING provider id → RECONCILIATION_PENDING (cannot track)', () => {
      const action = mapProviderOrderResponse({
        success: true,
        status: 'PENDING',
      });
      expect(action).toEqual({
        action: 'RECONCILIATION_PENDING',
        reason: 'Provider reported PENDING without a provider order id — outcome cannot be tracked',
      });
    });

    it('success=false → REJECT', () => {
      const action = mapProviderOrderResponse({
        success: false,
        status: 'PENDING',
        brokerMessage: 'no money',
      });
      expect(action).toEqual({ action: 'REJECT', reason: 'no money' });
    });
  });

  describe('REJECTED results', () => {
    it('→ REJECT with broker message', () => {
      const action = mapProviderOrderResponse({
        success: false,
        status: 'REJECTED',
        brokerMessage: 'Invalid price (10004)',
      });
      expect(action).toEqual({ action: 'REJECT', reason: 'Invalid price (10004)' });
    });

    it('→ REJECT with default reason when message absent', () => {
      const action = mapProviderOrderResponse({ success: false, status: 'REJECTED' });
      expect(action).toEqual({ action: 'REJECT', reason: 'Order rejected by provider' });
    });
  });

  describe('FAILED results', () => {
    it('→ REJECT (provider answered: not executed)', () => {
      const action = mapProviderOrderResponse({
        success: false,
        status: 'FAILED',
        brokerMessage: 'TRADE_RETCODE_INVALID',
      });
      expect(action).toEqual({ action: 'REJECT', reason: 'TRADE_RETCODE_INVALID' });
    });

    it('→ REJECT with default reason when message absent', () => {
      const action = mapProviderOrderResponse({ success: false, status: 'FAILED' });
      expect(action).toEqual({ action: 'REJECT', reason: 'Order failed at provider' });
    });
  });
});
