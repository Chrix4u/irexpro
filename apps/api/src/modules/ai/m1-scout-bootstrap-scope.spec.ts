import { demoScoutBootstrapAllowed } from './m1-scout-bootstrap-scope';

describe('demoScoutBootstrapAllowed (account-environment isolation)', () => {
  it('allows the DEMO cold-start bootstrap only between verified DEMO connections', () => {
    expect(
      demoScoutBootstrapAllowed({
        targetAccountScope: 'DEMO',
        fallbackAccountScope: 'DEMO',
      }),
    ).toBe(true);
  });

  it.each<[string, Parameters<typeof demoScoutBootstrapAllowed>[0] | null]>([
    [
      'refuses a LIVE target: DEMO-recorded outcomes must never feed a LIVE admission decision',
      { targetAccountScope: 'LIVE', fallbackAccountScope: 'DEMO' },
    ],
    [
      'refuses when the target scope is unverifiable',
      { targetAccountScope: null, fallbackAccountScope: 'DEMO' },
    ],
    [
      'refuses when the bootstrap source scope is unverifiable',
      { targetAccountScope: 'DEMO', fallbackAccountScope: null },
    ],
    [
      'refuses a LIVE bootstrap source even onto a DEMO target',
      { targetAccountScope: 'DEMO', fallbackAccountScope: 'LIVE' },
    ],
    ['refuses two unverifiable scopes', { targetAccountScope: null, fallbackAccountScope: null }],
  ])('%s', (_label, input) => {
    expect(demoScoutBootstrapAllowed(input!)).toBe(false);
  });
});
