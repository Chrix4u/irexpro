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
  schema: 3,
  readOnly: true,
  cohort: 2,
  rows: [
    row,
    { orderId: id(5), tradeId: id(6), connectionId: id(3), reason: "UNPROVEN" },
  ],
  accounts: [
    {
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
console.log("Pure synthetic receipt assertions passed:", count);
