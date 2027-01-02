import { ForbiddenException, BadRequestException } from '@nestjs/common';
import { EngineOwnershipGuard } from './engine-ownership.guard';

describe('engine ownership guard (I4 — engines never cross-modify)', () => {
  const guard = new EngineOwnershipGuard();
  const tradeId = '00000000-0000-0000-0000-00000000000a';

  it('allows an engine to act on its own position', () => {
    expect(() =>
      guard.assertEngineOwnsTrade('RAPID_SCALPING', { id: tradeId, engineCode: 'RAPID_SCALPING' }),
    ).not.toThrow();
  });

  it('forbids an engine from touching another engine position', () => {
    expect(() =>
      guard.assertEngineOwnsTrade('EXTENDED_SCALPING', {
        id: tradeId,
        engineCode: 'RAPID_SCALPING',
      }),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.assertEngineOwnsTrade('STANDARD_AI', { id: tradeId, engineCode: 'RAPID_SCALPING' }),
    ).toThrow(ForbiddenException);
  });

  it('fails closed for unattributed (legacy) rows for new engines', () => {
    expect(() =>
      guard.assertEngineOwnsTrade('RAPID_SCALPING', { id: tradeId, engineCode: null }),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.assertEngineOwnsTrade('EXTENDED_SCALPING', { id: tradeId, engineCode: null }),
    ).toThrow(ForbiddenException);
  });

  it('STANDARD_AI may manage legacy rows — existing positions stay manageable after migration (§7)', () => {
    expect(() =>
      guard.assertEngineOwnsTrade('STANDARD_AI', { id: tradeId, engineCode: null }),
    ).not.toThrow();
  });

  it('attributeEngineCode sentinel for reporting', () => {
    expect(EngineOwnershipGuard.attributeEngineCode(null)).toBe('LEGACY_UNATTRIBUTED');
    expect(EngineOwnershipGuard.attributeEngineCode('RAPID_SCALPING')).toBe('RAPID_SCALPING');
  });

  it('netting conflict only against OTHER engines on the SAME instrument', () => {
    const open = [
      { engineCode: 'EXTENDED_SCALPING', instrument: 'EURUSD' },
      { engineCode: 'RAPID_SCALPING', instrument: 'USDJPY' },
      { engineCode: null, instrument: 'EURUSD' }, // legacy standard row: not a cross-engine conflict
    ];
    expect(EngineOwnershipGuard.isNettingInstrumentConflict('RAPID_SCALPING', open, 'EURUSD')).toBe(
      true,
    );
    expect(EngineOwnershipGuard.isNettingInstrumentConflict('RAPID_SCALPING', open, 'USDJPY')).toBe(
      false,
    );
    expect(
      EngineOwnershipGuard.isNettingInstrumentConflict('EXTENDED_SCALPING', open, 'EURUSD'),
    ).toBe(false);
  });

  it('rejects unknown engine codes on write paths', () => {
    expect(() => EngineOwnershipGuard.assertWritableEngineCode('MYSTERY')).toThrow(
      BadRequestException,
    );
    expect(() => EngineOwnershipGuard.assertWritableEngineCode(null)).not.toThrow();
    expect(() => EngineOwnershipGuard.assertWritableEngineCode('STANDARD_AI')).not.toThrow();
  });
});
