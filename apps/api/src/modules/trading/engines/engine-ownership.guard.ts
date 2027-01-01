/**
 * Engine ownership guard (I4) — every engine-initiated modification or close
 * of a position MUST pass through this guard. An engine can never touch a
 * position owned by another engine; legacy NULL rows fail closed for
 * engine-scoped actions (they are not owned by any new engine).
 */
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ENGINE_OWNERSHIP_LEGACY } from './engine-ownership-constants';
import type { EngineCode } from './engine-contracts';

export interface EngineOwnedTradeRef {
  id: string;
  engineCode: string | null;
}

@Injectable()
export class EngineOwnershipGuard {
  /**
   * Assert `engine` owns `trade` for a state-changing action.
   * - trade owned by a DIFFERENT engine  → Forbidden (never cross-modify)
   * - trade unattributed (legacy NULL)   → fail closed for RSE/ESE;
   *   STANDARD_AI may manage legacy rows (they ARE standard-pipeline trades,
   *   written before the engine column existed — preserving manageability of
   *   existing positions across the migration, assignment §7).
   */
  assertEngineOwnsTrade(engine: EngineCode, trade: EngineOwnedTradeRef): void {
    if (trade.engineCode === engine) return;
    if (trade.engineCode === null && engine === 'STANDARD_AI') return;
    if (trade.engineCode === null) {
      throw new ForbiddenException(
        `trade ${trade.id} has no durable engine ownership (${ENGINE_OWNERSHIP_LEGACY}); engine ${engine} may not modify it`,
      );
    }
    throw new ForbiddenException(
      `trade ${trade.id} is owned by engine ${trade.engineCode}; engine ${engine} may not modify it`,
    );
  }

  /** Read-side attribution: NULL → LEGACY_UNATTRIBUTED sentinel (display/reporting only). */
  static attributeEngineCode(engineCode: string | null): string {
    return engineCode ?? ENGINE_OWNERSHIP_LEGACY;
  }

  /** Netting conflict detection input: does any OTHER engine hold this instrument? */
  static isNettingInstrumentConflict(
    engine: EngineCode,
    openPositions: Array<{ engineCode: string | null; instrument: string }>,
    instrument: string,
  ): boolean {
    return openPositions.some(
      (p) => p.instrument === instrument && p.engineCode !== null && p.engineCode !== engine,
    );
  }

  /** Malformed engine codes on write paths are rejected outright. */
  static assertWritableEngineCode(engineCode: string | null): void {
    if (engineCode === null) return;
    if (!['STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING'].includes(engineCode)) {
      throw new BadRequestException(`unknown engine_code '${engineCode}'`);
    }
  }
}
