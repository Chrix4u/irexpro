"use strict";

// Disposable PostgreSQL only: exercises the actual compiled reporting service
// and migrations. No production account, order, or trading authority changes.
const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createRequire } = require("node:module");
const apiRoot = path.resolve(__dirname, "../../apps/api");
const req = createRequire(path.join(apiRoot, "package.json"));
const { DataSource } = req("typeorm");
const { AccountPerformanceReportingPeriodService } = require(path.join(
  apiRoot, "dist/modules/trading/account-performance-reporting-period.service.js",
));

async function main() {
  assert.equal(process.env.DB_NAME, "irexpro_maintenance_rehearsal");
  assert.ok(["localhost", "127.0.0.1"].includes(process.env.DB_HOST));
  const ds = new DataSource({
    type: "postgres",
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  try {
    assert.equal((await ds.query("SELECT current_database() AS name"))[0].name, "irexpro_maintenance_rehearsal");
    const accounts = await ds.query(
      "SELECT id::text,user_id::text,account_type FROM broker.broker_connections ORDER BY account_type",
    );
    const demo = accounts.find((a) => a.account_type === "DEMO");
    const live = accounts.find((a) => a.account_type === "LIVE");
    assert.ok(demo && live && demo.user_id !== live.user_id);
    const snapshot = async () => (await ds.query(`
      SELECT
        (SELECT count(*)::int FROM trading.orders) AS orders,
        (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') AS unresolved,
        (SELECT count(*)::int FROM trading.trades) AS trades,
        (SELECT count(*)::int FROM trading.trades WHERE status='CLOSED') AS closed,
        (SELECT count(*)::int FROM trading.order_fill_evidence) AS fills,
        (SELECT count(*)::int FROM trading.historical_demo_settlement_receipts) AS settlements,
        (SELECT md5(COALESCE(string_agg(row_to_json(t)::text,',' ORDER BY t.id),'')) FROM trading.trades t) AS trade_digest,
        (SELECT md5(COALESCE(string_agg(row_to_json(o)::text,',' ORDER BY o.id),'')) FROM trading.orders o) AS order_digest,
        (SELECT revision::text FROM trading.maintenance_admission WHERE id=1) AS fence_revision,
        (SELECT operator_token IS NOT NULL FROM trading.maintenance_admission WHERE id=1) AS fence_held
    `))[0];
    const before = await snapshot();
    const service = new AccountPerformanceReportingPeriodService(ds);
    assert.equal((await service.get(demo.user_id, demo.id)).periodId, null);
    assert.equal((await service.get(live.user_id, live.id)).periodId, null);
    const requestId = randomUUID();
    const first = await service.start(demo.user_id, demo.id, requestId);
    assert.equal(first.reportOnly, true);
    assert.equal(first.brokerConnectionId, demo.id);
    assert.ok(first.periodId && Number.isFinite(Date.parse(first.startsAt)));
    assert.deepEqual(await service.start(demo.user_id, demo.id, requestId), first);
    assert.equal((await service.get(live.user_id, live.id)).periodId, null);
    await assert.rejects(service.get(demo.user_id, live.id), /Broker connection not found/);
    await assert.rejects(service.start(demo.user_id, live.id, randomUUID()), /Broker connection not found/);
    const second = await service.start(demo.user_id, demo.id, randomUUID());
    assert.notEqual(second.periodId, first.periodId);
    assert.deepEqual(await service.get(demo.user_id, demo.id), second);
    assert.equal((await ds.query("SELECT count(*)::int AS n FROM trading.account_performance_reporting_periods"))[0].n, 2);
    // The report markers are historical evidence, not a deletion mechanism.
    for (const sql of [
      "UPDATE trading.account_performance_reporting_periods SET starts_at=starts_at",
      "DELETE FROM trading.account_performance_reporting_periods",
      "TRUNCATE trading.account_performance_reporting_periods",
    ]) await assert.rejects(ds.query(sql), /append-only/);
    assert.deepEqual(await snapshot(), before);
    console.log(JSON.stringify({
      status: "PASS", newPeriod: true, oldPeriodRetained: true, idempotent: true,
      crossAccountReadRefused: true, crossAccountWriteRefused: true,
      livePeriodUnchanged: true, appendOnly: true, tradingAndAccountingUnchanged: true,
    }));
  } finally {
    await ds.destroy();
  }
}
main().catch((error) => {
  console.error("REPORTING_PERIOD_REHEARSAL_FAILED", String(error.message));
  process.exitCode = 1;
});
