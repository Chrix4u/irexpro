/**
 * Engine-ownership sentinels shared by contracts, entities and guards.
 * Kept in a cycle-free module so every layer can import the constants.
 */

/**
 * Legacy trades written before durable engine ownership existed. Such rows
 * are NEVER treated as owned by a new engine: attribution falls back to the
 * read-time trade_intents derivation, and engine-scoped actions fail closed.
 */
export const ENGINE_OWNERSHIP_LEGACY = 'LEGACY_UNATTRIBUTED' as const;
