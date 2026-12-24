import {
  accountDailyLossCap,
  readAccountDailyLossPolicy,
  readScopedLossAfterReset,
  readLiveDailyLossEquity,
} from '../../risk/account-daily-loss-policy';
import { allocationAccountLockKey } from './allocation-account-lock-key';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ExactDecimal } from '../../../common/utils/exact-decimal';
import { CapitalAllocation, CapitalAllocationStatus } from '../entities/capital-allocation.entity';
import { CapitalBudget } from '../entities/capital-budget.entity';
import { BrokerService } from '../../broker/broker.service';
import { RiskProfile } from '../../risk/entities/risk-profile.entity';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { isUniqueViolation } from '../../broker/utils/db-unique-violation';
import { readCountedPositionIds } from '../../broker/utils/counted-position-identities';
import type { SizedPosition } from './position-sizing.service';
import type { TradeIntent } from '../entities/trade-intent.entity';
import { ExecutionMode } from '../interfaces/execution-authority';
import { toLotSizingEvidence, type LotSizingEvidence } from '../dto/lot-sizing-evidence';
import {
  accountLiveRiskPolicyView,
  resolveApprovedLiveExecutionPolicy,
  type ApprovedLiveExecutionPolicy,
  normalizeLiveRiskProposal,
  PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
} from '../../risk/account-live-risk-policy';
import {
  LIVE_CONCURRENT_POSITIONS_CEILING,
  LIVE_MIRROR_PROOF_MARGIN_MS,
  LIVE_MULTI_POSITION_SNAPSHOT_MAX_AGE_MS,
  PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS,
} from './pepperstone-live-micro-risk';
import type { AccountLiveRiskPolicyProposalDto } from '../../risk/dto/account-live-risk-policy.dto';

/**
 * Round 6 live-execution completion (§3) — typed failure codes for the
 * portfolio allocation engine.
 */
export type AllocationFailureCode =
  /** The account's explicit capital budget is missing AND cannot be seeded
   *  from the authoritative account state (§1c — never defaulted). */
  | 'ALLOCATION_BUDGET_UNPROVABLE'
  /** The sized broker-required margin commitment exceeds the account's remaining allocatable capital. */
  | 'ALLOCATION_INSUFFICIENT_CAPITAL'
  /** The per-instrument aggregate exposure would exceed the account's
   *  instrument concentration cap. */
  | 'ALLOCATION_INSTRUMENT_CONCENTRATION'
  /** The per-strategy aggregate exposure would exceed the account's
   *  strategy concentration cap. */
  | 'ALLOCATION_STRATEGY_CONCENTRATION'
  /** The budget and the sized position are denominated in different
   *  currencies — cross-currency sums are never attempted. */
  | 'ALLOCATION_CURRENCY_MISMATCH'
  /** The intent's allocation was terminally released — a replay of the same
   *  decision may not re-allocate capital. */
  | 'ALLOCATION_ALREADY_RELEASED'
  | 'ALLOCATION_LIVE_MICRO_ONE_POSITION'
  /** A reviewed multi-position LIVE policy is at its concurrent
   *  open/pending/in-flight capacity — the next candidate does not fit. */
  | 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY'
  | 'ALLOCATION_DAILY_LOSS_UNPROVABLE'
  | 'ALLOCATION_DAILY_LOSS_LIMIT'
  | 'ALLOCATION_LIVE_MICRO_DAILY_LOSS'
  | 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE'
  /** The server-approved LIVE policy record no longer matches the current
   *  profile revision (e.g. a material profile edit or kill-switch toggle
   *  happened after approval). Fail closed with a typed, actionable error
   *  instead of an unhandled exception; revoke or re-approve to proceed. */
  | 'ALLOCATION_APPROVED_LIVE_POLICY_STALE';

/** Typed fail-closed allocation rejection — carries the stable machine code. */
export class AllocationError extends Error {
  constructor(
    readonly code: AllocationFailureCode,
    message: string,
  ) {
    super(`Capital allocation failed closed [${code}]: ${message}`);
    this.name = 'AllocationError';
  }
}

/** The §3 aggregate account view (all values decimal strings). */
export interface AllocationAccountState {
  accountCurrency: string;
  totalCapital: string;
  committedCapital: string;
  pendingOrderCommitments: string;
  openPositionExposure: string;
  inFlightCommitments: string;
  availableCapital: string;
  byInstrument: Array<{
    instrument: string;
    committedCapital: string;
    allocatedLots: string;
  }>;
  byStrategy: Array<{
    strategyCode: string;
    committedCapital: string;
  }>;
  byDirection: Array<{ direction: 'BUY' | 'SELL'; committedCapital: string }>;
}

/** User-facing allocation authority for one exact broker account. */
export interface UserCapitalAllocationState {
  brokerConnectionId: string;
  logicalAccountKey: string;
  accountCurrency: string;
  brokerEquity: string;
  hasAllocation: boolean;
  /** User-authorized shared AI capital pool for this exact broker account. */
  allocatedCapital: string | null;
  /** Total broker-margin commitment across in-flight, pending and open AI trades. */
  committedCapital: string;
  /** Margin reserved by AI decisions that have not reached an order yet. */
  inFlightCommitments: string;
  /** Margin reserved by submitted orders that are not open positions yet. */
  pendingOrderCommitments: string;
  /** Margin committed by currently open/reconciling AI positions. */
  openPositionCommitments: string;
  /** Remaining pool capacity available for additional AI trades. */
  availableCapital: string | null;
  /** Server-approved exact-account policy, never a user draft. */
  approvedLiveExecutionPolicy?: ApprovedLiveExecutionPolicy;
}

/** Aggregate buckets of one account's ACTIVE allocations. */
interface AggregateBuckets {
  inFlight: string;
  pendingOrders: string;
  openPositions: string;
  byInstrument: Map<string, { capital: string; lots: string }>;
  byStrategy: Map<string, string>;
  byDirection: Map<string, string>;
}

/**
 * One durable concurrent-position slot in the §6.7 combined-exposure
 * accounting. Identity fields drive deduplication against unfinished
 * broker orders and the provider snapshot; they are NULL for legacy rows
 * and in-flight decisions, which then count conservatively as their own
 * slot (never merged on speculation).
 */
interface LiveActiveAllocationSlot {
  /** Internal trades.id — provenance key shared with trading.orders.trade_id (null = in-flight). */
  tradeId: string | null;
  /** Native position IDs are scoped to the connection that observed the trade. */
  brokerConnectionId: string | null;
  /** Slot lifecycle kind derived from durable trade/intent status. */
  kind: 'IN_FLIGHT' | 'PENDING' | 'OPEN' | 'RECONCILIATION_PENDING';
  /** Broker position identity (trades.external_position_id) when reconciliation learned it. */
  externalPositionId: string | null;
  /** trades.opened_at in epoch ms — set when the broker confirmed the fill. */
  openedAtMs: number | null;
}

const EMPTY_BUCKET: { capital: string; lots: string } = { capital: '0', lots: '0' };
const ZERO = '0';

function addTo(map: Map<string, string>, key: string, value: string): void {
  const current = map.get(key) ?? ZERO;
  map.set(key, ExactDecimal.parse(current).add(ExactDecimal.parse(value)).toString());
}

/**
 * AllocationService (Round 6 live-execution completion §3) — the
 * server-side authoritative portfolio allocation engine between the
 * TradeIntent layer and position sizing.
 *
 * DESIGN CONTRACT
 * ───────────────
 *  - EXACTLY-ONCE per decision: UNIQUE (trade_intent_id) + idempotent
 *    re-read — retries, worker restarts, queue redelivery and CONCURRENT
 *    racing workers can never double-allocate the same AI decision (§13).
 *  - SERIALIZED per account: the compute-check-INSERT critical section runs
 *    inside ONE short transaction guarded by pg_advisory_xact_lock on
 *    (userId, logicalAccountKey) — competing strategies/workers for the
 *    same account are serialized, so two allocations can never both consume
 *    the last available capital (§3 multi-worker/strategy-conflict guard).
 *    NO provider network call ever happens inside the transaction (§14).
 *  - AGGREGATE FROM DURABLE TRUTH: committed capital is recomputed by
 *    JOINing capital_allocations × trade_intents × trades — in-flight
 *    (intent CREATED, no trade), pending (trade PENDING) and open (trade
 *    OPEN/RECONCILIATION_PENDING) commitments count; closed/rejected/
 *    cancelled trades and expired/rejected intents stop counting
 *    automatically (§9 — the aggregate self-heals from authoritative state).
 *  - EXPLICIT BUDGET: one durable capital_budgets row per (user, logical
 *    account), created only by an explicit user allocation bounded by current
 *    authoritative broker equity. Missing budget fails closed; the engine
 *    never assumes the user's full account equity. Round 7: the scope MUST be a real
 *    logical account key — a null key fails closed up front (a synthetic
 *    `conn:` scope is never fabricated; it could never be seeded).
 *  - EXACT MATH: every capital figure is ExactDecimal — JavaScript
 *    floating-point is never used (§3).
 *  - CURRENCY HONESTY: the budget and allocation must share ONE currency —
 *    cross-currency sums are never attempted (typed mismatch instead).
 */
@Injectable()
export class AllocationService {
  private readonly logger = new Logger(AllocationService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly brokerService: BrokerService,
    @InjectRepository(CapitalAllocation)
    private readonly allocationRepo: Repository<CapitalAllocation>,
    @InjectRepository(CapitalBudget)
    private readonly budgetRepo: Repository<CapitalBudget>,
  ) {}

  /** Account-scoped draft preferences, deliberately separate from executable policy. */
  async getAccountLiveRiskPolicy(userId: string, brokerConnectionId: string) {
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT p.max_trade_risk_percent, p.max_daily_loss_percent, p.max_leverage_allowed,
              b.account_leverage, c.live_risk_policy_proposal,
              p.user_id, p.revision AS profile_revision, p.risk_acknowledgement_accepted,
              p.approved_live_risk_policy, b.id AS connection_id, b.logical_account_key,
              current_setting('TimeZone') AS allocation_day_timezone,
              date_trunc('day', NOW()) AS allocation_day_start,
              date_trunc('day', NOW()) + interval '1 day' AS allocation_day_end,
              NOW() AS diagnostic_observed_at,
              a.equity::text AS diagnostic_equity, a.synced_at AS diagnostic_equity_at,
              losses.daily_loss
       FROM broker.broker_connections b
       LEFT JOIN broker.broker_accounts a ON a.broker_connection_id=b.id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(GREATEST(0, -(
           COALESCE(t.realised_pnl,0)+COALESCE(t.commission,0)+COALESCE(t.swap,0)
         ))),0)::text AS daily_loss
         FROM trading.trades t
         WHERE t.broker_connection_id=b.id AND t.status='CLOSED'
           AND t.closed_at >= date_trunc('day', NOW())
       ) losses ON true
       JOIN trading.capital_budgets c ON c.user_id=b.user_id
         AND c.logical_account_key=b.logical_account_key AND c.account_currency=b.account_currency
       JOIN trading.risk_profiles p ON p.user_id=b.user_id
       WHERE b.user_id=$1 AND b.id=$2 AND b.deleted_at IS NULL
         AND b.broker_id='pepperstone-ctrader' AND b.provider_broker_identity='pepperstone'
         AND b.account_type='LIVE' AND b.account_currency='USD' LIMIT 2`,
      [userId, brokerConnectionId],
    );
    if (rows.length !== 1) throw new NotFoundException('Account risk policy unavailable');
    const row = rows[0];
    const view = accountLiveRiskPolicyView(row);
    // Presentation only: this snapshot neither grants nor denies execution.
    // Match the existing allocation guard's loss definition and day boundary.
    const iso = (value: unknown): string | null => {
      if (!(value instanceof Date) && typeof value !== 'string') return null;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    };
    const observedAt = iso(row.diagnostic_observed_at);
    const equityAt = iso(row.diagnostic_equity_at);
    const periodStart = iso(row.allocation_day_start);
    const periodEnd = iso(row.allocation_day_end);
    const dailyLoss = ExactDecimal.tryParse(String(row.daily_loss ?? ''));
    const equity = ExactDecimal.tryParse(String(row.diagnostic_equity ?? ''));
    const equityAgeMs =
      observedAt && equityAt ? Date.parse(observedAt) - Date.parse(equityAt) : NaN;
    const capPercent = view.independentLimits.pilotGrossDailyLossPercentOfCurrentEquity;
    const snapshotCap =
      equity?.isPositive() && equityAgeMs >= 0 && equityAgeMs <= 45_000
        ? ExactDecimal.percentOf(capPercent, equity.toString())
        : null;
    const validLoss = dailyLoss && !dailyLoss.lt(ExactDecimal.ZERO) ? dailyLoss : null;
    return {
      ...view,
      allocationLossDiagnostic:
        observedAt &&
        periodStart &&
        periodEnd &&
        validLoss &&
        typeof row.allocation_day_timezone === 'string'
          ? {
              observedAt,
              periodStart,
              periodEnd,
              timeZone: row.allocation_day_timezone,
              grossRealisedLossUsd: validLoss.toString(),
              capPercent,
              snapshotEquityAt: equityAt,
              snapshotCapUsd: snapshotCap?.toString() ?? null,
              snapshotThresholdReached:
                snapshotCap && !view.approvedPolicyStale ? validLoss.gte(snapshotCap) : null,
              executionAuthority: 'NONE' as const,
            }
          : null,
    };
  }

  /** Save a proposal only, with no change to any grants, session or active risk settings. */
  async saveAccountLiveRiskPolicyProposal(userId: string, dto: AccountLiveRiskPolicyProposalDto) {
    let proposal;
    try {
      proposal = normalizeLiveRiskProposal(dto);
    } catch {
      throw new BadRequestException(
        'Invalid proposed limits: verify risk, daily loss, leverage and preferred lots',
      );
    }
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `WITH updated AS (
         UPDATE trading.capital_budgets c
         SET live_risk_policy_proposal=$3::jsonb, updated_at=NOW()
         FROM broker.broker_connections b
         WHERE b.user_id=$1 AND b.id=$2 AND b.deleted_at IS NULL
           AND b.broker_id='pepperstone-ctrader' AND b.provider_broker_identity='pepperstone'
           AND b.account_type='LIVE' AND b.account_currency='USD'
           AND c.user_id=b.user_id AND c.logical_account_key=b.logical_account_key
           AND c.account_currency=b.account_currency
           AND EXISTS (SELECT 1 FROM trading.risk_profiles p WHERE p.user_id=b.user_id)
         RETURNING c.id
       ) SELECT id FROM updated`,
      [userId, dto.brokerConnectionId, JSON.stringify(proposal)],
    );
    if (rows.length !== 1) throw new NotFoundException('Account risk policy unavailable');
    return this.getAccountLiveRiskPolicy(userId, dto.brokerConnectionId);
  }

  /** Read a historical decision only for the authenticated user and exact broker connection. */
  async getTradeLotSizingEvidence(
    userId: string,
    brokerConnectionId: string,
    tradeId: string,
  ): Promise<LotSizingEvidence | null> {
    const rows: Record<string, unknown>[] = await this.dataSource.query(
      `SELECT a.sizing_inputs, a.allocated_lots, a.account_currency, t.lot_size AS trade_lots, i.metadata AS intent_metadata
       FROM trading.trades t
       JOIN trading.capital_allocations a
         ON a.trade_intent_id = t.trade_intent_id
        AND a.user_id = t.user_id
        AND a.broker_connection_id = t.broker_connection_id
        AND a.logical_account_key = t.logical_account_key
        AND a.account_currency = t.account_currency
       JOIN trading.trade_intents i ON i.id=t.trade_intent_id AND i.user_id=t.user_id
         AND i.broker_connection_id=t.broker_connection_id AND i.logical_account_key=t.logical_account_key
       JOIN broker.broker_connections b
         ON b.id = t.broker_connection_id AND b.user_id = t.user_id
       WHERE t.user_id = $1 AND t.broker_connection_id = $2 AND t.id = $3
       LIMIT 1`,
      [userId, brokerConnectionId, tradeId],
    );
    return rows.length === 1 ? toLotSizingEvidence(rows[0]) : null;
  }

  /**
   * Resolve (or reserve) the capital allocation for ONE AI decision.
   *
   * Idempotent per intent: an existing ACTIVE allocation is returned as-is;
   * a RELEASED allocation is a typed terminal rejection. The reservation
   * path runs the serialized aggregate-check-INSERT critical section.
   */
  async resolveOrAllocate(params: {
    intent: Pick<
      TradeIntent,
      | 'id'
      | 'userId'
      | 'brokerConnectionId'
      | 'instrument'
      | 'direction'
      | 'strategyCode'
      | 'logicalAccountKey'
    >;
    logicalAccountKey: string | null;
    sized: SizedPosition;
    /** Authoritative trading-session mode. Missing mode fails safe by enforcing caps. */
    executionMode?: ExecutionMode;
    /**
     * Explicit server-side override for a validated provider DEMO promotion.
     * It may relax percentage concentration bookkeeping, but never the shared
     * capital ceiling. LIVE callers must not set this false.
     */
    enforceConcentrationCaps?: boolean;
  }): Promise<CapitalAllocation> {
    const { intent, sized } = params;
    const enforceConcentrationCaps =
      params.enforceConcentrationCaps ?? params.executionMode !== ExecutionMode.PAPER_ONLY;
    // Round 7 (P0 allocation-scope fix): the REAL per-account scope only.
    // Callers pass the intent's durable logical account key; when absent the
    // intent's own captured key is the fallback. A null key is a TYPED
    // fail-closed rejection — the previous synthetic `conn:<connectionId>`
    // scope was structurally unseedable (budget seeding resolves connections
    // by their REAL logical_account_key), so it could only ever surface as
    // ALLOCATION_BUDGET_UNPROVABLE downstream while masquerading as a scope.
    const logicalAccountKey = params.logicalAccountKey ?? intent.logicalAccountKey;
    if (!logicalAccountKey) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        `intent ${intent.id} carries no logical account key for connection ` +
          `${intent.brokerConnectionId} — the account's capital budget scope is unprovable ` +
          '(fail-closed; never a synthetic connection scope)',
      );
    }

    // Fast path (no lock): an existing allocation is the durable truth.
    const existing = await this.allocationRepo.findOne({
      where: { tradeIntentId: intent.id },
    });
    if (existing) {
      if (existing.status === CapitalAllocationStatus.RELEASED) {
        throw new AllocationError(
          'ALLOCATION_ALREADY_RELEASED',
          `intent ${intent.id} allocation was released (${existing.releasedReason}) — ` +
            'the same decision may not re-allocate capital',
        );
      }
      return existing;
    }

    const existingBudget = await this.budgetRepo.findOne({
      where: { userId: intent.userId, logicalAccountKey },
    });
    if (!existingBudget) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        `no explicit capital budget for account ${logicalAccountKey} — ` +
          'the user must allocate capital before AI trading can create new exposure',
      );
    }

    const account = await this.brokerService.getBrokerAccountState(intent.brokerConnectionId);
    const currentEquity = account?.equity ? ExactDecimal.tryParse(account.equity) : null;
    const currentCurrency = account?.currency?.toUpperCase() ?? null;
    if (!currentEquity?.isPositive() || !currentCurrency || !/^[A-Z]{3}$/.test(currentCurrency)) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        'The broker account does not currently provide authoritative equity and currency.',
      );
    }
    if (currentCurrency !== sized.accountCurrency) {
      throw new AllocationError(
        'ALLOCATION_CURRENCY_MISMATCH',
        `current broker currency ${currentCurrency} != sized currency ${sized.accountCurrency}` +
          ' — cross-currency allocation is never attempted',
      );
    }

    const lockKey = this.computeAccountLockKey(intent.userId, logicalAccountKey);

    try {
      return await this.dataSource.transaction(async (manager) => {
        // 1. Serialize per (user, logical account) — strategy-conflict and
        //    multi-worker races are impossible inside this section (§3/§14).
        await manager.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

        // 2. Idempotency re-check inside the lock (a racing worker may have
        //    inserted between the fast path and the lock).
        const raced = await manager.query(
          `SELECT * FROM trading.capital_allocations WHERE trade_intent_id = $1 LIMIT 1`,
          [intent.id],
        );
        if (raced.length > 0) {
          const row = raced[0] as Record<string, unknown>;
          if (row.status === CapitalAllocationStatus.RELEASED) {
            throw new AllocationError(
              'ALLOCATION_ALREADY_RELEASED',
              `intent ${intent.id} allocation was released — no re-allocation`,
            );
          }
          return this.hydrateAllocation(row);
        }

        // 3. The EXPLICIT budget (seed once from authoritative state).
        const budget = await this.resolveBudget(manager, intent.userId, logicalAccountKey);
        if (budget.accountCurrency !== sized.accountCurrency) {
          throw new AllocationError(
            'ALLOCATION_CURRENCY_MISMATCH',
            `budget currency ${budget.accountCurrency} != sized currency ${sized.accountCurrency}` +
              ' — cross-currency allocation is never attempted',
          );
        }

        // 4. Aggregate the account's CURRENT commitments from durable truth.
        const aggregate = await this.aggregateActiveAllocations(
          manager,
          intent.userId,
          logicalAccountKey,
        );
        const committed = ExactDecimal.parse(aggregate.committed);
        const configuredTotal = ExactDecimal.parse(budget.totalCapital);
        const total = ExactDecimal.min(configuredTotal, currentEquity);
        const requested = ExactDecimal.parse(sized.allocatedCapital);

        // 5. Sufficiency — the remaining allocatable capital (§3).
        const available = total.sub(committed);
        if (requested.gt(available)) {
          throw new AllocationError(
            'ALLOCATION_INSUFFICIENT_CAPITAL',
            `requested ${requested.toString()} ${budget.accountCurrency} but only ` +
              `${available.toString()} of ${total.toString()} remains allocatable ` +
              `(committed ${committed.toString()})`,
          );
        }

        // 6. Concentration caps (explicit account policy; NULL = unenforced).
        if (enforceConcentrationCaps && budget.maxInstrumentConcentration !== null) {
          const cap = total
            .mul(ExactDecimal.parse(budget.maxInstrumentConcentration))
            .divByPowerOfTen(2);
          const sameInstrument = ExactDecimal.parse(
            aggregate.byInstrument.get(intent.instrument)?.capital ?? ZERO,
          );
          if (sameInstrument.add(requested).gt(cap)) {
            throw new AllocationError(
              'ALLOCATION_INSTRUMENT_CONCENTRATION',
              `${intent.instrument} exposure ${sameInstrument.add(requested).toString()} would ` +
                `exceed the ${budget.maxInstrumentConcentration}% cap ${cap.toString()}`,
            );
          }
        }
        if (
          enforceConcentrationCaps &&
          budget.maxStrategyConcentration !== null &&
          intent.strategyCode
        ) {
          const cap = total
            .mul(ExactDecimal.parse(budget.maxStrategyConcentration))
            .divByPowerOfTen(2);
          const sameStrategy = ExactDecimal.parse(
            aggregate.byStrategy.get(intent.strategyCode) ?? ZERO,
          );
          if (sameStrategy.add(requested).gt(cap)) {
            throw new AllocationError(
              'ALLOCATION_STRATEGY_CONCENTRATION',
              `strategy ${intent.strategyCode} exposure ${sameStrategy.add(requested).toString()} ` +
                `would exceed the ${budget.maxStrategyConcentration}% cap ${cap.toString()}`,
            );
          }
        }

        // 6.7 USD Pepperstone LIVE micro pilot: transaction-scoped
        // concurrent-position authority. The certified default capacity is 1
        // (single position); a reviewed approved policy may raise it to at
        // most LIVE_CONCURRENT_POSITIONS_CEILING. The account advisory lock
        // serializes competing simultaneous intents, so the
        // count-check-INSERT below is atomic across open/pending/in-flight
        // states. Capacity 1 keeps its certified per-dimension checks
        // verbatim; reviewed multi-capacity combines the local, provider and
        // unfinished-order dimensions into ONE deduplicated exposure count
        // (computeCombinedLiveExposure) — never a naive sum or per-dimension
        // maximum, and conservative wherever overlap is unprovable.
        // This is a safety condition, NOT production-LIVE verification.
        if (
          sized.inputs.liveMicroPilotEnvelope?.artifact === 'pepperstone-usd-live-micro-pilot-v1'
        ) {
          const envelope = sized.inputs.liveMicroPilotEnvelope;
          let approvedLivePolicy: ApprovedLiveExecutionPolicy | null = null;
          if (
            ExactDecimal.parse(sized.lots).gt(ExactDecimal.ONE) &&
            envelope.approvedPolicyRevision === undefined
          ) {
            throw new AllocationError(
              'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
              'Extended LIVE quantity requires an authorized account policy revision',
            );
          }
          if (envelope.approvedPolicyRevision !== undefined) {
            const profile = await manager
              .getRepository(RiskProfile)
              .findOne({ where: { userId: intent.userId } });
            const connection = await manager.getRepository(BrokerConnection).findOne({
              where: { id: intent.brokerConnectionId, userId: intent.userId },
            });
            if (profile && connection) {
              try {
                approvedLivePolicy = resolveApprovedLiveExecutionPolicy(
                  profile,
                  connection,
                  currentCurrency,
                );
              } catch (error) {
                // A stale/corrupted approved record fails closed with the
                // typed allocation code — never an unhandled 500 (same
                // contract as getUserCapitalAllocationState).
                throw new AllocationError(
                  'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                  `Approved LIVE risk policy is unprovable at allocation time ` +
                    `(${(error as Error).message})`,
                );
              }
            }
            if (
              !approvedLivePolicy ||
              approvedLivePolicy.profileRevision !== envelope.approvedPolicyRevision ||
              connection?.logicalAccountKey !== logicalAccountKey
            ) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'Approved LIVE risk policy changed after sizing',
              );
            }
            const orderLots = ExactDecimal.tryParse(sized.lots);
            if (
              !orderLots?.isPositive() ||
              orderLots.gt(ExactDecimal.parse(approvedLivePolicy.maxLotsPerOrder ?? '1'))
            ) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'Sized quantity exceeds the authorized LIVE lot limit',
              );
            }
            if (approvedLivePolicy.maxLotsPerOrder !== undefined) {
              const freeMargin = ExactDecimal.tryParse(account?.freeMargin ?? '');
              const unreflectedCommitments = ExactDecimal.parse(aggregate.inFlight).add(
                ExactDecimal.parse(aggregate.pendingOrders),
              );
              // Treat unfilled reservations as unreflected conservatively. The
              // broker's free margin already accounts for open positions.
              if (
                !freeMargin?.isPositive() ||
                requested.add(unreflectedCommitments).gt(freeMargin)
              ) {
                throw new AllocationError(
                  'ALLOCATION_INSUFFICIENT_CAPITAL',
                  'Broker free margin cannot cover this order and outstanding allocations',
                );
              }
            }
            const allInRisk = ExactDecimal.tryParse(envelope.projectedCostInclusiveRiskUsd);
            const currentRiskBudget = currentEquity
              .mul(ExactDecimal.parse(approvedLivePolicy.maxTradeRiskPercent))
              .divByPowerOfTen(2);
            if (!allInRisk?.isPositive() || allInRisk.gt(currentRiskBudget)) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'Approved LIVE risk budget no longer covers sized position',
              );
            }
          }
          // Reviewed capacity, fail-closed: absent policy = certified 1; a
          // resolved policy is already validated to 1..ceiling, the min() is
          // a belt-and-braces clamp that can never EXCEED the platform ceiling.
          const rawCapacity =
            approvedLivePolicy?.maxConcurrentPositions ??
            PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS;
          const capacity = Math.min(rawCapacity, LIVE_CONCURRENT_POSITIONS_CEILING);
          if (!Number.isInteger(capacity) || capacity < 1) {
            throw new AllocationError(
              'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
              'LIVE concurrent-position capacity cannot be proven',
            );
          }
          const activeCount = aggregate.activeCount;
          if (!Number.isInteger(activeCount) || activeCount < 0) {
            throw new AllocationError(
              'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
              'LIVE active open/pending/in-flight allocation count cannot be verified',
            );
          }
          if (capacity > 1 && !Array.isArray(aggregate.activeSlots)) {
            throw new AllocationError(
              'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
              'LIVE active allocation slot identities cannot be verified',
            );
          }
          if (capacity === 1) {
            // Certified single-position pilot — checks kept verbatim.
            if (committed.isPositive()) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_ONE_POSITION',
                'Pepperstone LIVE micro account allows only one open/pending/in-flight position',
              );
            }
          }
          // For reviewed multi-capacity the three durable dimensions (local
          // active allocations, provider-snapshot open positions, unfinished
          // broker orders) are combined into ONE deduplicated exposure count
          // after all evidence is collected below — per-dimension max checks
          // cannot express mirrored identities and would both over- and
          // under-count (see computeCombinedLiveExposure).
          // Capacity 1 keeps reading the legacy compat view (broker.broker_
          // accounts) exactly as certified. Multi-capacity reads the COUNTED
          // AUTHORITY snapshot (broker.broker_account_snapshots, latest
          // generation with a non-null open_positions_count) so the count and
          // the mirror-proof instant come from ONE observation — the legacy
          // view's synced_at is the accept/health-check write time, NOT the
          // instant the provider produced the count, so it can never prove
          // snapshot membership (independent review finding F1).
          let providerOpen = -1;
          let providerObservationInstantMs: number | null = null;
          let providerPositionIds: Set<string> | null = null;
          const stateRows = await manager.query(
            `SELECT open_positions_count, synced_at
             FROM broker.broker_accounts
             WHERE broker_connection_id=$1 LIMIT 1`,
            [intent.brokerConnectionId],
          );
          const observed = stateRows[0];
          const ageMs =
            observed?.synced_at != null
              ? Date.now() - new Date(String(observed.synced_at)).getTime()
              : NaN;
          if (capacity === 1) {
            if (
              observed?.open_positions_count == null ||
              Number(observed.open_positions_count) !== 0 ||
              !Number.isFinite(ageMs) ||
              ageMs < -5_000 ||
              ageMs > 45_000
            ) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'LIVE micro account requires a recent provider snapshot of zero open positions',
              );
            }
          } else {
            // Reviewed multi-capacity — the provider count and its honest
            // observation instant come from the snapshot AUTHORITY (the
            // generation that actually carried a counted open_positions_
            // count), never from the legacy compat projection whose
            // synced_at advances on health checks that carry no count.
            const countedRows = await manager.query(
              `SELECT open_positions_count, provider_observed_at, accepted_at, provider_position_ids
               FROM broker.broker_account_snapshots
               WHERE connection_id=$1 AND open_positions_count IS NOT NULL
               ORDER BY generation DESC
               LIMIT 1`,
              [intent.brokerConnectionId],
            );
            const counted = countedRows[0];
            if (!counted || counted.open_positions_count == null || counted.accepted_at == null) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'LIVE account has no counted provider snapshot to prove open-position exposure',
              );
            }
            providerOpen = Number(counted.open_positions_count);
            // The observation instant is the provider fetch DISPATCH when the
            // writer recorded it (server clock — reconciliation Phase 3);
            // rows written before that wiring carry only the accept time and
            // therefore prove NOTHING about count membership (mirrors stay
            // disabled for them: observationInstant null).
            const observedAtRaw = counted.provider_observed_at ?? null;
            const observedAtMs =
              observedAtRaw == null ? null : new Date(String(observedAtRaw)).getTime();
            const acceptedAtMs = new Date(String(counted.accepted_at)).getTime();
            const instantMs =
              observedAtMs !== null && Number.isFinite(observedAtMs) ? observedAtMs : acceptedAtMs;
            if (
              !Number.isInteger(providerOpen) ||
              providerOpen < 0 ||
              !Number.isFinite(instantMs)
            ) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'LIVE account requires a provable counted provider snapshot of open positions',
              );
            }
            const countedAgeMs = Date.now() - instantMs;
            if (countedAgeMs < -5_000 || countedAgeMs > LIVE_MULTI_POSITION_SNAPSHOT_MAX_AGE_MS) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                `LIVE account counted provider snapshot is not recent enough ` +
                  `(age ${countedAgeMs}ms, limit ${LIVE_MULTI_POSITION_SNAPSHOT_MAX_AGE_MS}ms)`,
              );
            }
            // Mirror proofs require the honest dispatch instant; accept-time
            // fallback rows (pre-wiring) can never prove membership.
            providerObservationInstantMs = observedAtMs;
            providerPositionIds = readCountedPositionIds(
              counted.provider_position_ids,
              providerOpen,
            );
          }
          if (capacity === 1) {
            const unresolved = await manager.query(
              `SELECT 1 FROM trading.orders o
               LEFT JOIN trading.trades t ON t.id=o.trade_id
               WHERE o.broker_connection_id=$1
                 AND o.status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED',
                   'ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
                 AND (t.id IS NULL OR t.status <> 'CLOSED')
               LIMIT 1`,
              [intent.brokerConnectionId],
            );
            if (unresolved.length > 0) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_ONE_POSITION',
                'LIVE micro account has an unfinished broker order; no second order',
              );
            }
          } else {
            // Unfinished broker orders WITH identity — the deduplication
            // evidence for the combined-exposure union below.
            const unfinished = await manager.query(
              `SELECT o.trade_id AS trade_id, o.provider_position_id AS provider_position_id
               FROM trading.orders o
               LEFT JOIN trading.trades t ON t.id=o.trade_id
               WHERE o.broker_connection_id=$1
                 AND o.status IN ('CREATED','SUBMITTED','DISPATCH_COMMITTED',
                   'ACKNOWLEDGED','PARTIALLY_FILLED','RECONCILIATION_PENDING')
                 AND (t.id IS NULL OR t.status <> 'CLOSED')`,
              [intent.brokerConnectionId],
            );
            if (!Array.isArray(unfinished)) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'LIVE unfinished broker order evidence cannot be verified',
              );
            }
            const exposure = this.computeCombinedLiveExposure({
              providerOpenCount: providerOpen,
              providerPositionIds,
              brokerConnectionId: intent.brokerConnectionId,
              observationInstantMs: providerObservationInstantMs,
              mirrorProofMarginMs: LIVE_MIRROR_PROOF_MARGIN_MS,
              localSlots: aggregate.activeSlots,
              unfinishedOrders: unfinished.map((row) => ({
                tradeId: row.trade_id == null ? null : String(row.trade_id),
                providerPositionId:
                  row.provider_position_id == null || String(row.provider_position_id).trim() === ''
                    ? null
                    : String(row.provider_position_id),
              })),
            });
            if (exposure.snapshotContradiction) {
              // More older local OPEN claims than the snapshot count is
              // uncertain account state. Retain the existing fail-closed gate.
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                `LIVE durable truth has more older local OPEN positions ` +
                  `than the provider snapshot counts (` +
                  `${providerOpen}) — uncertain account state fails closed`,
              );
            }
            if (exposure.combinedExposure + 1 > capacity) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY',
                `Pepperstone LIVE account combined exposure ${exposure.combinedExposure} ` +
                  `(provider ${providerOpen} incl. ${exposure.providerMirrored} proven ` +
                  `mirrors + ${exposure.unprovenLocal} unproven local + ` +
                  `${exposure.orphanOrders} unmatched unfinished orders) already holds ` +
                  `the ${capacity} reviewed slots`,
              );
            }
          }
          const policy = await readAccountDailyLossPolicy(
            (sql, params) => manager.query(sql, params),
            {
              userId: intent.userId,
              brokerConnectionId: intent.brokerConnectionId,
              logicalAccountKey,
              currency: currentCurrency,
              accountType: 'LIVE',
            },
          );
          if (policy.mode !== 'DISABLED') {
            const q = (sql: string, params: any[]) => manager.query(sql, params);
            const scope = {
              userId: intent.userId,
              brokerConnectionId: intent.brokerConnectionId,
              logicalAccountKey,
              currency: currentCurrency,
              accountType: 'LIVE',
            };
            const explicitPolicy = policy.persisted || policy.resetAt;
            const explicitLoss = explicitPolicy
              ? await readScopedLossAfterReset(q, scope, policy.resetAt)
              : null;
            if (explicitPolicy && !explicitLoss?.complete) {
              throw new AllocationError(
                'ALLOCATION_DAILY_LOSS_UNPROVABLE',
                'LIVE daily loss history cannot be safely scoped',
              );
            }
            const losses = explicitPolicy
              ? []
              : await manager.query(
                  `SELECT COALESCE(SUM(GREATEST(0, -(
                 COALESCE(t.realised_pnl,0)+COALESCE(t.commission,0)+COALESCE(t.swap,0)
               ))),0)::text AS daily_loss
               FROM trading.trades t
               WHERE t.broker_connection_id=$1 AND t.status='CLOSED'
                 AND t.closed_at >= GREATEST(date_trunc('day', NOW()), COALESCE($2::timestamptz, date_trunc('day', NOW())))`,
                  [intent.brokerConnectionId, policy.resetAt?.toISOString() ?? null],
                );
            const dailyLoss = explicitLoss
              ? (ExactDecimal.tryParse(explicitLoss.total)?.abs() ?? null)
              : ExactDecimal.tryParse(String(losses[0]?.daily_loss ?? ''));
            if (!dailyLoss || dailyLoss.lt(ExactDecimal.ZERO)) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE',
                'LIVE micro daily realised loss cannot be verified',
              );
            }
            const cap = accountDailyLossCap(
              policy,
              explicitPolicy ? await readLiveDailyLossEquity(q, scope) : currentEquity,
              approvedLivePolicy?.maxDailyLossPercent ?? PEPPERSTONE_LIVE_PILOT_DAILY_LOSS_PERCENT,
              currentCurrency,
            );
            const candidate = approvedLivePolicy
              ? ExactDecimal.tryParse(envelope.projectedCostInclusiveRiskUsd)
              : null;
            if (
              dailyLoss.gte(cap) ||
              (approvedLivePolicy && (!candidate || dailyLoss.add(candidate).gt(cap)))
            ) {
              throw new AllocationError(
                'ALLOCATION_LIVE_MICRO_DAILY_LOSS',
                `LIVE micro daily realised losses ${dailyLoss.toString()} reached limit ${cap.toString()}`,
              );
            }
          }
        }

        // Existing DEMO accounts without a stored choice keep their legacy
        // admission flow. For an explicit choice, verify fresh account-scoped
        // protection inside the same locked allocation transaction.
        if (!sized.inputs.liveMicroPilotEnvelope) {
          const rows: Array<{ account_type: string }> = await manager.query(
            `SELECT account_type FROM broker.broker_connections
              WHERE id=$1 AND user_id=$2 AND logical_account_key=$3`,
            [intent.brokerConnectionId, intent.userId, logicalAccountKey],
          );
          if (rows[0]?.account_type === 'DEMO') {
            const q = (sql: string, values: any[]) => manager.query(sql, values);
            const scope = {
              userId: intent.userId,
              brokerConnectionId: intent.brokerConnectionId,
              logicalAccountKey,
              currency: currentCurrency,
              accountType: 'DEMO',
            };
            const policy = await readAccountDailyLossPolicy(q, scope);
            if ((policy.persisted || policy.resetAt) && policy.mode !== 'DISABLED') {
              const sessions = (await manager.query(
                `SELECT s.opening_balance::text AS opening_balance, p.max_daily_loss_percent::text AS daily_percent
                  FROM trading.trading_sessions s
                  JOIN trading.risk_profiles p ON p.user_id=s.user_id
                  WHERE s.user_id=$1 AND s.broker_connection_id=$2 AND s.logical_account_key=$3
                    AND s.status <> 'ENDED' LIMIT 2`,
                [intent.userId, intent.brokerConnectionId, logicalAccountKey],
              )) as Array<{ opening_balance: string; daily_percent: string }>;
              const opening = ExactDecimal.tryParse(sessions[0]?.opening_balance ?? '');
              const exact = await readScopedLossAfterReset(q, scope, policy.resetAt);
              const loss = ExactDecimal.tryParse(exact?.total ?? '');
              if (sessions.length !== 1 || !opening?.isPositive() || !loss || !exact?.complete) {
                throw new AllocationError(
                  'ALLOCATION_DAILY_LOSS_UNPROVABLE',
                  'DEMO daily-loss limit cannot be evaluated for the active session',
                );
              }
              const cap = accountDailyLossCap(
                policy,
                opening,
                sessions[0].daily_percent,
                currentCurrency,
              );
              if (loss.isNegative() && loss.abs().gte(cap)) {
                throw new AllocationError(
                  'ALLOCATION_DAILY_LOSS_LIMIT',
                  `DEMO daily realised loss ${loss.abs().toString()} reached limit ${cap.toString()}`,
                );
              }
            }
          }
        }

        // 7. INSERT the reservation — UNIQUE (trade_intent_id) is the final
        //    double-allocation backstop.
        const inserted = await manager.query(
          `INSERT INTO trading.capital_allocations
             (id, user_id, trade_intent_id, broker_connection_id, logical_account_key,
              account_currency, instrument, direction, strategy_code,
              allocated_lots, allocated_capital, status, sizing_inputs)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'ACTIVE', $11)
           RETURNING *`,
          [
            intent.userId,
            intent.id,
            intent.brokerConnectionId,
            logicalAccountKey,
            sized.accountCurrency,
            intent.instrument,
            intent.direction,
            intent.strategyCode ?? null,
            sized.lots,
            sized.allocatedCapital,
            JSON.stringify(sized.inputs),
          ],
        );
        return this.hydrateAllocation(inserted[0]);
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // A racing worker won the UNIQUE (trade_intent_id) — the winner's
        // row is the truth (exactly-once).
        const winner = await this.allocationRepo.findOne({
          where: { tradeIntentId: intent.id },
        });
        if (winner) {
          if (winner.status === CapitalAllocationStatus.RELEASED) {
            throw new AllocationError(
              'ALLOCATION_ALREADY_RELEASED',
              `intent ${intent.id} allocation was released — no re-allocation`,
            );
          }
          this.logger.log(
            `Allocation reused for intent ${intent.id} (racing winner) — exactly-once`,
          );
          return winner;
        }
      }
      throw err;
    }
  }

  /**
   * Beginner-facing allocation view. Broker equity is read authoritatively;
   * the durable capital_budgets row is the user's explicit AI allocation.
   * Missing allocation is returned as hasAllocation=false rather than being
   * silently seeded from full account equity.
   */
  async getUserCapitalAllocationState(
    userId: string,
    brokerConnectionId: string,
  ): Promise<UserCapitalAllocationState> {
    const connection = await this.brokerService.findConnectionById(brokerConnectionId, userId);
    if (!connection.logicalAccountKey) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        'The broker account identity is not yet verified for capital allocation.',
      );
    }

    const account = await this.brokerService.getBrokerAccountState(connection.id);
    const equity = account?.equity ? ExactDecimal.tryParse(account.equity) : null;
    const currency = account?.currency?.toUpperCase() ?? null;
    if (!equity?.isPositive() || !currency || !/^[A-Z]{3}$/.test(currency)) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        'The broker account does not currently provide authoritative equity and currency.',
      );
    }

    const budget = await this.budgetRepo.findOne({
      where: { userId, logicalAccountKey: connection.logicalAccountKey },
    });
    if (!budget) {
      return {
        brokerConnectionId: connection.id,
        logicalAccountKey: connection.logicalAccountKey,
        accountCurrency: currency,
        brokerEquity: equity.toString(),
        hasAllocation: false,
        allocatedCapital: null,
        committedCapital: ZERO,
        inFlightCommitments: ZERO,
        pendingOrderCommitments: ZERO,
        openPositionCommitments: ZERO,
        availableCapital: null,
      };
    }

    if (budget.accountCurrency !== currency) {
      throw new AllocationError(
        'ALLOCATION_CURRENCY_MISMATCH',
        `allocation currency ${budget.accountCurrency} differs from broker currency ${currency}`,
      );
    }

    let approvedLiveExecutionPolicy: ApprovedLiveExecutionPolicy | null = null;
    if (
      connection.brokerId === 'pepperstone-ctrader' &&
      connection.accountType === 'LIVE' &&
      connection.providerBrokerIdentity === 'pepperstone' &&
      currency === 'USD'
    ) {
      const profile = await this.dataSource
        .getRepository(RiskProfile)
        .findOne({ where: { userId } });
      if (!profile)
        throw new AllocationError('ALLOCATION_BUDGET_UNPROVABLE', 'LIVE risk profile unavailable');
      try {
        approvedLiveExecutionPolicy = resolveApprovedLiveExecutionPolicy(
          profile,
          connection,
          currency,
        );
      } catch (error) {
        // Stale/unprovable approvals must surface as a typed allocation
        // failure (HTTP 400 with code) for owners and as a fail-closed
        // allowed:false for the scheduler — never an unhandled 500.
        throw new AllocationError(
          'ALLOCATION_APPROVED_LIVE_POLICY_STALE',
          `the approved LIVE risk policy is stale or unprovable for the current profile revision (${(error as Error).message}); revoke or re-approve it`,
        );
      }
    }

    const aggregate = await this.dataSource.transaction((manager) =>
      this.aggregateActiveAllocations(manager, userId, connection.logicalAccountKey!),
    );
    const configured = ExactDecimal.parse(budget.totalCapital);
    const allocated = ExactDecimal.min(configured, equity);
    const committed = ExactDecimal.parse(aggregate.committed);
    const remaining = ExactDecimal.max(allocated.sub(committed), ExactDecimal.ZERO);

    return {
      brokerConnectionId: connection.id,
      logicalAccountKey: connection.logicalAccountKey,
      accountCurrency: currency,
      brokerEquity: equity.toString(),
      hasAllocation: true,
      allocatedCapital: allocated.toString(),
      committedCapital: committed.toString(),
      inFlightCommitments: aggregate.inFlight,
      pendingOrderCommitments: aggregate.pendingOrders,
      openPositionCommitments: aggregate.openPositions,
      availableCapital: remaining.toString(),
      ...(approvedLiveExecutionPolicy ? { approvedLiveExecutionPolicy } : {}),
    };
  }

  /**
   * Explicitly set the amount of broker equity the AI may allocate.
   * The amount cannot exceed current authoritative equity and cannot be
   * reduced below currently committed exposure.
   */
  async setUserCapitalBudget(
    userId: string,
    brokerConnectionId: string,
    amountInput: string,
  ): Promise<UserCapitalAllocationState> {
    const connection = await this.brokerService.findConnectionById(brokerConnectionId, userId);
    const logicalAccountKey = connection.logicalAccountKey;
    if (!logicalAccountKey) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        'The broker account identity is not yet verified for capital allocation.',
      );
    }

    const amount = ExactDecimal.tryParse(amountInput);
    if (!amount?.isPositive()) {
      throw new AllocationError(
        'ALLOCATION_INSUFFICIENT_CAPITAL',
        'Allocated capital must be a positive decimal amount.',
      );
    }

    const account = await this.brokerService.getBrokerAccountState(connection.id);
    const equity = account?.equity ? ExactDecimal.tryParse(account.equity) : null;
    const currency = account?.currency?.toUpperCase() ?? null;
    if (!equity?.isPositive() || !currency || !/^[A-Z]{3}$/.test(currency)) {
      throw new AllocationError(
        'ALLOCATION_BUDGET_UNPROVABLE',
        'The broker account does not currently provide authoritative equity and currency.',
      );
    }
    if (amount.gt(equity)) {
      throw new AllocationError(
        'ALLOCATION_INSUFFICIENT_CAPITAL',
        `allocated capital ${amount.toString()} exceeds current broker equity ${equity.toString()} ${currency}`,
      );
    }

    const lockKey = this.computeAccountLockKey(userId, logicalAccountKey);
    await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);
      const aggregate = await this.aggregateActiveAllocations(manager, userId, logicalAccountKey);
      const committed = ExactDecimal.parse(aggregate.committed);
      if (amount.lt(committed)) {
        throw new AllocationError(
          'ALLOCATION_INSUFFICIENT_CAPITAL',
          `allocation cannot be reduced below committed capital ${committed.toString()} ${currency}`,
        );
      }

      await manager.query(
        `INSERT INTO trading.capital_budgets
           (id, user_id, logical_account_key, account_currency, total_capital,
            max_instrument_concentration, max_strategy_concentration)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, '50.00', '60.00')
         ON CONFLICT ON CONSTRAINT uq_capital_budgets_user_account
         DO UPDATE SET total_capital = EXCLUDED.total_capital,
                       account_currency = EXCLUDED.account_currency,
                       updated_at = NOW()`,
        [userId, logicalAccountKey, currency, amount.toString()],
      );
    });

    return this.getUserCapitalAllocationState(userId, brokerConnectionId);
  }

  /**
   * The §3 aggregate account view: explicit allocation, committed capital
   * (pending-order + open-position + in-flight), remaining allocatable and
   * the per-instrument/strategy/direction breakdown.
   */
  async getAllocationAccountState(
    userId: string,
    logicalAccountKey: string | null,
  ): Promise<AllocationAccountState> {
    const key = logicalAccountKey ?? 'unscoped';
    return this.dataSource.transaction(async (manager) => {
      const budget = await this.budgetRepo.findOne({
        where: { userId, logicalAccountKey: key },
      });
      if (!budget) {
        throw new AllocationError(
          'ALLOCATION_BUDGET_UNPROVABLE',
          `no explicit capital budget for user ${userId} account ${key} — ` +
            'allocate capital explicitly before enabling AI trading',
        );
      }
      const aggregate = await this.aggregateActiveAllocations(manager, userId, key);
      const total = ExactDecimal.parse(budget.totalCapital);
      const committed = ExactDecimal.parse(aggregate.committed);
      return {
        accountCurrency: budget.accountCurrency,
        totalCapital: budget.totalCapital,
        committedCapital: aggregate.committed,
        pendingOrderCommitments: aggregate.pendingOrders,
        openPositionExposure: aggregate.openPositions,
        inFlightCommitments: aggregate.inFlight,
        availableCapital: total.sub(committed).toString(),
        byInstrument: [...aggregate.byInstrument.entries()].map(([instrument, v]) => ({
          instrument,
          committedCapital: v.capital,
          allocatedLots: v.lots,
        })),
        byStrategy: [...aggregate.byStrategy.entries()].map(([strategyCode, capital]) => ({
          strategyCode,
          committedCapital: capital,
        })),
        byDirection: [...aggregate.byDirection.entries()].map(([direction, capital]) => ({
          direction: direction as 'BUY' | 'SELL',
          committedCapital: capital,
        })),
      };
    });
  }

  /**
   * Terminally release an intent's allocation (definite non-exposure: risk
   * rejection, definite dispatch failure). Guarded CAS — a RELEASED
   * allocation never transitions back.
   */
  async releaseAllocationForIntent(tradeIntentId: string, reason: string): Promise<void> {
    await this.allocationRepo
      .createQueryBuilder()
      .update()
      .set({
        status: CapitalAllocationStatus.RELEASED,
        releasedReason: reason.slice(0, 60),
        updatedAt: new Date(),
      })
      .where('trade_intent_id = :tradeIntentId AND status = :status', {
        tradeIntentId,
        status: CapitalAllocationStatus.ACTIVE,
      })
      .execute();
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  /**
   * The explicit budget row — seeded ONCE from the AUTHORITATIVE account
   * snapshot (§1a routing; a DB-only read, safe inside the transaction)
   * when absent. Fail-closed when neither the row nor the authoritative
   * state exists (§1c — never a defaulted or guessed capital figure).
   */
  private async resolveBudget(
    manager: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> },
    userId: string,
    logicalAccountKey: string,
  ): Promise<{
    totalCapital: string;
    accountCurrency: string;
    maxInstrumentConcentration: string | null;
    maxStrategyConcentration: string | null;
  }> {
    const rows = await manager.query(
      `SELECT * FROM trading.capital_budgets
         WHERE user_id = $1 AND logical_account_key = $2 LIMIT 1`,
      [userId, logicalAccountKey],
    );
    if (rows.length > 0) {
      const row = rows[0];
      return {
        totalCapital: String(row.total_capital),
        accountCurrency: String(row.account_currency),
        maxInstrumentConcentration:
          row.max_instrument_concentration === null
            ? null
            : String(row.max_instrument_concentration),
        maxStrategyConcentration:
          row.max_strategy_concentration === null ? null : String(row.max_strategy_concentration),
      };
    }

    throw new AllocationError(
      'ALLOCATION_BUDGET_UNPROVABLE',
      `no explicit capital budget for account ${logicalAccountKey} — ` +
        'the user must allocate capital before AI trading can create new exposure',
    );
  }

  /**
   * Aggregate the account's ACTIVE allocation commitments from CURRENT
   * durable truth. The JOIN makes the buckets self-healing (§9):
   *   in-flight     = intent CREATED and no trade yet
   *   pending       = trade PENDING (submitted/awaiting provider)
   *   open          = trade OPEN / RECONCILIATION_PENDING
   * Anything else (closed/rejected/cancelled trade; expired/rejected/
   * superseded/executed-without-trade intent) stops counting.
   */
  private async aggregateActiveAllocations(
    manager: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> },
    userId: string,
    logicalAccountKey: string,
  ): Promise<
    {
      committed: string;
      activeCount: number;
      activeSlots: LiveActiveAllocationSlot[];
    } & AggregateBuckets
  > {
    const rows = await manager.query(
      `SELECT
         a.allocated_capital AS allocated_capital,
         a.allocated_lots    AS allocated_lots,
         a.instrument        AS instrument,
         a.direction         AS direction,
         a.strategy_code     AS strategy_code,
         i.status            AS intent_status,
         t.status            AS trade_status,
         t.id                AS trade_id,
         t.broker_connection_id AS trade_broker_connection_id,
         t.external_position_id AS external_position_id,
         t.opened_at         AS opened_at
       FROM trading.capital_allocations a
       LEFT JOIN trading.trade_intents i ON i.id = a.trade_intent_id
       LEFT JOIN trading.trades t ON t.trade_intent_id = a.trade_intent_id
       WHERE a.user_id = $1
         AND a.logical_account_key = $2
         AND a.status = 'ACTIVE'`,
      [userId, logicalAccountKey],
    );

    const buckets: AggregateBuckets = {
      inFlight: ZERO,
      pendingOrders: ZERO,
      openPositions: ZERO,
      byInstrument: new Map(),
      byStrategy: new Map(),
      byDirection: new Map(),
    };
    // Count of ACTIVE allocations occupying a concurrent-position slot —
    // exactly the rows whose capital counts (in-flight + pending + open).
    let activeCount = 0;
    // Identity-bearing view of the same rows for the §6.7 combined-exposure
    // deduplication (broker position identity + fill timing per slot).
    const activeSlots: LiveActiveAllocationSlot[] = [];

    for (const row of rows) {
      const capital = String(row.allocated_capital);
      const lots = String(row.allocated_lots);
      const tradeStatus = row.trade_status as string | null;
      const intentStatus = row.intent_status as string | null;

      let counts = false;
      let slotKind: LiveActiveAllocationSlot['kind'] | null = null;
      if (tradeStatus === 'PENDING') {
        buckets.pendingOrders = ExactDecimal.parse(buckets.pendingOrders)
          .add(ExactDecimal.parse(capital))
          .toString();
        counts = true;
        slotKind = 'PENDING';
      } else if (tradeStatus === 'OPEN' || tradeStatus === 'RECONCILIATION_PENDING') {
        buckets.openPositions = ExactDecimal.parse(buckets.openPositions)
          .add(ExactDecimal.parse(capital))
          .toString();
        counts = true;
        slotKind = tradeStatus === 'OPEN' ? 'OPEN' : 'RECONCILIATION_PENDING';
      } else if (tradeStatus === null && intentStatus === 'CREATED') {
        // In flight: the decision holds capital but no trade exists yet.
        buckets.inFlight = ExactDecimal.parse(buckets.inFlight)
          .add(ExactDecimal.parse(capital))
          .toString();
        counts = true;
        slotKind = 'IN_FLIGHT';
      }

      if (counts && slotKind !== null) {
        const externalPositionId =
          row.external_position_id == null || String(row.external_position_id).trim() === ''
            ? null
            : String(row.external_position_id);
        const openedAtMs =
          row.opened_at == null ? null : new Date(row.opened_at as string | Date).getTime();
        activeSlots.push({
          tradeId: row.trade_id == null ? null : String(row.trade_id),
          brokerConnectionId:
            row.trade_broker_connection_id == null ? null : String(row.trade_broker_connection_id),
          kind: slotKind,
          externalPositionId,
          openedAtMs: openedAtMs !== null && Number.isFinite(openedAtMs) ? openedAtMs : null,
        });
      }

      if (counts) {
        activeCount += 1;
        const instrumentBucket = buckets.byInstrument.get(String(row.instrument)) ?? {
          ...EMPTY_BUCKET,
        };
        buckets.byInstrument.set(String(row.instrument), {
          capital: ExactDecimal.parse(instrumentBucket.capital)
            .add(ExactDecimal.parse(capital))
            .toString(),
          lots: ExactDecimal.parse(instrumentBucket.lots).add(ExactDecimal.parse(lots)).toString(),
        });
        if (row.strategy_code !== null && row.strategy_code !== undefined) {
          addTo(buckets.byStrategy, String(row.strategy_code), capital);
        }
        addTo(buckets.byDirection, String(row.direction), capital);
      }
    }

    const committed = ExactDecimal.parse(buckets.inFlight)
      .add(ExactDecimal.parse(buckets.pendingOrders))
      .add(ExactDecimal.parse(buckets.openPositions))
      .toString();

    return { committed, activeCount, activeSlots, ...buckets };
  }

  /**
   * §6.7 combined LIVE exposure — ONE deduplicated slot count across the
   * three durable dimensions, replacing independent per-dimension maximum
   * checks. The three sources overlap: the same economic position is
   * routinely a local trade row, a provider-snapshot count entry AND an
   * unfinished order simultaneously. Summing the three counts over-counts
   * those mirrors (false rejections); taking the per-dimension maximum
   * under-counts when records live in different dimensions (e.g. unfinished
   * orders with no counted local trade → over-admission).
   *
   * Deduplication uses PROVEN identity relationships only:
   *  1. trading.orders.trade_id → trades.id → the counted local slot is the
   *     SAME slot as its unfinished order (internal provenance identity).
   *  2. trading.orders.provider_position_id → trades.external_position_id
   *     identifies the SAME broker position (broker-native identity).
   * 3. A local OPEN trade is mirrored only by an exact native position ID
   *     in the same connection's counted observation, with the existing
   *     pre-dispatch timing guard. Each provider ID can be consumed once.
   *     Earlier opening time alone does not prove membership: the list may
   *     omit a locally OPEN position and include unrelated positions instead.
   *     Missing, malformed, duplicate or count-mismatched lists provide
   *     no mirror proof; old count-only snapshots remain conservative.
   * Uncertainty is handled conservatively: any local slot whose overlap
   * with the provider count cannot be proven (in-flight decisions, PENDING
   * trades, RECONCILIATION_PENDING trades per the #314 uncertain-exposure
   * rule, OPEN trades without broker identity or filled after the dispatch
   * instant), every unfinished order without a counted local counterpart,
   * and every external position hidden inside the provider count each
   * occupy their own slot. The result is therefore an upper bound on
   * distinct evidenced positions; unobserved external broker activity remains a residual risk.
   *
   * Pure function; the admission decision itself stays in §6.7.
   */
  private computeCombinedLiveExposure(input: {
    providerOpenCount: number;
    providerPositionIds: ReadonlySet<string> | null;
    brokerConnectionId: string;
    /** Provider fetch dispatch instant (server clock) or NULL when only an accept-time row exists (no mirror proofs). */
    observationInstantMs: number | null;
    /** Margin (ms) subtracted from the dispatch instant before a fill is proven inside the count. */
    mirrorProofMarginMs: number;
    localSlots: LiveActiveAllocationSlot[];
    unfinishedOrders: Array<{ tradeId: string | null; providerPositionId: string | null }>;
  }): {
    combinedExposure: number;
    providerMirrored: number;
    unprovenLocal: number;
    orphanOrders: number;
    snapshotContradiction: boolean;
  } {
    const slotsByTradeId = new Map<string, LiveActiveAllocationSlot>();
    const openBrokerPositionIds = new Set<string>();
    for (const slot of input.localSlots) {
      if (slot.brokerConnectionId !== input.brokerConnectionId) continue;
      if (slot.tradeId !== null) slotsByTradeId.set(slot.tradeId, slot);
      if (slot.kind === 'OPEN' && slot.externalPositionId !== null) {
        openBrokerPositionIds.add(slot.externalPositionId);
      }
    }
    let providerMirrored = 0;
    let unprovenLocal = 0;
    const consumedIds = new Set<string>();
    let olderLocalOpen = 0;
    for (const slot of input.localSlots) {
      const olderLocalPosition =
        slot.brokerConnectionId === input.brokerConnectionId &&
        slot.kind === 'OPEN' &&
        slot.externalPositionId !== null &&
        slot.openedAtMs !== null &&
        Number.isFinite(slot.openedAtMs) &&
        input.observationInstantMs !== null &&
        slot.openedAtMs + input.mirrorProofMarginMs <= input.observationInstantMs;
      if (olderLocalPosition) olderLocalOpen += 1;
      const id = slot.externalPositionId;
      if (
        olderLocalPosition &&
        id !== null &&
        input.providerPositionIds?.has(id) &&
        !consumedIds.has(id)
      ) {
        consumedIds.add(id);
        providerMirrored += 1;
      } else {
        unprovenLocal += 1;
      }
    }
    let orphanOrders = 0;
    for (const order of input.unfinishedOrders) {
      if (order.tradeId !== null && slotsByTradeId.has(order.tradeId)) continue;
      if (
        order.providerPositionId !== null &&
        openBrokerPositionIds.has(order.providerPositionId)
      ) {
        continue;
      }
      orphanOrders += 1;
    }
    return {
      combinedExposure: input.providerOpenCount + unprovenLocal + orphanOrders,
      providerMirrored,
      unprovenLocal,
      orphanOrders,
      snapshotContradiction: olderLocalOpen > input.providerOpenCount,
    };
  }

  private hydrateAllocation(row: Record<string, unknown>): CapitalAllocation {
    const allocation = new CapitalAllocation();
    const target = allocation as unknown as Record<string, unknown>;
    const mappings: Array<[string, string]> = [
      ['id', 'id'],
      ['user_id', 'userId'],
      ['trade_intent_id', 'tradeIntentId'],
      ['broker_connection_id', 'brokerConnectionId'],
      ['logical_account_key', 'logicalAccountKey'],
      ['account_currency', 'accountCurrency'],
      ['instrument', 'instrument'],
      ['direction', 'direction'],
      ['strategy_code', 'strategyCode'],
      ['allocated_lots', 'allocatedLots'],
      ['allocated_capital', 'allocatedCapital'],
      ['status', 'status'],
      ['sizing_inputs', 'sizingInputs'],
      ['released_reason', 'releasedReason'],
      ['created_at', 'createdAt'],
      ['updated_at', 'updatedAt'],
    ];
    for (const [dbKey, entityKey] of mappings) {
      if (Object.prototype.hasOwnProperty.call(row, dbKey)) target[entityKey] = row[dbKey];
    }
    return allocation;
  }

  /** Stable 32-bit advisory-lock key for (userId, logicalAccountKey). */
  private computeAccountLockKey(userId: string, logicalAccountKey: string): number {
    return allocationAccountLockKey(userId, logicalAccountKey);
  }
}
