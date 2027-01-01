/**
 * Engine concurrency coordinator — pure, deterministic decision core for
 * account-level engine-slot allocation (the DB service wraps this under the
 * SAME per-account advisory lock as the capital allocator, so engine-slot
 * reservation and capital reservation form ONE atomic domain).
 *
 * Checks, in order (first failure wins — typed, fail-closed):
 *   1. engine enabled + operating mode allows new entries
 *   2. FULL_AUTO session present
 *   3. netting instrument conflict (another engine on the same instrument
 *      on a NETTING account — merged broker positions are not
 *      independently controllable)
 *   4. engine-level concurrent-position cap (user config, ceiling-clamped)
 *   5. account-level concurrent-position ceiling (existing LIVE micro-risk
 *      ceiling / account config — shared by ALL engines)
 */
import type { EngineConcurrencyDecision, EngineConcurrencyInput } from './engine-contracts';

export function evaluateEngineConcurrency(
  input: EngineConcurrencyInput,
): EngineConcurrencyDecision {
  if (!input.userEnabled) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_ENGINE_DISABLED',
      reason: `engine ${input.engine} disabled by user (${input.accountType})`,
    };
  }
  if (input.engine !== 'STANDARD_AI' && input.operatingMode !== 'DEMO_ACTIVE') {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_MODE_BLOCKED',
      reason: `engine ${input.engine} operating mode ${input.operatingMode} does not permit new entries`,
    };
  }
  if (!input.hasActiveFullAutoSession) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_MODE_BLOCKED',
      reason: 'no active FULL_AUTO execution session',
    };
  }
  if (input.nettingInstrumentConflict) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT',
      reason: `another engine holds ${input.instrument} on a netting account; merged broker positions are not independently controllable`,
    };
  }
  if (input.sameInstrumentReservationConflict) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_INSTRUMENT_RESERVATION_CONFLICT',
      reason: `an in-flight reservation already holds ${input.instrument} for this engine (single-position-per-instrument admission race closed)`,
    };
  }
  if (
    !Number.isFinite(input.accountOpenPositions) ||
    !Number.isFinite(input.accountConcurrentCeiling)
  ) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_STATE_UNPROVABLE',
      reason: 'account position census or ceiling unprovable',
    };
  }
  const engineOpen = input.openPositionsByEngine[input.engine] ?? 0;
  if (!Number.isFinite(engineOpen)) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_STATE_UNPROVABLE',
      reason: `engine ${input.engine} open-position census unprovable`,
    };
  }
  if (engineOpen + 1 > input.engineConcurrentCap) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_ENGINE_LIMIT',
      reason: `engine ${input.engine} at ${engineOpen}/${input.engineConcurrentCap} concurrent positions`,
    };
  }
  if (input.accountOpenPositions + 1 > input.accountConcurrentCeiling) {
    return {
      allowed: false,
      failureCode: 'ENGINE_CONCURRENCY_ACCOUNT_LIMIT',
      reason: `account at ${input.accountOpenPositions}/${input.accountConcurrentCeiling} concurrent positions`,
    };
  }
  return { allowed: true };
}
