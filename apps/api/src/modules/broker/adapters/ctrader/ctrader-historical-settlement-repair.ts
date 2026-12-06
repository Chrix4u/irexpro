import { createHash } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import {
  HistoricalPositionAnchor,
  inspectHistoricalPositionSettlement,
} from './ctrader-historical-position-settlement';

import { CtraderMessageEnvelope } from './ctrader-message-types';
import { validatePositionHistoryPage } from './ctrader-position-history';

export interface HistoricalSettlementRow {
  tradeId: string;
  tradeVersion: string;
  connectionId: string;
  accountVersion: string;
  accountId: string;
  currency: string;
  instrument: string;
  providerInstrument: string;
  symbolLotSizeCents: number;
  snapshotAt: number;
  openPositions: number;
  workingOrders: number;
  anchor: HistoricalPositionAnchor;
  localOpenedAt: number;
  historyFrom: number;
  historyTo: number;
  dealPage: CtraderMessageEnvelope;
  orderPage: CtraderMessageEnvelope;
}

export interface HistoricalSettlementPlan {
  schema: 1;
  ownerId: string;
  completedAt: number;
  rows: readonly HistoricalSettlementRow[];
}

export interface HistoricalSettlementApproval {
  receiptHash: string;
  count: number;
  revision: string;
  token: string;
  ownerId: string;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const positive = /^[1-9][0-9]*$/;
const sha = /^[a-f0-9]{64}$/;
const normalize = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

export const historicalSettlementHash = (plan: HistoricalSettlementPlan): string =>
  createHash('sha256').update(JSON.stringify(plan)).digest('hex');

const strictPositiveId = /^[1-9][0-9]*$/;

/**
 * A strictly position-scoped identity proof (adapter
 * `proveDemoPositionScopedIdentity`): both native ids proven from the
 * position's OWN authenticated DealListByPositionId / OrderListByPositionId
 * pages under complete-page discipline. Malformed shapes are treated as no
 * proof at all — never as identity.
 */
export interface HistoricalSettlementPositionScopedProof {
  positionId: number;
  openingOrderId: number;
}

/**
 * Resolve the broker position identity for a NULL-only settlement target
 * whose LOCAL position id may be missing.
 *
 * Inputs are independently proven by the caller before this pure decision:
 * - `localPositionId` / `localOpeningReference` come from the read-only
 *   cohort snapshot of the local trade row;
 * - `provenPositionId` may only be supplied when it was recovered from the
 *   broker's own authenticated complete opening-deal page (the adapter's
 *   getDemoOpeningPositionRef proof), never guessed or operator-asserted;
 * - `nativeEntryOrderId` is the native opening ORDER id carried by the
 *   position-scoped entry deal (the planner's own independent read);
 * - `positionScopedProof` may only be supplied when the retained reference
 *   was proven as a CANDIDATE from the position's OWN strictly
 *   position-scoped authenticated pages (adapter
 *   proveDemoPositionScopedIdentity). It must AGREE with the caller's other
 *   independent reads on BOTH native ids (position id and opening order id)
 *   — two sources of truth can never disagree; a disagreement is an
 *   incomplete evidence state, never a choice between sources. A malformed
 *   proof object is treated as no proof at all.
 *
 * The local opening reference must equal the broker position id OR the
 * native opening order id — exactly the premise the correction transaction
 * itself enforces (`t.external_order_id IN (positionId, openingOrderId)`).
 * Nothing here authorizes an accounting write or weakens the anchor proof.
 */
export function resolveHistoricalSettlementPositionIdentity(input: {
  localPositionId: string | null;
  localOpeningReference: string | null;
  provenPositionId: number | null;
  nativeEntryOrderId: number | null;
  positionScopedProof?: HistoricalSettlementPositionScopedProof | null;
}):
  | { resolved: true; positionId: number; openingOrderId: number }
  | {
      resolved: false;
      reason:
        | 'OPENING_POSITION_ID_UNPROVEN'
        | 'OPENING_EVIDENCE_INCOMPLETE'
        | 'OPENING_REFERENCE_UNPROVEN';
    } {
  const localPositionId =
    input.localPositionId != null && strictPositiveId.test(input.localPositionId)
      ? Number(input.localPositionId)
      : null;
  const proven =
    input.provenPositionId != null &&
    Number.isSafeInteger(input.provenPositionId) &&
    input.provenPositionId > 0
      ? input.provenPositionId
      : null;
  const scoped =
    input.positionScopedProof != null &&
    Number.isSafeInteger(input.positionScopedProof.positionId) &&
    input.positionScopedProof.positionId > 0 &&
    Number.isSafeInteger(input.positionScopedProof.openingOrderId) &&
    input.positionScopedProof.openingOrderId > 0
      ? input.positionScopedProof
      : null;
  // The scoped proof must agree with every OTHER independent read on BOTH
  // native ids; any disagreement refuses the target (evidence incomplete).
  if (scoped) {
    if (localPositionId != null && localPositionId !== scoped.positionId) {
      return { resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' };
    }
    if (proven != null && proven !== scoped.positionId) {
      return { resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' };
    }
    if (
      input.nativeEntryOrderId != null &&
      Number.isSafeInteger(input.nativeEntryOrderId) &&
      input.nativeEntryOrderId > 0 &&
      input.nativeEntryOrderId !== scoped.openingOrderId
    ) {
      return { resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' };
    }
  }
  const positionId = localPositionId ?? scoped?.positionId ?? proven;
  if (positionId == null) {
    return { resolved: false, reason: 'OPENING_POSITION_ID_UNPROVEN' };
  }
  if (
    input.nativeEntryOrderId == null ||
    !Number.isSafeInteger(input.nativeEntryOrderId) ||
    input.nativeEntryOrderId <= 0
  ) {
    return { resolved: false, reason: 'OPENING_EVIDENCE_INCOMPLETE' };
  }
  const openingOrderId = scoped ? scoped.openingOrderId : input.nativeEntryOrderId;
  const reference =
    input.localOpeningReference != null && strictPositiveId.test(input.localOpeningReference)
      ? Number(input.localOpeningReference)
      : null;
  if (reference !== positionId && reference !== openingOrderId) {
    return { resolved: false, reason: 'OPENING_REFERENCE_UNPROVEN' };
  }
  return { resolved: true, positionId, openingOrderId };
}

function requireProof(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}

/** Pure validation; an exact digest is necessary, not independent authorization. */
export function validateHistoricalSettlementPlan(
  plan: HistoricalSettlementPlan,
  approval: HistoricalSettlementApproval,
  now = Date.now(),
) {
  requireProof(
    plan.schema === 1 &&
      uuid.test(plan.ownerId) &&
      approval.ownerId === plan.ownerId &&
      uuid.test(approval.token) &&
      positive.test(approval.revision) &&
      sha.test(approval.receiptHash) &&
      historicalSettlementHash(plan) === approval.receiptHash &&
      Number.isSafeInteger(approval.count) &&
      plan.rows.length === approval.count &&
      approval.count > 0 &&
      approval.count <= 20,
    'SETTLEMENT_APPROVAL_MISMATCH',
  );
  requireProof(
    Number.isSafeInteger(plan.completedAt) &&
      now >= plan.completedAt &&
      now - plan.completedAt <= 60_000,
    'SETTLEMENT_PLAN_STALE',
  );
  const trades = new Set<string>();
  const positions = new Set<string>();
  const deals = new Set<string>();
  const orders = new Set<string>();
  return plan.rows.map((row) => {
    requireProof(
      uuid.test(row.tradeId) &&
        uuid.test(row.connectionId) &&
        positive.test(row.tradeVersion) &&
        positive.test(row.accountVersion) &&
        positive.test(row.accountId) &&
        /^[A-Z]{3}$/.test(row.currency) &&
        normalize(row.instrument).length > 0 &&
        normalize(row.instrument) === normalize(row.providerInstrument) &&
        Number.isSafeInteger(row.symbolLotSizeCents) &&
        row.symbolLotSizeCents > 0 &&
        Number.isSafeInteger(row.snapshotAt) &&
        row.snapshotAt <= plan.completedAt &&
        plan.completedAt - row.snapshotAt <= 120_000 &&
        row.openPositions === 0 &&
        row.workingOrders === 0 &&
        Number.isSafeInteger(row.localOpenedAt) &&
        row.localOpenedAt > 0 &&
        row.localOpenedAt <= row.anchor.localClosedAt &&
        row.historyFrom <= row.localOpenedAt - 60_000 &&
        row.historyTo >= row.anchor.localClosedAt &&
        row.historyTo <= row.snapshotAt &&
        row.snapshotAt - row.historyTo <= 60_000 &&
        row.anchor.observedAt >= row.snapshotAt &&
        row.anchor.observedAt <= plan.completedAt,
      'SETTLEMENT_SCOPE_OR_SNAPSHOT',
    );
    const scope = {
      accountId: Number(row.accountId),
      positionId: row.anchor.positionId,
      fromTimestamp: row.historyFrom,
      toTimestamp: row.historyTo,
    };
    const nativeDeals = validatePositionHistoryPage('deal', scope, row.dealPage);
    const nativeOrders = validatePositionHistoryPage('order', scope, row.orderPage);
    const entry = nativeDeals.find((deal) => deal.closePositionDetail == null);
    requireProof(
      entry &&
        typeof entry.executionTimestamp === 'number' &&
        Math.abs(entry.executionTimestamp - row.localOpenedAt) <= 60_000,
      'SETTLEMENT_ENTRY_TIME_UNPROVEN',
    );
    const proof = inspectHistoricalPositionSettlement(row.anchor, nativeDeals, nativeOrders);
    requireProof(
      proof.matched &&
        proof.closeKind !== 'OTHER' &&
        proof.missing.length === 4 &&
        proof.conflicting.length === 0 &&
        ExactDecimal.tryParse(proof.conversionFee)?.eq(ExactDecimal.ZERO) &&
        !trades.has(row.tradeId) &&
        !positions.has(row.connectionId + ':' + row.anchor.positionId) &&
        !deals.has(row.connectionId + ':' + proof.providerDealId) &&
        !orders.has(row.connectionId + ':' + proof.providerOrderId),
      'SETTLEMENT_NOT_UNIQUE_NULL_ONLY',
    );
    trades.add(row.tradeId);
    positions.add(row.connectionId + ':' + row.anchor.positionId);
    deals.add(row.connectionId + ':' + proof.providerDealId);
    orders.add(row.connectionId + ':' + proof.providerOrderId);
    return { row, proof };
  });
}

/**
 * Offline transaction core, deliberately not wired to a live service or CLI.
 * Caller must independently verify private native history, authenticated DEMO
 * account/position identity, complete costs and actual worker/ingress drain.
 * No orders, broker state, balances, trading authority or timestamps are changed.
 */
export async function applyHistoricalDemoSettlement(
  ds: DataSource,
  plan: HistoricalSettlementPlan,
  approval: HistoricalSettlementApproval,
  outerRunner?: QueryRunner,
): Promise<{ corrected: number }> {
  const candidates = validateHistoricalSettlementPlan(plan, approval);
  const ownsTransaction = !outerRunner;
  const runner = outerRunner ?? ds.createQueryRunner();
  try {
    if (ownsTransaction) {
      await runner.connect();
      await runner.startTransaction('READ COMMITTED');
    } else {
      requireProof(runner.isTransactionActive, 'SETTLEMENT_OUTER_TRANSACTION_REQUIRED');
    }
    const m = runner.manager;
    await m.query("SET LOCAL lock_timeout='2s'");
    await m.query("SET LOCAL statement_timeout='15s'");
    const fence = await m.query(
      'SELECT id FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 FOR SHARE',
      [approval.revision, approval.token],
    );
    requireProof(fence.length === 1, 'SETTLEMENT_FENCE_NOT_OWNED');
    await m.query(`LOCK TABLE broker.broker_connections, trading.trading_sessions,
      trading.trades, trading.orders, trading.risk_grants, trading.execution_confirmations,
      trading.order_fill_evidence, trading.historical_demo_settlement_receipts IN SHARE ROW EXCLUSIVE MODE`);
    const [drain] = await m.query(`
      SELECT
        (SELECT count(*)::int FROM trading.trading_sessions WHERE status<>'ENDED') sessions,
        (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) trades,
        (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) orders,
        (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) grants,
        (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) confirmations
    `);
    requireProof(drain && Object.values(drain).every((n) => n === 0), 'SETTLEMENT_NOT_DRAINED');
    for (const { row, proof } of candidates) {
      const values = [
        row.tradeId,
        plan.ownerId,
        row.connectionId,
        row.tradeVersion,
        row.accountVersion,
        row.accountId,
        row.currency,
        row.instrument,
        row.anchor.entryPrice,
        row.anchor.volumeCents,
        row.symbolLotSizeCents,
        String(row.anchor.positionId),
        String(row.anchor.openingOrderId),
        row.anchor.openingSide === 1 ? 'BUY' : 'SELL',
        row.anchor.localClosedAt,
        proof.providerEconomics.exitPrice,
        proof.providerEconomics.realisedPnl,
        proof.providerEconomics.commission,
        proof.providerEconomics.swap,
        proof.providerOrderId,
        proof.providerDealId,
        new Date(proof.brokerExecutedAt),
        proof.closeKind,
        approval.receiptHash,
        approval.revision,
        JSON.stringify({
          ...proof.providerEconomics,
          commissionEvidence: proof.commissionEvidence,
        }),
        row.localOpenedAt,
      ];
      const result = await m.query(
        `WITH corrected AS (
          UPDATE trading.trades t SET exit_price=$16::numeric, realised_pnl=$17::numeric,
            commission=$18::numeric, swap=$19::numeric, updated_at=clock_timestamp()
          FROM broker.broker_connections b
          WHERE t.id=$1 AND t.user_id=$2 AND t.broker_connection_id=$3 AND t.xmin::text=$4
            AND b.id=t.broker_connection_id AND b.user_id=t.user_id AND b.xmin::text=$5
            AND b.account_id=$6 AND b.account_currency=$7 AND b.account_type='DEMO'
            AND b.broker_id IN ('ctrader','pepperstone-ctrader') AND b.status='CONNECTED'
            AND b.deleted_at IS NULL AND t.account_currency=$7 AND t.instrument=$8
            AND t.status='CLOSED' AND t.fill_price=$9::numeric
            AND t.lot_size*$11::numeric=$10::numeric
            AND (t.external_position_id IS NULL OR t.external_position_id=$12)
            AND t.external_order_id IN ($12,$13) AND t.direction=$14
            AND floor(extract(epoch FROM t.closed_at)*1000)=$15::numeric
            AND floor(extract(epoch FROM t.opened_at)*1000)=$27::numeric
            AND t.exit_price IS NULL AND t.realised_pnl IS NULL AND t.commission IS NULL AND t.swap IS NULL
            AND EXISTS (SELECT 1 FROM trading.orders o WHERE o.trade_id=t.id
              AND o.user_id=t.user_id AND o.broker_connection_id=t.broker_connection_id
              AND o.status='RECONCILIATION_PENDING')
            AND NOT EXISTS (SELECT 1 FROM trading.trades x WHERE x.id<>t.id
              AND x.broker_connection_id=t.broker_connection_id AND
              (x.external_position_id=$12 OR x.external_order_id IN ($12,$13)))
            AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f JOIN trading.orders o ON o.id=f.order_id
              WHERE f.broker_connection_id=t.broker_connection_id AND o.trade_id IS DISTINCT FROM t.id
              AND (f.provider_deal_id=$21 OR f.provider_order_id=$20))
            AND NOT EXISTS (SELECT 1 FROM trading.orders o WHERE o.broker_connection_id=t.broker_connection_id
              AND o.trade_id IS DISTINCT FROM t.id AND (o.provider_order_id=$20 OR o.provider_deal_id=$21))
          RETURNING t.id,t.user_id,t.broker_connection_id,t.closed_at,t.exit_price,t.realised_pnl,t.commission,t.swap
        ), recorded AS (
          INSERT INTO trading.historical_demo_settlement_receipts
            (trade_id,user_id,broker_connection_id,native_position_id,native_order_id,native_deal_id,
              local_closed_at,broker_executed_at,close_kind,receipt_hash,maintenance_revision,economics)
          SELECT id,user_id,broker_connection_id,$12,$20,$21,closed_at,$22,$23,$24,$25::bigint,$26::jsonb
          FROM corrected WHERE exit_price=$16::numeric AND realised_pnl=$17::numeric
            AND commission=$18::numeric AND swap=$19::numeric RETURNING trade_id
        ) SELECT trade_id::text FROM recorded`,
        values,
      );
      requireProof(
        result.length === 1 && result[0].trade_id === row.tradeId,
        'SETTLEMENT_PREMISE_CHANGED',
      );
    }
    validateHistoricalSettlementPlan(plan, approval);
    if (ownsTransaction) await runner.commitTransaction();
    return { corrected: candidates.length };
  } catch (error) {
    if (ownsTransaction && runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    if (ownsTransaction) await runner.release();
  }
}
