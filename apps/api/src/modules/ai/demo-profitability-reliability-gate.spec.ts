import { evaluateDemoProfitabilityReliabilityGate } from './demo-profitability-reliability-gate';

describe('evaluateDemoProfitabilityReliabilityGate', () => {
  it('hard-vetoes broker execution for an M1 EARLY_LOSS_STREAK', () => {
    expect(
      evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_TREND_CONTINUATION',
        m1ReliabilityReason: 'EARLY_LOSS_STREAK',
        pairSideReliability: null,
      }),
    ).toEqual({
      executable: false,
      blockers: ['M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK'],
      lossStreakVeto: true,
      degradedEarlyTransitionVeto: false,
      insufficientScoutEvidenceVeto: false,
    });
  });

  it.each([
    'WEAK_MEANINGFUL_EXPECTANCY',
    'RECENT_MEANINGFUL_DEGRADATION',
    'WEAK_PROVISIONAL_EXPECTANCY',
    'RECENT_PROVISIONAL_DEGRADATION',
  ])('vetoes M1 early transition when pair-side reliability is %s', (reason) => {
    const result = evaluateDemoProfitabilityReliabilityGate({
      m1Route: 'M1_EARLY_TRANSITION',
      m1ReliabilityReason: 'INSUFFICIENT_EVIDENCE',
      pairSideReliability: { eligible: false, reason },
    });

    expect(result.executable).toBe(false);
    expect(result.degradedEarlyTransitionVeto).toBe(true);
    expect(result.blockers).toContain('M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED');
  });

  it('preserves healthy M1 early-transition execution', () => {
    expect(
      evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_EARLY_TRANSITION',
        m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
        pairSideReliability: { eligible: true, reason: 'POSITIVE_MEANINGFUL_EXPECTANCY' },
      }).executable,
    ).toBe(true);
  });

  it('does not apply the early-transition pair-side veto to trend continuation', () => {
    expect(
      evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_TREND_CONTINUATION',
        m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
        pairSideReliability: { eligible: false, reason: 'RECENT_MEANINGFUL_DEGRADATION' },
      }).executable,
    ).toBe(true);
  });

  it('does not invent a blocker when reliability evidence is missing', () => {
    expect(
      evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_EARLY_TRANSITION',
        m1ReliabilityReason: null,
        pairSideReliability: null,
      }),
    ).toEqual({
      executable: true,
      blockers: [],
      lossStreakVeto: false,
      degradedEarlyTransitionVeto: false,
      insufficientScoutEvidenceVeto: false,
    });
  });

  describe('verified LIVE scope (DEMO and LIVE evidence domains are independent)', () => {
    it('labels the loss-streak veto M1_LIVE_ instead of M1_DEMO_ for a LIVE connection', () => {
      expect(
        evaluateDemoProfitabilityReliabilityGate({
          m1Route: 'M1_TREND_CONTINUATION',
          m1ReliabilityReason: 'EARLY_LOSS_STREAK',
          pairSideReliability: null,
          accountScope: 'LIVE',
        }),
      ).toEqual({
        executable: false,
        blockers: ['M1_LIVE_RELIABILITY_EARLY_LOSS_STREAK'],
        lossStreakVeto: true,
        degradedEarlyTransitionVeto: false,
        insufficientScoutEvidenceVeto: false,
      });
    });

    it('labels the degraded early-transition veto M1_LIVE_ for a LIVE connection', () => {
      const result = evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_EARLY_TRANSITION',
        m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
        pairSideReliability: { eligible: false, reason: 'RECENT_PROVISIONAL_DEGRADATION' },
        accountScope: 'LIVE',
      });
      expect(result.executable).toBe(false);
      expect(result.degradedEarlyTransitionVeto).toBe(true);
      expect(result.blockers).toEqual(['M1_LIVE_EARLY_TRANSITION_PAIR_SIDE_DEGRADED']);
      expect(result.blockers.join(',')).not.toContain('M1_DEMO_');
    });

    it('fails closed for a LIVE cold start: insufficient scout evidence is an explicit veto', () => {
      for (const reason of [
        'INSUFFICIENT_MEANINGFUL_EVIDENCE',
        'INSUFFICIENT_PROVISIONAL_EVIDENCE',
      ]) {
        const result = evaluateDemoProfitabilityReliabilityGate({
          m1Route: 'M1_EARLY_TRANSITION',
          m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
          pairSideReliability: { eligible: false, reason },
          accountScope: 'LIVE',
        });
        expect(result.executable).toBe(false);
        expect(result.insufficientScoutEvidenceVeto).toBe(true);
        expect(result.blockers).toEqual(['M1_LIVE_SCOUT_EVIDENCE_INSUFFICIENT']);
      }
    });

    it('keeps a healthy LIVE scout execution unblocked (no veto invented)', () => {
      expect(
        evaluateDemoProfitabilityReliabilityGate({
          m1Route: 'M1_EARLY_TRANSITION',
          m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
          pairSideReliability: { eligible: true, reason: 'POSITIVE_MEANINGFUL_EXPECTANCY' },
          accountScope: 'LIVE',
        }),
      ).toEqual({
        executable: true,
        blockers: [],
        lossStreakVeto: false,
        degradedEarlyTransitionVeto: false,
        insufficientScoutEvidenceVeto: false,
      });
    });

    it('never emits DEMO-labelled blockers for a LIVE connection under any evidence state', () => {
      const evidenceStates = [
        null,
        { eligible: false, reason: 'INSUFFICIENT_MEANINGFUL_EVIDENCE' },
        { eligible: false, reason: 'WEAK_MEANINGFUL_EXPECTANCY' },
        { eligible: true, reason: 'POSITIVE_MEANINGFUL_EXPECTANCY' },
      ];
      for (const pairSideReliability of evidenceStates) {
        for (const m1ReliabilityReason of [
          null,
          'EARLY_LOSS_STREAK',
          'POSITIVE_EXPECTANCY',
        ] as const) {
          const result = evaluateDemoProfitabilityReliabilityGate({
            m1Route: 'M1_EARLY_TRANSITION',
            m1ReliabilityReason,
            pairSideReliability,
            accountScope: 'LIVE',
          });
          for (const blocker of result.blockers) {
            expect(blocker).not.toContain('M1_DEMO_');
          }
        }
      }
    });
  });

  describe('UNVERIFIED scope keeps the fail-closed DEMO veto semantics', () => {
    it('vetoes with the historical DEMO labels when the scope cannot be verified', () => {
      const result = evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_EARLY_TRANSITION',
        m1ReliabilityReason: 'EARLY_LOSS_STREAK',
        pairSideReliability: { eligible: false, reason: 'WEAK_MEANINGFUL_EXPECTANCY' },
        accountScope: 'UNVERIFIED',
      });
      expect(result.executable).toBe(false);
      expect(result.blockers).toEqual([
        'M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK',
        'M1_DEMO_EARLY_TRANSITION_PAIR_SIDE_DEGRADED',
      ]);
    });

    it('treats a missing accountScope as UNVERIFIED (legacy veto direction preserved)', () => {
      const result = evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_TREND_CONTINUATION',
        m1ReliabilityReason: 'EARLY_LOSS_STREAK',
        pairSideReliability: null,
      });
      expect(result.blockers).toEqual(['M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK']);
    });

    it('never lets unresolved scope bypass the cold-start veto (independent review 347dca30 follow-up)', () => {
      // A verified LIVE cold start is vetoed; an unresolved-scope cold start
      // must not escape the same protection via a lookup failure.
      for (const accountScope of ['UNVERIFIED', undefined] as const) {
        const result = evaluateDemoProfitabilityReliabilityGate({
          m1Route: 'M1_EARLY_TRANSITION',
          m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
          pairSideReliability: { eligible: false, reason: 'INSUFFICIENT_MEANINGFUL_EVIDENCE' },
          ...(accountScope === undefined ? {} : { accountScope }),
        });
        expect(result.executable).toBe(false);
        expect(result.insufficientScoutEvidenceVeto).toBe(true);
        // The code must not claim an environment it could not verify:
        expect(result.blockers).toEqual(['M1_SCOUT_EVIDENCE_INSUFFICIENT']);
        expect(result.blockers.join(',')).not.toContain('M1_LIVE_');
        expect(result.blockers.join(',')).not.toContain('M1_DEMO_');
      }
    });

    it('keeps verified-DEMO cold-start semantics untouched (scanner bootstrap available by design)', () => {
      const result = evaluateDemoProfitabilityReliabilityGate({
        m1Route: 'M1_EARLY_TRANSITION',
        m1ReliabilityReason: 'POSITIVE_EXPECTANCY',
        pairSideReliability: { eligible: false, reason: 'INSUFFICIENT_PROVISIONAL_EVIDENCE' },
        accountScope: 'DEMO',
      });
      expect(result.executable).toBe(true);
      expect(result.insufficientScoutEvidenceVeto).toBe(false);
      expect(result.blockers).toEqual([]);
    });
  });
});
