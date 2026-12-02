import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  CROSS_STRATEGY_AUTHORITY_PATH,
  isLegacyConcessionActive,
  MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS,
} from '../../ai/cross-strategy/cross-strategy-authority';
import {
  evaluateReversalEntryQuarantine,
  QUARANTINED_AUTHORITY_PATHS,
} from '../../ai/cross-strategy/reversal-entry-quarantine';

/**
 * STRATEGY EXECUTION CONTRACT — the downstream persisted-intent binding
 * verification at the ACTUAL FINAL BROKER DISPATCH BOUNDARY (second
 * independent review of PR #917, 2026-12-02).
 *
 * The scheduler's persist-time and submit-time checks are NOT final dispatch
 * checks. Between signal submission and the provider state-changing call the
 * intent may be queued, retried or re-delivered after a worker restart, so
 * the single authoritative strategy-to-order execution contract is
 * re-verified here, immediately before the provider-dispatch commitment,
 * from CURRENT DURABLE STATE ONLY:
 *
 *   1. the intent's `cross_strategy_execution_contract` claim (metadata
 *      recorded at signal intake) triggers verification — a claim is a
 *      REQUEST to ride the new authority, never authority by itself;
 *   2. the persisted m1 tactical decision linked to the signal (the durable
 *      anti-forgery anchor) must exist, its crossStrategy record must be
 *      mode=authorized with a complete authority binding and
 *      executionAuthorityPath=CROSS_STRATEGY_ARBITRATION;
 *   3. the persisted record must RETAIN the ORIGINAL legacy route, which
 *      must not be a quarantined path, and the record must show no active
 *      legacy concessions (an alternate trial / timing bridge / fallback
 *      tier / M5 handoff / scout can never be relabeled);
 *   4. the reversal-entry quarantine is RE-DERIVED from the persisted
 *      route facts — a blocked or quarantined record never dispatches;
 *   5. the binding must match the intent EXACTLY (user, connection,
 *      instrument, direction) and the arbitration family must match the
 *      admission family;
 *   6. the authorization must be FRESH against the real clock (one M1 slot;
 *      a queued/retried/restarted intent older than 90 seconds NEVER
 *      dispatches under the new authority);
 *   7. the CURRENT broker connection scope is re-read: exact owner, DEMO
 *      account, CONNECTED, and an UNCHANGED credential generation (a
 *      rotation between submit and dispatch fences the dispatch).
 *
 * Any failure → typed rejection with ZERO provider calls. Intents that do
 * NOT claim the contract (legacy PAPER/LIVE paths, protective exits,
 * non-scheduler signals) are out of scope — their existing boundary checks
 * are untouched.
 */
@Injectable()
export class StrategyExecutionContractService {
  private readonly logger = new Logger(StrategyExecutionContractService.name);

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Verify the persisted cross-strategy execution contract of a NEW-EXPOSURE
   * dispatch at the final broker dispatch boundary. Fail-closed on every
   * unprovable fact.
   */
  async verifyAtFinalDispatch(input: {
    userId: string;
    brokerConnectionId: string;
    signalId: string | null;
    tradeIntentId: string | null;
    instrument: string;
    direction: 'BUY' | 'SELL';
    now?: Date;
  }): Promise<StrategyExecutionContractVerification> {
    const now = input.now ?? new Date();
    if (!input.signalId && !input.tradeIntentId) {
      // Nothing to claim with — no contract applies.
      return { applies: false, ok: true };
    }

    // ── 1. The durable trade intent + its contract claim. ─────────────────
    let intentRow: TradeIntentContractRow | null = null;
    let intentReadFailed = false;
    try {
      intentRow = await this.loadTradeIntent(input);
    } catch (error) {
      intentReadFailed = true;
      this.logger.warn(
        `Strategy execution contract: intent read failed for signal=${input.signalId}: ` +
          `${(error as Error).message} — fail closed`,
      );
    }
    if (intentReadFailed) {
      // The durable intent cannot be read: a dispatch carrying a signal
      // identity cannot be verified at this boundary — fail closed (an
      // unverifiable intent is never dispatched).
      return {
        applies: true,
        ok: false,
        reason: 'INTENT_READ_FAILED',
        detail:
          'the durable trade intent could not be read at the dispatch boundary — the strategy-to-order contract is unverifiable (fail closed)',
      };
    }
    if (!intentRow) {
      // No durable intent: no claim exists, the contract does not apply.
      // (Off-pipeline exposure is rejected by the trade-intent guard
      // upstream; this boundary never invents authority.)
      return { applies: false, ok: true };
    }
    const claim = extractContractClaim(intentRow.metadata);
    if (!claim) {
      // The intent does not claim the new authority — legacy behavior.
      return { applies: false, ok: true };
    }

    // ── 2. The persisted decision record (anti-forgery anchor). ───────────
    let decision: PersistedDecisionRow | null = null;
    try {
      decision = await this.loadPersistedDecision({
        userId: input.userId,
        brokerConnectionId: input.brokerConnectionId,
        signalId: intentRow.signalId,
        tradeIntentId: intentRow.id,
      });
    } catch (error) {
      this.logger.warn(
        `Strategy execution contract: decision read failed for signal=${intentRow.signalId}: ` +
          `${(error as Error).message} — fail closed`,
      );
    }
    if (!decision) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_NO_PERSISTED_DECISION',
        detail:
          'the intent claims CROSS_STRATEGY_ARBITRATION authority but no persisted decision record exists for this signal',
      };
    }
    const crossStrategy = jsonObject(decision.governance?.crossStrategy);
    const persistedQuarantine = jsonObject(decision.governance?.reversalQuarantine);
    const binding = jsonObject(crossStrategy?.authorityBinding);
    if (
      crossStrategy?.mode !== 'authorized' ||
      crossStrategy?.executionAuthorityPath !== CROSS_STRATEGY_AUTHORITY_PATH ||
      !binding
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED',
        detail:
          'the persisted decision record is not an authorized cross-strategy execution (shadow decision or wrong authority path) — a shadow arbitration never grants execution authority',
      };
    }

    // ── 3. Original route retained, not quarantined, no legacy concessions. ─
    const originalPath = nullableString(crossStrategy?.originalExecutionAuthorityPath);
    if (
      originalPath != null &&
      (QUARANTINED_AUTHORITY_PATHS as readonly string[]).includes(originalPath)
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_QUARANTINED_ORIGINAL_PATH',
        detail: `the persisted original legacy route ${originalPath} is quarantined and can never be relabeled with the cross-strategy authority`,
      };
    }
    const legacyConcessionsRecord = jsonObject(crossStrategy?.legacyConcessions);
    const concessions = {
      alternateTrialEligible: legacyConcessionsRecord?.alternateTrialEligible === true,
      professionalM1Fallback: legacyConcessionsRecord?.professionalM1Fallback === true,
      m5EarlyTransitionHandoff: legacyConcessionsRecord?.m5EarlyTransitionHandoff === true,
      extensionExhaustionScout: legacyConcessionsRecord?.extensionExhaustionScout === true,
      reversalTimingBridge: legacyConcessionsRecord?.reversalTimingBridge === true,
    };
    if (isLegacyConcessionActive(concessions)) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_LEGACY_CONCESSIONS_ACTIVE',
        detail:
          'the persisted decision shows active legacy concessions (alternate trial / bridge / fallback / handoff / scout) — the new authority never relabels a legacy-driven signal',
      };
    }

    // ── 4. Re-derive the reversal-entry quarantine from persisted facts. ──
    const quarantine = evaluateReversalEntryQuarantine({
      strategyRoute: nullableString(crossStrategy?.strategyRoute) ?? decision.route ?? null,
      m1Route: decision.route,
      originalExecutionAuthorityPath: originalPath,
      executionAuthorityPath: nullableString(crossStrategy?.executionAuthorityPath),
      reversalTimingBridge: concessions.reversalTimingBridge,
      earlyTransitionFallbackTier: null,
      crossStrategyAuthorization: {
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        decisionId: String(binding.decisionId ?? ''),
      } as never,
    });
    if (quarantine.blocked || persistedQuarantine?.blocked === true) {
      return {
        applies: true,
        ok: false,
        reason: 'QUARANTINED_ORIGINAL_PATH',
        detail: `the re-derived reversal-entry quarantine blocked this entry (${quarantine.reason})`,
      };
    }

    // ── 5. Exact binding ↔ intent match. ──────────────────────────────────
    const bindingInstrument = nullableString(binding.instrument);
    const bindingDecision = nullableString(binding.decision);
    const bindingFamily = nullableString(binding.selectedFamily);
    const bindingAdmissionFamily = nullableString(binding.admissionFamily);
    if (
      nullableString(binding.userId) !== intentRow.userId ||
      nullableString(binding.brokerConnectionId) !== intentRow.brokerConnectionId ||
      bindingInstrument !== intentRow.instrument ||
      bindingDecision !== intentRow.direction
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_BINDING_MISMATCH',
        detail:
          'the persisted authority binding does not match the intent (user/connection/instrument/direction)',
      };
    }
    if (intentRow.instrument !== input.instrument || intentRow.direction !== input.direction) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_BINDING_MISMATCH',
        detail: 'the durable intent does not match the dispatching order (instrument/direction)',
      };
    }
    if (!bindingFamily || bindingFamily !== bindingAdmissionFamily) {
      return {
        applies: true,
        ok: false,
        reason: 'FAMILY_MISMATCH',
        detail:
          'the arbitration family does not exactly match the persisted admission family (a continuation recommendation can never relabel a reversal)',
      };
    }

    // ── 6. Freshness against the REAL clock (restart/retry/queued safe). ──
    const decisionMs = decision.evaluatedAt.getTime();
    const ageMs = now.getTime() - decisionMs;
    if (ageMs < 0 || ageMs > MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS) {
      return {
        applies: true,
        ok: false,
        reason: 'AUTHORIZATION_EXPIRED',
        detail: `the cross-strategy authorization is ${Math.round(ageMs / 1000)}s old (decision ${decision.evaluatedAt.toISOString()}) — beyond the ${MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS / 1000}s one-slot freshness; a queued, retried or restarted intent never dispatches under the new authority`,
      };
    }

    // ── 7. CURRENT connection scope (rebind/revoke fencing). ──────────────
    let scope: ConnectionScopeRow | null = null;
    try {
      scope = await this.loadCurrentConnectionScope(intentRow.userId, intentRow.brokerConnectionId);
    } catch (error) {
      this.logger.warn(
        `Strategy execution contract: connection scope read failed: ${(error as Error).message} — fail closed`,
      );
    }
    if (!scope) {
      return {
        applies: true,
        ok: false,
        reason: 'SCOPE_REVOKED_CONNECTION_NOT_FOUND',
        detail: 'the broker connection bound by the authorization no longer exists for this owner',
      };
    }
    if (scope.accountType !== 'DEMO') {
      return {
        applies: true,
        ok: false,
        reason: 'SCOPE_REVOKED_CONNECTION_NOT_DEMO',
        detail: `the broker connection account type is ${scope.accountType} — the cross-strategy authority is DEMO-only`,
      };
    }
    if (scope.status !== 'CONNECTED') {
      return {
        applies: true,
        ok: false,
        reason: 'SCOPE_REVOKED_CONNECTION_NOT_CONNECTED',
        detail: `the broker connection status is ${scope.status} — the authorization was revoked with the connection`,
      };
    }
    const bindingCredentialGeneration = Number(binding.credentialGeneration);
    if (
      !Number.isFinite(bindingCredentialGeneration) ||
      scope.credentialGeneration == null ||
      Number(scope.credentialGeneration) !== bindingCredentialGeneration
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'CREDENTIAL_GENERATION_CHANGED',
        detail:
          'the broker credential generation changed between the authorized decision and this dispatch (rotation fences the rebind) — a fresh decision is required',
      };
    }

    return {
      applies: true,
      ok: true,
      contract: {
        decisionId: decision.decisionId,
        signalId: intentRow.signalId,
        tradeIntentId: intentRow.id,
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        family: bindingFamily,
        admissionFamily: bindingAdmissionFamily as 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL',
        instrument: intentRow.instrument,
        direction: intentRow.direction,
        decisionTime: decision.evaluatedAt.toISOString(),
        verifiedAt: now.toISOString(),
        originalExecutionAuthorityPath: originalPath,
        credentialGeneration: bindingCredentialGeneration,
      },
    };
  }

  private async loadTradeIntent(input: {
    userId: string;
    brokerConnectionId: string;
    signalId: string | null;
    tradeIntentId: string | null;
  }): Promise<TradeIntentContractRow | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT id, user_id, signal_id, broker_connection_id, instrument, direction, metadata
        FROM trading.trade_intents
        WHERE user_id = $1
          AND (
            ($2::uuid IS NOT NULL AND id = $2::uuid)
            OR ($3::text IS NOT NULL AND signal_id = $3)
          )
        ORDER BY (CASE WHEN $2::uuid IS NOT NULL AND id = $2::uuid THEN 0 ELSE 1 END), created_at DESC
        LIMIT 1
      `,
      [input.userId, parseOptionalUuid(input.tradeIntentId), input.signalId ?? null],
    )) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      signalId: String(row.signal_id ?? ''),
      brokerConnectionId: String(row.broker_connection_id),
      instrument: String(row.instrument ?? ''),
      direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
      metadata: jsonObject(row.metadata),
    };
  }

  private async loadPersistedDecision(input: {
    userId: string;
    brokerConnectionId: string;
    signalId: string;
    tradeIntentId: string;
  }): Promise<PersistedDecisionRow | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT d.id, d.instrument, d.direction, d.route, d.evaluated_at, d.governance,
               d.execution_authority, d.outcome_state
        FROM trading.m1_tactical_decisions d
        JOIN broker.broker_connections bc
          ON bc.id = d.broker_connection_id AND bc.user_id = d.user_id
        WHERE d.user_id = $1
          AND d.broker_connection_id = $2::uuid
          AND (
            d.trade_intent_id = $3::uuid
            OR d.signal_id = $4
          )
        ORDER BY (CASE WHEN d.trade_intent_id = $3::uuid THEN 0 ELSE 1 END), d.evaluated_at DESC
        LIMIT 1
      `,
      [
        input.userId,
        parseOptionalUuid(input.brokerConnectionId),
        parseOptionalUuid(input.tradeIntentId),
        input.signalId,
      ],
    )) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return {
      decisionId: String(row.id),
      instrument: String(row.instrument ?? ''),
      direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
      route: String(row.route ?? ''),
      evaluatedAt: new Date(String(row.evaluated_at)),
      governance: jsonObject(row.governance),
      executionAuthority: nullableString(row.execution_authority),
      outcomeState: nullableString(row.outcome_state),
    };
  }

  private async loadCurrentConnectionScope(
    userId: string,
    brokerConnectionId: string,
  ): Promise<ConnectionScopeRow | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT account_type, status, credential_generation
        FROM broker.broker_connections
        WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL
        LIMIT 1
      `,
      [parseOptionalUuid(brokerConnectionId), userId],
    )) as Array<{ account_type: string; status: string; credential_generation: number | null }>;
    const row = rows[0];
    if (!row) return null;
    return {
      accountType:
        row.account_type === 'DEMO' || row.account_type === 'LIVE' ? row.account_type : 'UNKNOWN',
      status: row.status ?? '',
      credentialGeneration:
        row.credential_generation != null && Number.isFinite(Number(row.credential_generation))
          ? Number(row.credential_generation)
          : null,
    };
  }
}

// ─── Pure helpers (JSON-shape tolerant; never trust caller claims) ─────────

interface TradeIntentContractRow {
  id: string;
  userId: string;
  signalId: string;
  brokerConnectionId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  metadata: Record<string, unknown> | null;
}

interface PersistedDecisionRow {
  decisionId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  route: string;
  evaluatedAt: Date;
  governance: Record<string, unknown> | null;
  executionAuthority: string | null;
  outcomeState: string | null;
}

interface ConnectionScopeRow {
  accountType: 'DEMO' | 'LIVE' | 'UNKNOWN';
  status: string;
  credentialGeneration: number | null;
}

export type StrategyExecutionContractRejectionReason =
  | 'INTENT_READ_FAILED'
  | 'CLAIM_FORGED_NO_PERSISTED_DECISION'
  | 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED'
  | 'CLAIM_FORGED_QUARANTINED_ORIGINAL_PATH'
  | 'CLAIM_FORGED_LEGACY_CONCESSIONS_ACTIVE'
  | 'CLAIM_FORGED_BINDING_MISMATCH'
  | 'FAMILY_MISMATCH'
  | 'AUTHORIZATION_EXPIRED'
  | 'QUARANTINED_ORIGINAL_PATH'
  | 'SCOPE_REVOKED_CONNECTION_NOT_FOUND'
  | 'SCOPE_REVOKED_CONNECTION_NOT_DEMO'
  | 'SCOPE_REVOKED_CONNECTION_NOT_CONNECTED'
  | 'CREDENTIAL_GENERATION_CHANGED'
  | 'CONTRACT_SERVICE_UNAVAILABLE';

export interface VerifiedStrategyExecutionContract {
  decisionId: string;
  signalId: string;
  tradeIntentId: string;
  authorityPath: typeof CROSS_STRATEGY_AUTHORITY_PATH;
  family: string;
  admissionFamily: 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL';
  instrument: string;
  direction: 'BUY' | 'SELL';
  decisionTime: string;
  verifiedAt: string;
  originalExecutionAuthorityPath: string | null;
  credentialGeneration: number;
}

export type StrategyExecutionContractVerification =
  | { applies: false; ok: true }
  | { applies: true; ok: true; contract: VerifiedStrategyExecutionContract }
  | { applies: true; ok: false; reason: StrategyExecutionContractRejectionReason; detail: string };

/** The durable contract claim inside trade-intent metadata, or null. */
export function extractContractClaim(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata) return null;
  const claim = metadata['cross_strategy_execution_contract'];
  if (!claim || typeof claim !== 'object') return null;
  const record = claim as Record<string, unknown>;
  // Only a claim that explicitly requests the new authority path triggers
  // verification (a null/absent claim is the legacy behavior).
  if (record['authorityPath'] !== CROSS_STRATEGY_AUTHORITY_PATH) return null;
  return record;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseOptionalUuid(value: string | null | undefined): string | null {
  if (!value) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}
