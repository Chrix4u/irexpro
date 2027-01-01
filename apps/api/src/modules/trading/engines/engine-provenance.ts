/**
 * Engine-provenance derivation for trade creation.
 *
 * Engine signals carry their durable ownership in signal metadata, which the
 * strategy orchestrator spreads into trade_intents.metadata (recordTradeIntent).
 * At trade creation the execution service derives the engine provenance block
 * from the INTENT (server-side durable state) — never from transport input
 * alone — and stamps it on the new trading.trades row.
 *
 * Fail-closed: only the legal engine codes pass; anything else is ignored
 * (legacy behaviour — trade created without engine attribution).
 */
import { ENGINE_VERSIONS, type EngineCode } from './engine-contracts';

export interface EngineProvenance {
  engineCode: EngineCode;
  engineVersion: string;
  strategyVersion: string | null;
  entryDecisionId: string | null;
}

const LEGAL_ENGINE_CODES: readonly string[] = [
  'STANDARD_AI',
  'RAPID_SCALPING',
  'EXTENDED_SCALPING',
];

export function engineProvenanceFromIntentMetadata(
  metadata: Record<string, unknown> | null | undefined,
): EngineProvenance | null {
  if (!metadata) return null;
  const engineCode = metadata['engineCode'];
  if (typeof engineCode !== 'string' || !LEGAL_ENGINE_CODES.includes(engineCode)) {
    return null;
  }
  const code = engineCode as EngineCode;
  const engineVersion =
    typeof metadata['engineVersion'] === 'string'
      ? metadata['engineVersion']
      : ENGINE_VERSIONS[code];
  const strategyVersion =
    typeof metadata['strategyVersion'] === 'string' ? metadata['strategyVersion'] : null;
  const entryDecisionId =
    typeof metadata['entryDecisionId'] === 'string' ? metadata['entryDecisionId'] : null;
  return { engineCode: code, engineVersion, strategyVersion, entryDecisionId };
}
