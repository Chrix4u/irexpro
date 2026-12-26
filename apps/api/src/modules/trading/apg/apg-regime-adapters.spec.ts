/**
 * IREX-APG-003 — unit specs for the regime layer in model-adapters:
 *   1. apgMarketRegime classifies all four regimes from decision-time
 *      features with the frozen stressedVolR threshold (exact Python parity).
 *   2. loadRecoveryModelArtifact selects isotonic steps by regime when the
 *      artifact carries calibrationByRegime (STRESSED/TRENDING/RANGE maps),
 *      falling back DEFAULT -> legacy calibration for INCOMPLETE.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { apgMarketRegime, loadRecoveryModelArtifact } from './model-adapters';
import { ApgFeatureVector } from './apg-contracts';

const THRESHOLDS = { stressedVolR: 0.5 };

function features(overrides: {
  realizedVolR?: number;
  momentumWindowComplete?: boolean;
  m15Slope?: number;
}): ApgFeatureVector {
  return {
    pnlR: 0.25,
    peakR: 0.6,
    maeR: -0.1,
    givebackR: 0.35,
    peakAgeMinutes: 12,
    positionAgeMinutes: 30,
    recoveryAttempts: 0,
    profitVelocityR: 0.01,
    profitVelocityPrevR: 0.01,
    m1: {
      bodyPressure: 0,
      momentum3: 0,
      momentum3Prev: 0,
      adverseBars: 0,
      rangeExpansion: 0,
      closeVsMid: 0,
      adverseBarFraction8: 0,
    },
    m5: { emaSlope: 0, bodyPressure: 0 },
    m15: { emaSlope: overrides.m15Slope ?? 0, bodyPressure: 0 },
    h1: { emaSlope: 0 },
    h4: { emaSlope: 0 },
    htfAlignment: 0,
    volatility: {
      atrR: 0.3,
      realizedVolR: overrides.realizedVolR ?? 0.2,
      spreadExpansionRatio: 1,
    },
    structure: {
      structureBreak: false,
      pullbackDepthAtr: 0,
      consecutiveAdverseM1: 0,
      breakAgeBars: 0,
      retraceDecelerating: false,
    },
    availability: {
      momentumWindowComplete: overrides.momentumWindowComplete ?? true,
      structureWindowComplete: true,
    },
  } as unknown as ApgFeatureVector;
}

describe('apgMarketRegime (IREX-APG-003)', () => {
  it('classifies STRESSED at or above the frozen threshold', () => {
    expect(apgMarketRegime(features({ realizedVolR: 0.5 }), THRESHOLDS)).toBe('STRESSED');
    expect(apgMarketRegime(features({ realizedVolR: 2.0 }), THRESHOLDS)).toBe('STRESSED');
  });

  it('classifies TRENDING below the threshold when the M15 slope is non-zero', () => {
    expect(apgMarketRegime(features({ realizedVolR: 0.49, m15Slope: 1 }), THRESHOLDS)).toBe(
      'TRENDING',
    );
    expect(apgMarketRegime(features({ realizedVolR: 0.1, m15Slope: -0.5 }), THRESHOLDS)).toBe(
      'TRENDING',
    );
  });

  it('classifies RANGE below the threshold with a zero M15 slope', () => {
    expect(apgMarketRegime(features({ realizedVolR: 0.49, m15Slope: 0 }), THRESHOLDS)).toBe(
      'RANGE',
    );
  });

  it('classifies INCOMPLETE when momentum windows are not complete or vol is undefined', () => {
    expect(
      apgMarketRegime(features({ momentumWindowComplete: false, realizedVolR: 3 }), THRESHOLDS),
    ).toBe('INCOMPLETE');
    expect(apgMarketRegime(features({ realizedVolR: 0 }), THRESHOLDS)).toBe('INCOMPLETE');
  });
});

describe('regime-conditional calibration in loadRecoveryModelArtifact (IREX-APG-003)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apg003-spec-'));
  const artifactPath = path.join(tmp, 'PEAK.json');

  beforeAll(() => {
    // Single-leaf LightGBM: raw score is sigmoid(1) ~ 0.7311 for every row,
    // so ONLY the selected isotonic map can change the calibrated output.
    fs.writeFileSync(
      artifactPath,
      JSON.stringify({
        kind: 'lgbm-recovery',
        version: 'spec-regime-1',
        trainedAt: '2026-12-24T00:00:00Z',
        trainWindow: { from: '2026-10-01', to: '2026-10-30' },
        validationWindow: { from: '2026-10-31', to: '2026-11-08' },
        featureNames: ['pnlR'],
        trees: [{ leaf_value: 1.0 }],
        calibration: {
          PEAK: [
            { x: 0.5, y: 0.5 },
            { x: 1.0, y: 0.9 },
          ],
        },
        calibrationByRegime: {
          STRESSED: {
            PEAK: [
              { x: 0.5, y: 0.1 },
              { x: 1.0, y: 0.2 },
            ],
          },
          TRENDING: {
            PEAK: [
              { x: 0.5, y: 0.3 },
              { x: 1.0, y: 0.4 },
            ],
          },
          RANGE: {
            PEAK: [
              { x: 0.5, y: 0.6 },
              { x: 1.0, y: 0.7 },
            ],
          },
          DEFAULT: {
            PEAK: [
              { x: 0.5, y: 0.5 },
              { x: 1.0, y: 0.9 },
            ],
          },
        },
        regimeThresholds: { stressedVolR: 0.5 },
      }),
    );
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('uses the per-regime map for STRESSED / TRENDING / RANGE rows', () => {
    const model = loadRecoveryModelArtifact(artifactPath);
    const stressed = model.predictTarget('PEAK', features({ realizedVolR: 0.8 }), 0.35);
    const trending = model.predictTarget(
      'PEAK',
      features({ realizedVolR: 0.2, m15Slope: 1 }),
      0.35,
    );
    const range = model.predictTarget('PEAK', features({ realizedVolR: 0.2, m15Slope: 0 }), 0.35);
    // raw 0.7311 lands in the second step of every map.
    expect(stressed[30]).toBeCloseTo(0.2, 10);
    expect(trending[30]).toBeCloseTo(0.4, 10);
    expect(range[30]).toBeCloseTo(0.7, 10);
  });

  it('falls back to the DEFAULT map (== legacy calibration) for INCOMPLETE rows', () => {
    const model = loadRecoveryModelArtifact(artifactPath);
    const incomplete = model.predictTarget(
      'PEAK',
      features({ momentumWindowComplete: false }),
      0.35,
    );
    expect(incomplete[30]).toBeCloseTo(0.9, 10);
  });

  it('still returns monotone (PAV) curves in every regime', () => {
    const model = loadRecoveryModelArtifact(artifactPath);
    for (const f of [
      features({ realizedVolR: 0.8 }),
      features({ realizedVolR: 0.2, m15Slope: 1 }),
      features({ realizedVolR: 0.2, m15Slope: 0 }),
      features({ momentumWindowComplete: false }),
    ]) {
      const out = model.predictTarget('PEAK', f, 0.35);
      const values = Object.keys(out)
        .map(Number)
        .sort((a, b) => a - b)
        .map((h) => out[h]);
      for (let i = 1; i < values.length; i++) {
        expect(values[i]).toBeGreaterThanOrEqual(values[i - 1] - 1e-12);
      }
    }
  });
});
