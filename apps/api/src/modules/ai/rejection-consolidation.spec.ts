import {
  consolidateRejectionCodes,
  CONSEQUENTIAL_WRAPPER_FAMILIES,
  INDEPENDENT_BLOCKER_CODES,
  PLANB_PRIMARY_REASON_FAMILIES,
  TIMING_HOLD_CODES,
} from './rejection-consolidation';

describe('rejection-cause consolidation', () => {
  it('consolidates the verified four-code regime rejection into one primary cause', () => {
    const result = consolidateRejectionCodes({
      blockers: [
        'MULTIMODEL_PLAN_B_NOT_ADMITTED',
        'MULTIMODEL_GOVERNANCE_BLOCKED',
        'ENSEMBLE_NOT_PAPER_ADMITTED',
        'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
      ],
      planBReasons: ['REGIME_TREND_EXTENDED'],
    });
    expect(result.primaryCauses).toHaveLength(1);
    expect(result.primaryCauses[0].code).toBe('REGIME_TREND_EXTENDED');
    expect(result.primaryCauses[0].family).toBe('REGIME_CLASSIFICATION');
    expect(result.primaryCauses[0].dependentCodes.sort()).toEqual([
      'ENSEMBLE_NOT_PAPER_ADMITTED',
      'ENSEMBLE_NOT_PROMOTABLE_ADMISSION',
      'MULTIMODEL_GOVERNANCE_BLOCKED',
      'MULTIMODEL_PLAN_B_NOT_ADMITTED',
    ]);
    expect(result.independentCodes).toEqual([]);
    expect(result.unclassifiedCodes).toEqual([]);
  });

  it('never absorbs reliability, drift, event-risk or account-protection codes', () => {
    const result = consolidateRejectionCodes({
      blockers: [
        'MULTIMODEL_PLAN_B_NOT_ADMITTED',
        'ENSEMBLE_NOT_PAPER_ADMITTED',
        'M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK',
        'DRIFT_OUT_OF_DISTRIBUTION',
        'EVENT_RISK_HIGH_IMPACT_BLOCK',
        'M1_DEMO_INSTRUMENT_RESEARCH_ONLY',
      ],
      planBReasons: ['REGIME_TREND_EXTENDED'],
    });
    const codes = result.primaryCauses.map((cause) => cause.code);
    expect(codes).toContain('REGIME_TREND_EXTENDED');
    expect(codes).toContain('M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK');
    expect(codes).toContain('DRIFT_OUT_OF_DISTRIBUTION');
    expect(codes).toContain('EVENT_RISK_HIGH_IMPACT_BLOCK');
    expect(codes).toContain('M1_DEMO_INSTRUMENT_RESEARCH_ONLY');
  });

  it('reports a wrapper with no matching primary cause as unclassified, never dropped', () => {
    const result = consolidateRejectionCodes({
      blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
      planBReasons: [],
    });
    expect(result.primaryCauses).toHaveLength(0);
    expect(result.unclassifiedCodes).toEqual(['MULTIMODEL_PLAN_B_NOT_ADMITTED']);
  });

  it('treats a timing hold as independent unless a classification cause explains it', () => {
    const independent = consolidateRejectionCodes({
      blockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY'],
      planBReasons: [],
    });
    expect(independent.primaryCauses).toHaveLength(0);
    expect(independent.independentCodes).toEqual(['MULTIMODEL_CONTINUATION_TIMING_NOT_READY']);

    const dependent = consolidateRejectionCodes({
      blockers: ['MULTIMODEL_CONTINUATION_TIMING_NOT_READY', 'MULTIMODEL_PLAN_B_NOT_ADMITTED'],
      planBReasons: ['REGIME_TREND_WEAK'],
    });
    expect(dependent.primaryCauses).toHaveLength(1);
    expect(dependent.primaryCauses[0].dependentCodes).toContain(
      'MULTIMODEL_CONTINUATION_TIMING_NOT_READY',
    );
  });

  it('preserves unknown codes verbatim', () => {
    const result = consolidateRejectionCodes({
      blockers: ['SOME_FUTURE_CODE', 'ANOTHER_UNKNOWN'],
      planBReasons: ['EXPECTED_R'],
    });
    expect(result.unclassifiedCodes.sort()).toEqual(['ANOTHER_UNKNOWN', 'SOME_FUTURE_CODE']);
    expect(result.primaryCauses.map((c) => c.code)).toEqual(['EXPECTED_R']);
  });

  it('accepts non-array input without throwing', () => {
    const result = consolidateRejectionCodes({
      blockers: 'not-an-array',
      planBReasons: undefined,
    });
    expect(result.primaryCauses).toEqual([]);
    expect(result.unclassifiedCodes).toEqual([]);
  });

  it('vocabulary stays closed over the production code families', () => {
    expect(Object.keys(PLANB_PRIMARY_REASON_FAMILIES)).toContain('REGIME_TREND_EXTENDED');
    expect(Object.keys(CONSEQUENTIAL_WRAPPER_FAMILIES)).toContain('MULTIMODEL_PLAN_B_NOT_ADMITTED');
    expect(INDEPENDENT_BLOCKER_CODES.has('M1_DEMO_RELIABILITY_EARLY_LOSS_STREAK')).toBe(true);
    expect(TIMING_HOLD_CODES.has('MULTIMODEL_REVERSAL_NOT_M1_CONFIRMED')).toBe(true);
    // No code may be both a wrapper and independent.
    for (const code of Object.keys(CONSEQUENTIAL_WRAPPER_FAMILIES)) {
      expect(INDEPENDENT_BLOCKER_CODES.has(code)).toBe(false);
    }
  });
});
