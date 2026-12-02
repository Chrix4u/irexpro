import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
 * Config keys re-validated at the final dispatch boundary (revocation).
 */
export const CROSS_STRATEGY_ARBITRATION_FLAG = 'IREXPRO_CROSS_STRATEGY_ARBITRATION';
export const CROSS_STRATEGY_APPROVED_USER_KEY = 'IREXPRO_CROSS_STRATEGY_DEMO_USER_ID';
export const CROSS_STRATEGY_APPROVED_CONNECTION_KEY =
  'IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID';

/** The ONLY strategy code the cross-strategy authority may ride. */
export const CROSS_STRATEGY_AUTHORIZED_STRATEGY_CODE = 'external-irexpro-multimodel-ensemble';

/** Credential lifecycle states that are currently usable (fail closed). */
const USABLE_CREDENTIAL_STATUSES = new Set(['CREATED', 'VERIFIED', 'ROTATED']);
/**
 * FOURTH REVIEW (finding 3) — the automation authorization state is checked
 * by EXACT ALLOWLIST, not by a denylist of revoked states: ACTIVE is the
 * single state in which the BrokerAuthorizationStateMachine permits
 * automation execution (its own security invariant). Every other state —
 * including ERROR, DISCONNECTED, NOT_CONNECTED, AUTHORIZATION_REQUIRED,
 * CONNECTING, VERIFYING, AUTHORIZED, READY and any unknown value — fails
 * closed.
 */
const EXECUTABLE_AUTHORIZATION_STATUS = 'ACTIVE';

/**
 * STRATEGY EXECUTION CONTRACT — the single authoritative strategy-to-order
 * execution contract, verified at the ACTUAL FINAL BROKER DISPATCH BOUNDARY
 * (second + third independent reviews of PR #917, 2026-12-02).
 *
 * The scheduler's persist-time and submit-time checks are NOT final dispatch
 * checks. Between signal submission and the provider state-changing call the
 * intent may be queued, retried or re-delivered after a worker restart, so
 * the contract is re-verified here, immediately before the provider-dispatch
 * commitment, from CURRENT DURABLE STATE ONLY:
 *
 *   1. APPLICABILITY IS DERIVED FROM THE EXACT DURABLE INTENT, never from
 *      the caller's in-memory claim hint: a dispatch carrying scheduler
 *      identity (signal and/or trade-intent id) must resolve EXACTLY ONE
 *      durable intent row for the exact owner+connection — a missing or
 *      identity-conflicting row fails CLOSED (third review finding 1);
 *   2. the intent's `cross_strategy_execution_contract` claim (metadata
 *      recorded at signal intake) is cross-checked field-by-field against the
 *      persisted decision's authority binding — a claim is a REQUEST to ride
 *      the new authority, never authority by itself; a STRIPPED claim on an
 *      authorized decision fails closed (tampering), a claim on a durable
 *      legacy intent is out of scope (proven legacy);
 *   3. the persisted m1 tactical decision linked to the signal (the durable
 *      anti-forgery anchor) must exist for the EXACT owner + connection +
 *      intent + signal identifiers, its crossStrategy record must be
 *      mode=authorized on the CROSS_STRATEGY_ARBITRATION path with a complete
 *      authority binding whose decision id, snapshot fingerprint and order
 *      geometry match the DURABLE decision row and the durable arbitration
 *      verdict — not merely self-consistent family labels inside one JSON
 *      blob (third review finding 2);
 *   4. the intent's actual strategy code must be the professional multimodel
 *      ensemble (the only path the authority binds — an M1-fallback signal
 *      can never claim it, its concession refuses the binding);
 *   5. the RiskGrant whose payload is about to be consumed at the provider
 *      commitment must be the EXACT grant for this user + connection +
 *      signal with the exact order geometry (instrument/direction) — the
 *      grant payload is part of the contract (third review finding 2);
 *   6. the persisted record must RETAIN the ORIGINAL legacy route, which
 *      must not be a quarantined path, with no active legacy concessions;
 *      the reversal-entry quarantine is RE-DERIVED from persisted facts;
 *   7. the CURRENT configuration is re-validated: the arbitration feature
 *      flag must still be enabled and the intent's owner + connection must
 *      still be the EXACT configured approved DEMO scope (config revocation
 *      between submit and dispatch fails closed — third review finding 3);
 *   8. the authorization must be FRESH against the real clock (one M1 slot);
 *      the orchestrator RE-CHECKS this after every awaited operation and
 *      never retries past expiry (third review finding 3);
 *   9. the CURRENT broker connection scope is re-read: exact owner, DEMO
 *      account, CONNECTED, UNCHANGED credential generation, USABLE
 *      credential lifecycle state, non-revoked automation authorization, and
 *      the EXACT native account identity recorded at bind time (a rotation,
 *      revocation or account repointing between submit and dispatch fences
 *      the dispatch).
 *
 * Any failure → typed rejection with ZERO provider calls. Intents proven
 * legacy from durable state (no claim AND no authorized decision) keep their
 * existing boundary checks untouched; protective exits and risk-reducing
 * dispatches are out of scope by construction.
 */
@Injectable()
export class StrategyExecutionContractService {
  private readonly logger = new Logger(StrategyExecutionContractService.name);

  constructor(
    private readonly dataSource: DataSource,
    /**
     * FOURTH REVIEW (finding 1) — ConfigService is injected by its CLASS
     * token (Nest resolves it from the registered ConfigModule), never
     * through an interface-typed @Optional() parameter: an interface token
     * is erased at runtime, so Nest could never provide it and the
     * dispatch-boundary config re-validation would silently run without a
     * reader. The dependency is mandatory — a missing config reader is a
     * fail-closed CONFIG_REVOKED, proven by the provider-resolution test.
     */
    private readonly config: ConfigService,
  ) {}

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
    /** The RiskGrant about to be consumed at the provider commitment. */
    grantId?: string | null;
    /**
     * The caller's in-memory claim hint (the routing hint read from the
     * intent metadata when the dispatch intent was constructed). UNTRUSTED:
     * applicability is derived from the exact durable intent below; the hint
     * only ADDS a fail-closed obligation — a dispatch that CLAIMS the
     * authority anywhere can never be downgraded to legacy.
     */
    claimHint: boolean;
    now?: Date;
  }): Promise<StrategyExecutionContractVerification> {
    const now = input.now ?? new Date();
    if (!input.signalId && !input.tradeIntentId) {
      // FOURTH REVIEW (finding 3): the claimHint must be checked BEFORE this
      // early return. A dispatch that CLAIMS the cross-strategy authority
      // but carries NO scheduler identifiers has no exact durable identity
      // to verify the claim against — it can never be downgraded to legacy
      // (fail closed). Ordinary unclaimed legacy/manual dispatches (no
      // claim, no identifiers) keep their existing boundary behavior.
      if (input.claimHint) {
        return {
          applies: true,
          ok: false,
          reason: 'INTENT_IDENTITY_UNRESOLVED',
          detail:
            'A claimed strategy authority must carry its durable intent and signal identity — a claiming dispatch without exact durable identifiers is never downgraded to legacy (fail closed)',
        };
      }
      // No scheduler identity at all (manual orders): nothing durable to
      // derive applicability from — legacy behavior.
      return { applies: false, ok: true };
    }

    // ── 1. The EXACT durable trade intent (owner + connection + BOTH
    //       supplied identifiers on the SAME row — no OR fallback, no
    //       cross-connection rows). ────────────────────────────────────────
    let intentRow: TradeIntentContractRow | null = null;
    let intentReadFailed = false;
    let intentAmbiguous = false;
    try {
      const loaded = await this.loadTradeIntent(input);
      intentRow = loaded.row;
      intentAmbiguous = loaded.ambiguous;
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
    if (intentAmbiguous) {
      // FOURTH REVIEW (finding 3): LIMIT 1 is not a uniqueness proof — the
      // schema allows several intent rows to match the supplied identifiers
      // (e.g. re-submissions under one signal). An ambiguous durable
      // linkage can never be verified — fail closed.
      return {
        applies: true,
        ok: false,
        reason: 'INTENT_IDENTITY_AMBIGUOUS',
        detail:
          'multiple durable trade intent rows match the supplied owner+connection+intent+signal identifiers — an ambiguous durable linkage is never verified (fail closed)',
      };
    }
    if (!intentRow) {
      // THIRD REVIEW FINDING 1: a dispatch CLAIMING the strategy authority
      // (in-memory hint) whose durable intent row is missing (or does not
      // match BOTH supplied identifiers for this exact owner+connection)
      // can NEVER be downgraded to "legacy" — the claimed linkage is
      // unverifiable → fail closed. Without ANY claim (no hint, and no
      // durable row that could carry one) there is nothing claimed: the
      // dispatch is out of scope here (its own boundary checks apply).
      if (input.claimHint) {
        return {
          applies: true,
          ok: false,
          reason: 'INTENT_IDENTITY_UNRESOLVED',
          detail:
            'the dispatch claims the cross-strategy authority but no durable trade intent matches the exact owner+connection+intent+signal identity — a missing or identity-conflicting durable row never downgrades a claimed dispatch to legacy (fail closed)',
        };
      }
      return { applies: false, ok: true };
    }
    if (
      (input.tradeIntentId && intentRow.id !== input.tradeIntentId) ||
      (input.signalId && intentRow.signalId !== input.signalId) ||
      intentRow.brokerConnectionId !== input.brokerConnectionId ||
      intentRow.userId !== input.userId
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'INTENT_IDENTITY_CONFLICT',
        detail:
          'the resolved durable trade intent does not carry the exact identifiers of this dispatch (owner / connection / intent id / signal id conflict)',
      };
    }

    // ── 2. The EXACT persisted decision record (anti-forgery anchor):
    //       owner + connection + intent id + signal id on the SAME row. ────
    let decision: PersistedDecisionRow | null = null;
    let decisionReadFailed = false;
    let decisionAmbiguous = false;
    try {
      const loaded = await this.loadPersistedDecision({
        userId: input.userId,
        brokerConnectionId: input.brokerConnectionId,
        signalId: intentRow.signalId,
        tradeIntentId: intentRow.id,
      });
      decision = loaded.row;
      decisionAmbiguous = loaded.ambiguous;
    } catch (error) {
      decisionReadFailed = true;
      this.logger.warn(
        `Strategy execution contract: decision read failed for signal=${intentRow.signalId}: ` +
          `${(error as Error).message} — fail closed`,
      );
    }
    if (decisionReadFailed) {
      return {
        applies: true,
        ok: false,
        reason: 'DECISION_READ_FAILED',
        detail:
          'the persisted decision record could not be read at the dispatch boundary — the anti-forgery anchor is unverifiable (fail closed)',
      };
    }
    if (decisionAmbiguous) {
      // FOURTH REVIEW (finding 3): the schema allows multiple decision rows
      // linked to the same intent+signal — LIMIT 1 picked the newest, which
      // is a choice, not a proof. An ambiguous anchor is never verified.
      return {
        applies: true,
        ok: false,
        reason: 'DECISION_IDENTITY_AMBIGUOUS',
        detail:
          'multiple persisted decision records match this intent+signal linkage — an ambiguous anti-forgery anchor is never verified (fail closed)',
      };
    }

    // ── 3. APPLICABILITY FROM DURABLE STATE (third review finding 1):
    //       the durable claim AND the durable decision's authority mode —
    //       never the caller's in-memory hint alone. The hint only ever
    //       ADDS a fail-closed obligation: a claimed dispatch is never
    //       downgraded. ────────────────────────────────────────────────────
    const claim = extractContractClaim(intentRow.metadata);
    const crossStrategy = decision ? jsonObject(decision.governance?.crossStrategy) : null;
    const decisionGrantsAuthority =
      crossStrategy?.mode === 'authorized' &&
      crossStrategy?.executionAuthorityPath === CROSS_STRATEGY_AUTHORITY_PATH;
    if (!claim && !decisionGrantsAuthority && !input.claimHint) {
      // PROVEN legacy from durable state: neither the intent metadata, nor
      // the persisted decision, nor even the caller's hint claims the new
      // authority. Legacy PAPER/LIVE paths keep their existing boundary
      // behavior — unchanged.
      return { applies: false, ok: true };
    }
    if (input.claimHint && !claim && !decisionGrantsAuthority) {
      // THIRD REVIEW FINDING 1 (Bug B): the in-memory hint CLAIMS the
      // authority but the exact durable intent does not (its claim metadata
      // is absent or was stripped, and no authorized decision exists). A
      // claimed dispatch can never be proven legacy by stripping its
      // durable metadata — fail closed.
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_HINT_UNPROVEN_BY_DURABLE_INTENT',
        detail:
          'the dispatch claims the cross-strategy authority but the exact durable intent carries no execution-contract claim and no authorized decision — a claimed dispatch is never downgraded to legacy by missing or stripped durable metadata (fail closed)',
      };
    }
    if (!claim && decisionGrantsAuthority) {
      // The durable decision GRANTS the authority but the intent's claim was
      // stripped: a claiming intent cannot silently become a legacy one.
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_STRIPPED_FROM_DURABLE_INTENT',
        detail:
          'the persisted decision grants CROSS_STRATEGY_ARBITRATION authority but the durable intent metadata carries no execution-contract claim — the claim was stripped or the intent was substituted (fail closed)',
      };
    }
    if (claim && !decision) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_NO_PERSISTED_DECISION',
        detail:
          'the intent claims CROSS_STRATEGY_ARBITRATION authority but no persisted decision record exists for this signal',
      };
    }
    const malformedClaimField = firstMissingClaimField(claim);
    if (malformedClaimField) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_MALFORMED',
        detail: `the durable contract claim is malformed — field "${malformedClaimField}" is absent or of the wrong type`,
      };
    }

    if (!input.signalId || !input.tradeIntentId) {
      return {
        applies: true,
        ok: false,
        reason: 'INTENT_IDENTITY_UNRESOLVED',
        detail: 'The cross-strategy authority requires BOTH exact intent and signal identifiers.',
      };
    }

    // ── 4. The decision must be an AUTHORIZED cross-strategy execution. ──
    const persistedQuarantine = jsonObject(decision!.governance?.reversalQuarantine);
    const binding = jsonObject(crossStrategy!.authorityBinding);
    if (!binding || crossStrategy!.mode !== 'authorized') {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED',
        detail:
          'the persisted decision record is not an authorized cross-strategy execution (shadow decision or wrong authority path) — a shadow arbitration never grants execution authority',
      };
    }

    // ── 5. EXACT durable decision identity (third review finding 2): the
    //       binding must be anchored to the DURABLE arbitration verdict
    //       persisted inside the same governance record — exact decision id
    //       (the snapshot-derived arbitration decision id), snapshot
    //       fingerprint, instrument, family and decision time must all
    //       agree. Never trust self-consistent family labels in one JSON
    //       blob: the arbitration verdict is the durable anti-forgery
    //       anchor recorded at persist time. ────────────────────────────────
    const bindingDecisionId = nullableString(binding.decisionId);
    const arbitration = jsonObject(crossStrategy!.arbitration);
    const governanceFingerprint = nullableString(crossStrategy!.snapshotFingerprint);
    const bindingFingerprint = nullableString(binding.snapshotFingerprint);
    if (
      !arbitration ||
      nullableString(arbitration.decisionId) !== bindingDecisionId ||
      (governanceFingerprint != null && governanceFingerprint !== bindingFingerprint) ||
      (nullableString(arbitration.snapshotFingerprint) != null &&
        nullableString(arbitration.snapshotFingerprint) !== bindingFingerprint) ||
      (nullableString(arbitration.instrument) != null &&
        nullableString(arbitration.instrument) !== nullableString(binding.instrument)) ||
      (nullableString(arbitration.decisionTime) != null &&
        nullableString(arbitration.decisionTime) !== nullableString(binding.decisionTime)) ||
      (nullableString(arbitration.selectedFamily) != null &&
        nullableString(arbitration.selectedFamily) !== nullableString(binding.selectedFamily))
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'DECISION_IDENTITY_MISMATCH',
        detail:
          'the persisted arbitration verdict (decision id / snapshot fingerprint / instrument / family / decision time) does not agree with the authority binding — the durable anti-forgery anchor is inconsistent',
      };
    }

    // ── 6. Claim ↔ binding field-for-field equality: the durable claim is a
    //       copy of the binding recorded at signal intake — ANY drift is a
    //       forged or tampered claim. ──────────────────────────────────────
    const claimDriftField = firstClaimBindingDrift(claim!, binding);
    if (claimDriftField) {
      return {
        applies: true,
        ok: false,
        reason: 'CLAIM_BINDING_MISMATCH',
        detail: `the durable contract claim disagrees with the persisted authority binding on field "${claimDriftField}" — the claim was tampered with or recorded for another decision`,
      };
    }

    // ── 7. EXACT order geometry from the DURABLE decision row (instrument +
    //       direction), not from JSON labels (third review finding 2). ─────
    if (
      decision!.instrument !== intentRow.instrument ||
      decision!.direction !== intentRow.direction
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'ORDER_GEOMETRY_MISMATCH',
        detail:
          'the persisted decision row order geometry (instrument/direction) does not match the durable trade intent — the decision did not authorize this order',
      };
    }

    // ── 8. The ACTUAL strategy code (third review finding 2): the authority
    //       only ever rides the professional multimodel-ensemble path — the
    //       M1-tactical fallback concession refuses the binding, so a
    //       claiming intent with any other strategy code is unproven. ──────
    if (intentRow.strategyCode !== CROSS_STRATEGY_AUTHORIZED_STRATEGY_CODE) {
      return {
        applies: true,
        ok: false,
        reason: 'STRATEGY_CODE_UNPROVEN',
        detail: `the durable trade intent strategy code is ${intentRow.strategyCode ?? 'null'} — the cross-strategy authority only ever binds ${CROSS_STRATEGY_AUTHORIZED_STRATEGY_CODE} signals (an M1-fallback or unknown strategy code never claims it)`,
      };
    }

    // ── 9. Original route retained, not quarantined, no legacy concessions. ─
    const originalPath = nullableString(crossStrategy!.originalExecutionAuthorityPath);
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
    const legacyConcessionsRecord = jsonObject(crossStrategy!.legacyConcessions);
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

    // ── 10. Re-derive the reversal-entry quarantine from persisted facts. ─
    const quarantine = evaluateReversalEntryQuarantine({
      strategyRoute: nullableString(crossStrategy!.strategyRoute) ?? decision!.route ?? null,
      m1Route: decision!.route,
      originalExecutionAuthorityPath: originalPath,
      executionAuthorityPath: nullableString(crossStrategy!.executionAuthorityPath),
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

    // ── 11. Exact binding ↔ intent match. ──────────────────────────────────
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

    // ── 12. The grant payload (third review finding 2): the RiskGrant whose
    //        payload the commitment is about to consume must be the EXACT
    //        grant for this user + connection + signal with the exact order
    //        geometry. A claiming dispatch without a grant is unproven. ────
    if (!input.grantId) {
      return {
        applies: true,
        ok: false,
        reason: 'GRANT_IDENTITY_UNPROVEN',
        detail:
          'the dispatching order carries no RiskGrant commitment — the grant payload of a claiming cross-strategy dispatch cannot be verified (fail closed)',
      };
    }
    let grant: RiskGrantContractRow | null = null;
    try {
      grant = await this.loadRiskGrant(input.grantId);
    } catch (error) {
      this.logger.warn(
        `Strategy execution contract: grant read failed for grant=${input.grantId}: ` +
          `${(error as Error).message} — fail closed`,
      );
    }
    if (!grant) {
      return {
        applies: true,
        ok: false,
        reason: 'GRANT_PAYLOAD_MISMATCH',
        detail:
          'the RiskGrant referenced by this dispatch does not exist — the grant payload is unproven',
      };
    }
    const grantOrderPayload = jsonObject(grant.orderPayload);
    if (
      grant.userId !== input.userId ||
      grant.brokerConnectionId !== input.brokerConnectionId ||
      grant.signalId !== intentRow.signalId ||
      grant.invalidatedAt !== null ||
      grant.status === 'INVALIDATED' ||
      grantOrderPayload == null ||
      nullableString(grantOrderPayload.instrument) !== intentRow.instrument ||
      nullableString(grantOrderPayload.direction) !== intentRow.direction
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'GRANT_PAYLOAD_MISMATCH',
        detail:
          'the RiskGrant payload does not bind this exact user + connection + signal + order geometry — the grant about to be consumed does not carry this strategy contract',
      };
    }

    // ── 13. Freshness against the REAL clock (restart/retry/queued safe). ─
    const decisionMs = decision!.evaluatedAt.getTime();
    const ageMs = now.getTime() - decisionMs;
    if (
      !Number.isFinite(decisionMs) ||
      ageMs < 0 ||
      ageMs > MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'AUTHORIZATION_EXPIRED',
        detail: `the cross-strategy authorization is ${Math.round(ageMs / 1000)}s old (decision ${Number.isFinite(decisionMs) ? decision!.evaluatedAt.toISOString() : 'INVALID'}) — beyond the ${MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS / 1000}s one-slot freshness; a queued, retried or restarted intent never dispatches under the new authority`,
      };
    }

    // ── 14. CURRENT configuration (third review finding 3): the feature
    //        flag and the EXACT configured approved owner + DEMO connection
    //        are re-read at dispatch — a config revocation between submit
    //        and dispatch fails closed. ────────────────────────────────────
    if (!this.config) {
      return {
        applies: true,
        ok: false,
        reason: 'CONFIG_REVOKED',
        detail:
          'the dispatch-boundary configuration reader is unavailable — the current cross-strategy enablement cannot be proven (fail closed)',
      };
    }
    if (this.config.get<string>(CROSS_STRATEGY_ARBITRATION_FLAG, '') !== 'enabled') {
      return {
        applies: true,
        ok: false,
        reason: 'CONFIG_REVOKED',
        detail:
          'the IREXPRO_CROSS_STRATEGY_ARBITRATION flag is not enabled at dispatch time — the cross-strategy authority was revoked via configuration between submit and dispatch',
      };
    }
    const approvedUserId = this.config.get<string>(CROSS_STRATEGY_APPROVED_USER_KEY, '').trim();
    const approvedConnectionId = this.config
      .get<string>(CROSS_STRATEGY_APPROVED_CONNECTION_KEY, '')
      .trim();
    if (
      !approvedUserId ||
      !approvedConnectionId ||
      approvedUserId !== intentRow.userId ||
      approvedConnectionId !== intentRow.brokerConnectionId
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'SCOPE_NOT_APPROVED_OWNER_CONNECTION',
        detail:
          'the configured approved cross-strategy DEMO owner+connection scope does not include this dispatch — the authority never applies outside the exact configured scope',
      };
    }

    // ── 15. CURRENT connection scope (rebind/revoke/rotation fencing). ────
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
    if (!USABLE_CREDENTIAL_STATUSES.has(scope.credentialStatus ?? '')) {
      return {
        applies: true,
        ok: false,
        reason: 'CREDENTIAL_NOT_USABLE',
        detail: `the broker credential lifecycle state is ${scope.credentialStatus ?? 'null'} — the current credential is not usable (revoked / expired / invalid)`,
      };
    }
    if (scope.authorizationStatus !== EXECUTABLE_AUTHORIZATION_STATUS) {
      return {
        applies: true,
        ok: false,
        reason: 'AUTHORIZATION_REVOKED',
        detail: `the broker automation authorization state is ${scope.authorizationStatus ?? 'null'} — only the exact ACTIVE state permits automation execution (every other state, including revoked, suspended, error and disconnected, fails closed)${scope.authorizationRevokedAt ? ` (revoked at ${scope.authorizationRevokedAt.toISOString()})` : ''}`,
      };
    }
    if (scope.authorizationRevokedAt !== null) {
      return {
        applies: true,
        ok: false,
        reason: 'AUTHORIZATION_REVOKED',
        detail: `the broker automation authorization carries a revocation timestamp (${scope.authorizationRevokedAt.toISOString()}) despite reporting ${scope.authorizationStatus} — the authorization was revoked`,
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

    // ── 16. EXACT native account identity (third review finding 3): the
    //        CURRENT broker-side account id of the connection must be proven
    //        and identical to the one recorded at bind time (claim + binding
    //        + current row all agree) — a repointed native account fences
    //        the dispatch. ──────────────────────────────────────────────────
    const bindingNativeAccountId = nullableString(binding.nativeAccountId);
    const claimNativeAccountId = nullableString(claim!.nativeAccountId);
    if (!scope.nativeAccountId || !bindingNativeAccountId || !claimNativeAccountId) {
      return {
        applies: true,
        ok: false,
        reason: 'NATIVE_ACCOUNT_IDENTITY_UNPROVEN',
        detail:
          'the native broker account identity is absent from the binding, the durable claim or the current connection row — exact native account identity cannot be proven (fail closed)',
      };
    }
    if (
      scope.nativeAccountId !== bindingNativeAccountId ||
      claimNativeAccountId !== bindingNativeAccountId
    ) {
      return {
        applies: true,
        ok: false,
        reason: 'NATIVE_ACCOUNT_IDENTITY_MISMATCH',
        detail:
          'the current native broker account identity does not match the account recorded at authorization time — the connection was repointed to a different native account (fail closed)',
      };
    }

    return {
      applies: true,
      ok: true,
      contract: {
        decisionId: decision!.decisionId,
        signalId: intentRow.signalId,
        tradeIntentId: intentRow.id,
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        family: bindingFamily,
        admissionFamily: bindingAdmissionFamily as 'TREND_CONTINUATION' | 'CONFIRMED_REVERSAL',
        instrument: intentRow.instrument,
        direction: intentRow.direction,
        decisionTime: decision!.evaluatedAt.toISOString(),
        verifiedAt: now.toISOString(),
        originalExecutionAuthorityPath: originalPath,
        credentialGeneration: bindingCredentialGeneration,
        nativeAccountId: bindingNativeAccountId,
      },
    };
  }

  /**
   * THIRD REVIEW FINDING 3 — final-dispatch freshness enforcement AFTER the
   * awaited market-safety / commitment operations: the orchestrator calls
   * this immediately before the provider state-changing call (and before
   * every provider retry). The one-slot freshness is measured against the
   * REAL clock each time — no dispatch or retry past expiry.
   */
  assertFinalFreshness(
    contract: VerifiedStrategyExecutionContract,
    now: Date = new Date(),
  ): { ok: true } | { ok: false; reason: 'AUTHORIZATION_EXPIRED'; detail: string } {
    const decisionMs = Date.parse(contract.decisionTime);
    const ageMs = now.getTime() - decisionMs;
    if (
      !Number.isFinite(decisionMs) ||
      ageMs < 0 ||
      ageMs > MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS
    ) {
      return {
        ok: false,
        reason: 'AUTHORIZATION_EXPIRED',
        detail: `the cross-strategy authorization is ${Number.isFinite(decisionMs) ? `${Math.round(ageMs / 1000)}s` : 'of unprovable time'} old at the final dispatch commitment — beyond the ${MAX_CROSS_STRATEGY_AUTHORIZATION_AGE_MS / 1000}s one-slot freshness (rechecked after the awaited market-safety/commitment operations)`,
      };
    }
    return { ok: true };
  }

  /**
   * The EXACT durable trade intent: owner + connection constrained, and BOTH
   * supplied identifiers must match the SAME row (third review finding 2 —
   * no id-OR-signal fallback, no foreign-connection rows, no conflicting
   * identifiers). FOURTH REVIEW (finding 3): ALL matching rows are read and
   * the caller requires EXACTLY ONE — LIMIT 1 is not a uniqueness proof and
   * the schema allows several rows to share the linkage.
   */
  private async loadTradeIntent(input: {
    userId: string;
    brokerConnectionId: string;
    signalId: string | null;
    tradeIntentId: string | null;
  }): Promise<{ row: TradeIntentContractRow | null; ambiguous: boolean }> {
    const intentUuid = parseOptionalUuid(input.tradeIntentId);
    const rows = (await this.dataSource.query(
      `
        SELECT id, user_id, signal_id, broker_connection_id, instrument, direction,
               strategy_code, metadata
        FROM trading.trade_intents
        WHERE user_id = $1
          AND broker_connection_id = $2::uuid
          AND ($3::uuid IS NULL OR id = $3::uuid)
          AND ($4::text IS NULL OR signal_id = $4)
        ORDER BY created_at DESC
        LIMIT 3
      `,
      [
        input.userId,
        parseOptionalUuid(input.brokerConnectionId),
        intentUuid,
        input.signalId ?? null,
      ],
    )) as Array<Record<string, unknown>>;
    if (rows.length > 1) return { row: null, ambiguous: true };
    const row = rows[0];
    if (!row) return { row: null, ambiguous: false };
    return {
      row: {
        id: String(row.id),
        userId: String(row.user_id),
        signalId: String(row.signal_id ?? ''),
        brokerConnectionId: String(row.broker_connection_id),
        instrument: String(row.instrument ?? ''),
        direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
        strategyCode: nullableString(row.strategy_code),
        metadata: jsonObject(row.metadata),
      },
      ambiguous: false,
    };
  }

  /**
   * The EXACT persisted decision: owner + connection + trade-intent id AND
   * signal id must all match the SAME row (third review finding 2 — the
   * previous id-OR-signal fallback could anchor a claim to a decision that
   * was never linked to this intent's signal). FOURTH REVIEW (finding 3):
   * ALL matching rows are read and the caller requires EXACTLY ONE — the
   * schema allows multiple linked decision rows and LIMIT 1 is a choice,
   * not a uniqueness proof.
   */
  private async loadPersistedDecision(input: {
    userId: string;
    brokerConnectionId: string;
    signalId: string;
    tradeIntentId: string;
  }): Promise<{ row: PersistedDecisionRow | null; ambiguous: boolean }> {
    const rows = (await this.dataSource.query(
      `
        SELECT d.id, d.instrument, d.direction, d.route, d.evaluated_at, d.governance,
               d.execution_authority, d.outcome_state
        FROM trading.m1_tactical_decisions d
        JOIN broker.broker_connections bc
          ON bc.id = d.broker_connection_id AND bc.user_id = d.user_id
        WHERE d.user_id = $1
          AND d.broker_connection_id = $2::uuid
          AND d.signal_id = $3
          AND d.trade_intent_id = $4::uuid
        ORDER BY d.evaluated_at DESC
        LIMIT 3
      `,
      [
        input.userId,
        parseOptionalUuid(input.brokerConnectionId),
        input.signalId,
        parseOptionalUuid(input.tradeIntentId),
      ],
    )) as Array<Record<string, unknown>>;
    if (rows.length > 1) return { row: null, ambiguous: true };
    const row = rows[0];
    if (!row) return { row: null, ambiguous: false };
    return {
      row: {
        decisionId: String(row.id),
        instrument: String(row.instrument ?? ''),
        direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
        route: String(row.route ?? ''),
        evaluatedAt: new Date(String(row.evaluated_at)),
        governance: jsonObject(row.governance),
        executionAuthority: nullableString(row.execution_authority),
        outcomeState: nullableString(row.outcome_state),
      },
      ambiguous: false,
    };
  }

  /** The RiskGrant whose payload the commitment is about to consume. */
  private async loadRiskGrant(grantId: string): Promise<RiskGrantContractRow | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT user_id, signal_id, broker_connection_id, order_payload,
               status, invalidated_at
        FROM trading.risk_grants
        WHERE id = $1::uuid
        LIMIT 1
      `,
      [parseOptionalUuid(grantId)],
    )) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return {
      userId: String(row.user_id),
      signalId: String(row.signal_id ?? ''),
      brokerConnectionId: String(row.broker_connection_id),
      orderPayload: jsonObject(row.order_payload),
      status: nullableString(row.status),
      invalidatedAt: row.invalidated_at == null ? null : new Date(String(row.invalidated_at)),
    };
  }

  private async loadCurrentConnectionScope(
    userId: string,
    brokerConnectionId: string,
  ): Promise<ConnectionScopeRow | null> {
    const rows = (await this.dataSource.query(
      `
        SELECT account_type, status, credential_generation, account_id,
               credential_status, authorization_status, authorization_revoked_at
        FROM broker.broker_connections
        WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL
        LIMIT 1
      `,
      [parseOptionalUuid(brokerConnectionId), userId],
    )) as Array<{
      account_type: string;
      status: string;
      credential_generation: number | null;
      account_id: string | null;
      credential_status: string | null;
      authorization_status: string | null;
      authorization_revoked_at: Date | string | null;
    }>;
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
      nativeAccountId: row.account_id ?? null,
      credentialStatus: row.credential_status ?? null,
      authorizationStatus: row.authorization_status ?? null,
      authorizationRevokedAt:
        row.authorization_revoked_at == null
          ? null
          : row.authorization_revoked_at instanceof Date
            ? row.authorization_revoked_at
            : new Date(String(row.authorization_revoked_at)),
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
  strategyCode: string | null;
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

interface RiskGrantContractRow {
  userId: string;
  signalId: string;
  brokerConnectionId: string;
  orderPayload: Record<string, unknown> | null;
  status: string | null;
  invalidatedAt: Date | null;
}

interface ConnectionScopeRow {
  accountType: 'DEMO' | 'LIVE' | 'UNKNOWN';
  status: string;
  credentialGeneration: number | null;
  nativeAccountId: string | null;
  credentialStatus: string | null;
  authorizationStatus: string | null;
  authorizationRevokedAt: Date | null;
}

export type StrategyExecutionContractRejectionReason =
  | 'INTENT_READ_FAILED'
  | 'INTENT_IDENTITY_UNRESOLVED'
  | 'INTENT_IDENTITY_CONFLICT'
  | 'INTENT_IDENTITY_AMBIGUOUS'
  | 'DECISION_READ_FAILED'
  | 'DECISION_IDENTITY_AMBIGUOUS'
  | 'CLAIM_HINT_UNPROVEN_BY_DURABLE_INTENT'
  | 'CLAIM_FORGED_NO_PERSISTED_DECISION'
  | 'CLAIM_FORGED_DECISION_NOT_AUTHORIZED'
  | 'CLAIM_STRIPPED_FROM_DURABLE_INTENT'
  | 'CLAIM_MALFORMED'
  | 'CLAIM_BINDING_MISMATCH'
  | 'DECISION_IDENTITY_MISMATCH'
  | 'ORDER_GEOMETRY_MISMATCH'
  | 'STRATEGY_CODE_UNPROVEN'
  | 'GRANT_IDENTITY_UNPROVEN'
  | 'GRANT_PAYLOAD_MISMATCH'
  | 'CLAIM_FORGED_QUARANTINED_ORIGINAL_PATH'
  | 'CLAIM_FORGED_LEGACY_CONCESSIONS_ACTIVE'
  | 'CLAIM_FORGED_BINDING_MISMATCH'
  | 'FAMILY_MISMATCH'
  | 'AUTHORIZATION_EXPIRED'
  | 'QUARANTINED_ORIGINAL_PATH'
  | 'CONFIG_REVOKED'
  | 'SCOPE_NOT_APPROVED_OWNER_CONNECTION'
  | 'SCOPE_REVOKED_CONNECTION_NOT_FOUND'
  | 'SCOPE_REVOKED_CONNECTION_NOT_DEMO'
  | 'SCOPE_REVOKED_CONNECTION_NOT_CONNECTED'
  | 'CREDENTIAL_NOT_USABLE'
  | 'AUTHORIZATION_REVOKED'
  | 'CREDENTIAL_GENERATION_CHANGED'
  | 'NATIVE_ACCOUNT_IDENTITY_UNPROVEN'
  | 'NATIVE_ACCOUNT_IDENTITY_MISMATCH'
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
  /** The exact native broker account identity proven at the boundary. */
  nativeAccountId: string;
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

/** Claim fields required to be present and correctly typed. */
const REQUIRED_CLAIM_FIELDS: ReadonlyArray<[string, 'string' | 'number']> = [
  ['decisionId', 'string'],
  ['instrument', 'string'],
  ['direction', 'string'],
  ['family', 'string'],
  ['admissionFamily', 'string'],
  ['snapshotFingerprint', 'string'],
  ['decisionTime', 'string'],
  ['authorizedAt', 'string'],
  ['brokerConnectionId', 'string'],
  ['userId', 'string'],
  ['credentialGeneration', 'number'],
  ['nativeAccountId', 'string'],
];

/** First required claim field that is absent or of the wrong type, or null. */
export function firstMissingClaimField(claim: Record<string, unknown> | null): string | null {
  if (!claim) return 'cross_strategy_execution_contract';
  for (const [field, kind] of REQUIRED_CLAIM_FIELDS) {
    const value = claim[field];
    if (kind === 'string' && (typeof value !== 'string' || value.length === 0)) return field;
    if (kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return field;
  }
  return null;
}

/** Claim (durable copy of the binding) ↔ persisted binding field equality. */
const CLAIM_TO_BINDING_FIELDS: ReadonlyArray<[string, string]> = [
  ['decisionId', 'decisionId'],
  ['instrument', 'instrument'],
  ['direction', 'decision'],
  ['family', 'selectedFamily'],
  ['admissionFamily', 'admissionFamily'],
  ['snapshotFingerprint', 'snapshotFingerprint'],
  ['decisionTime', 'decisionTime'],
  ['authorizedAt', 'authorizedAt'],
  ['brokerConnectionId', 'brokerConnectionId'],
  ['userId', 'userId'],
  ['credentialGeneration', 'credentialGeneration'],
  ['nativeAccountId', 'nativeAccountId'],
  ['originalExecutionAuthorityPath', 'originalExecutionAuthorityPath'],
];

/** First field where the durable claim disagrees with the binding, or null. */
export function firstClaimBindingDrift(
  claim: Record<string, unknown>,
  binding: Record<string, unknown>,
): string | null {
  for (const [claimField, bindingField] of CLAIM_TO_BINDING_FIELDS) {
    if (claim[claimField] !== binding[bindingField]) return claimField;
  }
  return null;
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
