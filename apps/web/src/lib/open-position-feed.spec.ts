import { describeOpenPositionFeed, effectiveOpenPositionFeedStatus } from './open-position-feed';

describe('open position feed presentation', () => {
  const usd = { accountCurrency: 'USD', markIsStale: false };

  it('confirms empty exposure only after a successful position read', () => {
    expect(describeOpenPositionFeed([], 'PENDING').emptyConfirmed).toBe(false);
    expect(describeOpenPositionFeed([], 'STALE')).toMatchObject({
      emptyConfirmed: false, countLabel: 'Unverified', currency: null,
    });
    expect(describeOpenPositionFeed([], 'CURRENT')).toMatchObject({
      emptyConfirmed: true, countLabel: '0 open',
    });
  });

  it('retains prior positions without calling them current after a failed read', () => {
    expect(describeOpenPositionFeed([usd], 'STALE')).toMatchObject({
      lastKnown: true, countLabel: '1 last known', currency: 'USD',
    });
    expect(describeOpenPositionFeed([usd], 'CURRENT').lastKnown).toBe(false);
  });

  it('labels a provider-stale mark even when the position read succeeded', () => {
    expect(describeOpenPositionFeed([{ ...usd, markIsStale: true }], 'CURRENT').lastKnown)
      .toBe(true);
  });

  it.each([null, '', ' ', 'EUR'])('refuses totals with currency %s mixed into USD', (currency) => {
    expect(describeOpenPositionFeed([usd, { ...usd, accountCurrency: currency }], 'CURRENT').currency)
      .toBeNull();
  });

  it('permits aggregation of one known currency', () => {
    expect(describeOpenPositionFeed([usd, usd], 'CURRENT').currency).toBe('USD');
  });
});

describe('PAPER combined position evidence', () => {
  it('cannot confirm zero on a degraded execution feed even with current live positions', () => {
    const status = effectiveOpenPositionFeedStatus('CURRENT', { status: 'STALE', scopeMatches: true });
    expect(describeOpenPositionFeed([], status)).toMatchObject({
      emptyConfirmed: false, countLabel: 'Unverified', lastKnown: true,
    });
  });
  it('does not accept an empty prior-account snapshot', () => {
    const status = effectiveOpenPositionFeedStatus('CURRENT', { status: 'CURRENT', scopeMatches: false });
    expect(describeOpenPositionFeed([], status).emptyConfirmed).toBe(false);
  });
  it('requires both current reads for the selected PAPER scope', () => {
    expect(effectiveOpenPositionFeedStatus('CURRENT', { status: 'PENDING', scopeMatches: true })).toBe('PENDING');
    expect(effectiveOpenPositionFeedStatus('STALE', { status: 'CURRENT', scopeMatches: true })).toBe('STALE');
    const status = effectiveOpenPositionFeedStatus('CURRENT', { status: 'CURRENT', scopeMatches: true });
    expect(describeOpenPositionFeed([], status).emptyConfirmed).toBe(true);
  });
  it('retains last-known rows and marks them unverified after a failed execution refresh', () => {
    const status = effectiveOpenPositionFeedStatus('CURRENT', { status: 'STALE', scopeMatches: true });
    expect(describeOpenPositionFeed([{ accountCurrency: 'USD', markIsStale: false }], status)).toMatchObject({
      countLabel: '1 last known', lastKnown: true,
    });
  });
  it('does not require the PAPER fallback in other execution modes', () => {
    expect(effectiveOpenPositionFeedStatus('CURRENT', null)).toBe('CURRENT');
    expect(effectiveOpenPositionFeedStatus('STALE', null)).toBe('STALE');
  });
});
