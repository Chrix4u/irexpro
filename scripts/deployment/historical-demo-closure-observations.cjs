"use strict";

// Repository-side maintenance transaction core. Not a CLI. No broker orders,
// local order mutations, financial writes, fence release, or activation.
// A qualified operator must supply independently reviewed private evidence.
const assert = require("node:assert/strict");
const { validatePlan, verifyLockedPlan } = require("./native-demo-repair-transaction.cjs");

const CLASSIFICATION = "PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN";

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
    [candidates.map((r) => r.orderId), CLASSIFICATION, approval.receiptHash, approval.revision],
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
module.exports = { CLASSIFICATION, recordClosureObservations };
