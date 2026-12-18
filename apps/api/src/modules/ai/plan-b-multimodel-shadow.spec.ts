import {
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
  PLAN_B_ENSEMBLE_ARTIFACT,
  PLAN_B_PRE_COMPACT_POLICY_VERSION,
  PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
  PLAN_B_PRE_M5_TIMING_POLICY_VERSION,
  PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
  PLAN_B_PREDICTION_CALIBRATION_EVIDENCE_POLICY_VERSIONS,
  PLAN_B_RESEARCH_RELIABILITY_EVIDENCE_POLICY_VERSIONS,
  PLAN_B_REVERSAL_RELIABILITY_EVIDENCE_POLICY_VERSIONS,
  PLAN_B_ROUTE_RELIABILITY_EVIDENCE_POLICY_VERSIONS,
  PLAN_B_ENSEMBLE_MODE,
  PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION,
  PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR,
  PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR,
  PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR,
  assessExtendedTrendExhaustion,
  scorePlanBMultimodelShadow,
} from './plan-b-multimodel-shadow';

describe('Plan B multimodel prospective shadow', () => {
  it('preserves the verbose pre-compact route-reliability lineage', () => {
    expect(PLAN_B_PRE_COMPACT_POLICY_VERSION).toBe(
      'plan-b-multimodel-shadow-v4-bidirectional-v2-early-transition-v2-neutral-meta-v2-hard-portfolio-v3-directional-momentum-wiring-v1-throughput-shadow-only-v1-trend-route-reliability-v1-pair-side-route-reliability-v1',
    );
  });

  it('starts a fresh prediction-calibration epoch after the extended-trend admission change', () => {
    expect([...PLAN_B_PREDICTION_CALIBRATION_EVIDENCE_POLICY_VERSIONS]).toEqual([
      PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
    ]);
    expect(PLAN_B_ACTIVE_MODEL_POLICY_VERSION).toBe(
      'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1-etx1',
    );
    expect(PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION).toBe(
      'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1',
    );
  });

  it('keeps realised research reliability across the extended-trend bump while calibration resets', () => {
    expect([...PLAN_B_RESEARCH_RELIABILITY_EVIDENCE_POLICY_VERSIONS]).toEqual([
      PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
      PLAN_B_PRE_M5_TIMING_POLICY_VERSION,
      PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
      PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
    ]);
  });

  it('keeps reversal reliability evidence on admission-compatible policy versions', () => {
    expect([...PLAN_B_REVERSAL_RELIABILITY_EVIDENCE_POLICY_VERSIONS]).toEqual([
      PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
      PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
      PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
    ]);
  });

  it('keeps route reliability lineage across the extended-trend admission bump', () => {
    expect([...PLAN_B_ROUTE_RELIABILITY_EVIDENCE_POLICY_VERSIONS]).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      PLAN_B_PRE_CALIBRATION_POLICY_VERSION,
      PLAN_B_PRE_M5_TIMING_POLICY_VERSION,
      PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
      PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
    ]);
    expect(
      PLAN_B_ROUTE_RELIABILITY_EVIDENCE_POLICY_VERSIONS.includes(
        PLAN_B_PRE_STRUCTURE_AWARE_EXTENDED_TREND_POLICY_VERSION,
      ),
    ).toBe(true);
  });

  it('keeps the persisted active policy version within the decision-store varchar(160) contract', () => {
    expect(PLAN_B_ACTIVE_MODEL_POLICY_VERSION).toBe(
      'planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1-etx1',
    );
    expect(PLAN_B_ACTIVE_MODEL_POLICY_VERSION.length).toBeLessThanOrEqual(160);
  });

  const base = {
    instrument: 'EURUSD',
    direction: 'BUY' as const,
    confidence: 0.69,
    extensionAtr: 0.55,
    volatilityScore: 0.28,
    emaSeparation: 0.58,
    mtfStrength: 0.52,
    rsi14: 61,
    scanTime: new Date('2026-10-02T12:20:00.000Z'),
  };

  it('is deterministic and never modifies execution', () => {
    const a = scorePlanBMultimodelShadow(base);
    const b = scorePlanBMultimodelShadow(base);
    expect(a).toEqual(b);
    expect(a.artifact).toBe(PLAN_B_ENSEMBLE_ARTIFACT);
    expect(a.mode).toBe(PLAN_B_ENSEMBLE_MODE);
    expect(a.modifiesExecution).toBe(false);
  });
  it('rejects a stretched trend regime without momentum evidence (fail closed)', () => {
    const score = scorePlanBMultimodelShadow({
      ...base,
      extensionAtr: 1.3,
    });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.regimeAllowed).toBe(false);
    expect(score.admitted).toBe(false);
    expect(score.reasons).toContain('REGIME_TREND_EXTENDED');
    // Missing momentum evidence must never open the extended band.
    expect(score.admissionSleeve).toBe('CORE');
    expect(score.extendedTrendExhaustion?.momentumFading).toBe(true);
    expect(score.extendedTrendExhaustion?.alignedMomentumAtr).toBeNull();
  });

  it('keeps a fully-qualified extended trend shadow-only because it is not promotable', () => {
    const score = scorePlanBMultimodelShadow({
      instrument: 'AUDUSD',
      direction: 'BUY',
      confidence: 0.74892924,
      extensionAtr: 1.4139681489950369,
      volatilityScore: 0.2671723076211882,
      emaSeparation: 0.755431308825067,
      mtfStrength: 1,
      rsi14: 66.02630845628374,
      scanTime: new Date('2026-10-05T08:50:00.000Z'),
    });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.consensusPassed).toBeGreaterThanOrEqual(score.consensusRequired);
    expect(score.paperAdmitted).toBe(false);
    expect(score.admitted).toBe(false);
    expect(score.reasons).toContain('REGIME_TREND_EXTENDED');
  });

  it('keeps the historical 64% candidate-confidence floor mandatory for continuation execution', () => {
    const score = scorePlanBMultimodelShadow({
      instrument: 'EURUSD',
      direction: 'BUY',
      confidence: 0.63,
      extensionAtr: 0.35,
      volatilityScore: 0.15,
      emaSeparation: 0.9,
      mtfStrength: 0.9,
      rsi14: 68,
      shortHorizonMomentumAtr: 0.25,
      scanTime: new Date('2026-10-07T14:05:00.000Z'),
    });
    expect(score.regime).toBe('TREND_HEALTHY');
    expect(score.reasons).toContain('CONFIDENCE_FLOOR');
    expect(score.admitted).toBe(false);
    expect(score.paperAdmitted).toBe(false);
  });

  it('admits a strong confirmed reversal before slower M15 trend alignment catches up', () => {
    const score = scorePlanBMultimodelShadow({
      instrument: 'EURUSD',
      direction: 'SELL',
      confidence: 0.66,
      extensionAtr: 0.8,
      volatilityScore: 0.1,
      emaSeparation: 0.15,
      mtfStrength: 0.05,
      rsi14: 42,
      shortHorizonMomentumAtr: -0.8,
      scanTime: new Date('2026-10-07T14:05:00.000Z'),
    });
    expect(score.regime).toBe('REVERSAL_CONFIRMED');
    expect(score.strategyRoute).toBe('CONFIRMED_REVERSAL');
    expect(score.expectedR).toBeGreaterThanOrEqual(0.18);
    expect(score.consensusPassed).toBeGreaterThanOrEqual(score.consensusRequired);
    expect(score.paperAdmitted).toBe(true);
    expect(score.admitted).toBe(true);
  });

  it('does not call a weak opposite move a reversal merely because the trend route fails', () => {
    const score = scorePlanBMultimodelShadow({
      instrument: 'USDCAD',
      direction: 'SELL',
      confidence: 0.642,
      extensionAtr: 1.047,
      volatilityScore: 0.098,
      emaSeparation: 0.153,
      mtfStrength: 0,
      rsi14: 43.5,
      shortHorizonMomentumAtr: 0.2,
      scanTime: new Date('2026-10-07T19:05:00.000Z'),
    });
    expect(score.regime).toBe('TREND_WEAK');
    expect(score.strategyRoute).toBe('TREND_CONTINUATION');
    expect(score.admitted).toBe(false);
  });

  it('paper-admits a strong early transition before M15 alignment fully catches up', () => {
    const score = scorePlanBMultimodelShadow({
      instrument: 'EURUSD',
      direction: 'SELL',
      confidence: 0.7,
      extensionAtr: 0.55,
      volatilityScore: 0.1,
      emaSeparation: 0.19,
      mtfStrength: 0.08,
      rsi14: 43,
      shortHorizonMomentumAtr: -0.2,
      scanTime: new Date('2026-10-07T14:05:00.000Z'),
    });
    expect(score.regime).toBe('TRANSITION_EARLY');
    expect(score.strategyRoute).toBe('EARLY_TRANSITION');
    expect(score.expectedR).toBeGreaterThanOrEqual(0.3);
    expect(score.consensusPassed).toBeGreaterThanOrEqual(score.consensusRequired);
    expect(score.paperAdmitted).toBe(true);
    expect(score.admitted).toBe(false);
    expect(score.reasons).toEqual(['PAPER_ADMIT_EARLY_TRANSITION']);
  });

  it('rejects high-volatility conditions independently of meta probability', () => {
    const score = scorePlanBMultimodelShadow({
      ...base,
      volatilityScore: 0.7,
    });
    expect(score.regime).toBe('VOLATILE');
    expect(score.paperAdmitted).toBe(false);
    expect(score.admitted).toBe(false);
  });

  it('returns bounded component scores with explicit reasons', () => {
    const score = scorePlanBMultimodelShadow(base);
    for (const value of [
      score.directionQuality,
      score.tradeQuality,
      score.exitQuality,
      score.pairSideQuality,
      score.sessionQuality,
      score.portfolioQuality,
      score.portfolioRiskScore,
      score.metaProbability,
      score.ensembleScore,
    ]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(score.reasons.length).toBeGreaterThan(0);
  });

  it('defers pair-side authority to prospective sleeve governance', () => {
    const score = scorePlanBMultimodelShadow(base);
    expect(score.pairSideRoute).toBe('GOVERNANCE');
    expect(score.pairSideQuality).toBe(0.5);
    expect(score.reasons.some((reason) => reason.startsWith('PAIR_SIDE_'))).toBe(false);
  });

  it('requires broad model consensus and restricts only the DST-aware New York rollover hour', () => {
    const normal = scorePlanBMultimodelShadow(base);
    expect(normal.consensusRequired).toBe(6);
    expect(normal.consensusPassed).toBeGreaterThanOrEqual(0);
    expect(normal.consensusPassed).toBeLessThanOrEqual(7);

    const octoberRollover = scorePlanBMultimodelShadow({
      ...base,
      scanTime: new Date('2026-10-07T21:20:00.000Z'),
    });
    expect(octoberRollover.regime).toBe('ROLLOVER_RISK');
    expect(octoberRollover.sessionQuality).toBeLessThan(0.5);
    expect(octoberRollover.admitted).toBe(false);
    expect(octoberRollover.reasons).toContain('SESSION_QUALITY');

    const octoberAfterRollover = scorePlanBMultimodelShadow({
      ...base,
      scanTime: new Date('2026-10-07T22:20:00.000Z'),
    });
    expect(octoberAfterRollover.regime).not.toBe('ROLLOVER_RISK');
    expect(octoberAfterRollover.sessionQuality).toBeGreaterThanOrEqual(0.5);
    expect(octoberAfterRollover.reasons).not.toContain('SESSION_QUALITY');

    const decemberRollover = scorePlanBMultimodelShadow({
      ...base,
      scanTime: new Date('2026-12-02T22:20:00.000Z'),
    });
    expect(decemberRollover.regime).toBe('ROLLOVER_RISK');

    const decemberAfterRollover = scorePlanBMultimodelShadow({
      ...base,
      scanTime: new Date('2026-12-02T23:20:00.000Z'),
    });
    expect(decemberAfterRollover.regime).not.toBe('ROLLOVER_RISK');
    expect(decemberAfterRollover.sessionQuality).toBeGreaterThanOrEqual(0.5);
    expect(decemberAfterRollover.reasons).not.toContain('SESSION_QUALITY');
  });

  it('hard-blocks PAPER admission when same-direction portfolio concentration fails', () => {
    const score = scorePlanBMultimodelShadow(
      {
        instrument: 'EURUSD',
        direction: 'SELL',
        confidence: 0.66,
        extensionAtr: 0.8,
        volatilityScore: 0.1,
        emaSeparation: 0.15,
        mtfStrength: 0.05,
        rsi14: 42,
        shortHorizonMomentumAtr: -0.8,
        scanTime: new Date('2026-10-08T12:05:00.000Z'),
      },
      [{ instrument: 'EURUSD', direction: 'SELL', lotSize: '0.10' }],
    );

    expect(score.regime).toBe('REVERSAL_CONFIRMED');
    expect(score.portfolioQuality).toBeLessThan(0.35);
    expect(score.reasons).toContain('PORTFOLIO_CONCENTRATION');
    expect(score.consensusPassed).toBeGreaterThanOrEqual(score.consensusRequired);
    expect(score.paperAdmitted).toBe(false);
    expect(score.admitted).toBe(false);
  });

  it('reduces portfolio quality for concentrated same-direction exposure', () => {
    const unexposed = scorePlanBMultimodelShadow(base);
    const concentrated = scorePlanBMultimodelShadow(base, [
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.10' },
      { instrument: 'GBPUSD', direction: 'BUY', lotSize: '0.10' },
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.10' },
    ]);
    expect(concentrated.openPositionCount).toBe(3);
    expect(concentrated.sameInstrumentCount).toBe(2);
    expect(concentrated.sameInstrumentDirectionalLots).toBeCloseTo(0.2, 8);
    expect(concentrated.portfolioRiskScore).toBeGreaterThan(unexposed.portfolioRiskScore);
    expect(concentrated.portfolioQuality).toBeLessThan(unexposed.portfolioQuality);
  });

  it('scores equal lot exposure identically regardless of ticket count', () => {
    const singleTicket = scorePlanBMultimodelShadow(base, [
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.30' },
    ]);
    const splitTickets = scorePlanBMultimodelShadow(base, [
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.10' },
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.10' },
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.10' },
    ]);

    expect(singleTicket.sameInstrumentCount).toBe(1);
    expect(splitTickets.sameInstrumentCount).toBe(3);
    expect(singleTicket.sameInstrumentDirectionalLots).toBeCloseTo(0.3, 8);
    expect(splitTickets.sameInstrumentDirectionalLots).toBeCloseTo(0.3, 8);
    expect(splitTickets.portfolioRiskScore).toBeCloseTo(singleTicket.portfolioRiskScore, 12);
    expect(splitTickets.portfolioQuality).toBeCloseTo(singleTicket.portfolioQuality, 12);
  });

  it('uses net directional exposure so an opposite position offsets concentration', () => {
    const longOnly = scorePlanBMultimodelShadow(base, [
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.20' },
    ]);
    const partiallyHedged = scorePlanBMultimodelShadow(base, [
      { instrument: 'EURUSD', direction: 'BUY', lotSize: '0.20' },
      { instrument: 'EURUSD', direction: 'SELL', lotSize: '0.10' },
    ]);

    expect(longOnly.sameInstrumentDirectionalLots).toBeCloseTo(0.2, 8);
    expect(partiallyHedged.sameInstrumentDirectionalLots).toBeCloseTo(0.1, 8);
    expect(partiallyHedged.portfolioRiskScore).toBeLessThan(longOnly.portfolioRiskScore);
    expect(partiallyHedged.portfolioQuality).toBeGreaterThan(longOnly.portfolioQuality);
  });
});

describe('Plan B structure-aware extended-trend admission policy', () => {
  // Decision-time feature contract shared by every structure-aware case. The
  // core baseline is a healthy continuation candidate at extension <= 1.15.
  const healthy = {
    instrument: 'USDCAD',
    direction: 'BUY' as const,
    confidence: 0.72,
    extensionAtr: 0.8,
    volatilityScore: 0.3,
    emaSeparation: 0.75,
    mtfStrength: 0.8,
    rsi14: 62,
    shortHorizonMomentumAtr: 0.42,
    scanTime: new Date('2026-12-16T08:42:00.000Z'),
  };

  it('stamps every score with the separately versioned admission policy', () => {
    const score = scorePlanBMultimodelShadow(healthy);
    expect(score.admissionPolicyVersion).toBe(PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION);
    expect(PLAN_B_EXTENDED_TREND_ADMISSION_POLICY_VERSION).toBe(
      'planb-extended-trend-structure-aware-v1',
    );
  });

  it('keeps extension at or below the historical threshold exactly unchanged', () => {
    for (const extensionAtr of [0.4, 0.8, 1.0, 1.15]) {
      const score = scorePlanBMultimodelShadow({ ...healthy, extensionAtr });
      expect(score.regime).toBe('TREND_HEALTHY');
      expect(score.regimeAllowed).toBe(true);
      expect(score.admissionSleeve).toBe('CORE');
      expect(score.extendedTrendExhaustion).toBeNull();
    }
    const admitted = scorePlanBMultimodelShadow({ ...healthy, extensionAtr: 1.15 });
    expect(admitted.paperAdmitted).toBe(true);
    expect(admitted.admitted).toBe(true);
    expect(admitted.reasons).toEqual(['ADMIT']);
  });

  it('admits a healthy (1.15, 1.4] continuation as the paper-only extended band', () => {
    const score = scorePlanBMultimodelShadow({ ...healthy, extensionAtr: 1.21 });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.regimeAllowed).toBe(true);
    expect(score.admissionSleeve).toBe('EXTENDED_CONTINUATION_BAND');
    expect(score.strategyRoute).toBe('TREND_CONTINUATION');
    expect(score.extendedTrendExhaustion).not.toBeNull();
    expect(score.extendedTrendExhaustion?.exhausted).toBe(false);
    expect(score.extendedTrendExhaustion?.exhaustionVotes).toBe(0);
    expect(score.paperAdmitted).toBe(true);
    // The band is deliberately PAPER-only: it can never be promotable until
    // the sleeve earns positive realised reliability through review.
    expect(score.admitted).toBe(false);
    expect(score.reasons).toEqual(['PAPER_ADMIT_EXTENDED_CONTINUATION_BAND']);
  });

  it('reproduces the verified 16 Dec 2026 08:42 UTC USDCAD false-rejection case', () => {
    // Verified production record: ensemble 61.42%, M1 route TREND_CONTINUATION,
    // M1 timing TREND_STRUCTURE_ALIGNED, drift clear, rejected solely by the
    // old single threshold with REGIME_TREND_EXTENDED. Under the structure-
    // aware policy the same decision-time features carry zero exhaustion
    // votes and classify as a continuable extended trend.
    const verified = scorePlanBMultimodelShadow({
      instrument: 'USDCAD',
      direction: 'BUY',
      confidence: 0.6142,
      extensionAtr: 1.21,
      volatilityScore: 0.34,
      emaSeparation: 0.22,
      mtfStrength: 0.31,
      rsi14: 58.4,
      shortHorizonMomentumAtr: 0.42,
      scanTime: new Date('2026-12-16T08:42:00.000Z'),
    });
    expect(verified.regime).toBe('TREND_EXTENDED');
    expect(verified.extendedTrendExhaustion?.exhaustionVotes).toBe(0);
    expect(verified.extendedTrendExhaustion?.exhausted).toBe(false);
    expect(verified.regimeAllowed).toBe(true);
    expect(verified.admissionSleeve).toBe('EXTENDED_CONTINUATION_BAND');
    // The historical rejection reason must no longer fire for this record.
    expect(verified.reasons).not.toContain('REGIME_TREND_EXTENDED');
    // Confidence below the 0.64 floor still blocks core admission: the band
    // only relaxes the extended-trend axis, never the other gates.
    expect(verified.paperAdmitted).toBe(false);
    expect(verified.reasons).toContain('CONFIDENCE_FLOOR');
  });

  it('blocks an exhausted band trend with multi-factor evidence', () => {
    const score = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.32,
      shortHorizonMomentumAtr: 0.02,
      rsi14: 44,
    });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.extendedTrendExhaustion?.exhausted).toBe(true);
    expect(score.extendedTrendExhaustion?.exhaustionVotes).toBe(2);
    expect(score.regimeAllowed).toBe(false);
    expect(score.paperAdmitted).toBe(false);
    expect(score.admitted).toBe(false);
    expect(score.reasons).toContain('REGIME_TREND_EXTENDED');
  });

  it('never lets a single exhaustion feature mark a trend exhausted', () => {
    // Only RSI opposing (momentum strong, structure healthy).
    const rsiOnly = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.3,
      rsi14: 44,
      shortHorizonMomentumAtr: 0.5,
    });
    expect(rsiOnly.extendedTrendExhaustion?.exhaustionVotes).toBe(1);
    expect(rsiOnly.extendedTrendExhaustion?.exhausted).toBe(false);
    expect(rsiOnly.regimeAllowed).toBe(true);
    expect(rsiOnly.admissionSleeve).toBe('EXTENDED_CONTINUATION_BAND');

    // Only momentum fading (RSI supporting, structure healthy).
    const momentumOnly = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.3,
      shortHorizonMomentumAtr: 0.02,
      rsi14: 58,
    });
    expect(momentumOnly.extendedTrendExhaustion?.exhaustionVotes).toBe(1);
    expect(momentumOnly.extendedTrendExhaustion?.exhausted).toBe(false);
    expect(momentumOnly.regimeAllowed).toBe(true);

    // Momentum fading AND RSI opposing: two independent votes block.
    const twoVotes = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.3,
      shortHorizonMomentumAtr: 0.02,
      rsi14: 44,
    });
    expect(twoVotes.extendedTrendExhaustion?.exhaustionVotes).toBe(2);
    expect(twoVotes.extendedTrendExhaustion?.exhausted).toBe(true);
    expect(twoVotes.regimeAllowed).toBe(false);
    expect(twoVotes.reasons).toContain('REGIME_TREND_EXTENDED');
  });

  it('blocks extension beyond the M1-aligned continuation cap regardless of evidence', () => {
    const score = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR + 0.01,
    });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.regimeAllowed).toBe(false);
    expect(score.admissionSleeve).toBe('CORE');
    expect(score.paperAdmitted).toBe(false);
    expect(score.reasons).toContain('REGIME_TREND_EXTENDED');
  });

  it('enforces the hard absolute safety cap beyond 2.0 ATR', () => {
    const score = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR + 0.5,
    });
    expect(score.regime).toBe('TREND_EXTENDED');
    expect(score.regimeAllowed).toBe(false);
    expect(score.paperAdmitted).toBe(false);
    expect(score.admitted).toBe(false);
  });

  it('fails closed on non-finite extension evidence', () => {
    // The meta scorer rejects non-finite features outright, and the regime
    // classifier independently treats non-finite extension as extended, so a
    // malformed feature vector can never open the extended band.
    expect(() =>
      scorePlanBMultimodelShadow({
        ...healthy,
        extensionAtr: Number.NaN,
      }),
    ).toThrow();
  });

  it('classifies weak structure at high extension as TREND_WEAK and keeps both continuation and reversal routes capped', () => {
    const weakExtended = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.3,
      emaSeparation: 0.1,
    });
    // Reordered check: weakness is evaluated on its own evidence first, so the
    // record is no longer blanket-classified as extended.
    expect(weakExtended.regime).toBe('TREND_WEAK');
    expect(weakExtended.regimeAllowed).toBe(false);
    expect(weakExtended.paperAdmitted).toBe(false);
    expect(weakExtended.reasons).toContain('REGIME_TREND_WEAK');
    // The reversal/early-transition routes keep their own extension caps, so a
    // weak candidate at 1.3 ATR extension cannot become a reversal either.
    expect(weakExtended.strategyRoute).toBe('TREND_CONTINUATION');

    // Weak structure at low extension keeps the historical classification and
    // remains routable to early transition on its own evidence (unchanged).
    const weakLow = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 0.7,
      emaSeparation: 0.1,
      mtfStrength: 0.05,
    });
    expect(weakLow.regime).toBe('TREND_WEAK');
    expect(weakLow.regimeAllowed).toBe(false);
    expect(weakLow.reasons).toContain('REGIME_TREND_WEAK');
  });

  it('assessExtendedTrendExhaustion mirrors the predeclared multi-factor contract', () => {
    // Missing momentum counts as a fading vote (fail closed).
    const missing = assessExtendedTrendExhaustion({
      direction: 'BUY',
      rsi14: 57,
      emaSeparation: 0.24,
      mtfStrength: 0.34,
      extensionAtr: 1.3,
    });
    expect(missing.alignedMomentumAtr).toBeNull();
    expect(missing.momentumFading).toBe(true);
    expect(missing.exhaustionVotes).toBe(1);
    expect(missing.exhausted).toBe(false);

    // Not stretched: exhaustion can never fire regardless of votes.
    const notStretched = assessExtendedTrendExhaustion({
      direction: 'BUY',
      rsi14: 41,
      emaSeparation: 0.05,
      mtfStrength: 0.05,
      extensionAtr: 0.9,
      shortHorizonMomentumAtr: -0.3,
    });
    expect(notStretched.stretched).toBe(false);
    expect(notStretched.exhaustionVotes).toBe(3);
    expect(notStretched.exhausted).toBe(false);

    // SELL alignment: momentum and RSI are aligned by direction inside the model.
    const sellExhausted = assessExtendedTrendExhaustion({
      direction: 'SELL',
      rsi14: 59,
      emaSeparation: 0.3,
      mtfStrength: 0.4,
      extensionAtr: 1.25,
      // Raw signed momentum is positive (price rising) against the SELL.
      shortHorizonMomentumAtr: 0.4,
    });
    expect(sellExhausted.alignedMomentumAtr).toBeCloseTo(-0.4, 12);
    expect(sellExhausted.momentumFading).toBe(true);
    expect(sellExhausted.rsiAgainst).toBe(true);
    expect(sellExhausted.exhausted).toBe(true);
  });

  it('keeps the band boundary exactly at the predeclared thresholds', () => {
    expect(PLAN_B_EXTENDED_TREND_REGIME_THRESHOLD_ATR).toBe(1.15);
    expect(PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR).toBe(1.4);
    expect(PLAN_B_EXTENDED_TREND_ABSOLUTE_SAFETY_CAP_ATR).toBe(2.0);
    // Upper boundary is inclusive for the band.
    const atCap = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: PLAN_B_EXTENDED_CONTINUATION_MAX_EXTENSION_ATR,
    });
    expect(atCap.admissionSleeve).toBe('EXTENDED_CONTINUATION_BAND');
    expect(atCap.regimeAllowed).toBe(true);
  });

  it('never weakens the non-regime admission gates inside the band', () => {
    // Confidence below the floor: band membership must not rescue it.
    const lowConfidence = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.25,
      confidence: 0.63,
    });
    expect(lowConfidence.admissionSleeve).toBe('EXTENDED_CONTINUATION_BAND');
    expect(lowConfidence.regimeAllowed).toBe(true);
    expect(lowConfidence.paperAdmitted).toBe(false);
    expect(lowConfidence.reasons).toContain('CONFIDENCE_FLOOR');

    // Volatile conditions keep the volatile regime precedence.
    const volatile = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.25,
      volatilityScore: 0.7,
    });
    expect(volatile.regime).toBe('VOLATILE');
    expect(volatile.regimeAllowed).toBe(false);

    // New York 17:00 rollover hour keeps blocking.
    const rollover = scorePlanBMultimodelShadow({
      ...healthy,
      extensionAtr: 1.25,
      scanTime: new Date('2026-12-16T22:30:00.000Z'),
    });
    expect(rollover.regime).toBe('ROLLOVER_RISK');
    expect(rollover.regimeAllowed).toBe(false);
  });
});
