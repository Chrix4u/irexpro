import type { DataSource } from 'typeorm';
import { BrokerService } from '../../broker/broker.service';
import { AllocationService } from './allocation.service';
import type { CapitalAllocation } from '../entities/capital-allocation.entity';
import type { PositionSizingInputs, SizedPosition } from './position-sizing.service';
import { ExecutionMode } from '../interfaces/execution-authority';

/**
 * AllocationService — DEMO concurrent-position scenario matrix
 * (2026-12-22 engineering directive, requirement B).
 *
 * Validates concurrent-position scenarios from one to five positions in
 * DEMO and isolated simulation against the REAL allocation engine running
 * its REAL serialized transaction path (fakeManager interprets the durable
 * SQL against an in-memory store — the exact pattern of
 * allocation-live-concurrent-positions.spec.ts).
 *
 * DEMO semantics: concurrency is bounded by the EXPLICIT capital budget,
 * margin sufficiency and concentration caps — never by a fixed position
 * count. The sized positions carry NO LIVE micro-pilot envelope, so the
 * §6.7 LIVE gate is skipped and the general account-scoped path applies.
 *
 * Matrix:
 *   class 1 — positions one to five admitted within the explicit budget
 *   class 2 — combined exposure across open/pending/in-flight commitments
 *   class 3 — available margin sufficiency (typed, exact boundary)
 *   class 4 — duplicate signals (exactly-once per intent; racing UNIQUE)
 *   class 5 — correlated instruments (instrument + strategy concentration;
 *             PAPER_ONLY relaxation never lifts the shared capital ceiling)
 *   class 6 — broker position reconciliation (CLOSED frees; RECONCILIATION_
 *             PENDING holds; the aggregate self-heals from durable truth)
 */

const USER = '11111111-1111-4111-8111-111111111111';
const CONN = '22222222-2222-4222-8222-222222222222';
const KEY = 'ctrader|pepperstone|demo|usd|acct-1';

const intent = (id: string, overrides: Partial<Record<string, string>> = {}) => ({
  id,
  userId: USER,
  brokerConnectionId: CONN,
  instrument: overrides.instrument ?? 'EURUSD',
  direction: 'BUY' as const,
  strategyCode: overrides.strategyCode ?? 'TREND_V1',
  logicalAccountKey: KEY,
});

const demoSizingInputs = (enforceNote: string) =>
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
    liveMicroPilotEnvelope: null, // DEMO: the §6.7 LIVE gate never applies
    demoHarnessNote: enforceNote,
  }) as unknown as PositionSizingInputs;

const sized = (allocatedCapital = '100', note = 'demo'): SizedPosition => ({
  lots: '0.20',
  allocatedCapital,
  accountCurrency: 'USD',
  entryPrice: '1.085',
  inputs: demoSizingInputs(note),
});

describe('AllocationService — DEMO concurrent-position scenarios (1..5)', () => {
  let service: AllocationService;
  let brokerService: { getBrokerAccountState: jest.Mock; findConnectionById: jest.Mock };
  let store: {
    allocations: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    /** Durable trade status per intent id (null = no trade yet → in-flight). */
    trades: Record<string, string | undefined>;
    nextUniqueViolation: boolean;
    raceWinnerIntent: string | null;
  };

  const fakeManagerQueryImplementation = async (
    sql: string,
    params?: unknown[],
  ): Promise<unknown[]> => {
    if (sql.includes('pg_advisory_xact_lock')) return [];
    if (sql.includes('SELECT * FROM trading.capital_allocations WHERE trade_intent_id')) {
      return store.allocations.filter((a) => a.trade_intent_id === params?.[0]);
    }
    if (sql.includes('SELECT * FROM trading.capital_budgets')) {
      return store.budgets.filter(
        (b) => b.user_id === params?.[0] && b.logical_account_key === params?.[1],
      );
    }
    if (sql.includes('INSERT INTO trading.capital_allocations')) {
      if (store.nextUniqueViolation) {
        store.nextUniqueViolation = false;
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
    // The aggregate join — durable truth (allocation × intent × trade).
    if (sql.includes('FROM trading.capital_allocations a')) {
      return store.allocations
        .filter(
          (a) =>
            a.status === 'ACTIVE' &&
            a.user_id === params?.[0] &&
            a.logical_account_key === params?.[1],
        )
        .map((a) => ({
          allocated_capital: a.allocated_capital,
          allocated_lots: a.allocated_lots,
          instrument: a.instrument,
          direction: a.direction,
          strategy_code: a.strategy_code,
          intent_status: 'CREATED',
          trade_status: store.trades[String(a.trade_intent_id)] ?? null,
          trade_id:
            store.trades[String(a.trade_intent_id)] == null
              ? null
              : `trade-${String(a.trade_intent_id)}`,
          trade_broker_connection_id: store.trades[String(a.trade_intent_id)] == null ? null : CONN,
          external_position_id: null,
          opened_at: null,
        }));
    }
    return [];
  };

  const fakeManager = () => ({
    query: jest.fn().mockImplementation(fakeManagerQueryImplementation),
    getRepository: jest.fn().mockImplementation(() => ({
      findOne: jest.fn().mockResolvedValue(null),
    })),
  });

  /** Serialized transaction queue — models pg_advisory_xact_lock per account. */
  let txQueue: Promise<unknown>;
  /** Every SQL the transaction managers issued (class 7 evidence). */
  let managerSqlLog: string[] = [];
  const dataSource = {
    transaction: jest.fn().mockImplementation((cb: (manager: unknown) => Promise<unknown>) => {
      const manager = fakeManager();
      const innerQuery = manager.query as jest.Mock;
      innerQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        managerSqlLog.push(typeof sql === 'string' ? sql : String(sql));
        return fakeManagerQueryImplementation(sql, params);
      });
      const run = txQueue.then(() => cb(manager));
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
            maxInstrumentConcentration: found.max_instrument_concentration,
            maxStrategyConcentration: found.max_strategy_concentration,
          }
        : null;
    }),
  });

  const allocate = (
    anIntent: ReturnType<typeof intent>,
    aSized: SizedPosition,
    options?: {
      enforceConcentrationCaps?: boolean;
      executionMode?: ExecutionMode;
    },
  ) =>
    service.resolveOrAllocate({
      intent: anIntent,
      logicalAccountKey: KEY,
      sized: aSized,
      ...(options?.enforceConcentrationCaps !== undefined
        ? { enforceConcentrationCaps: options.enforceConcentrationCaps }
        : {}),
      ...(options?.executionMode !== undefined ? { executionMode: options.executionMode } : {}),
    });

  beforeEach(() => {
    managerSqlLog = [];
    store = {
      allocations: [],
      budgets: [
        {
          user_id: USER,
          logical_account_key: KEY,
          account_currency: 'USD',
          // Equity 1000; explicit budget 500 → the allocatable pool is 500,
          // exactly five commitments of 100 and not one more.
          total_capital: '500',
          // Non-binding for the general matrix (classes 1-4/6 exercise the
          // shared capital ceiling); class 5 tightens these per test.
          max_instrument_concentration: '100.00',
          max_strategy_concentration: '100.00',
        },
      ],
      trades: {},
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

  // ─── class 1 — positions one to five within the explicit budget ──────────

  describe('class 1 — one to five positions within the explicit budget', () => {
    it('admits positions one through five sequentially and typed-rejects the sixth', async () => {
      for (let i = 1; i <= 5; i += 1) {
        const alloc = (await allocate(intent(`intent-${i}`), sized('100'))) as CapitalAllocation;
        expect(alloc.status).toBe('ACTIVE');
      }
      expect(store.allocations).toHaveLength(5);
      await expect(allocate(intent('intent-6'), sized('100'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
      expect(store.allocations).toHaveLength(5); // no sixth row was ever written
    });

    it('a single oversized request beyond the whole pool is rejected up front', async () => {
      await expect(allocate(intent('intent-big'), sized('600'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
      expect(store.allocations).toHaveLength(0);
    });
  });

  // ─── class 2 — combined exposure across open/pending/in-flight ───────────

  describe('class 2 — combined exposure accounting', () => {
    it('open, pending and in-flight commitments all count toward the pool', async () => {
      await allocate(intent('intent-open'), sized('100'));
      await allocate(intent('intent-pending'), sized('100'));
      await allocate(intent('intent-inflight'), sized('100'));
      store.trades['intent-open'] = 'OPEN';
      store.trades['intent-pending'] = 'PENDING';
      // intent-inflight keeps no trade row → in-flight.
      // 300 committed; a fourth and fifth fit; the sixth does not.
      await allocate(intent('intent-4'), sized('100'));
      await allocate(intent('intent-5'), sized('100'));
      await expect(allocate(intent('intent-6'), sized('1'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
      expect(store.allocations).toHaveLength(5);
    });

    it('the user state view aggregates the same commitments per dimension', async () => {
      await allocate(intent('intent-open'), sized('100'));
      await allocate(intent('intent-pending'), sized('100'));
      store.trades['intent-open'] = 'OPEN';
      store.trades['intent-pending'] = 'PENDING';
      const view = await service.getUserCapitalAllocationState(USER, CONN);
      expect(view.openPositionCommitments).toBe('100');
      expect(view.pendingOrderCommitments).toBe('100');
      // budget total 500 − committed 200 → 300 available.
      expect(view.availableCapital).toBe('300');
    });
  });

  // ─── class 3 — available margin sufficiency ──────────────────────────────

  describe('class 3 — available margin sufficiency', () => {
    it('rejects a request larger than the remaining pool with the typed code and numbers', async () => {
      await allocate(intent('intent-1'), sized('100'));
      await allocate(intent('intent-2'), sized('100'));
      const promise = allocate(intent('intent-3'), sized('350'));
      await expect(promise).rejects.toThrow(/only 300 of 500 remains allocatable/);
      await expect(promise).rejects.toMatchObject({ code: 'ALLOCATION_INSUFFICIENT_CAPITAL' });
    });

    it('the exact remaining amount is admitted (equality is not a rejection)', async () => {
      for (let i = 1; i <= 4; i += 1) await allocate(intent(`intent-${i}`), sized('100'));
      const last = (await allocate(intent('intent-5'), sized('100'))) as CapitalAllocation;
      expect(last.status).toBe('ACTIVE');
      await expect(allocate(intent('intent-6'), sized('0.01'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
    });
  });

  // ─── class 4 — duplicate signals ─────────────────────────────────────────

  describe('class 4 — duplicate signals', () => {
    it('a replayed decision returns the EXISTING allocation — never a second row', async () => {
      const first = (await allocate(intent('intent-dup'), sized('100'))) as CapitalAllocation;
      const replay = (await allocate(intent('intent-dup'), sized('100'))) as CapitalAllocation;
      expect((replay as unknown as { id: string }).id).toBe(
        (first as unknown as { id: string }).id,
      );
      expect(store.allocations).toHaveLength(1);
    });

    it('two racing workers converge on ONE row (the loser resolves to the winner)', async () => {
      store.nextUniqueViolation = true;
      store.raceWinnerIntent = 'intent-race';
      // The loser's INSERT hits the UNIQUE constraint; the winner's row is
      // durable truth and the loser's recovery path RESOLVES to it — exactly
      // the production exactly-once contract (never a second row).
      const loser = (await allocate(intent('intent-race'), sized('100'))) as CapitalAllocation;
      expect((loser as unknown as { id: string }).id).toBe('alloc-winner');
      expect(loser.status).toBe('ACTIVE');
      const rows = store.allocations.filter((a) => a.trade_intent_id === 'intent-race');
      expect(rows).toHaveLength(1);
      expect(store.allocations).toHaveLength(1);
      // A later replay still converges on the same single row.
      const replay = (await allocate(intent('intent-race'), sized('100'))) as CapitalAllocation;
      expect((replay as unknown as { id: string }).id).toBe('alloc-winner');
      expect(store.allocations).toHaveLength(1);
    });
  });

  // ─── class 5 — correlated instruments ────────────────────────────────────

  describe('class 5 — correlated instruments (concentration caps)', () => {
    it('typed-rejects a second same-instrument commitment beyond the 50% instrument cap', async () => {
      // Pool 500 → instrument cap 250. Two EURUSD commitments of 150 = 300 > 250.
      store.budgets[0].max_instrument_concentration = '50.00';
      await allocate(intent('intent-eu-1', { instrument: 'EURUSD' }), sized('150'));
      await expect(
        allocate(intent('intent-eu-2', { instrument: 'EURUSD' }), sized('150')),
      ).rejects.toMatchObject({ code: 'ALLOCATION_INSTRUMENT_CONCENTRATION' });
      expect(store.allocations).toHaveLength(1);
      // A different instrument (uncorrelated exposure) is admitted within the pool.
      const gbp = (await allocate(
        intent('intent-gb-1', { instrument: 'GBPUSD' }),
        sized('150'),
      )) as CapitalAllocation;
      expect(gbp.status).toBe('ACTIVE');
      expect(store.allocations).toHaveLength(2);
    });

    it('typed-rejects same-strategy commitments beyond the 60% strategy cap', async () => {
      // Pool 500 → strategy cap 300. Two TREND_V1 commitments of 200 = 400 > 300.
      store.budgets[0].max_strategy_concentration = '60.00';
      await allocate(intent('intent-s1', { strategyCode: 'TREND_V1' }), sized('200'));
      await expect(
        allocate(intent('intent-s2', { strategyCode: 'TREND_V1' }), sized('200')),
      ).rejects.toMatchObject({ code: 'ALLOCATION_STRATEGY_CONCENTRATION' });
      // A different strategy is admitted.
      const other = (await allocate(
        intent('intent-s3', { strategyCode: 'M5_HANDOFF' }),
        sized('200'),
      )) as CapitalAllocation;
      expect(other.status).toBe('ACTIVE');
    });

    it('the PAPER_ONLY relaxation lifts concentration bookkeeping but NEVER the capital ceiling', async () => {
      // Same instrument, same strategy — concentration bookkeeping relaxed.
      const a = (await allocate(intent('intent-p1'), sized('150'), {
        enforceConcentrationCaps: false,
        executionMode: ExecutionMode.PAPER_ONLY,
      })) as CapitalAllocation;
      const b = (await allocate(intent('intent-p2'), sized('150'), {
        enforceConcentrationCaps: false,
        executionMode: ExecutionMode.PAPER_ONLY,
      })) as CapitalAllocation;
      expect(a.status).toBe('ACTIVE');
      expect(b.status).toBe('ACTIVE');
      // 300 committed of 500 — the shared capital ceiling still binds hard.
      await expect(
        allocate(intent('intent-p3'), sized('250'), {
          enforceConcentrationCaps: false,
          executionMode: ExecutionMode.PAPER_ONLY,
        }),
      ).rejects.toMatchObject({ code: 'ALLOCATION_INSUFFICIENT_CAPITAL' });
    });
  });

  // ─── class 6 — broker position reconciliation ────────────────────────────

  describe('class 6 — broker position reconciliation (durable truth self-heals)', () => {
    it('a CLOSED trade stops counting and frees its commitment for the next position', async () => {
      for (let i = 1; i <= 5; i += 1) await allocate(intent(`intent-${i}`), sized('100'));
      await expect(allocate(intent('intent-6'), sized('100'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
      // Reconcile: the first position closed at the broker.
      store.trades['intent-1'] = 'CLOSED';
      const next = (await allocate(intent('intent-6'), sized('100'))) as CapitalAllocation;
      expect(next.status).toBe('ACTIVE');
      expect(store.allocations).toHaveLength(6);
    });

    it('a RECONCILIATION_PENDING trade still holds its commitment (uncertain never frees)', async () => {
      for (let i = 1; i <= 5; i += 1) await allocate(intent(`intent-${i}`), sized('100'));
      store.trades['intent-1'] = 'RECONCILIATION_PENDING';
      await expect(allocate(intent('intent-6'), sized('100'))).rejects.toMatchObject({
        code: 'ALLOCATION_INSUFFICIENT_CAPITAL',
      });
    });

    it('a RELEASED allocation stops counting (terminal, never re-allocated)', async () => {
      await allocate(intent('intent-1'), sized('100'));
      await allocate(intent('intent-2'), sized('100'));
      const row = store.allocations.find((a) => a.trade_intent_id === 'intent-1');
      if (row) row.status = 'RELEASED';
      await allocate(intent('intent-3'), sized('400'));
      expect(store.allocations).toHaveLength(3);
      // The released intent may never re-allocate — typed terminal rejection.
      await expect(allocate(intent('intent-1'), sized('1'))).rejects.toMatchObject({
        code: 'ALLOCATION_ALREADY_RELEASED',
      });
    });
  });

  // ─── class 7 — the DEMO path never touches the LIVE gate ─────────────────

  describe('class 7 — DEMO never enters the LIVE micro-pilot gate', () => {
    it('five DEMO commitments never consult broker snapshots or daily-loss guards', async () => {
      for (let i = 1; i <= 5; i += 1) {
        const alloc = (await allocate(intent(`intent-${i}`), sized('100'))) as CapitalAllocation;
        expect(alloc.status).toBe('ACTIVE');
      }
      // The §6.7 LIVE gate queries are absent from the manager's call log:
      // the DEMO path can never be affected by LIVE admission evidence
      // (and the LIVE path is covered by its own spec).
      const liveGateSql = managerSqlLog.filter(
        (sql) =>
          sql.includes('broker.broker_accounts') ||
          sql.includes('broker_account_snapshots') ||
          sql.includes('daily_loss') ||
          sql.includes('trading.orders o'),
      );
      expect(liveGateSql).toEqual([]);
    });
  });
});
