#!/usr/bin/env node
"use strict";

/*
 * Offline simulator ledger repair. Default action is a read-only plan.
 * The repair changes only allocation lifecycle state, never trades, orders,
 * grants, balances, fills or live broker records. No network provider calls.
 * Run the reviewed signed version only during independently verified drain.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const proofSql = `
SELECT a.id::text AS allocation_id, a.trade_intent_id::text AS intent_id,
       a.user_id::text AS user_id, a.broker_connection_id::text AS connection_id,
       t.id::text AS trade_id, a.updated_at::text AS allocation_version,
       t.updated_at::text AS trade_version
FROM trading.capital_allocations a
JOIN broker.broker_connections b ON b.id=a.broker_connection_id AND b.user_id=a.user_id
JOIN trading.trade_intents i ON i.id=a.trade_intent_id
  AND i.user_id=a.user_id AND i.broker_connection_id=a.broker_connection_id
JOIN trading.trades t ON t.trade_intent_id=a.trade_intent_id
  AND t.user_id=a.user_id AND t.broker_connection_id=a.broker_connection_id
WHERE a.status='ACTIVE' AND a.released_reason IS NULL
  AND b.broker_id='paper-broker' AND b.account_type='DEMO'
  AND i.status='EXECUTED' AND t.status='CLOSED'
  AND t.logical_account_key=a.logical_account_key AND i.logical_account_key=a.logical_account_key
  AND t.account_currency=a.account_currency
  AND t.instrument=a.instrument AND i.instrument=a.instrument
  AND t.direction=a.direction AND i.direction=a.direction
  AND i.signal_id=t.signal_id::text
  AND t.opened_at IS NOT NULL AND t.closed_at>=t.opened_at
  AND t.realised_pnl IS NOT NULL AND t.commission IS NOT NULL AND t.swap IS NOT NULL
  AND t.exit_price>0
  AND NOT EXISTS (SELECT 1 FROM trading.trades x
    WHERE x.trade_intent_id=a.trade_intent_id AND x.id<>t.id)
  AND NOT EXISTS (SELECT 1 FROM trading.orders o
    WHERE (o.trade_id=t.id OR (o.user_id=a.user_id AND o.signal_id::text=i.signal_id))
      AND (o.status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED')
        OR o.user_id<>a.user_id OR o.broker_connection_id<>a.broker_connection_id))
  AND NOT EXISTS (SELECT 1 FROM trading.risk_grants g
    WHERE g.user_id=a.user_id AND g.broker_connection_id=a.broker_connection_id
      AND g.signal_id=i.signal_id AND g.status='ACTIVE')
  AND NOT EXISTS (SELECT 1 FROM trading.execution_confirmations f
    WHERE f.user_id=a.user_id AND f.broker_connection_id=a.broker_connection_id
      AND f.signal_id=i.signal_id AND f.status='PENDING')
ORDER BY a.id
`;

const orphanSql = `
SELECT count(*)::int AS orphan_count
FROM trading.capital_allocations a
JOIN broker.broker_connections b ON b.id=a.broker_connection_id AND b.user_id=a.user_id
WHERE a.status='ACTIVE' AND b.broker_id='paper-broker' AND b.account_type='DEMO'
  AND NOT EXISTS (SELECT 1 FROM trading.trade_intents i WHERE i.id=a.trade_intent_id)
`;

function digest(rows) {
  return crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function plan(client) {
  const { rows } = await client.query(proofSql);
  const orphans = await client.query(orphanSql);
  return {
    rows,
    count: rows.length,
    planSha256: digest(rows),
    orphanCount: orphans.rows[0].orphan_count,
  };
}

async function repair(client, expected) {
  // Caller must provide the approved plan and the still-held exact maintenance
  // revision/token via the private operator environment, never CLI arguments.
  if (
    !expected ||
    !/^[a-f0-9]{64}$/.test(expected.hash ?? "") ||
    !/^[1-9][0-9]*$/.test(expected.revision ?? "") ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      expected.token ?? "",
    ) ||
    !Number.isSafeInteger(expected.count) ||
    expected.count < 1
  )
    throw new Error("INVALID_APPROVED_PLAN");
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await client.query("SET LOCAL lock_timeout='2s'");
    await client.query("SET LOCAL statement_timeout='20s'");
    // In maintenance only: freeze the complete proof relations against
    // concurrent writes while rechecking the exact approved cohort. A lock
    // conflict aborts without changing any row. No locks span provider I/O.
    const fence = await client.query(
      "SELECT revision::text FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 FOR SHARE",
      [expected.revision, expected.token],
    );
    if (fence.rows.length !== 1)
      throw new Error("MAINTENANCE_OWNERSHIP_UNPROVEN");
    await client.query(
      "LOCK TABLE broker.broker_connections, trading.trade_intents, trading.trades, trading.orders, trading.risk_grants, trading.execution_confirmations, trading.capital_allocations IN SHARE ROW EXCLUSIVE MODE",
    );
    const current = await plan(client);
    if (
      current.count !== expected.count ||
      current.planSha256 !== expected.hash
    )
      throw new Error("APPROVED_COHORT_CHANGED");
    const ids = current.rows.map((r) => r.allocation_id);
    const result = await client.query(
      "UPDATE trading.capital_allocations SET status='RELEASED', released_reason='PROVEN_TERMINAL_PAPER_SETTLEMENT', updated_at=clock_timestamp() WHERE id=ANY($1::uuid[]) AND status='ACTIVE' RETURNING id",
      [ids],
    );
    if (result.rowCount !== current.count)
      throw new Error("ALLOCATION_CAS_MISMATCH");
    await client.query("COMMIT");
    return { released: result.rowCount, orphanCount: current.orphanCount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function main() {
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
    statement_timeout: 15000,
    application_name: "irexpro_paper_terminal_allocation_audit",
  });
  try {
    await c.connect();
    if (process.argv.includes("--apply")) {
      if (
        process.env.IREXPRO_PAPER_REPAIR_APPROVAL !==
        "REVIEWED_DRAINED_EXACT_PLAN"
      )
        throw new Error("EXPLICIT_REPAIR_APPROVAL_REQUIRED");
      const result = await repair(c, {
        hash: process.env.IREXPRO_PAPER_REPAIR_PLAN_SHA256,
        count: Number(process.env.IREXPRO_PAPER_REPAIR_COUNT),
        revision: process.env.IREXPRO_MAINTENANCE_EXPECTED_REVISION,
        token: process.env.IREXPRO_MAINTENANCE_OPERATOR_TOKEN,
      });
      console.log(
        JSON.stringify({ status: "TERMINAL_PAPER_LEDGER_REPAIRED", ...result }),
      );
    } else {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await plan(c);
      await c.query("ROLLBACK");
      console.log(
        JSON.stringify({
          status: "DRY_RUN_ONLY",
          eligibleTerminalAllocations: result.count,
          orphanAllocationsExcluded: result.orphanCount,
          planSha256: result.planSha256,
        }),
      );
    }
  } catch (error) {
    const code =
      typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code)
        ? error.code
        : "PROOF_OR_CONFIGURATION_FAILED";
    console.error("PAPER ALLOCATION REPAIR REFUSED: " + code);
    process.exitCode = 1;
  } finally {
    await c.end().catch(() => {});
  }
}
if (require.main === module) void main();
module.exports = { proofSql, orphanSql, plan, repair, digest };
