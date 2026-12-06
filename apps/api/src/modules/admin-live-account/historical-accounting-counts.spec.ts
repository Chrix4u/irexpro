import { mapHistoricalAccountingCounts } from './historical-accounting-counts';

describe('local accounting count wire contract', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const row = { domain: 'DEMO', kind: 'pendingOrders', count: '4' };
  it('accepts grouped counts without exposing individual identifiers', () => {
    expect(mapHistoricalAccountingCounts([{ ...row, id: 'fixture' }], now)).toEqual({
      status: 'LOCAL_COUNTS_ONLY',
      generatedAt: now.toISOString(),
      demo: { pendingOrders: 4, closedWithoutEconomics: 0 },
      live: { pendingOrders: 0, closedWithoutEconomics: 0 },
      unattributed: { pendingOrders: 0, closedWithoutEconomics: 0 },
    });
  });

  it.each(
    [
      null,
      [row, row],
      [{ ...row, count: '-1' }],
      [{ ...row, count: '1.5' }],
      [{ ...row, count: '9007199254740992' }],
      [{ ...row, count: 4 }],
      [{ ...row, domain: 'UNKNOWN' }],
      [{ ...row, kind: 'other' }],
    ].map((value) => [value]),
  )('rejects malformed inventory payload %#', (value) => {
    expect(() => mapHistoricalAccountingCounts(value, now)).toThrow();
  });
});
