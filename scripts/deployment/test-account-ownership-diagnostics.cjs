"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { accountOwnershipDiagnostics: inspect } = require("./account-ownership-diagnostics.cjs");

function fixture() {
  const connections = [
    { id: "demo-a", userId: "user-a", accountType: "DEMO" },
    { id: "live-a", userId: "user-a", accountType: "LIVE" },
    { id: "demo-b", userId: "user-b", accountType: "DEMO" },
    { id: "demo-a-second", userId: "user-a", accountType: "DEMO" },
  ];
  const sessions = connections.map(c => ({
    id: "s-" + c.id, userId: c.userId, brokerConnectionId: c.id,
  }));
  const trades = connections.map(c => ({
    id: "t-" + c.id, userId: c.userId, brokerConnectionId: c.id,
    tradingSessionId: "s-" + c.id,
  }));
  const orders = connections.map(c => ({
    id: "o-" + c.id, userId: c.userId, brokerConnectionId: c.id,
    tradeId: "t-" + c.id,
  }));
  return { connections, sessions, trades, orders };
}
const has = (report, code) => report.issues.some(x => x.code === code);
test("same-user DEMO and LIVE and separate DEMO accounts remain distinct", () => {
  const input = fixture(), before = structuredClone(input);
  const r = inspect(input);
  assert.deepEqual(input, before);
  assert.equal(r.status, "REPORTED_OWNERSHIP_CONSISTENT_NOT_CERTIFIED");
  assert.deepEqual(r.accounts.DEMO, { connections: 3, sessions: 3, trades: 3, orders: 3 });
  assert.deepEqual(r.accounts.LIVE, { connections: 1, sessions: 1, trades: 1, orders: 1 });
});
test("DEMO order cannot borrow a LIVE trade even for same user", () => {
  const input = fixture(); input.orders[0].tradeId = "t-live-a";
  const r = inspect(input);
  assert.ok(has(r, "CROSS_CONNECTION_LINK:orders"));
  assert.equal(r.accounts.DEMO.orders, 2);
  assert.equal(r.accounts.LIVE.orders, 1);
});
test("DEMO order cannot borrow a different DEMO connection's trade", () => {
  const input = fixture(); input.orders[0].tradeId = "t-demo-a-second";
  assert.ok(has(inspect(input), "CROSS_CONNECTION_LINK:orders"));
});
test("trade cannot borrow another account session", () => {
  const input = fixture(); input.trades[1].tradingSessionId = "s-demo-a";
  const r = inspect(input);
  assert.ok(has(r, "CROSS_CONNECTION_LINK:trades"));
  assert.ok(has(r, "UNRESOLVED_LINK:orders"));
  assert.equal(r.accounts.LIVE.trades, 0);
});
test("different user on same connection is invalid", () => {
  const input = fixture(); input.sessions[0].userId = "user-b";
  const r = inspect(input);
  assert.ok(has(r, "USER_OWNERSHIP_MISMATCH:sessions"));
  assert.ok(has(r, "UNRESOLVED_LINK:trades"));
});
test("missing connection cannot be inferred from user or linked trade", () => {
  const input = fixture(); input.orders[1].brokerConnectionId = "unknown";
  assert.ok(has(inspect(input), "UNRESOLVED_CONNECTION:orders"));
});
test("duplicate connection identities cannot be attributed", () => {
  const input = fixture(); input.connections.push({...input.connections[0], accountType: "LIVE"});
  const r = inspect(input);
  assert.ok(has(r, "DUPLICATE_RECORD_ID:connections"));
  assert.ok(has(r, "UNRESOLVED_CONNECTION:sessions"));
  assert.equal(r.accounts.DEMO.connections, 2);
  assert.equal(r.accounts.LIVE.connections, 1);
});
test("duplicate trade identity cannot be used by dependent orders", () => {
  const input = fixture(); input.trades.push({...input.trades[0]});
  const r = inspect(input);
  assert.ok(has(r, "DUPLICATE_RECORD_ID:trades"));
  assert.ok(has(r, "UNRESOLVED_LINK:orders"));
});
test("explicit null historical link differs from missing identity metadata", () => {
  const input = fixture(); input.trades[0].tradingSessionId = null;
  input.orders[0].tradeId = null;
  assert.equal(inspect(input).issues.length, 0);
  delete input.trades[0].tradingSessionId;
  delete input.orders[0].tradeId;
  const r = inspect(input);
  assert.ok(has(r, "UNRESOLVED_LINK:trades"));
  assert.ok(has(r, "UNRESOLVED_LINK:orders"));
});
test("missing collections and unsupported account types stay incomplete", () => {
  const input = fixture(); delete input.orders; input.connections[0].accountType = "UNKNOWN";
  const r = inspect(input);
  assert.ok(has(r, "MISSING_COLLECTION:orders"));
  assert.ok(has(r, "INVALID_CONNECTION_OWNERSHIP"));
  assert.equal(r.status, "OWNERSHIP_EVIDENCE_INCOMPLETE");
});
test("output cannot expose row identity, credentials or authority", () => {
  const input = fixture(); input.connections[0].secret = "synthetic-sensitive-value";
  const result = inspect(input);
  assert.ok(!JSON.stringify(result).includes("synthetic-sensitive-value"));
  assert.ok(!JSON.stringify(result).includes("user-a"));
  assert.ok(!JSON.stringify(result).includes("demo-a"));
  assert.equal(result.tradingAdmission, "UNCHANGED_EXISTING_CONTROLS");
});
