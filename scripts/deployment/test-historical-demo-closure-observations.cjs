"use strict";

// Real disposable PostgreSQL proof. This file cannot operate on any other
// database. All observation writes are rolled back before the main rehearsal.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { recordClosureObservations, CLASSIFICATION } = require("./historical-demo-closure-observations.cjs");
const { constructNativeApproval } = require("./production-maintenance-orchestrator.cjs");
const req = createRequire(path.resolve(__dirname, "../../apps/api/package.json"));
const { DataSource } = req("typeorm");

async function main() {
  assert.equal(process.env.DB_NAME, "irexpro_maintenance_rehearsal");
  assert.ok(["localhost", "127.0.0.1"].includes(process.env.DB_HOST));
  const work = process.env.WORK;
  assert.ok(work && path.isAbsolute(work));
  const file = fs.readdirSync(path.join(work, "plans"))
    .filter((name) => /^native-demo-maintenance-plan-.*\.json$/.test(name))
    .sort().at(-1);
  assert.ok(file);
  const plan = JSON.parse(fs.readFileSync(path.join(work, "plans", file), "utf8"));
  const token = JSON.parse(fs.readFileSync(path.join(work, "audit/fence-token.json"), "utf8"));
  const candidates = plan.rows.filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a,b) => a.orderId.localeCompare(b.orderId));
  const approval = constructNativeApproval(plan, candidates, token.revision, token.token);
  const ds = new DataSource({
    type: "postgres", host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    username: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME, synchronize: false, logging: false,
  });
  await ds.initialize();
  const runner = ds.createQueryRunner();
  await runner.connect();
  try {
    assert.equal((await runner.query("SELECT current_database() AS name"))[0].name, "irexpro_maintenance_rehearsal");
    await runner.startTransaction();
    const count = async (table, where = "TRUE") =>
      (await runner.query("SELECT count(*)::int AS n FROM " + table + " WHERE " + where))[0].n;
    const before = await count("trading.orders", "status='RECONCILIATION_PENDING'");
    assert.equal(before, 258);
    const result = await recordClosureObservations(runner, plan, approval);
    assert.deepEqual(result, {
      recorded: 248, unproven: 10, localRequestAttribution: "UNPROVEN",
      localOrderStatusChanged: false, financialRecordsChanged: false, tradingAuthorityChanged: false,
    });
    assert.equal(await count("trading.historical_demo_closure_observations", "classification='" + CLASSIFICATION + "'"), 248);
    assert.equal(await count("trading.orders", "status='RECONCILIATION_PENDING'"), before);
    assert.equal(await count("trading.order_fill_evidence"), 0);
    assert.equal(await count("trading.historical_demo_settlement_receipts"), 0);
    assert.equal(await count("trading.trades", "status='CLOSED'"), 258);
    // Check replay refusal and append-only protection using savepoints to
    // recover the disposable transaction after expected constraint errors.
    for (const sql of [
      "UPDATE trading.historical_demo_closure_observations SET classification=classification",
      "DELETE FROM trading.historical_demo_closure_observations",
      "TRUNCATE trading.historical_demo_closure_observations",
    ]) {
      await runner.query("SAVEPOINT observation_negative");
      await assert.rejects(runner.query(sql), /append-only/);
      await runner.query("ROLLBACK TO SAVEPOINT observation_negative");
      await runner.query("RELEASE SAVEPOINT observation_negative");
    }
    await runner.query("SAVEPOINT observation_replay");
    await assert.rejects(recordClosureObservations(runner, plan, approval), /duplicate key/);
    await runner.query("ROLLBACK TO SAVEPOINT observation_replay");
    await runner.query("RELEASE SAVEPOINT observation_replay");
    await runner.rollbackTransaction();
    assert.equal(await count("trading.historical_demo_closure_observations"), 0);
    assert.equal(await count("trading.orders", "status='RECONCILIATION_PENDING'"), before);
    // Refuse wrong owner/fence without any write.
    await runner.startTransaction();
    await assert.rejects(recordClosureObservations(runner, plan, { ...approval, token: require("node:crypto").randomUUID() }), /MAINTENANCE_OWNERSHIP_UNPROVEN/);
    await runner.rollbackTransaction();
    assert.equal(await count("trading.historical_demo_closure_observations"), 0);
    console.log(JSON.stringify({ status: "PASS", observed: 248, unproven: 10, appendOnly: true, replayRefused: true, wrongFenceRefused: true, allRowsPreserved: true, rollbackVerified: true }));
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
    await ds.destroy();
  }
}
main().catch((error) => {
  console.error("CLOSURE_OBSERVATION_REHEARSAL_FAILED", String(error.message));
  process.exitCode = 1;
});
