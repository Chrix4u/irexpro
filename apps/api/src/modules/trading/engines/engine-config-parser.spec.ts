import {
  defaultEngineConfig,
  parseEngineConfig,
  resolveNewEngineOperatingMode,
} from './engine-config-parser';
import { ENGINE_CODES, ENGINE_DESCRIPTORS } from './engine-contracts';

describe('engine-config-parser (user config can only narrow, never widen)', () => {
  it('returns legal defaults for every engine', () => {
    for (const engine of ENGINE_CODES) {
      const cfg = defaultEngineConfig(engine);
      const d = ENGINE_DESCRIPTORS[engine];
      if (d.harvestWindowSeconds.length > 0) {
        expect(d.harvestWindowSeconds).toContain(cfg.window.harvestWindowSeconds);
      }
      expect(cfg.batch.requestedConcurrentPositions).toBeGreaterThanOrEqual(1);
      expect(cfg.batch.requestedConcurrentPositions).toBeLessThanOrEqual(10);
      expect(cfg.risk.maxConcurrentPositions).toBeGreaterThanOrEqual(1);
    }
  });

  it('clamps an out-of-range batch size into the legal 1..10 band (3/5/10 legal)', () => {
    const cfg = parseEngineConfig('RAPID_SCALPING', {
      batch: { requestedConcurrentPositions: 99 },
    });
    expect(cfg.batch.requestedConcurrentPositions).toBe(10);
    expect(
      parseEngineConfig('RAPID_SCALPING', { batch: { requestedConcurrentPositions: 5 } }).batch
        .requestedConcurrentPositions,
    ).toBe(5);
    expect(
      parseEngineConfig('RAPID_SCALPING', { batch: { requestedConcurrentPositions: 3 } }).batch
        .requestedConcurrentPositions,
    ).toBe(3);
  });

  it('only accepts harvest windows from the engine legal set', () => {
    expect(
      parseEngineConfig('RAPID_SCALPING', { window: { harvestWindowSeconds: 30 } }).window
        .harvestWindowSeconds,
    ).toBe(30);
    expect(
      parseEngineConfig('RAPID_SCALPING', { window: { harvestWindowSeconds: 60 } }).window
        .harvestWindowSeconds,
    ).toBe(60);
    // 45 s is not a legal RSE window → falls back to default, never widened.
    expect(
      parseEngineConfig('RAPID_SCALPING', { window: { harvestWindowSeconds: 45 } }).window
        .harvestWindowSeconds,
    ).toBe(30);
    // ESE legal set: 60/120/180/300.
    expect(
      parseEngineConfig('EXTENDED_SCALPING', { window: { harvestWindowSeconds: 300 } }).window
        .harvestWindowSeconds,
    ).toBe(300);
    expect(
      parseEngineConfig('EXTENDED_SCALPING', { window: { harvestWindowSeconds: 30 } }).window
        .harvestWindowSeconds,
    ).toBe(120);
  });

  it('rejects malformed profit-target values by falling back to legal defaults', () => {
    const cfg = parseEngineConfig('EXTENDED_SCALPING', {
      profitTarget: { mode: 'FREE_MONEY', fixedNetTarget: '-5', riskFraction: 'banana' },
    });
    expect(cfg.profitTarget.mode).toBe('RISK_ADJUSTED');
    expect(cfg.profitTarget.fixedNetTarget).toBe('0.50');
    expect(cfg.profitTarget.riskFraction).toBeGreaterThanOrEqual(0.1);
  });

  it('bounds recovery config — never unbounded hold', () => {
    const cfg = parseEngineConfig('RAPID_SCALPING', {
      recovery: { enabled: true, maxRecoverySeconds: 999_999_999, maxConcurrentRecovery: 50 },
    });
    expect(cfg.recovery.maxRecoverySeconds).toBeLessThanOrEqual(24 * 60 * 60);
    expect(cfg.recovery.maxConcurrentRecovery).toBeLessThanOrEqual(5);
    // Standard AI recovery stays the APG pipeline's domain.
    expect(parseEngineConfig('STANDARD_AI', {}).recovery.enabled).toBe(false);
  });

  it('maps APG profiles per engine (MICRO for RSE, EXTENDED for ESE)', () => {
    expect(parseEngineConfig('RAPID_SCALPING', {}).apg.profile).toBe('MICRO');
    expect(parseEngineConfig('EXTENDED_SCALPING', {}).apg.profile).toBe('EXTENDED');
    expect(parseEngineConfig('STANDARD_AI', {}).apg.profile).toBe('STANDARD');
  });

  it('resolves new-engine operating modes fail-closed (unset → DISABLED; garbage → DISABLED)', () => {
    expect(resolveNewEngineOperatingMode(undefined)).toBe('DISABLED');
    expect(resolveNewEngineOperatingMode('')).toBe('DISABLED');
    expect(resolveNewEngineOperatingMode('LIVE')).toBe('DISABLED'); // no LIVE value exists
    expect(resolveNewEngineOperatingMode('nonsense')).toBe('DISABLED');
    expect(resolveNewEngineOperatingMode('shadow')).toBe('SHADOW');
    expect(resolveNewEngineOperatingMode('DEMO_ACTIVE')).toBe('DEMO_ACTIVE');
  });
});
