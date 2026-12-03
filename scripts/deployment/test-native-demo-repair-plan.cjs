"use strict";
// Pure synthetic receipt validation: no database connection or broker calls.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { validatePlan } = require("./native-demo-repair-transaction.cjs");
const hash = (x) =>
  crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const now = Date.now(),
  at = new Date(now).toISOString();
const row = {
  orderId: id(1),
  tradeId: id(2),
  connectionId: id(3),
  reason: "EXACT_PROOF_CANDIDATE",
  proof: {
    matched: true,
    quantity: "0.1",
    price: "1.1",
    dealId: "201",
    orderId: "301",
    positionRef: "401",
    nativeMarketClose: {
      accountId: "1234", orderId: "301", dealId: "201", positionRef: "401",
      orderType: 1, orderStatus: 2, closingOrder: true, dealStatus: 2,
      volume: 1000000, executedVolume: 1000000, closedVolume: 1000000,
      price: "1.1", executedAt: now - 1000,
    },
  },
  scope: {
    ownerId: id(4),
    accountId: "1234",
    currency: "USD",
    credentialGeneration: 3,
    accountIdentitySha256: "a".repeat(64),
    orderVersion: "100",
    tradeVersion: "101",
  },
};
const plan = {
  schema: 5,
  readOnly: true,
  cohort: 2,
  rows: [
    row,
    { orderId: id(5), tradeId: id(6), connectionId: id(3), reason: "UNPROVEN" },
  ],
  accounts: [
    {
      connectionId: id(3),
      accountIdentitySha256: "a".repeat(64),
      cohort: 2,
      verified: true,
      openPositions: 0,
      workingOrders: 0,
      completeWindows: 1,
      incompleteWindows: 0,
      finalSnapshotAt: at,
    },
  ],
  completedAt: at,
  currentIdentityAndVersionsVerifiedAt: at,
  currentIdentityAndVersionsVerifiedCount: 1,
  planSha256: hash([row]),
};
const approved = {
  hash: plan.planSha256,
  receiptHash: hash(plan),
  count: 1,
  ownerId: id(4),
  revision: "2",
  token: id(7),
};
assert.deepEqual(validatePlan(plan, approved, now), [row]);
let count = 1;
for (const [name, change] of [
  ["exception", (x) => (x.rows[1].reason = "OTHER")],
  [
    "receipt timestamp",
    (x) => (x.completedAt = new Date(now - 1000).toISOString()),
  ],
  ["exposure", (x) => (x.accounts[0].openPositions = 1)],
  ["incomplete history", (x) => (x.accounts[0].incompleteWindows = 1)],
  ["fill price", (x) => (x.rows[0].proof.price = "1.2")],
  ["credential generation", (x) => (x.rows[0].scope.credentialGeneration = 4)],
  ["expired", (x) => (x.completedAt = new Date(now - 61000).toISOString())],
  ["duplicate order", (x) => (x.rows[1].orderId = x.rows[0].orderId)],
  [
    "missing verified count",
    (x) => (x.currentIdentityAndVersionsVerifiedCount = 0),
  ],
]) {
  const altered = structuredClone(plan);
  change(altered);
  assert.throws(() => validatePlan(altered, approved, now), name);
  count++;
}
assert.throws(() =>
  validatePlan(plan, { ...approved, receiptHash: undefined }, now),
);
count++;
// Reapprove each altered receipt: a valid digest cannot cure invalid proof.
for (const [name, change, expected] of [
  ["old schema", (x) => (x.schema = 4), /PRIVATE_PLAN_SCHEMA/],
  ["protective execution", (x) => (x.rows[0].proof.nativeMarketClose.orderType = 4), /NATIVE_MARKET_CLOSE_UNPROVEN/],
  ["native order omitted", (x) => delete x.rows[0].proof.nativeMarketClose, /NATIVE_MARKET_CLOSE_UNPROVEN/],
  ["foreign native account", (x) => (x.rows[0].proof.nativeMarketClose.accountId = "999"), /NATIVE_MARKET_CLOSE_UNPROVEN/],
  ["native deal mismatch", (x) => (x.rows[0].proof.nativeMarketClose.dealId = "999"), /NATIVE_MARKET_CLOSE_UNPROVEN/],
  ["partial native execution", (x) => (x.rows[0].proof.nativeMarketClose.executedVolume = 1), /NATIVE_MARKET_CLOSE_UNPROVEN/],
  ["foreign snapshot", (x) => (x.accounts[0].connectionId = id(8)), /ACCOUNT_SNAPSHOT_MISSING/],
  ["wrong credentials", (x) => (x.accounts[0].accountIdentitySha256 = "b".repeat(64)), /INVALID_SCOPE/],
  ["wrong cohort", (x) => (x.accounts[0].cohort = 1), /ACCOUNT_COHORT_MISMATCH/],
  ["duplicate snapshot", (x) => x.accounts.push(structuredClone(x.accounts[0])), /ACCOUNT_SNAPSHOT_SCOPE/],
  ["uncovered exception", (x) => (x.rows[1].connectionId = id(9)), /ACCOUNT_SNAPSHOT_MISSING/],
  ["snapshot after verification", (x) => (x.currentIdentityAndVersionsVerifiedAt = new Date(now - 1).toISOString()), /ACCOUNT_SNAPSHOT_SCOPE/],
  ["completion before verification", (x) => (x.completedAt = new Date(now - 1).toISOString()), /RECEIPT_CHRONOLOGY/],
]) {
  const altered = structuredClone(plan);
  change(altered);
  const candidates = altered.rows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  altered.planSha256 = hash(candidates);
  const reapproved = {
    ...approved,
    hash: altered.planSha256,
    receiptHash: hash(altered),
  };
  assert.throws(() => validatePlan(altered, reapproved, now), expected, name);
  count++;
}
console.log("Pure synthetic receipt assertions passed:", count);
