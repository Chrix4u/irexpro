import { randomUUID } from 'node:crypto';
import {
  historicalSettlementHash,
  HistoricalSettlementPlan,
  HistoricalSettlementPositionScopedProof,
  resolveHistoricalSettlementPositionIdentity,
  validateHistoricalSettlementPlan,
} from './ctrader-historical-settlement-repair';
import { historicalSettlementFixture } from './ctrader-historical-settlement-repair.fixture';
import { ExactDecimal } from '../../../../common/utils/exact-decimal';

// ---------------------------------------------------------------------------
// Historical settlement exceptions — regression scenarios.
//
// The identifiers and economics below are SYNTHETIC EQUIVALENTS of the
// private exceptions review (an EURUSD retained-position-id exception and
// two USDJPY missing-position-id exceptions with retained opening
// references). The real broker transaction identifiers and amounts stay in
// the private review record only; public fixtures never carry them.
// Everything else — the per-deal commission split, the native opening order
// id, symbol id, volume cents, prices and timestamps — is likewise
// synthetic modelling, not a broker capture: the plan window must always be
// fresh, and the validator must read the split and the opening order id
// from the broker page at run time.
// ---------------------------------------------------------------------------
const EURUSD_EXCEPTION = {
  positionId: 300200101,
  openingDealId: 341200201,
  closingDealId: 341200202,
  closingOrderId: 325800301,
  grossProfitCents: 2541,
  totalCommissionCents: -320,
  swapCents: 0,
  moneyDigits: 2,
} as const;
const USDJPY_EXCEPTION_REFERENCES = [381200401, 381200501] as const;

describe('historical DEMO settlement repair plan', () => {
  it('accepts a complete NULL-only protective settlement without order attribution', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    expect(validateHistoricalSettlementPlan(plan, approval, now)[0].proof).toMatchObject({
      matched: true,
      closeKind: 'PROTECTIVE',
      localCloseRequestAttribution: 'UNPROVEN',
      accountingWriteAuthorized: false,
    });
  });

  it('accepts old complete history with a fresh snapshot, but not a clipped or stale scope', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const age = 39 * 86_400_000;
    const row = plan.rows[0];
    const dealPayload = row.dealPage.payload!;
    const orderPayload = row.orderPage.payload!;
    if (!Array.isArray(dealPayload.deal) || !Array.isArray(orderPayload.order)) {
      throw new Error('Invalid synthetic history fixture');
    }
    const old = {
      ...row,
      localOpenedAt: row.localOpenedAt - age,
      historyFrom: row.historyFrom - age,
      anchor: { ...row.anchor, localClosedAt: row.anchor.localClosedAt - age },
      dealPage: {
        ...row.dealPage,
        payload: {
          ...dealPayload,
          deal: dealPayload.deal.map((deal: Record<string, number>) => ({
            ...deal,
            executionTimestamp: deal.executionTimestamp - age,
          })),
        },
      },
      orderPage: {
        ...row.orderPage,
        payload: {
          ...orderPayload,
          order: orderPayload.order.map((order: Record<string, number>) => ({
            ...order,
            utcLastUpdateTimestamp: order.utcLastUpdateTimestamp - age,
          })),
        },
      },
    };
    const check = (candidate: HistoricalSettlementPlan['rows'][number]) => {
      const modified = { ...plan, rows: [candidate] };
      return validateHistoricalSettlementPlan(
        modified,
        { ...approval, receiptHash: historicalSettlementHash(modified) },
        now,
      );
    };
    expect(check(old)[0].proof.matched).toBe(true);
    expect(() => check({ ...old, historyTo: now - age + 300_000 })).toThrow(
      'SETTLEMENT_SCOPE_OR_SNAPSHOT',
    );
    expect(() => check({ ...old, snapshotAt: now - 120_001 })).toThrow(
      'SETTLEMENT_SCOPE_OR_SNAPSHOT',
    );
  });

  it('rejects stale and digest-mismatched plans', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    expect(() => validateHistoricalSettlementPlan(plan, approval, now + 60001)).toThrow(
      'SETTLEMENT_PLAN_STALE',
    );
    expect(() =>
      validateHistoricalSettlementPlan(plan, { ...approval, receiptHash: '0'.repeat(64) }, now),
    ).toThrow('SETTLEMENT_APPROVAL_MISMATCH');
  });

  it('rejects exposure and non-null economics even with a new digest', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const row = plan.rows[0];
    for (const changed of [
      { ...row, openPositions: 1 },
      { ...row, providerInstrument: 'GBPUSD' },
      { ...row, localOpenedAt: now - 700000 },
      {
        ...row,
        anchor: { ...row.anchor, economics: { ...row.anchor.economics, swap: '0' } },
      },
    ]) {
      const modified = { ...plan, rows: [changed] };
      expect(() =>
        validateHistoricalSettlementPlan(
          modified,
          { ...approval, receiptHash: historicalSettlementHash(modified) },
          now,
        ),
      ).toThrow('SETTLEMENT_');
    }
  });

  it('rejects incomplete commission evidence even when the receipt digest is recomputed', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const row = plan.rows[0];
    const page = row.dealPage.payload;
    if (!page || !Array.isArray(page.deal)) throw Error('invalid fixture');
    const deals = page.deal as Array<Record<string, unknown>>;
    const modified: HistoricalSettlementPlan = {
      ...plan,
      rows: [
        {
          ...row,
          dealPage: {
            ...row.dealPage,
            payload: { ...page, deal: [{ ...deals[0], commission: undefined }, deals[1]] },
          },
        },
      ],
    };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });

  it('rejects repeated trade/native evidence', () => {
    const { plan, approval, now } = historicalSettlementFixture();
    const modified = { ...plan, rows: [plan.rows[0], plan.rows[0]] };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, count: 2, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });
});

/** Build a complete synthetic plan row for an exception scenario. */
function scenarioRow(options: {
  tradeId: string;
  instrument: string;
  positionId: number;
  openingOrderId: number;
  openingDealId: number;
  closingDealId: number;
  closingOrderId: number;
  grossProfitCents: number;
  totalCommissionCents: number;
  swapCents: number;
  openingCommissionCents: number;
  closingCommissionCents: number;
  moneyDigits?: number;
  closeOrderType?: number;
  now: number;
}): HistoricalSettlementPlan['rows'][number] {
  const digits = options.moneyDigits ?? 2;
  const connectionId = randomUUID();
  const entryPrice = 1.1;
  const exitPrice = 1.2;
  const entryTimestamp = options.now - 900000;
  const closeTimestamp = options.now - 1000;
  const entry = {
    positionId: options.positionId,
    orderId: options.openingOrderId,
    dealId: options.openingDealId,
    symbolId: 30,
    tradeSide: 1,
    volume: 1000000,
    filledVolume: 1000000,
    dealStatus: 2,
    executionPrice: entryPrice,
    executionTimestamp: entryTimestamp,
    commission: options.openingCommissionCents,
    moneyDigits: digits,
  };
  const close = {
    ...entry,
    orderId: options.closingOrderId,
    dealId: options.closingDealId,
    tradeSide: 2,
    executionPrice: exitPrice,
    executionTimestamp: closeTimestamp,
    commission: options.closingCommissionCents,
    closePositionDetail: {
      closedVolume: 1000000,
      entryPrice,
      grossProfit: options.grossProfitCents,
      commission: options.totalCommissionCents,
      swap: options.swapCents,
      moneyDigits: digits,
      pnlConversionFee: 0,
    },
  };
  const opening = {
    positionId: options.positionId,
    orderId: options.openingOrderId,
    orderStatus: 2,
    orderType: 1,
    executedVolume: 1000000,
    executionPrice: entryPrice,
    tradeData: { symbolId: 30, tradeSide: 1 },
    utcLastUpdateTimestamp: entryTimestamp,
  };
  const closing = {
    ...opening,
    orderId: options.closingOrderId,
    orderType: options.closeOrderType ?? 1,
    closingOrder: true,
    executionPrice: exitPrice,
    tradeData: { symbolId: 30, tradeSide: 2 },
    utcLastUpdateTimestamp: closeTimestamp,
  };
  return {
    tradeId: options.tradeId,
    tradeVersion: '1',
    connectionId,
    accountVersion: '2',
    accountId: '3',
    currency: 'EUR',
    instrument: options.instrument,
    providerInstrument: options.instrument,
    symbolLotSizeCents: 10000000,
    snapshotAt: options.now - 100,
    openPositions: 0,
    workingOrders: 0,
    anchor: {
      positionId: options.positionId,
      openingOrderId: options.openingOrderId,
      symbolId: 30,
      openingSide: 1,
      volumeCents: 1000000,
      entryPrice: '1.1',
      observedAt: options.now,
      localClosedAt: options.now - 300000,
      economics: { exitPrice: null, realisedPnl: null, commission: null, swap: null },
    },
    localOpenedAt: options.now - 900000,
    historyFrom: options.now - 1000000,
    historyTo: options.now - 100,
    dealPage: {
      payloadType: 2180,
      payload: { ctidTraderAccountId: 3, hasMore: false, deal: [entry, close] },
    },
    orderPage: {
      payloadType: 2184,
      payload: {
        ctidTraderAccountId: 3,
        hasMore: false,
        order: [opening, closing],
      },
    },
  };
}

describe('2026-12-06 historical settlement exceptions — regression scenarios', () => {
  it('EURUSD retained-id exception: validates complete native identity and exact settlement economics', () => {
    // Synthetic reported economics: gross EUR 25.41, commission EUR -3.20,
    // swap EUR 0.00, net EUR 22.21. The per-deal commission split here is a
    // synthetic even split that sums EXACTLY to the reported total; the
    // real split is read from the native page at run time.
    const now = Date.now();
    const row = scenarioRow({
      tradeId: randomUUID(),
      instrument: 'EURUSD',
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: 5001, // synthetic: not part of the reviewed evidence
      openingDealId: EURUSD_EXCEPTION.openingDealId,
      closingDealId: EURUSD_EXCEPTION.closingDealId,
      closingOrderId: EURUSD_EXCEPTION.closingOrderId,
      grossProfitCents: EURUSD_EXCEPTION.grossProfitCents,
      totalCommissionCents: EURUSD_EXCEPTION.totalCommissionCents,
      swapCents: EURUSD_EXCEPTION.swapCents,
      openingCommissionCents: -160,
      closingCommissionCents: -160,
      now,
    });
    const plan: HistoricalSettlementPlan = {
      schema: 1,
      ownerId: randomUUID(),
      completedAt: now,
      rows: [row],
    };
    const [result] = validateHistoricalSettlementPlan(plan, {
      ownerId: plan.ownerId,
      receiptHash: historicalSettlementHash(plan),
      count: 1,
      revision: '2',
      token: randomUUID(),
    });
    expect(result.proof).toMatchObject({
      matched: true,
      closeKind: 'MARKET',
      providerOrderId: String(EURUSD_EXCEPTION.closingOrderId),
      providerDealId: String(EURUSD_EXCEPTION.closingDealId),
      providerEconomics: {
        realisedPnl: '25.41',
        commission: '-3.20',
        swap: '0.00',
      },
      commissionEvidence: {
        openingCommission: '-1.60',
        closingCommission: '-1.60',
        totalCommission: '-3.20',
      },
      missing: ['exitPrice', 'realisedPnl', 'commission', 'swap'],
      conflicting: [],
    });
    const { realisedPnl, commission, swap } = result.proof.providerEconomics;
    const net = ExactDecimal.parse(realisedPnl)
      .add(ExactDecimal.parse(commission))
      .add(ExactDecimal.parse(swap));
    expect(net.toString()).toBe('22.21');
  });

  it('EURUSD retained-id exception: refuses a per-deal commission split that does not sum to the native total', () => {
    const now = Date.now();
    const row = scenarioRow({
      tradeId: randomUUID(),
      instrument: 'EURUSD',
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: 5001,
      openingDealId: EURUSD_EXCEPTION.openingDealId,
      closingDealId: EURUSD_EXCEPTION.closingDealId,
      closingOrderId: EURUSD_EXCEPTION.closingOrderId,
      grossProfitCents: EURUSD_EXCEPTION.grossProfitCents,
      totalCommissionCents: EURUSD_EXCEPTION.totalCommissionCents,
      swapCents: EURUSD_EXCEPTION.swapCents,
      openingCommissionCents: -159, // -1.59 + -1.60 = -3.19 != -3.20
      closingCommissionCents: -160,
      now,
    });
    const plan: HistoricalSettlementPlan = {
      schema: 1,
      ownerId: randomUUID(),
      completedAt: now,
      rows: [row],
    };
    expect(() =>
      validateHistoricalSettlementPlan(plan, {
        ownerId: plan.ownerId,
        receiptHash: historicalSettlementHash(plan),
        count: 1,
        revision: '2',
        token: randomUUID(),
      }),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });

  it('USDJPY missing-id exceptions: a plan built from recovered position identities validates', () => {
    // Both USDJPY exceptions have a missing local position id and only an
    // opening reference. Scenario A: the reference IS the native opening
    // order id. Scenario B: the reference is the recovered position id
    // itself. The broker position identity was independently proven before
    // the plan was built (getDemoOpeningPositionRef); the opening order ids
    // and recovered position ids below are synthetic placeholders.
    const now = Date.now();
    const rows = [
      scenarioRow({
        tradeId: randomUUID(),
        instrument: 'USDJPY',
        positionId: 300600001,
        openingOrderId: USDJPY_EXCEPTION_REFERENCES[0],
        openingDealId: 381200402,
        closingDealId: 381200410,
        closingOrderId: 381200420,
        grossProfitCents: 620,
        totalCommissionCents: -140,
        swapCents: -5,
        openingCommissionCents: -70,
        closingCommissionCents: -70,
        now,
      }),
      scenarioRow({
        tradeId: randomUUID(),
        instrument: 'USDJPY',
        positionId: USDJPY_EXCEPTION_REFERENCES[1],
        openingOrderId: 381200502,
        openingDealId: 381200503,
        closingDealId: 381200510,
        closingOrderId: 381200520,
        grossProfitCents: -430,
        totalCommissionCents: -140,
        swapCents: 0,
        openingCommissionCents: -70,
        closingCommissionCents: -70,
        now,
      }),
    ];
    const plan: HistoricalSettlementPlan = {
      schema: 1,
      ownerId: randomUUID(),
      completedAt: now,
      rows,
    };
    const results = validateHistoricalSettlementPlan(plan, {
      ownerId: plan.ownerId,
      receiptHash: historicalSettlementHash(plan),
      count: 2,
      revision: '2',
      token: randomUUID(),
    });
    expect(results).toHaveLength(2);
    for (const { proof } of results) {
      expect(proof.matched).toBe(true);
      expect(proof.accountingWriteAuthorized).toBe(false);
    }
  });
});

describe('resolveHistoricalSettlementPositionIdentity — missing local position ids', () => {
  it('USDJPY scenario A: reference is the native opening order id, position id recovered from broker proof', () => {
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(USDJPY_EXCEPTION_REFERENCES[0]),
        provenPositionId: 300600001,
        nativeEntryOrderId: USDJPY_EXCEPTION_REFERENCES[0],
      }),
    ).toEqual({
      resolved: true,
      positionId: 300600001,
      openingOrderId: USDJPY_EXCEPTION_REFERENCES[0],
    });
  });

  it('USDJPY scenario B: the reference itself is the broker-proven position id', () => {
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(USDJPY_EXCEPTION_REFERENCES[1]),
        provenPositionId: USDJPY_EXCEPTION_REFERENCES[1],
        nativeEntryOrderId: 381200502,
      }),
    ).toEqual({
      resolved: true,
      positionId: USDJPY_EXCEPTION_REFERENCES[1],
      openingOrderId: 381200502,
    });
  });

  it('EURUSD scenario: local position id retained; reference may be the position id or the opening order id', () => {
    const nativeOpeningOrderId = 5001;
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: String(EURUSD_EXCEPTION.positionId),
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: nativeOpeningOrderId,
      }),
    ).toEqual({
      resolved: true,
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: nativeOpeningOrderId,
    });
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: String(EURUSD_EXCEPTION.positionId),
        localOpeningReference: String(nativeOpeningOrderId),
        provenPositionId: null,
        nativeEntryOrderId: nativeOpeningOrderId,
      }),
    ).toEqual({
      resolved: true,
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: nativeOpeningOrderId,
    });
  });

  it('refuses a missing position id that no broker proof recovered', () => {
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(USDJPY_EXCEPTION_REFERENCES[0]),
        provenPositionId: null,
        nativeEntryOrderId: USDJPY_EXCEPTION_REFERENCES[0],
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_POSITION_ID_UNPROVEN' });
  });

  it('refuses a reference that is neither the broker position id nor the native opening order id', () => {
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(USDJPY_EXCEPTION_REFERENCES[0]),
        provenPositionId: 300600001,
        nativeEntryOrderId: 381200410,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_REFERENCE_UNPROVEN' });
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: String(EURUSD_EXCEPTION.positionId),
        localOpeningReference: String(EURUSD_EXCEPTION.openingDealId),
        provenPositionId: null,
        nativeEntryOrderId: 5001,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_REFERENCE_UNPROVEN' });
  });

  it('refuses when the native entry order id is unavailable', () => {
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: String(EURUSD_EXCEPTION.positionId),
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: null,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' });
  });

  it('legacy NULL-position reference: a strictly position-scoped proof resolves the identity without any local position id', () => {
    // The actual EURUSD-shaped record: external_position_id NULL while
    // external_order_id retains the broker POSITION reference. The adapter
    // proved the candidate from the position's OWN strictly position-scoped
    // authenticated pages (DealListByPositionId / OrderListByPositionId);
    // the proof must agree with the planner's independent read on BOTH
    // native ids, and the retained reference is accepted only as the proven
    // position id or the proven native opening order id. Synthetic ids.
    const proof = { positionId: EURUSD_EXCEPTION.positionId, openingOrderId: 5001 };
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: 5001,
        positionScopedProof: proof,
      }),
    ).toEqual({
      resolved: true,
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: 5001,
    });
    // The reference may equally be the proven native opening order id.
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: '5001',
        provenPositionId: null,
        nativeEntryOrderId: 5001,
        positionScopedProof: proof,
      }),
    ).toEqual({
      resolved: true,
      positionId: EURUSD_EXCEPTION.positionId,
      openingOrderId: 5001,
    });
  });

  it('refuses the legacy NULL-position reference without a proof — a malformed proof object is no proof at all', () => {
    // Without any proof the decision stays OPENING_POSITION_ID_UNPROVEN —
    // exactly the fail-closed state the retained reference alone can never
    // overcome.
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: 5001,
        positionScopedProof: null,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_POSITION_ID_UNPROVEN' });
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: 5001,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_POSITION_ID_UNPROVEN' });
    // A malformed proof object is treated as no proof at all — never as
    // identity.
    for (const malformed of [
      undefined,
      'proof',
      {},
      { positionId: EURUSD_EXCEPTION.positionId },
      { openingOrderId: 5001 },
      { positionId: 0, openingOrderId: 5001 },
      { positionId: EURUSD_EXCEPTION.positionId, openingOrderId: 0 },
      { positionId: String(EURUSD_EXCEPTION.positionId), openingOrderId: 5001 },
      { positionId: EURUSD_EXCEPTION.positionId, openingOrderId: 5001.5 },
    ] as unknown as HistoricalSettlementPositionScopedProof[]) {
      expect(
        resolveHistoricalSettlementPositionIdentity({
          localPositionId: null,
          localOpeningReference: String(EURUSD_EXCEPTION.positionId),
          provenPositionId: null,
          nativeEntryOrderId: 5001,
          positionScopedProof: malformed,
        }),
      ).toEqual({ resolved: false, reason: 'OPENING_POSITION_ID_UNPROVEN' });
    }
  });

  it('refuses a position-scoped proof that disagrees with the independent reads on either native id', () => {
    const proof = { positionId: EURUSD_EXCEPTION.positionId, openingOrderId: 5001 };
    // The proof's position id disagrees with the planner's independently
    // recovered position id.
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: 300600001,
        nativeEntryOrderId: 5001,
        positionScopedProof: proof,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' });
    // The proof's position id disagrees with the retained local position id.
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: String(300600001),
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: 5001,
        positionScopedProof: proof,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' });
    // The proof's opening order id disagrees with the planner's own
    // position-scoped entry-deal read.
    expect(
      resolveHistoricalSettlementPositionIdentity({
        localPositionId: null,
        localOpeningReference: String(EURUSD_EXCEPTION.positionId),
        provenPositionId: null,
        nativeEntryOrderId: 5002,
        positionScopedProof: proof,
      }),
    ).toEqual({ resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' });
  });
});
