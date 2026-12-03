"use strict";

// Transaction core only: no production CLI, credentials, provider access,
// or automatic activation. Caller must be an independently reviewed
// maintenance operator, holding the exact admission fence and supplying
// a freshly generated private native plan. Exercise on synthetic fixtures
// before operational approval. Never infer an unproven close-order fill.
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = /^[a-f0-9]{64}$/;
const integer = /^[1-9][0-9]*$/;
const fields = [
  "id",
  "user_id",
  "broker_id",
  "account_id",
  "account_currency",
  "account_type",
  "provider_broker_identity",
  "credential_generation",
  "credential_status",
  "authorization_status",
  "status",
  "deleted_at",
  "encrypted_credentials",
  "credential_iv",
  "credential_tag",
  "encryption_key_id",
];
const digest = (value) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const identity = (row) => {
  assert.ok(
    row && fields.every((k) => Object.hasOwn(row, k)),
    "ACCOUNT_IDENTITY_INCOMPLETE",
  );
  return digest(fields.map((k) => row[k]));
};
const validAge = (value, now, max) => {
  const age = now - Date.parse(value);
  return Number.isFinite(age) && age >= 0 && age <= max;
};
function validatePlan(plan, approved, now = Date.now()) {
  assert.ok(
    plan?.schema === 5 && plan.readOnly === true,
    "PRIVATE_PLAN_SCHEMA",
  );
  assert.ok(
    approved &&
      hash.test(approved.hash ?? "") &&
      hash.test(approved.receiptHash ?? "") &&
      integer.test(approved.revision ?? "") &&
      uuid.test(approved.token ?? "") &&
      uuid.test(approved.ownerId ?? "") &&
      Number.isSafeInteger(approved.count) &&
      approved.count > 0,
    "EXACT_MAINTENANCE_APPROVAL_REQUIRED",
  );
  assert.ok(
    Array.isArray(plan.rows) &&
      plan.rows.length === plan.cohort &&
      plan.cohort <= 1000,
    "PLAN_COHORT",
  );
  assert.ok(
    validAge(plan.completedAt, now, 60000) &&
      validAge(plan.currentIdentityAndVersionsVerifiedAt, now, 60000),
    "PLAN_EXPIRED",
  );
  assert.ok(
    Array.isArray(plan.accounts) &&
      plan.accounts.length > 0 &&
      plan.accounts.every(
        (a) =>
          a.verified === true &&
          !a.failure &&
          a.openPositions === 0 &&
          a.workingOrders === 0 &&
          a.incompleteWindows === 0 &&
          Number.isSafeInteger(a.completeWindows) &&
          a.completeWindows > 0 &&
          validAge(a.finalSnapshotAt, now, 180000),
      ),
    "INCOMPLETE_NATIVE_SNAPSHOT",
  );
  const snapshots = new Map();
  const verifiedAt = Date.parse(plan.currentIdentityAndVersionsVerifiedAt);
  assert.ok(verifiedAt <= Date.parse(plan.completedAt), "RECEIPT_CHRONOLOGY");
  for (const account of plan.accounts) {
    assert.ok(
      typeof account.connectionId === "string" &&
        uuid.test(account.connectionId) &&
        account.connectionId === account.connectionId.toLowerCase() &&
        typeof account.accountIdentitySha256 === "string" &&
        hash.test(account.accountIdentitySha256) &&
        Number.isSafeInteger(account.cohort) &&
        account.cohort >= 0 &&
        Date.parse(account.finalSnapshotAt) <= verifiedAt &&
        !snapshots.has(account.connectionId),
      "ACCOUNT_SNAPSHOT_SCOPE",
    );
    snapshots.set(account.connectionId, account);
  }
  for (const row of plan.rows) {
    assert.ok(snapshots.has(row.connectionId), "ACCOUNT_SNAPSHOT_MISSING");
  }
  for (const account of snapshots.values()) {
    assert.equal(
      plan.rows.filter((r) => r.connectionId === account.connectionId).length,
      account.cohort,
      "ACCOUNT_COHORT_MISMATCH",
    );
  }
  const candidates = plan.rows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  assert.equal(candidates.length, approved.count, "APPROVED_COUNT_CHANGED");
  assert.equal(
    plan.currentIdentityAndVersionsVerifiedCount,
    candidates.length,
    "UNVERIFIED_VERSIONS",
  );
  assert.equal(digest(candidates), approved.hash, "APPROVED_DIGEST_CHANGED");
  assert.equal(plan.planSha256, approved.hash, "PLAN_DIGEST_CHANGED");
  assert.equal(digest(plan), approved.receiptHash, "FULL_RECEIPT_CHANGED");
  assert.equal(
    new Set(plan.rows.map((r) => r.orderId)).size,
    plan.rows.length,
    "DUPLICATE_ORDER",
  );
  for (const r of plan.rows)
    assert.ok(
      uuid.test(r.orderId) && uuid.test(r.tradeId) && uuid.test(r.connectionId),
      "INVALID_ROW_SCOPE",
    );
  assert.equal(
    new Set(candidates.map((r) => r.tradeId)).size,
    candidates.length,
    "DUPLICATE_TRADE",
  );
  for (const k of ["dealId", "orderId", "positionRef"]) {
    assert.equal(
      new Set(candidates.map((r) => r.connectionId + ":" + r.proof?.[k])).size,
      candidates.length,
      "DUPLICATE_NATIVE_IDENTITY",
    );
  }
  for (const r of candidates) {
    const p = r.proof,
      s = r.scope;
    assert.ok(
      p?.matched === true &&
        ["dealId", "orderId", "positionRef"].every(
          (k) => typeof p[k] === "string" && integer.test(p[k]),
        ) &&
        typeof p.quantity === "string" &&
        /^\d+(\.\d{1,4})?$/.test(p.quantity) &&
        Number(p.quantity) > 0 &&
        typeof p.price === "string" &&
        /^\d+(\.\d{1,8})?$/.test(p.price) &&
        Number(p.price) > 0,
      "INVALID_FILL",
    );
    const native = p.nativeMarketClose;
    assert.ok(
      native?.accountId === s?.accountId &&
        native.orderId === p.orderId &&
        native.dealId === p.dealId &&
        native.positionRef === p.positionRef &&
        native.orderType === 1 &&
        native.orderStatus === 2 &&
        native.closingOrder === true &&
        native.dealStatus === 2 &&
        Number.isSafeInteger(native.volume) &&
        native.volume > 0 &&
        native.volume === native.executedVolume &&
        native.volume === native.closedVolume &&
        native.price === p.price &&
        Number.isSafeInteger(native.executedAt) &&
        native.executedAt > 0 &&
        native.executedAt <= Date.parse(plan.completedAt),
      "NATIVE_MARKET_CLOSE_UNPROVEN",
    );
    assert.ok(
      s?.ownerId === approved.ownerId &&
        hash.test(s.accountIdentitySha256 ?? "") &&
        s.accountIdentitySha256 ===
          snapshots.get(r.connectionId).accountIdentitySha256 &&
        integer.test(s.orderVersion ?? "") &&
        integer.test(s.tradeVersion ?? "") &&
        integer.test(s.accountId ?? "") &&
        Number.isInteger(s.credentialGeneration) &&
        s.credentialGeneration >= 0 &&
        /^[A-Z]{3}$/.test(s.currency),
      "INVALID_SCOPE",
    );
  }
  return candidates;
}

// Shared proof validation for factual historical closure evidence. This is
// not proof of which local request caused the provider closure.
async function verifyLockedPlan(m, plan, approved, candidates) {
  await m.query("SET LOCAL lock_timeout='2s'");
  await m.query("SET LOCAL statement_timeout='15s'");
  const fence = await m.query(
    "SELECT revision::text FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 FOR SHARE",
    [approved.revision, approved.token],
  );
  assert.equal(fence.length, 1, "MAINTENANCE_OWNERSHIP_UNPROVEN");
  // Freeze proof relations and fill ledger for the short offline transaction.
  // No network call or application startup occurs under these locks.
  await m.query(
    "LOCK TABLE broker.broker_connections, trading.trading_sessions, trading.trades, trading.orders, trading.risk_grants, trading.execution_confirmations, trading.order_fill_evidence IN SHARE ROW EXCLUSIVE MODE",
  );
  const [drain] = await m.query(`SELECT
    (SELECT count(*)::int FROM trading.trading_sessions WHERE status<>'ENDED') sessions,
    (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) trades,
    (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) inflight,
    (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) grants,
    (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) confirmations`);
  assert.ok(
    Object.values(drain).every((x) => x === 0),
    "DATABASE_NOT_DRAINED",
  );
  const outstanding = await m.query(
    "SELECT id::text FROM trading.orders WHERE status='RECONCILIATION_PENDING' ORDER BY id",
  );
  assert.deepEqual(
    outstanding.map((x) => x.id).sort(),
    plan.rows.map((x) => x.orderId).sort(),
    "UNRESOLVED_COHORT_CHANGED",
  );
  const scopedAccounts = await m.query(
    "SELECT " +
      fields.join(",") +
      " FROM broker.broker_connections WHERE user_id=$1 AND account_type='DEMO' AND broker_id IN ('ctrader','pepperstone-ctrader') AND status='CONNECTED' AND deleted_at IS NULL",
    [approved.ownerId],
  );
  const currentIdentities = new Map(
    scopedAccounts.map((a) => [a.id, identity(a)]),
  );
  assert.equal(
    currentIdentities.size,
    plan.accounts.length,
    "ACCOUNT_SNAPSHOT_SET_CHANGED",
  );
  for (const account of plan.accounts) {
    assert.equal(
      currentIdentities.get(account.connectionId),
      account.accountIdentitySha256,
      "ACCOUNT_SNAPSHOT_IDENTITY_CHANGED",
    );
  }
  for (const r of candidates) {
    const s = r.scope,
      p = r.proof;
    const accounts = await m.query(
      "SELECT " +
        fields.join(",") +
        " FROM broker.broker_connections WHERE id=$1 AND user_id=$2",
      [r.connectionId, s.ownerId],
    );
    assert.equal(accounts.length, 1, "ACCOUNT_SCOPE");
    const a = accounts[0];
    assert.ok(
      a.account_type === "DEMO" &&
        ["ctrader", "pepperstone-ctrader"].includes(a.broker_id) &&
        a.status === "CONNECTED" &&
        a.deleted_at === null &&
        a.account_id === s.accountId &&
        a.account_currency === s.currency &&
        a.credential_generation === s.credentialGeneration &&
        identity(a) === s.accountIdentitySha256,
      "ACCOUNT_IDENTITY_CHANGED",
    );
    const found = await m.query(
      `SELECT o.id FROM trading.orders o JOIN trading.trades t ON t.id=o.trade_id AND t.user_id=o.user_id AND t.broker_connection_id=o.broker_connection_id
     WHERE o.id=$1 AND t.id=$2 AND o.broker_connection_id=$3 AND o.user_id=$4 AND o.xmin::text=$5 AND t.xmin::text=$6
       AND o.status='RECONCILIATION_PENDING' AND o.order_kind='MARKET' AND o.filled_quantity=0 AND o.avg_fill_price IS NULL
       AND o.provider_order_id IS NULL AND o.provider_position_id IS NULL AND o.provider_deal_id IS NULL
       AND t.status='CLOSED' AND t.account_currency=$7 AND t.instrument=o.instrument
       AND ((t.direction='BUY' AND o.direction='SELL') OR (t.direction='SELL' AND o.direction='BUY'))
       AND t.lot_size=$8::numeric AND o.requested_quantity=$8::numeric AND t.exit_price=$9::numeric
       AND (t.external_position_id IS NULL OR t.external_position_id=$10)
       AND t.realised_pnl IS NOT NULL AND t.commission IS NOT NULL AND t.swap IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id OR (f.broker_connection_id=o.broker_connection_id AND f.provider_deal_id=$11))
       AND NOT EXISTS (SELECT 1 FROM trading.orders x WHERE x.broker_connection_id=o.broker_connection_id AND x.id<>o.id AND (x.provider_order_id=$12 OR x.provider_deal_id=$11))`,
      [
        r.orderId,
        r.tradeId,
        r.connectionId,
        s.ownerId,
        s.orderVersion,
        s.tradeVersion,
        s.currency,
        p.quantity,
        p.price,
        p.positionRef,
        p.dealId,
        p.orderId,
      ],
    );
    assert.equal(found.length, 1, "ORDER_OR_TRADE_PREMISE_CHANGED");
  }
  validatePlan(plan, approved);
}

async function executeRepair(
  dataSource,
  Order,
  OrderService,
  plan,
  approved,
  outerRunner,
) {
  const candidates = validatePlan(plan, approved);
  const ownsTransaction = !outerRunner;
  const managerRunner = outerRunner ?? dataSource.createQueryRunner();
  try {
    if (ownsTransaction) {
      await managerRunner.connect();
      await managerRunner.startTransaction("READ COMMITTED");
    } else {
      assert.ok(
        managerRunner.isTransactionActive,
        "OUTER_TRANSACTION_REQUIRED",
      );
    }
    const m = managerRunner.manager;
    await verifyLockedPlan(m, plan, approved, candidates);
    // Use the existing exact accounting service on the same query-runner
    // manager. Its transaction callbacks join this outer atomic transaction.
    const service = new OrderService(m.getRepository(Order), {
      transaction: (fn) => fn(m),
    });
    for (const r of candidates) {
      const p = r.proof;
      const result = await service.applyFill(r.orderId, {
        quantity: p.quantity,
        price: p.price,
        providerOrderId: p.orderId,
        providerPositionId: p.positionRef,
        providerDealId: p.dealId,
      });
      assert.ok(
        result.status === "FILLED" &&
          result.providerDealId === p.dealId &&
          result.providerPositionId === p.positionRef &&
          result.providerOrderId === p.orderId,
        "ACCOUNTING_RESULT_MISMATCH",
      );
    }
    const ids = candidates.map((r) => r.orderId);
    const [post] = await m.query(
      `SELECT count(*)::int AS n FROM trading.orders o JOIN trading.order_fill_evidence f ON f.order_id=o.id AND f.broker_connection_id=o.broker_connection_id
      WHERE o.id=ANY($1::uuid[]) AND o.status='FILLED' AND o.filled_quantity=o.requested_quantity
        AND f.quantity=o.filled_quantity AND f.price=o.avg_fill_price AND f.provider_deal_id=o.provider_deal_id
        AND f.provider_order_id=o.provider_order_id AND f.provider_position_id=o.provider_position_id AND f.evidence_class='PROVIDER_DEAL'`,
      [ids],
    );
    assert.equal(post.n, candidates.length, "FILL_LEDGER_READBACK");
    const remaining = await m.query(
      "SELECT id::text FROM trading.orders WHERE status='RECONCILIATION_PENDING' ORDER BY id",
    );
    assert.deepEqual(
      remaining.map((x) => x.id).sort(),
      plan.rows
        .filter((r) => r.reason !== "EXACT_PROOF_CANDIDATE")
        .map((r) => r.orderId)
        .sort(),
      "EXCEPTION_COHORT_CHANGED",
    );
    validatePlan(plan, approved);
    if (ownsTransaction) await managerRunner.commitTransaction();
    return { booked: candidates.length, exceptions: remaining.length };
  } catch (err) {
    if (ownsTransaction && managerRunner.isTransactionActive)
      await managerRunner.rollbackTransaction();
    throw err;
  } finally {
    if (ownsTransaction) await managerRunner.release();
  }
}
module.exports = { validatePlan, executeRepair, verifyLockedPlan };
