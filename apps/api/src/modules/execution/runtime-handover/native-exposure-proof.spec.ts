import { randomUUID } from 'crypto';
import type {
  BrokerPosition,
  BrokerOrderState,
} from '../../broker/interfaces/broker-adapter.interface';
import { createNativeExposureProof, NativeExposureSnapshot } from './native-exposure-proof';

const now = new Date('2026-12-30T21:30:00.000Z');
const connectionId = randomUUID();
const providerAccountId = 'synthetic-account-1';
const position = (overrides: Partial<BrokerPosition> = {}): BrokerPosition => ({
  externalOrderId: 'fixture-position-1',
  instrument: 'EURUSD',
  direction: 'BUY',
  lotSize: '0.05',
  openPrice: '1.1000',
  currentPrice: '1.1010',
  stopLoss: '1.0990',
  takeProfit: '1.1050',
  unrealisedPnl: '3.00',
  openedAt: new Date('2026-12-30T21:15:00.000Z'),
  commission: '0',
  swap: '0',
  ...overrides,
});
const snapshot = (overrides: Partial<NativeExposureSnapshot> = {}): NativeExposureSnapshot => ({
  connectionId,
  providerAccountId,
  accountMode: 'LIVE',
  observedAt: new Date(now.getTime() - 1000),
  positions: [position()],
  orders: [],
  complete: true,
  ...overrides,
});
const make = (input: NativeExposureSnapshot) =>
  createNativeExposureProof({ connectionId, providerAccountId, accountMode: 'LIVE' }, input, now);

describe('native exposure proof for runtime handover', () => {
  it('accepts a nonempty broker-native protected position; mark and P&L changes are not ownership changes', () => {
    const a = make(snapshot());
    const b = make(
      snapshot({
        positions: [
          position({
            currentPrice: '1.102',
            unrealisedPnl: '7',
            lotSize: '0.0500',
            stopLoss: '1.099',
          }),
        ],
      }),
    );
    expect(a.positionCount).toBe(1);
    expect(a.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(b.digest).toBe(a.digest);
  });
  it('hashes exact stable position identity, quantity, side, entry and protective prices', () => {
    const a = make(snapshot());
    for (const update of [
      { externalOrderId: 'different' },
      { lotSize: '0.04' },
      { direction: 'SELL' as const },
      { openPrice: '1.10' + '01' },
      { stopLoss: '1.1005' },
      { takeProfit: '1.1049' },
    ])
      expect(make(snapshot({ positions: [position(update)] })).digest).not.toBe(a.digest);
  });
  it('is order independent but refuses duplicate native position identities', () => {
    const p2 = position({ externalOrderId: 'fixture-position-2', instrument: 'GBPUSD' });
    expect(make(snapshot({ positions: [position(), p2] })).digest).toBe(
      make(snapshot({ positions: [p2, position()] })).digest,
    );
    expect(() => make(snapshot({ positions: [position(), position()] }))).toThrow(
      'EXPOSURE_PROOF_INVALID',
    );
  });
  it('refuses missing native stop, malformed numbers and incomplete evidence', () => {
    for (const p of [
      position({ stopLoss: '0' }),
      position({ stopLoss: '' }),
      position({ lotSize: 'NaN' }),
      position({ lotSize: '0' }),
      position({ takeProfit: '-1' }),
    ])
      expect(() => make(snapshot({ positions: [p] }))).toThrow('EXPOSURE_PROOF_INVALID');
    expect(() => make(snapshot({ complete: false }))).toThrow('EXPOSURE_PROOF_INVALID');
  });
  it('refuses cross-account, mismatched mode, stale or future observations', () => {
    for (const s of [
      snapshot({ connectionId: randomUUID() }),
      snapshot({ providerAccountId: 'wrong-account' }),
      snapshot({ accountMode: 'DEMO' }),
      snapshot({ observedAt: new Date(now.getTime() - 16_000) }),
      snapshot({ observedAt: new Date(now.getTime() + 1) }),
    ])
      expect(() => make(s)).toThrow('EXPOSURE_PROOF_INVALID');
  });
  it('blocks working orders in the initial open-position handover scope; does not cancel them', () => {
    const order: BrokerOrderState = {
      providerOrderId: 'fixture-order-1',
      status: 'WORKING',
      instrument: 'EURUSD',
      direction: 'BUY',
      requestedQuantity: '0.01',
      filledQuantity: '0',
      orderKind: 'LIMIT',
      limitPrice: '1.09',
    };
    expect(() => make(snapshot({ orders: [order] }))).toThrow('PENDING_ORDER_HANDOVER_UNCERTIFIED');
  });
  it('accepts empty native exposure when verified but distinct from open exposure', () => {
    const open = make(snapshot());
    const empty = make(snapshot({ positions: [] }));
    expect(empty.positionCount).toBe(0);
    expect(empty.digest).not.toBe(open.digest);
  });
});
