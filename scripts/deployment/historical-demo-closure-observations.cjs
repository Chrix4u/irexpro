"use strict";

// Repository-side maintenance transaction core. Not a CLI. No broker orders,
// no fill booking, no financial rewrites, no fence release, no activation.
// A qualified operator must supply independently reviewed private evidence.
//
// Two operations, both strictly offline under the maintenance admission fence:
//   1. recordClosureObservations — append-only authenticated broker closure
//      evidence (classification PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN).
//   2. disposeObservedHistoricalOrders — the legitimate terminal disposition
//      for those same observed orders: status PROVIDER_CLOSED_UNATTRIBUTED.
//      NO local fill is ever recorded (filled_quantity stays 0, avg_fill_price
//      and provider identifiers stay NULL); the evidence lives only in the
//      append-only observation ledger that references the order.
const assert = require("node:assert/strict");
const {
  validatePlan,
  verifyLockedPlan,
} = require("./native-demo-repair-transaction.cjs");

const CLASSIFICATION = "PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN";
const DISPOSITION_STATUS = "PROVIDER_CLOSED_UNATTRIBUTED";

async function recordClosureObservations(runner, plan, approval) {
  assert.ok(runner?.isTransactionActive, "OUTER_TRANSACTION_REQUIRED");
  const candidates = validatePlan(plan, approval);
  const m = runner.manager;
  await verifyLockedPlan(m, plan, approval, candidates);
  await m.query(
    "LOCK TABLE trading.historical_demo_closure_observations IN SHARE ROW EXCLUSIVE MODE",
  );
  const snapshots = new Map(plan.accounts.map((a) => [a.connectionId, a]));
  for (const row of candidates) {
    const p = row.proof;
    const s = row.scope;
    const result = await m.query(
      `INSERT INTO trading.historical_demo_closure_observations
        (order_id,trade_id,user_id,broker_connection_id,native_position_id,
         native_order_id,native_deal_id,classification,quantity,price,
         broker_executed_at,native_snapshot_at,account_identity_sha256,
         plan_sha256,receipt_sha256,maintenance_revision)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::numeric,$10::numeric,
         $11,$12,$13,$14,$15,$16::bigint)
       RETURNING order_id::text`,
      [
        row.orderId,
        row.tradeId,
        s.ownerId,
        row.connectionId,
        p.positionRef,
        p.orderId,
        p.dealId,
        CLASSIFICATION,
        p.quantity,
        p.price,
        new Date(p.nativeMarketClose.executedAt),
        snapshots.get(row.connectionId).finalSnapshotAt,
        s.accountIdentitySha256,
        approval.hash,
        approval.receiptHash,
        approval.revision,
      ],
    );
    assert.equal(result.length, 1, "CLOSURE_OBSERVATION_NOT_RECORDED");
    assert.equal(result[0].order_id, row.orderId, "CLOSURE_OBSERVATION_SCOPE");
  }
  const [readback] = await m.query(
    `SELECT count(*)::int AS n
      FROM trading.historical_demo_closure_observations r
      JOIN trading.orders o ON o.id=r.order_id AND o.trade_id=r.trade_id
        AND o.user_id=r.user_id AND o.broker_connection_id=r.broker_connection_id
      JOIN trading.trades t ON t.id=r.trade_id AND t.user_id=r.user_id
        AND t.broker_connection_id=r.broker_connection_id
      WHERE r.order_id=ANY($1::uuid[]) AND r.classification=$2
        AND r.receipt_sha256=$3 AND r.maintenance_revision=$4::bigint
        AND o.status='RECONCILIATION_PENDING' AND o.filled_quantity=0
        AND o.avg_fill_price IS NULL AND o.provider_order_id IS NULL
        AND o.provider_deal_id IS NULL AND o.provider_position_id IS NULL
        AND t.status='CLOSED'
        AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)`,
    [
      candidates.map((r) => r.orderId),
      CLASSIFICATION,
      approval.receiptHash,
      approval.revision,
    ],
  );
  assert.equal(readback.n, candidates.length, "CLOSURE_OBSERVATION_READBACK");
  validatePlan(plan, approval);
  return {
    recorded: candidates.length,
    unproven: plan.rows.length - candidates.length,
    localRequestAttribution: "UNPROVEN",
    localOrderStatusChanged: false,
    financialRecordsChanged: false,
    tradingAuthorityChanged: false,
  };
}

/**
 * Terminal disposition of the observed historical orders. Runs in the SAME
 * transaction, AFTER recordClosureObservations and the historical
 * settlements: an order may only be dispositioned when its authenticated
 * closure observation (this maintenance revision + receipt hash) exists,
 * it is still RECONCILIATION_PENDING with its verified row version, and it
 * carries no local fill of any grade. The disposition records no fill; it
 * changes only the terminal status and finalization timestamp.
 */
async function disposeObservedHistoricalOrders(runner, plan, approval) {
  assert.ok(runner?.isTransactionActive, "OUTER_TRANSACTION_REQUIRED");
  const candidates = validatePlan(plan, approval);
  assert.ok(candidates.length > 0, "NO_OBSERVED_ORDERS_TO_DISPOSITION");
  const m = runner.manager;
  const expected = JSON.stringify(
    candidates.map((r) => ({
      orderId: r.orderId,
      version: r.scope.orderVersion,
    })),
  );
  const [updated] = await m.query(
    `WITH disposed AS (
       UPDATE trading.orders o SET
         status=$5, finalized_at=clock_timestamp(), updated_at=clock_timestamp()
       FROM jsonb_to_recordset($6::jsonb) AS e("orderId" uuid, "version" text),
            trading.historical_demo_closure_observations r
       WHERE o.id=e."orderId" AND o.xmin::text=e."version"
         AND r.order_id=o.id AND r.trade_id=o.trade_id
         AND r.user_id=o.user_id AND r.broker_connection_id=o.broker_connection_id
         AND r.classification=$1 AND r.receipt_sha256=$2 AND r.maintenance_revision=$3::bigint
         AND o.status='RECONCILIATION_PENDING' AND o.filled_quantity=0
         AND o.avg_fill_price IS NULL AND o.provider_order_id IS NULL
         AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
         AND o.id=ANY($4::uuid[])
         AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)
       RETURNING o.id)
     SELECT count(*)::int AS n FROM disposed`,
    [
      CLASSIFICATION,
      approval.receiptHash,
      approval.revision,
      candidates.map((r) => r.orderId),
      DISPOSITION_STATUS,
      expected,
    ],
  );
  assert.equal(updated.n, candidates.length, "DISPOSITION_PREMISE_CHANGED");
  // Readback: exactly the candidates are dispositioned, every one still
  // carries zero fill state, and the preserved exception cohort is exactly
  // the non-candidate rows of the plan.
  const [post] = await m.query(
    `SELECT
      (SELECT count(*)::int FROM trading.orders WHERE status=$1) AS disposed_total,
      (SELECT count(*)::int FROM trading.orders o
        WHERE o.status=$1 AND (o.filled_quantity<>0 OR o.avg_fill_price IS NOT NULL
          OR o.provider_order_id IS NOT NULL OR o.provider_position_id IS NOT NULL
          OR o.provider_deal_id IS NOT NULL)) AS disposed_with_fill_state,
      (SELECT count(*)::int FROM trading.orders o
        WHERE o.status=$1 AND NOT EXISTS (
          SELECT 1 FROM trading.historical_demo_closure_observations r
          WHERE r.order_id=o.id AND r.classification=$2
            AND r.receipt_sha256=$3 AND r.maintenance_revision=$4::bigint)) AS disposed_without_observation,
      (SELECT count(*)::int FROM trading.orders o
        WHERE o.status=$1 AND EXISTS (
          SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)) AS disposed_with_fill_evidence,
      (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') AS remaining_pending`,
    [
      DISPOSITION_STATUS,
      CLASSIFICATION,
      approval.receiptHash,
      approval.revision,
    ],
  );
  assert.equal(
    post.disposed_total,
    candidates.length,
    "DISPOSITION_TOTAL_CHANGED",
  );
  assert.equal(
    post.disposed_with_fill_state,
    0,
    "DISPOSITION_RECORDED_FILL_STATE",
  );
  assert.equal(
    post.disposed_without_observation,
    0,
    "DISPOSITION_WITHOUT_OBSERVATION",
  );
  assert.equal(
    post.disposed_with_fill_evidence,
    0,
    "DISPOSITION_WITH_FILL_EVIDENCE",
  );
  assert.equal(
    post.remaining_pending,
    plan.rows.length - candidates.length,
    "EXCEPTION_COHORT_CHANGED",
  );
  validatePlan(plan, approval);
  return {
    dispositioned: candidates.length,
    status: DISPOSITION_STATUS,
    localFillsRecorded: 0,
    localRequestAttribution: "UNPROVEN",
  };
}
module.exports = {
  CLASSIFICATION,
  DISPOSITION_STATUS,
  recordClosureObservations,
  disposeObservedHistoricalOrders,
};
