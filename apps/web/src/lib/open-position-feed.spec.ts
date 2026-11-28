import { describeOpenPositionFeed } from './open-position-feed';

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
