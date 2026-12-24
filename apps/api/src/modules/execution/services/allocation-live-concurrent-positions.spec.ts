import { DataSource } from 'typeorm';
import { AllocationService } from './allocation.service';
import { BrokerService } from '../../broker/broker.service';
import type { PositionSizingInputs, SizedPosition } from './position-sizing.service';

/**
 * LIVE concurrent-position allocation policy (reviewed maxConcurrentPositions)
 * — the five mandatory regression classes for the multi-capacity extension
 * of the §6.7 Pepperstone LIVE micro-pilot gate:
 *
 *   1. CONCURRENT ALLOCATION   — sequential signals fill 1..N slots; the
 *      N+1-th candidate is typed-rejected; the certified capacity-1 path
 *      keeps its original ALLOCATION_LIVE_MICRO_ONE_POSITION semantics.
 *   2. INSUFFICIENT CAPITAL    — a reviewed capacity NEVER bypasses the
 *      explicit capital budget (typed ALLOCATION_INSUFFICIENT_CAPITAL).
 *   3. DUPLICATE SUBMISSION    — exactly-once per decision: the same intent
 *      re-reads its existing ACTIVE allocation; no second row ever exists.
 *   4. SIMULTANEOUS SIGNALS    — two racing intents serialize on the account
 *      advisory lock; the atomic count-check-INSERT admits both only within
 *      capacity, and never both when capacity is 1.
 *   5. CLOSURE RELEASES CAPACITY — a CLOSED trade (or a RELEASED allocation)
 *      stops counting; the freed slot is allocatable again.
 *   6. COMBINED-EXPOSURE DEDUPLICATION — the local, provider and
 *      unfinished-order dimensions are ONE deduplicated union keyed by
 *      proven identities (orders.trade_id, provider_position_id ↔
 *      external_position_id, fill proven before the provider fetch
 *      dispatch). Mirrored positions count once; external positions and
 *      unprovable overlaps count conservatively; contradictory snapshots
 *      fail closed. The certified capacity-1 path keeps its original
 *      per-dimension checks verbatim.
 *   7. HONEST OBSERVATION INSTANT — snapshot membership requires exact position IDs and the
 *      provider fetch dispatch instant (provider_observed_at on the counted
 *      authority snapshot), never inferred from accept-time timestamps; a
 *      fill inside the fetch→accept window is NOT a mirror (r2 under-count
 *      flaw, independent review finding F1).
 *
 * The fake manager implements the exact SQL contract against in-memory rows
 * (same seam as allocation.service.spec.ts); the transaction callback queue
 * models the pg_advisory_xact_lock serialization. The ALLOCATION LOGIC under
 * test is the REAL production code.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const CONN = '22222222-2222-4222-8222-222222222222';
const KEY = 'ctrader|pepperstone|live|usd|acct-1';

const intent = (id: string) => ({
  id,
  userId: USER,
  brokerConnectionId: CONN,
  instrument: 'EURUSD',
  direction: 'BUY' as const,
  strategyCode: 'TREND_V1',
  logicalAccountKey: KEY,
});

const sizingInputsFixture = (envelope: PositionSizingInputs['liveMicroPilotEnvelope']) =>
  ({
    accountCurrency: 'USD',
    equity: '1000.00',
    freeMargin: '950.00',
    riskPercent: '2.00',
    requestedRiskPercent: '2.00',
    baseRiskPercent: '2.00',
    adaptiveRiskMultiplier: '1',
    adaptiveRiskPercent: '2.00',
    sessionPeakEquity: null,
    currentDrawdownPercent: null,
    maxDrawdownPercent: null,
    drawdownRiskMultiplier: '1',
    combinedRiskMultiplier: '1',
    drawdownAdjustedRiskPercent: '2.00',
    riskCapitalBase: '1000.00',
    allocationAwarePaper: false,
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    riskAmountInQuoteCurrency: '20',
    riskCurrencyConversion: 'ACCOUNT_IS_QUOTE',
    entryPrice: '1.085',
    entryPriceSource: 'MARKET_QUOTE',
    stopLoss: '1.075',
    stopLossDistance: '0.01',
    contractSize: '100000',
    minLot: '0.01',
    maxLot: '1.00',
    lotStep: '0.01',
    profileMaxPositionSizeLot: '1.0',
    maxLeverageAllowed: '30',
    lotsByLeverageCeiling: '0.09',
    notionalPerLotAccountCurrency: '108500',
    finalNotionalAccountCurrency: '21700',
    finalEffectiveLeverage: '21.70',
    requestedLotUpperBound: '0.20',
    lotsByRiskBudget: '0.20',
    lotsBeforeStepNormalization: '0.20',
    grossNotional: '21700',
    requiredMargin: '100',
    computedAt: new Date(0).toISOString(),
    liveMicroPilotEnvelope: envelope,
  }) as PositionSizingInputs;

/** The LIVE micro-pilot sizing envelope, with or without an approved revision. */
const liveEnvelope = (approvedPolicyRevision?: number) => ({
  artifact: 'pepperstone-usd-live-micro-pilot-v1' as const,
  maxLots: '1' as const,
  requestedMinimumLots: '0.01' as const,
  preferredMinimumLots: '0.10',
  ...(approvedPolicyRevision !== undefined ? { approvedPolicyRevision } : {}),
  brokerMinimumLots: '0.01',
  costRiskStepDownFromLots: null,
  maximumRiskUsd: '100',
  projectedCostInclusiveRiskUsd: '20',
  feeReservePerLotUsd: '8' as const,
  fixedSlippageReserveUsd: '0.20' as const,
  stopBufferMultiple: '1.20' as const,
  brokerLiveVerificationRequired: true as const,
});

const sized = (allocatedCapital = '100', approvedPolicyRevision?: number): SizedPosition => ({
  lots: '0.20',
  allocatedCapital,
  accountCurrency: 'USD',
  entryPrice: '1.085',
  inputs: sizingInputsFixture(liveEnvelope(approvedPolicyRevision)),
});

/** A server-approved, revision-matched LIVE policy with a reviewed capacity. */
const approvedPolicyRecord = (capacity: number, revision = 7, maxLotsPerOrder?: string) => ({
  brokerConnectionId: CONN,
  logicalAccountKey: KEY,
  profileRevision: revision,
  policy: {
    version: 1,
    maxTradeRiskPercent: '4',
    maxDailyLossPercent: '4',
    maxEffectiveLeverage: 30,
    preferredLots: '0.10',
    maxConcurrentPositions: capacity,
    maxLotsPerOrder,
  },
  currencyExposureReducePercent: 8,
  currencyExposureBlockPercent: 12,
});

describe('AllocationService §6.7 — LIVE concurrent-position policy regressions', () => {
  let service: AllocationService;
  let brokerService: { getBrokerAccountState: jest.Mock; findConnectionById: jest.Mock };
  let store: {
    allocations: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    /** Durable trade status per intent id (null = no trade yet → in-flight). */
    trades: Record<string, string | undefined>;
    /** Broker identity per intent id's trade (dedup evidence for class 6). */
    tradeIdentities: Record<
      string,
      {
        tradeId?: string;
        brokerConnectionId?: string;
        externalPositionId?: string | null;
        openedAtIso?: string | null;
      }
    >;
    /** Broker order rows for the unresolved-order dimension. */
    orders: Array<{ status: string; tradeId: string | null; providerPositionId?: string | null }>;
    providerOpenPositions: number | null;
    providerPositionIdsJson: string | null;
    providerSnapshotStaleMs: number;
    /** Counted authority snapshot (multi-capacity evidence): present by default. */
    authoritySnapshotExists: boolean;
    /** Provider fetch DISPATCH age (ms) recorded on the counted snapshot; null = accept-time-only legacy row. */
    authorityProviderObservedAgoMs: number | null;
    /** Accept-write age (ms) of the counted snapshot. */
    authorityAcceptedAgoMs: number;
    dailyLoss: string;
    profileRevision: number;
    approvedCapacity: number | null;
    maxLotsPerOrder?: string;
    nextUniqueViolation: boolean;
    /** Intent id of the racing winner whose row lands at INSERT time. */
    raceWinnerIntent: string | null;
  };

  const fakeManager = () => ({
    query: jest.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('pg_advisory_xact_lock')) return [];
      if (sql.includes('SELECT * FROM trading.capital_allocations WHERE trade_intent_id')) {
        return store.allocations.filter((a) => a.trade_intent_id === params?.[0]);
      }
      if (sql.includes('SELECT * FROM trading.capital_budgets')) {
        return store.budgets.filter(
          (b) => b.user_id === params?.[0] && b.logical_account_key === params?.[1],
        );
      }
      // The §6.7 aggregate join — durable truth (allocation × intent × trade).
      if (sql.includes('FROM trading.capital_allocations a')) {
        return store.allocations
          .filter(
            (a) =>
              a.status === 'ACTIVE' &&
              a.user_id === params?.[0] &&
              a.logical_account_key === params?.[1],
          )
          .map((a) => {
            const status = store.trades[String(a.trade_intent_id)] ?? null;
            const identity = store.tradeIdentities[String(a.trade_intent_id)] ?? {};
            // LEFT JOIN semantics: no trade row → no trade identity at all.
            return {
              allocated_capital: a.allocated_capital,
              allocated_lots: a.allocated_lots,
              instrument: a.instrument,
              direction: a.direction,
              strategy_code: a.strategy_code,
              intent_status: 'CREATED',
              trade_status: status,
              trade_id:
                status === null ? null : (identity.tradeId ?? `trade-${String(a.trade_intent_id)}`),
              trade_broker_connection_id:
                status === null ? null : (identity.brokerConnectionId ?? CONN),
              external_position_id: status === null ? null : (identity.externalPositionId ?? null),
              opened_at: status === null ? null : (identity.openedAtIso ?? null),
            };
          });
      }
      if (sql.includes('INSERT INTO trading.capital_allocations')) {
        if (store.nextUniqueViolation) {
          store.nextUniqueViolation = false;
          // A racing worker wins the UNIQUE(trade_intent_id): its row lands
          // in durable truth at the exact moment our INSERT loses the race.
          if (
            store.raceWinnerIntent &&
            !store.allocations.some((a) => a.trade_intent_id === store.raceWinnerIntent)
          ) {
            store.allocations.push({
              id: 'alloc-winner',
              user_id: USER,
              trade_intent_id: store.raceWinnerIntent,
              broker_connection_id: CONN,
              logical_account_key: KEY,
              account_currency: 'USD',
              instrument: 'EURUSD',
              direction: 'BUY',
              strategy_code: 'TREND_V1',
              allocated_lots: '0.20',
              allocated_capital: '100',
              status: 'ACTIVE',
              sizing_inputs: null,
              released_reason: null,
            });
          }
          throw Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
          });
        }
        const row = {
          id: `alloc-${store.allocations.length + 1}`,
          user_id: params?.[0],
          trade_intent_id: params?.[1],
          broker_connection_id: params?.[2],
          logical_account_key: params?.[3],
          account_currency: params?.[4],
          instrument: params?.[5],
          direction: params?.[6],
          strategy_code: params?.[7],
          allocated_lots: params?.[8],
          allocated_capital: params?.[9],
          status: 'ACTIVE',
          sizing_inputs: params?.[10],
          released_reason: null,
        };
        store.allocations.push(row);
        return [row];
      }
      if (sql.includes('FROM broker.broker_account_snapshots')) {
        // The counted AUTHORITY snapshot — the multi-capacity evidence
        // source (latest generation with a non-null count).
        if (!store.authoritySnapshotExists) return [];
        return [
          {
            open_positions_count: store.providerOpenPositions,
            provider_position_ids: store.providerPositionIdsJson,
            provider_observed_at:
              store.authorityProviderObservedAgoMs == null
                ? null
                : new Date(Date.now() - store.authorityProviderObservedAgoMs).toISOString(),
            accepted_at: new Date(Date.now() - store.authorityAcceptedAgoMs).toISOString(),
          },
        ];
      }
      if (sql.includes('FROM broker.broker_accounts')) {
        return [
          {
            open_positions_count: store.providerOpenPositions,
            synced_at: new Date(Date.now() - store.providerSnapshotStaleMs).toISOString(),
          },
        ];
      }
      if (sql.includes('FROM trading.orders o')) {
        const unresolved = store.orders.filter(
          (o) =>
            [
              'CREATED',
              'SUBMITTED',
              'DISPATCH_COMMITTED',
              'ACKNOWLEDGED',
              'PARTIALLY_FILLED',
              'RECONCILIATION_PENDING',
            ].includes(o.status) &&
            (o.tradeId === null || store.trades[o.tradeId] !== 'CLOSED'),
        );
        if (sql.includes('COUNT(*)')) return [{ unresolved_count: unresolved.length }];
        if (sql.includes('SELECT 1')) return unresolved.length > 0 ? [{}] : [];
        // Identity rows for the combined-exposure union (class 6).
        return unresolved.map((o) => ({
          trade_id: o.tradeId ?? null,
          provider_position_id: o.providerPositionId ?? null,
        }));
      }
      if (sql.includes('daily_loss')) return [{ daily_loss: store.dailyLoss }];
      return [];
    }),
    getRepository: jest.fn().mockImplementation((entity: unknown) => ({
      findOne: jest
        .fn()
        .mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
          if (String(entity).includes('RiskProfile')) {
            if (store.approvedCapacity === null) return null;
            return {
              userId: where.userId,
              revision: store.profileRevision,
              riskAcknowledgementAccepted: true,
              approvedLiveRiskPolicy: approvedPolicyRecord(
                store.approvedCapacity,
                store.profileRevision,
                store.maxLotsPerOrder,
              ),
            };
          }
          if (String(entity).includes('BrokerConnection')) {
            if (where.id !== CONN) return null;
            return {
              id: CONN,
              userId: where.userId,
              logicalAccountKey: KEY,
              brokerId: 'pepperstone-ctrader',
              providerBrokerIdentity: 'pepperstone',
              accountType: 'LIVE',
              accountCurrency: 'USD',
              accountLeverage: 30,
            };
          }
          return null;
        }),
    })),
  });

  /** Serialized transaction queue — models pg_advisory_xact_lock per account. */
  let txQueue: Promise<unknown>;
  const dataSource = {
    transaction: jest.fn().mockImplementation((cb: (manager: unknown) => Promise<unknown>) => {
      const run = txQueue.then(() => cb(fakeManager()));
      txQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }),
  } as unknown as DataSource;

  const allocationRepo = () => ({
    findOne: jest.fn().mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const found = store.allocations.find((a) => a.trade_intent_id === where.tradeIntentId);
      return found ? { ...found } : null;
    }),
    createQueryBuilder: () => {
      const applyCas = (params: Record<string, unknown>) => {
        const row = store.allocations.find((a) => a.trade_intent_id === params.tradeIntentId);
        if (row && row.status === 'ACTIVE' && params.status === 'ACTIVE') {
          row.status = 'RELEASED';
        }
      };
      const chain: Record<string, jest.Mock> = {};
      chain.update = jest.fn().mockReturnValue(chain);
      chain.set = jest.fn().mockReturnValue(chain);
      chain.where = jest
        .fn()
        .mockImplementation((_sql: string, params: Record<string, unknown>) => {
          applyCas(params);
          return chain;
        });
      chain.execute = jest.fn().mockResolvedValue({ affected: 1 });
      return chain;
    },
  });

  const budgetRepo = () => ({
    findOne: jest.fn().mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const found = store.budgets.find(
        (b) => b.user_id === where.userId && b.logical_account_key === where.logicalAccountKey,
      );
      return found
        ? {
            id: 'budget-1',
            userId: found.user_id,
            logicalAccountKey: found.logical_account_key,
            accountCurrency: found.account_currency,
            totalCapital: String(found.total_capital),
            maxInstrumentConcentration: null,
            maxStrategyConcentration: null,
          }
        : null;
    }),
  });

  beforeEach(() => {
    store = {
      allocations: [],
      budgets: [
        {
          user_id: USER,
          logical_account_key: KEY,
          account_currency: 'USD',
          total_capital: '10000',
          max_instrument_concentration: null,
          max_strategy_concentration: null,
        },
      ],
      trades: {},
      tradeIdentities: {},
      orders: [],
      providerOpenPositions: 0,
      providerPositionIdsJson: null,
      providerSnapshotStaleMs: 1_000,
      authoritySnapshotExists: true,
      // Default evidence models the fixed writer: the provider fetch was
      // dispatched and accepted providerSnapshotStaleMs ago.
      authorityProviderObservedAgoMs: 1_000,
      authorityAcceptedAgoMs: 1_000,
      dailyLoss: '0',
      profileRevision: 7,
      approvedCapacity: null,
      nextUniqueViolation: false,
      raceWinnerIntent: null,
    };
    txQueue = Promise.resolve();
    brokerService = {
      findConnectionById: jest
        .fn()
        .mockResolvedValue({ id: CONN, userId: USER, logicalAccountKey: KEY }),
      getBrokerAccountState: jest.fn().mockResolvedValue({
        balance: '1000.00',
        equity: '1000.00',
        freeMargin: '950.00',
        currency: 'USD',
      }),
    };
    service = new AllocationService(
      dataSource,
      brokerService as unknown as BrokerService,
      allocationRepo() as never,
      budgetRepo() as never,
    );
  });

  /** Enable a reviewed capacity via the approved-policy envelope path. */
  const reviewedCapacity = (capacity: number) => {
    store.approvedCapacity = capacity;
    return sized('100', store.profileRevision);
  };

  /**
   * Mark an intent's trade OPEN with a broker position identity whose fill
   * was processed `openedAgoMs` ago (default: well before the default 1 s
   * provider fetch dispatch — the proven-mirror evidence for dedup).
   */
  const provenOpenTrade = (intentId: string, positionId: string, openedAgoMs = 30_000) => {
    store.trades[intentId] = 'OPEN';
    store.tradeIdentities[intentId] = {
      tradeId: `trade-${intentId}`,
      externalPositionId: positionId,
      openedAtIso: new Date(Date.now() - openedAgoMs).toISOString(),
    };
  };

  it('blocks allocation of a 4-lot position under a matching but baseline policy', async () => {
    const draft = { ...reviewedCapacity(5), lots: '4' };
    await expect(
      service.resolveOrAllocate({
        intent: intent('oversized'),
        logicalAccountKey: KEY,
        sized: draft,
      }),
    ).rejects.toThrow('Sized quantity exceeds the authorized LIVE lot limit');
    expect(store.allocations).toHaveLength(0);
  });

  it('serializes two extended orders competing for the same broker free margin', async () => {
    const order = { ...reviewedCapacity(5), lots: '4', allocatedCapital: '500' };
    store.maxLotsPerOrder = '10';
    const results = await Promise.allSettled(
      ['a', 'b'].map((id) =>
        service.resolveOrAllocate({ intent: intent(id), logicalAccountKey: KEY, sized: order }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ code: 'ALLOCATION_INSUFFICIENT_CAPITAL' }),
      }),
    );
    expect(store.allocations).toHaveLength(1);
  });

  // ─── 1. Concurrent allocation within the reviewed capacity ────────────────

  describe('class 1 — concurrent allocation', () => {
    it('admits exactly the reviewed number of concurrent positions and typed-rejects the next', async () => {
      const sizedPosition = reviewedCapacity(5);
      for (let i = 1; i <= 5; i += 1) {
        const alloc = await service.resolveOrAllocate({
          intent: intent(`intent-${i}`),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        expect(alloc.status).toBe('ACTIVE');
      }
      await expect(
        service.resolveOrAllocate({
          intent: intent('intent-6'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({
        name: 'AllocationError',
        code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY',
      });
      expect(store.allocations).toHaveLength(5);
    });

    it('counts open, pending and in-flight states as occupying one slot each', async () => {
      const sizedPosition = reviewedCapacity(3);
      await service.resolveOrAllocate({
        intent: intent('a-open'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['a-open'] = 'OPEN';
      await service.resolveOrAllocate({
        intent: intent('b-pending'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['b-pending'] = 'PENDING';
      await service.resolveOrAllocate({
        intent: intent('c-inflight'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Three distinct states — one durable slot each: the fourth is over capacity.
      await expect(
        service.resolveOrAllocate({
          intent: intent('d-fourth'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('keeps the certified capacity-1 pilot on its original typed code', async () => {
      const sizedPosition = sized('100'); // no approved policy → certified 1
      await service.resolveOrAllocate({
        intent: intent('first'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['first'] = 'OPEN';
      await expect(
        service.resolveOrAllocate({
          intent: intent('second'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION' });
      // The same holds under an approved policy that keeps capacity 1.
      const one = reviewedCapacity(1);
      await expect(
        service.resolveOrAllocate({ intent: intent('third'), logicalAccountKey: KEY, sized: one }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION' });
    });

    it('enforces the provider-observed open-position dimension independently', async () => {
      const sizedPosition = reviewedCapacity(2);
      store.providerOpenPositions = 1; // one manual/provider-side position
      await service.resolveOrAllocate({
        intent: intent('ours'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['ours'] = 'OPEN';
      store.providerOpenPositions = 2; // provider now shows the reviewed ceiling
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('requires a fresh provider snapshot in multi-position mode (fail closed)', async () => {
      const sizedPosition = reviewedCapacity(3);
      // Beyond the 90s multi-position window on the honest observation
      // instant (60s reconciliation cadence + run duration + margin).
      store.providerSnapshotStaleMs = 120_000;
      store.authorityProviderObservedAgoMs = 120_000;
      store.authorityAcceptedAgoMs = 120_000;
      await expect(
        service.resolveOrAllocate({
          intent: intent('stale'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE' });
      store.providerOpenPositions = null;
      store.providerSnapshotStaleMs = 1_000;
      store.authorityProviderObservedAgoMs = 1_000;
      store.authorityAcceptedAgoMs = 1_000;
      await expect(
        service.resolveOrAllocate({
          intent: intent('missing'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE' });
    });

    it('counts unfinished broker orders against the reviewed capacity', async () => {
      const sizedPosition = reviewedCapacity(2);
      store.orders = [
        { status: 'SUBMITTED', tradeId: null },
        { status: 'ACKNOWLEDGED', tradeId: null },
      ];
      // Two unfinished orders + this candidate = 3 > 2 → typed capacity rejection.
      await expect(
        service.resolveOrAllocate({
          intent: intent('over-orders'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      // A terminal order never counts; one unfinished leaves room for this candidate.
      store.orders = [
        { status: 'FILLED', tradeId: null },
        { status: 'SUBMITTED', tradeId: null },
      ];
      const alloc = await service.resolveOrAllocate({
        intent: intent('within-orders'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(alloc.status).toBe('ACTIVE');
    });

    it('never lets an approved capacity above the platform ceiling take effect', async () => {
      // A corrupted/out-of-range stored record cannot resolve at all — the
      // allocation then fails closed instead of widening capacity.
      store.approvedCapacity = 9;
      const bad = sized('100', store.profileRevision);
      await expect(
        service.resolveOrAllocate({
          intent: intent('bad-capacity'),
          logicalAccountKey: KEY,
          sized: bad,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE' });
    });
  });

  // ─── 2. Insufficient capital is NOT bypassed by capacity ──────────────────

  describe('class 2 — insufficient capital', () => {
    it('rejects on the explicit budget before any capacity is consumed', async () => {
      store.budgets[0].total_capital = '250';
      const sizedPosition = reviewedCapacity(5);
      await service.resolveOrAllocate({
        intent: intent('c1'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      await service.resolveOrAllocate({
        intent: intent('c2'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Capital exhausted at 200/250 — the third is a CAPITAL rejection, not a capacity one.
      await expect(
        service.resolveOrAllocate({
          intent: intent('c3'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_INSUFFICIENT_CAPITAL' });
      expect(store.allocations).toHaveLength(2);
    });

    it('requires a fresh daily-loss proof even with five reviewed slots', async () => {
      const sizedPosition = reviewedCapacity(5);
      store.dailyLoss = '40'; // 4% of 1000 equity — at the cap
      await expect(
        service.resolveOrAllocate({
          intent: intent('loss-capped'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_DAILY_LOSS' });
      store.dailyLoss = '25'; // plus candidate risk 20 → 45 > 40 → still blocked
      await expect(
        service.resolveOrAllocate({
          intent: intent('loss-projected'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_DAILY_LOSS' });
      store.dailyLoss = '15'; // 15 + 20 = 35 ≤ 40 → admissible
      const alloc = await service.resolveOrAllocate({
        intent: intent('loss-ok'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(alloc.status).toBe('ACTIVE');
    });
  });

  // ─── 3. Duplicate submission stays exactly-once ───────────────────────────

  describe('class 3 — duplicate submission', () => {
    it('returns the existing ACTIVE allocation for a replayed decision — no second row', async () => {
      const sizedPosition = reviewedCapacity(3);
      const first = await service.resolveOrAllocate({
        intent: intent('dupe'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      const replay = await service.resolveOrAllocate({
        intent: intent('dupe'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(replay.id).toBe(first.id);
      expect(store.allocations).toHaveLength(1);
    });

    it('a racing UNIQUE violation resolves to the winner exactly once', async () => {
      const sizedPosition = reviewedCapacity(3);
      store.raceWinnerIntent = 'race';
      store.nextUniqueViolation = true; // our INSERT loses the race
      const winner = await service.resolveOrAllocate({
        intent: intent('race'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(winner.status).toBe('ACTIVE');
      // The racing worker's row is the truth — still exactly one allocation.
      expect(store.allocations).toHaveLength(1);
      expect(store.allocations[0]).toMatchObject({ id: 'alloc-winner', status: 'ACTIVE' });
    });
  });

  // ─── 4. Simultaneous signals serialize atomically ─────────────────────────

  describe('class 4 — simultaneous signals', () => {
    it('two racing intents both allocate within a reviewed capacity of 2', async () => {
      const sizedPosition = reviewedCapacity(2);
      const results = await Promise.allSettled([
        service.resolveOrAllocate({
          intent: intent('sim-1'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
        service.resolveOrAllocate({
          intent: intent('sim-2'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(store.allocations).toHaveLength(2);
    });

    it('two racing intents cannot both take the single certified slot', async () => {
      const sizedPosition = sized('100'); // certified capacity 1, no approved policy
      const results = await Promise.allSettled([
        service.resolveOrAllocate({
          intent: intent('solo-1'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
        service.resolveOrAllocate({
          intent: intent('solo-2'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION',
      });
      expect(store.allocations).toHaveLength(1);
    });

    it('five racing intents fill exactly five reviewed slots', async () => {
      const sizedPosition = reviewedCapacity(5);
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          service.resolveOrAllocate({
            intent: intent(`burst-${i}`),
            logicalAccountKey: KEY,
            sized: sizedPosition,
          }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(
        (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
      ).toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      expect(store.allocations).toHaveLength(5);
    });
  });

  // ─── 5. Position closure releases allocation capacity ─────────────────────

  describe('class 5 — position closure and capacity release', () => {
    it('a CLOSED trade stops counting and frees its slot', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('hold-1'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      await service.resolveOrAllocate({
        intent: intent('hold-2'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['hold-1'] = 'OPEN';
      store.trades['hold-2'] = 'OPEN';
      await expect(
        service.resolveOrAllocate({
          intent: intent('blocked'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      // The position closes on the provider — durable truth self-heals.
      store.trades['hold-1'] = 'CLOSED';
      const realloc = await service.resolveOrAllocate({
        intent: intent('after-close'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(realloc.status).toBe('ACTIVE');
      expect(store.allocations).toHaveLength(3);
    });

    it('a RECONCILIATION_PENDING trade still holds its slot; a RELEASED allocation frees it', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('recon'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['recon'] = 'RECONCILIATION_PENDING';
      await service.resolveOrAllocate({
        intent: intent('held'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      await expect(
        service.resolveOrAllocate({
          intent: intent('still-blocked'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      // Definite non-exposure (risk rejection) releases the reservation.
      await service.releaseAllocationForIntent('held', 'RISK_REJECTED');
      const freed = await service.resolveOrAllocate({
        intent: intent('after-release'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(freed.status).toBe('ACTIVE');
    });
  });

  // ─── 6. Combined-exposure deduplication (identity union) ──────────────────

  describe('class 6 — combined-exposure deduplication', () => {
    it('counts mirrored local OPEN positions once — never a naive per-source sum', async () => {
      const sizedPosition = reviewedCapacity(4);
      // The provider count reflects all mirrors from the start (snapshot
      // freshness is 1 s; the positions opened 30 s ago).
      store.providerOpenPositions = 3;
      store.providerPositionIdsJson = JSON.stringify(['pos-m1', 'pos-m2', 'pos-m3']);
      for (const id of ['m1', 'm2', 'm3']) {
        await service.resolveOrAllocate({
          intent: intent(id),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        provenOpenTrade(id, `pos-${id}`);
      }
      // Union: provider 3 (includes all proven mirrors) + 0 unproven = 3.
      const fourth = await service.resolveOrAllocate({
        intent: intent('m4'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(fourth.status).toBe('ACTIVE');
      // A naive sum (3 local + 3 provider + 1) would have rejected at 7 > 4;
      // the union admits exactly the reviewed fourth slot and rejects the 5th.
      await expect(
        service.resolveOrAllocate({
          intent: intent('m5'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('mixed external provider positions consume capacity beyond local mirrors', async () => {
      const sizedPosition = reviewedCapacity(3);
      await service.resolveOrAllocate({
        intent: intent('ours'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('ours', 'pos-ours');
      // One manual/external position sits on the account beside ours.
      store.providerOpenPositions = 2;
      store.providerPositionIdsJson = JSON.stringify(['pos-ours', 'manual']);
      const second = await service.resolveOrAllocate({
        intent: intent('second'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 2 + 1 = 3 ≤ 3
      await expect(
        service.resolveOrAllocate({
          intent: intent('third'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('combines local opens with orphan unfinished orders — the per-dimension-maximum over-admission flaw', async () => {
      const sizedPosition = reviewedCapacity(5);
      store.providerOpenPositions = 3;
      store.providerPositionIdsJson = JSON.stringify(['pos-o1', 'pos-o2', 'pos-o3']);
      for (const id of ['o1', 'o2', 'o3']) {
        await service.resolveOrAllocate({
          intent: intent(id),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        provenOpenTrade(id, `pos-${id}`);
      }
      // Two unfinished broker orders with NO counted local trade (e.g.
      // placed outside the allocation pipeline, or their trades are not in
      // a counted state). Per-dimension maxima (3+1≤5, 3+1≤5, 2+1≤5) would
      // ADMIT a sixth position; the deduplicated union must reject: 3+0+2+1.
      store.orders = [
        { status: 'SUBMITTED', tradeId: null },
        { status: 'ACKNOWLEDGED', tradeId: null },
      ];
      await expect(
        service.resolveOrAllocate({
          intent: intent('over-union'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      // One orphan order fits: 3 + 0 + 1 + 1 = 5 ≤ 5.
      store.orders = [{ status: 'SUBMITTED', tradeId: null }];
      const fits = await service.resolveOrAllocate({
        intent: intent('fits'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(fits.status).toBe('ACTIVE');
    });

    it('deduplicates an unfinished order to its counted trade via the trade_id provenance link', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('pending-one'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['pending-one'] = 'PENDING';
      // The submitted order belongs to that exact trade — one slot, not two.
      store.orders = [{ status: 'SUBMITTED', tradeId: 'trade-pending-one' }];
      const second = await service.resolveOrAllocate({
        intent: intent('second'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 0 provider + 1 local + 0 orphans + 1 = 2 ≤ 2
      await expect(
        service.resolveOrAllocate({
          intent: intent('third'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('a partially filled order is the same slot as its position (no double count)', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('partial'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('partial', 'pos-partial');
      store.providerOpenPositions = 1;
      store.providerPositionIdsJson = JSON.stringify(['pos-partial']);
      // The PARTIALLY_FILLED order row for the same economic position.
      store.orders = [{ status: 'PARTIALLY_FILLED', tradeId: 'trade-partial' }];
      const second = await service.resolveOrAllocate({
        intent: intent('after-partial'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 1 (provider incl. mirror) + 0 + 0 + 1 = 2 ≤ 2
    });

    it('deduplicates an order without a trade link via the broker position identity', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('linked'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('linked', 'pos-9');
      store.providerOpenPositions = 1;
      store.providerPositionIdsJson = JSON.stringify(['pos-9']);
      // An unfinished order whose trade_id is unknown but whose broker
      // position identity provably matches our counted OPEN trade.
      store.orders = [{ status: 'PARTIALLY_FILLED', tradeId: null, providerPositionId: 'pos-9' }];
      const second = await service.resolveOrAllocate({
        intent: intent('second'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 1 + 0 + 0 + 1 = 2 ≤ 2
    });

    it('a RECONCILIATION_PENDING trade holds its slot while its unfinished order deduplicates to it', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('recon-hold'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['recon-hold'] = 'RECONCILIATION_PENDING';
      store.orders = [{ status: 'RECONCILIATION_PENDING', tradeId: 'trade-recon-hold' }];
      const second = await service.resolveOrAllocate({
        intent: intent('recon-second'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 0 + 1 (recon slot) + 0 + 1 = 2 ≤ 2
      await expect(
        service.resolveOrAllocate({
          intent: intent('recon-third'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('an OPEN trade without broker identity counts conservatively beside the provider count', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('legacy'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['legacy'] = 'OPEN'; // no external_position_id, no opened_at
      store.providerOpenPositions = 1; // very likely the same position — unprovable
      // Conservative: the unprovable overlap counts as its own slot.
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('an OPEN trade learned after the snapshot counts outside the provider count', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('fresh'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Filled AFTER the snapshot was taken (opened 0 s ago vs synced 1 s
      // ago) — the provider count of 1 genuinely does not include it yet.
      provenOpenTrade('fresh', 'pos-fresh', 0);
      store.providerOpenPositions = 1;
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('more older local OPEN claims than the provider count fails closed as unprovable', async () => {
      const sizedPosition = reviewedCapacity(5);
      store.providerOpenPositions = 2;
      store.providerPositionIdsJson = JSON.stringify(['pos-c1', 'pos-c2']);
      for (const id of ['c1', 'c2']) {
        await service.resolveOrAllocate({
          intent: intent(id),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        provenOpenTrade(id, `pos-${id}`);
      }
      // Durable truth proves two positions existed at snapshot time, but the
      // provider count shows only one — contradictory state fails closed.
      store.providerOpenPositions = 1;
      await expect(
        service.resolveOrAllocate({
          intent: intent('contradiction'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE' });
    });

    it('mixed-state racing signals fill the union exactly within capacity', async () => {
      const sizedPosition = reviewedCapacity(4);
      // Pre-existing exposure: one proven-mirrored OPEN, one PENDING trade
      // with its submitted order (deduplicated), one in-flight decision.
      await service.resolveOrAllocate({
        intent: intent('mix-open'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('mix-open', 'pos-mix');
      store.providerOpenPositions = 1; // the snapshot mirrors mix-open
      store.providerPositionIdsJson = JSON.stringify(['pos-mix']);
      await service.resolveOrAllocate({
        intent: intent('mix-pending'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      store.trades['mix-pending'] = 'PENDING';
      store.orders = [{ status: 'SUBMITTED', tradeId: 'trade-mix-pending' }];
      await service.resolveOrAllocate({
        intent: intent('mix-inflight'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Union = 1 (provider incl. mirror) + 2 (pending + in-flight) = 3.
      const results = await Promise.allSettled([
        service.resolveOrAllocate({
          intent: intent('mix-race-1'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
        service.resolveOrAllocate({
          intent: intent('mix-race-2'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(
        (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
      ).toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('keeps the certified capacity-1 checks untouched beside identity evidence', async () => {
      // Capacity 1 + a mirrored OPEN trade → the certified ONE_POSITION
      // rejection fires from committed capital, before any union logic.
      const one = sized('100'); // no approved policy → certified 1
      await service.resolveOrAllocate({
        intent: intent('cert-open'),
        logicalAccountKey: KEY,
        sized: one,
      });
      provenOpenTrade('cert-open', 'pos-cert');
      store.providerOpenPositions = 1;
      await expect(
        service.resolveOrAllocate({
          intent: intent('cert-second'),
          logicalAccountKey: KEY,
          sized: one,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION' });
      // Capacity 1 + empty local + an orphan unfinished order → the
      // certified unfinished-order rejection keeps its original code.
      store.trades['cert-open'] = 'CLOSED';
      store.tradeIdentities['cert-open'] = {};
      store.providerOpenPositions = 0;
      store.orders = [{ status: 'SUBMITTED', tradeId: null }];
      await expect(
        service.resolveOrAllocate({
          intent: intent('cert-orders'),
          logicalAccountKey: KEY,
          sized: one,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_ONE_POSITION' });
    });
  });

  // ─── 7. Honest observation instant (independent review finding F1) ────────

  describe('class 8 — exact broker snapshot identity', () => {
    it.each([
      ['different position with same count', '["other"]'],
      ['missing identity evidence', null],
      ['malformed JSON', 'not json'],
      ['count mismatch', '["pos-old","other"]'],
      ['blank ID', '[""]'],
    ])('does not infer a mirror from timing alone: %s', async (_label, raw) => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('old'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('old', 'pos-old');
      store.providerOpenPositions = 1;
      store.providerPositionIdsJson = raw;
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('rejects duplicate provider list IDs as membership evidence', async () => {
      const sizedPosition = reviewedCapacity(3);
      await service.resolveOrAllocate({
        intent: intent('old'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('old', 'pos-old');
      store.providerOpenPositions = 2;
      store.providerPositionIdsJson = '["pos-old","pos-old"]';
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('consumes each provider identity at most once for duplicate local claims', async () => {
      const sizedPosition = reviewedCapacity(3);
      store.providerOpenPositions = 2;
      store.providerPositionIdsJson = '["shared","external"]';
      await service.resolveOrAllocate({
        intent: intent('old1'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('old1', 'shared');
      await service.resolveOrAllocate({
        intent: intent('old2'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('old2', 'shared');
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('does not match a native ID from another connection', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('old'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('old', 'pos-old');
      store.tradeIdentities.old.brokerConnectionId = 'different-connection';
      store.providerOpenPositions = 1;
      store.providerPositionIdsJson = '["pos-old"]';
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });
  });

  describe('class 7 — snapshot membership must be PROVEN, never inferred from accept time', () => {
    /**
     * The provider count is produced by a fetch DISPATCHED at
     * provider_observed_at; the snapshot row is ACCEPTED (written) later —
     * for the state-reconciliation writer, seconds later, after Phases 4–7
     * of processing. A fill that lands inside that dispatch→accept window
     * satisfies opened_at ≤ synced_at (the r2 proof) but is NOT inside the
     * counted snapshot — the r2 union silently under-counted it. These
     * regressions pin the corrected proof: membership requires exact identities plus
     * opened_at + margin ≤ provider_observed_at (the dispatch instant).
     */
    const dispatchAgoMs = 5_000;
    const acceptedAgoMs = 100;

    beforeEach(() => {
      // Counted authority snapshot: dispatched 5 s ago, accepted 100 ms ago
      // (a reconciliation run that spent ~5 s between fetch and accept), and
      // the legacy compat view carries the accept time as synced_at.
      store.authorityProviderObservedAgoMs = dispatchAgoMs;
      store.authorityAcceptedAgoMs = acceptedAgoMs;
      store.providerSnapshotStaleMs = acceptedAgoMs;
    });

    it('a fill inside the fetch→accept window is NOT a proven mirror (the r2 under-count flaw)', async () => {
      const sizedPosition = reviewedCapacity(3);
      // One position filled 2 s ago — AFTER the 5 s-ago dispatch, well
      // BEFORE the 100 ms-ago accept. r2 (opened_at ≤ synced_at) treated it
      // as mirrored inside the provider count and under-counted exposure.
      await service.resolveOrAllocate({
        intent: intent('window-fill'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      provenOpenTrade('window-fill', 'pos-window', 2_000);
      // The provider counted 2 positions at dispatch time (both genuinely
      // pre-dispatch positions — the window fill is NOT among them).
      store.providerOpenPositions = 2;
      store.providerPositionIdsJson = JSON.stringify(['other-1', 'other-2']);
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('a matching ID and fill before the fetch dispatch prove a mirror (dedup still works)', async () => {
      const sizedPosition = reviewedCapacity(3);
      await service.resolveOrAllocate({
        intent: intent('pre-dispatch'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Filled 10 s ago — at least the 1 s margin before the 5 s-ago dispatch.
      provenOpenTrade('pre-dispatch', 'pos-pre', 10_000);
      store.providerOpenPositions = 2; // both mirrors included at dispatch
      store.providerPositionIdsJson = JSON.stringify(['pos-pre', 'manual']);
      const second = await service.resolveOrAllocate({
        intent: intent('second'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      expect(second.status).toBe('ACTIVE'); // 2 + 0 unproven = 2, +1 ≤ 3
      await expect(
        service.resolveOrAllocate({
          intent: intent('third'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('the mirror-proof margin is enforced exactly (fill margin-before dispatch proven, 1 ms later not)', async () => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const sizedPosition = reviewedCapacity(2);
        await service.resolveOrAllocate({
          intent: intent('edge-proven'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        // Filled exactly margin (1 s) before the 5 s-ago dispatch — 6 s ago —
        // the provable boundary (opened_at + margin == dispatch instant).
        provenOpenTrade('edge-proven', 'pos-edge', dispatchAgoMs + 1_000);
        store.providerOpenPositions = 1; // pos-edge is inside the count
        store.providerPositionIdsJson = JSON.stringify(['pos-edge']);
        const second = await service.resolveOrAllocate({
          intent: intent('edge-second'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        });
        expect(second.status).toBe('ACTIVE'); // 1 + 0 unproven = 1, +1 ≤ 2
        // Free edge-second's slot (its trade closed) so only the boundary
        // evidence remains, then slide the SAME fill 1 ms past the boundary:
        // membership becomes unprovable and the slot must count beside the
        // provider count — the next candidate no longer fits.
        store.trades['edge-second'] = 'CLOSED';
        provenOpenTrade('edge-proven', 'pos-edge', dispatchAgoMs + 999);
        await expect(
          service.resolveOrAllocate({
            intent: intent('edge-third'),
            logicalAccountKey: KEY,
            sized: sizedPosition,
          }),
        ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
      } finally {
        clock.mockRestore();
      }
    });

    it('an accept-time-only counted row (legacy pre-wiring snapshot) proves NO mirrors', async () => {
      const sizedPosition = reviewedCapacity(2);
      await service.resolveOrAllocate({
        intent: intent('legacy-row'),
        logicalAccountKey: KEY,
        sized: sizedPosition,
      });
      // Opened 30 s ago with identity — under r2 semantics (opened_at ≤
      // synced_at) this was a proven mirror; the row carries NO dispatch
      // instant, so membership is unprovable and the slot must count.
      provenOpenTrade('legacy-row', 'pos-legacy', 30_000);
      store.authorityProviderObservedAgoMs = null; // accept-time-only row
      store.authorityAcceptedAgoMs = 1_000;
      store.providerOpenPositions = 1; // the position IS in the count, but unprovably
      store.providerPositionIdsJson = JSON.stringify(['pos-legacy']);
      await expect(
        service.resolveOrAllocate({
          intent: intent('next'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_POSITION_CAPACITY' });
    });

    it('no counted authority snapshot fails closed in multi-position mode; capacity 1 stays on the certified legacy view', async () => {
      const sizedPosition = reviewedCapacity(3);
      store.authoritySnapshotExists = false;
      await expect(
        service.resolveOrAllocate({
          intent: intent('no-counted'),
          logicalAccountKey: KEY,
          sized: sizedPosition,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_LIVE_MICRO_PROVIDER_STATE_UNPROVABLE' });
      // The certified capacity-1 pilot reads ONLY the legacy compat view —
      // a missing authority row never blocks it.
      const one = sized('100');
      const certified = await service.resolveOrAllocate({
        intent: intent('certified-ok'),
        logicalAccountKey: KEY,
        sized: one,
      });
      expect(certified.status).toBe('ACTIVE');
    });
  });
});
