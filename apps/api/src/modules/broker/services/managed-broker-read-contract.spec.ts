import { normalizeReadRequest, normalizeReadResult } from './managed-broker-read-contract';
describe('managed broker read contract', () => {
  it('accepts only typed bounded queries', () => {
    expect(
      normalizeReadRequest({
        kind: 'PRICE',
        instrument: 'EURUSD',
        options: { advanceSimulation: false },
      }),
    ).toEqual({ kind: 'PRICE', instrument: 'EURUSD', options: { advanceSimulation: false } });
    expect(
      normalizeReadRequest({ kind: 'OHLCV', instrument: 'EURUSD', timeframe: 'M1', limit: 5001 }),
    ).toBeNull();
    expect(
      normalizeReadRequest({ kind: 'PRICE', instrument: 'EURUSD', accessToken: 'secret' }),
    ).toBeNull();
    expect(normalizeReadRequest({ kind: 'PLACE_ORDER' })).toBeNull();
  });
  it('projects economics only and restores typed date values', () => {
    const date = new Date('2026-12-30T12:00:00Z');
    expect(
      normalizeReadResult('PRICE', {
        instrument: 'EURUSD',
        bid: '1',
        ask: '2',
        spread: '1',
        timestamp: date,
        accessToken: 'secret',
      }),
    ).toEqual({ instrument: 'EURUSD', bid: '1', ask: '2', spread: '1', timestamp: date });
    expect(
      normalizeReadResult('LIVE_POLICY_SNAPSHOT', {
        positionCount: 0,
        pendingOrderCount: 0,
        connection: { encryptedCredentials: 'secret' },
      }),
    ).toEqual({ positionCount: 0, pendingOrderCount: 0 });
    expect(() =>
      normalizeReadResult('PRICE', { bid: { secret: 'x' }, timestamp: 'bad' }),
    ).toThrow();
  });
});
