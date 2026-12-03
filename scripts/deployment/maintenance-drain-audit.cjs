#!/usr/bin/env node
"use strict";

// Read-only database evidence. Unlike the older recent-order guard, this
// includes every outstanding order, regardless of age. It cannot certify
// native broker absence, ingress isolation, or provider-process drainage.
const fs = require("node:fs");
const path = require("node:path");

const fields = [
  "non_ended_sessions",
  "open_or_pending_trades",
  "unresolved_orders",
  "unexpired_grants",
  "unexpired_confirmations",
];
function classify(row, fence, expectedRevision) {
  if (!row || fields.some((k) => !Number.isSafeInteger(row[k]) || row[k] < 0))
    throw new Error("INVALID_DRAIN_COUNTS");
  const blockers = fields.filter((k) => row[k] !== 0);
  if (
    typeof expectedRevision !== "string" ||
    !/^[1-9][0-9]*$/.test(expectedRevision) ||
    fence?.held !== true ||
    String(fence.revision) !== expectedRevision
  )
    blockers.push("maintenance_fence_unproven");
  return blockers;
}

async function read() {
  const root = process.env.STAGING_ROOT || path.resolve(__dirname, "../..");
  const api = path.join(root, "apps/api");
  const env = require(path.join(api, "node_modules/dotenv")).parse(
    fs.readFileSync(path.join(api, ".env")),
  );
  const { Client } = require(path.join(api, "node_modules/pg"));
  const c = new Client({
    host: env.DB_HOST,
    port: Number(env.DB_PORT || 5432),
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    application_name: "irexpro_maintenance_readonly_drain_audit",
  });
  try {
    await c.connect();
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await c.query(`
      SELECT
        (SELECT count(*)::int FROM trading.trading_sessions WHERE status <> 'ENDED') non_ended_sessions,
        (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) open_or_pending_trades,
        (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','PROVIDER_CLOSED_UNATTRIBUTED')) unresolved_orders,
        (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) unexpired_grants,
        (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) unexpired_confirmations
    `);
    const exists = await c.query(
      "SELECT to_regclass('trading.maintenance_admission') IS NOT NULL AS present",
    );
    let fence = null;
    if (exists.rows[0]?.present === true) {
      const state = await c.query(
        "SELECT revision::text, operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1",
      );
      if (state.rows.length === 1) fence = state.rows[0];
    }
    await c.query("ROLLBACK");
    return { counts: result.rows[0], fence };
  } finally {
    await c.end().catch(() => {});
  }
}

async function main() {
  if (process.argv.includes("--self-test")) {
    const assert = require("node:assert/strict");
    const zero = Object.fromEntries(fields.map((k) => [k, 0]));
    assert.deepEqual(classify(zero, { held: true, revision: "2" }, "2"), []);
    for (const field of fields) {
      assert.deepEqual(
        classify({ ...zero, [field]: 1 }, { held: true, revision: "2" }, "2"),
        [field],
      );
    }
    for (const fence of [
      null,
      { held: false, revision: "2" },
      { held: true, revision: "3" },
    ]) {
      assert.deepEqual(classify(zero, fence, "2"), [
        "maintenance_fence_unproven",
      ]);
    }
    assert.deepEqual(classify(zero, { held: true, revision: "2" }, undefined), [
      "maintenance_fence_unproven",
    ]);
    assert.throws(() =>
      classify({ ...zero, unresolved_orders: null }, null, "2"),
    );
    console.log("maintenance-drain-audit self-test OK");
    return;
  }
  try {
    const { counts, fence } = await read();
    const blockers = classify(
      counts,
      fence,
      process.env.IREXPRO_MAINTENANCE_EXPECTED_REVISION,
    );
    console.log(
      JSON.stringify({
        status: blockers.length
          ? "HOLD"
          : "DATABASE_PREFLIGHT_ONLY_NOT_DRAIN_CERTIFIED",
        counts,
        fence,
        blockers,
        nativeBrokerVerification: "REQUIRED",
        actualIngressAndWorkerDrain: "REQUIRED",
      }),
    );
    if (blockers.length) process.exitCode = 12;
  } catch {
    console.error(
      "DEPLOY HOLD: maintenance drain database evidence unavailable",
    );
    process.exitCode = 13;
  }
}
if (
  require.main === module ||
  (module.id === "[stdin]" && process.argv[1] === "-")
)
  void main();
module.exports = { classify, read };
