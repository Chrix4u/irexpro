"use strict";

// Full subsequent-window rehearsal ONLY after the existing production-shaped
// reconciliation fixture has passed on the GitHub-hosted disposable database.
// No production configuration, credentials, real broker or order submission.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const verify = require("./maintenance-verify.cjs");
const orch = require("./production-maintenance-orchestrator.cjs");

const fixtureDb = "irexpro_maintenance_rehearsal";
const restoreDb = fixtureDb + "_subsequent_restore";
const work = path.resolve(process.argv[2] || ".");
const runnerTemp = path.resolve(process.env.RUNNER_TEMP || ".");
if (process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.env.DB_NAME !== fixtureDb ||
    !["127.0.0.1", "localhost"].includes(process.env.DB_HOST) ||
    process.env.DB_PORT !== "5432" ||
    !process.env.RUNNER_TEMP ||
    work !== path.join(runnerTemp, "rehearsal-prod") ||
    fs.realpathSync(work) !== work)
  throw new Error("Disposable hosted subsequent rehearsal required");

process.umask(0o077);
const initial = JSON.parse(fs.readFileSync(path.join(work, "context-prod.json")));
assert.equal(initial.mode, "production");
assert.equal(initial.operatorLabel, "rehearsal-production-operator");
assert.equal(initial.backup.expectedDatabase, fixtureDb);
assert.deepEqual(orch.verifyAuditChain(orch.loadReceipts(initial.auditDir).receipts), []);
assert.ok(orch.latestPassReceipt(orch.loadReceipts(initial.auditDir).receipts, "fence-release"));

const req = createRequire(path.resolve(__dirname, "../../apps/api/package.json"));
const { Client } = req("pg");
const connection = {
  host: process.env.DB_HOST, port: 5432, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, connectionTimeoutMillis: 5000,
};
const pgEnv = {...process.env, PGHOST: connection.host, PGPORT: "5432",
  PGUSER: connection.user, PGPASSWORD: connection.password, PGDATABASE: fixtureDb};
const write = (file, value) => fs.writeFileSync(file,
  JSON.stringify(value, null, 2) + "\n", {mode: 0o600, flag: "wx"});
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const runPg = (program, args) => cp.execFileSync(program, args, {
  env: pgEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
});
const ledgerSql = "SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name";
async function snapshot(client) {
  return {ledger: (await client.query(ledgerSql)).rows,
    accounting: (await client.query(verify.accountingEvidenceSql())).rows[0]};
}
async function connect(database) {
  const client = new Client({...connection, database});
  await client.connect();
  return client;
}
function phase(ctxFile, name, label, blocker) {
  const result = cp.spawnSync(process.execPath, [
    path.join(__dirname, "production-maintenance-orchestrator.cjs"),
    "--context", ctxFile, "--subsequent-release", "--preserve-sessions", "--phase", name,
  ], {encoding: "utf8", timeout: 120000});
  assert.ifError(result.error);
  const verdict = JSON.parse(result.stdout);
  write(path.join(work, "subsequent-" + label + ".json"), verdict);
  assert.equal(result.status, blocker ? 12 : 0, JSON.stringify(verdict));
  assert.equal(verdict.status, blocker ? "HOLD" : "PASS", JSON.stringify(verdict));
  if (blocker) assert.ok(verdict.blockers.includes(blocker), JSON.stringify(verdict));
  return verdict;
}

async function main() {
  const backupDir = path.join(work, "subsequent-backup");
  fs.mkdirSync(backupDir, {mode: 0o700});
  const dump = path.join(backupDir, "database.dump");
  const source = await connect(fixtureDb);
  let before, completedAt, originalSessions;
  const sessionSql = "SELECT id, user_id, broker_connection_id, status, execution_mode, authority_generation FROM trading.trading_sessions ORDER BY id";
  try {
    await source.query("INSERT INTO trading.trading_sessions (user_id,broker_connection_id,status,execution_mode) SELECT user_id,id,'ACTIVE','FULL_AUTO' FROM broker.broker_connections WHERE deleted_at IS NULL");
    await source.query("INSERT INTO trading.trading_sessions (user_id,broker_connection_id,status,execution_mode) SELECT user_id,id,'PAUSED','SEMI_AUTO' FROM broker.broker_connections WHERE account_type='DEMO' LIMIT 1");
    originalSessions = (await source.query(sessionSql)).rows;
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshotId = (await source.query("SELECT pg_export_snapshot() AS s")).rows[0].s;
    before = await snapshot(source);
    assert.equal(before.accounting.disposedOrders, 248);
    assert.equal(before.accounting.closureObservations, 248);
    assert.equal(before.accounting.settlementReceipts, 3);
    assert.equal(before.accounting.unresolvedOrders, 10);
    assert.equal(verify.verifyAccountingIntegrity(before.accounting).status, "PASS");
    runPg("pg_dump", ["-w", "-Fc", "--snapshot=" + snapshotId, "-f", dump]);
    completedAt = Date.now();
    await source.query("ROLLBACK");
  } finally {
    await source.end();
  }
  // A distinct name on the disposable CI instance; never replace the source.
  runPg("createdb", ["-w", "-T", "template0", restoreDb]);
  runPg("pg_restore", ["-w", "--no-owner", "--no-privileges", "--exit-on-error", "-d", restoreDb, dump]);
  const restored = await connect(restoreDb);
  try { assert.deepEqual(await snapshot(restored), before); }
  finally { await restored.end(); }
  const migrationDigest = crypto.createHash("sha256").update(JSON.stringify(before.ledger)).digest("hex");
  const manifests = path.join(backupDir, "manifests");
  verify.recordBackupManifest({dumpFile: dump, database: fixtureDb,
    operatorLabel: initial.operatorLabel, migrationCount: before.ledger.length,
    migrationDigest, manifestDir: manifests, completedAt});
  write(path.join(work, "subsequent-restore-proof.json"), {
    status: "PASS", isolatedRestore: true, migrationCount: before.ledger.length,
    migrationDigest, completedAt: new Date(completedAt).toISOString(),
  });
  const ctx = structuredClone(initial);
  ctx.subsequentRelease = true;
  ctx.preserveSessions = true;
  ctx.auditDir = path.join(work, "audit-subsequent");
  ctx.backup.manifestDir = manifests;
  delete ctx.adjudication.planDir;
  const ctxFile = path.join(work, "context-subsequent.json");
  write(ctxFile, ctx);
  for (const name of ["preverify", "backup", "fence-acquire"])
    phase(ctxFile, name, name);
  const exposure = await connect(fixtureDb);
  try {
    await assert.rejects(exposure.query("INSERT INTO trading.trading_sessions (user_id,broker_connection_id,status) SELECT user_id,id,'ACTIVE' FROM broker.broker_connections LIMIT 1"), {code:'PMA01'});
    const tradeId = (await exposure.query("SELECT id FROM trading.trades WHERE status='CLOSED' LIMIT 1")).rows[0].id;
    await exposure.query("UPDATE trading.trades SET status='OPEN' WHERE id=$1",[tradeId]);
    phase(ctxFile, "exposure-drain", "negative-open-exposure", "EXPOSURE_DRAIN_NONZERO:open_or_pending_trades");
    await exposure.query("UPDATE trading.trades SET status='CLOSED' WHERE id=$1",[tradeId]);
  } finally { await exposure.end(); }
  phase(ctxFile,"exposure-drain","exposure-drain");
  phase(ctxFile,"drain","drain");
  phase(ctxFile, "migrate-apply", "negative-no-rollback", "ROLLBACK_VERIFICATION_REQUIRED");
  for (const name of ["rollback-verify", "migrate-apply"])
    phase(ctxFile, name, name);
  phase(ctxFile, "adjudicate-preview", "negative-historical-preview", "UNKNOWN_PHASE");
  phase(ctxFile, "adjudicate-apply", "negative-historical-apply", "UNKNOWN_PHASE");
  phase(ctxFile, "fence-release", "negative-early-release", "PHASE_OUT_OF_ORDER");

  // A wrong count cannot pass the newly measured baseline, even when the
  // separate test context adopts the genuine existing fence.
  const wrong = structuredClone(ctx);
  wrong.auditDir = path.join(work, "audit-subsequent-wrong-count");
  wrong.existingFenceTokenFile = path.join(ctx.auditDir, "fence-token.json");
  wrong.adjudication.expectedCandidates++;
  const wrongFile = path.join(work, "context-subsequent-wrong-count.json");
  write(wrongFile, wrong);
  for (const name of ["preverify", "backup", "fence-acquire", "exposure-drain", "drain", "rollback-verify", "migrate-apply"])
    phase(wrongFile, name, "wrong-count-" + name);
  phase(wrongFile, "baseline-verify", "negative-wrong-count", "SUBSEQUENT_BASELINE_MISMATCH:disposedOrders");

  const tokenFile = path.join(ctx.auditDir, "fence-token.json");
  const goodToken = fs.readFileSync(tokenFile);
  try {
    fs.writeFileSync(tokenFile, JSON.stringify({...JSON.parse(goodToken), token: crypto.randomUUID()}));
    phase(ctxFile, "baseline-verify", "negative-wrong-token", "SUBSEQUENT_FENCE_OWNERSHIP_UNPROVEN");
  } finally { fs.writeFileSync(tokenFile, goodToken); }
  const baseline = phase(ctxFile, "baseline-verify", "baseline-verify");
  assert.equal(baseline.readOnly, true);
  assert.equal(baseline.disposedOrders, 248);
  phase(ctxFile, "accounting-verify", "accounting-verify");
  phase(ctxFile, "deliver-runtime", "deliver-runtime");
  cp.execFileSync(process.execPath, [
    path.join(__dirname, "production-maintenance-rehearsal-fixture.cjs"),
    "--workdir", work, "--write-activation-evidence", "--production-context-sha",
    ctx.approvedSha, "--hosted-run-id", String(ctx.hostedRunId),
  ], {stdio: "pipe", timeout: 30000});
  phase(ctxFile, "health-verify", "health-verify");
  const probeFile = ctx.health.probeFile;
  const goodProbe = fs.readFileSync(probeFile);
  try {
    const bad = JSON.parse(goodProbe);
    bad.apiReady.httpStatus = 503;
    fs.writeFileSync(probeFile, JSON.stringify(bad));
    phase(ctxFile, "fence-release", "negative-unhealthy", "HEALTH_PROBE_NOT_OK:apiReady");
  } finally { fs.writeFileSync(probeFile, goodProbe); }
  const activationFile = ctx.runtime.activationFile;
  const activation = fs.readFileSync(activationFile);
  try {
    fs.writeFileSync(activationFile, JSON.stringify({...JSON.parse(activation), sourceSha: "d".repeat(40)}));
    phase(ctxFile, "fence-release", "negative-wrong-activation", "ACTIVATION_SOURCE_SHA_MISMATCH");
  } finally { fs.writeFileSync(activationFile, activation); }
  const check = await connect(fixtureDb);
  try {
    assert.equal((await check.query("SELECT operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1")).rows[0].held, true);
    assert.deepEqual(await snapshot(check), before);
    assert.deepEqual((await check.query(sessionSql)).rows,originalSessions);
    const id = originalSessions.find(s=>s.status==="ACTIVE").id;
    await check.query("UPDATE trading.trading_sessions SET authority_generation=authority_generation+1 WHERE id=$1",[id]);
    phase(ctxFile,"fence-release","negative-changed-authority","PRESERVED_SESSION_AUTHORITY_CHANGED");
    await check.query("UPDATE trading.trading_sessions SET authority_generation=authority_generation-1 WHERE id=$1",[id]);
  } finally { await check.end(); }
  phase(ctxFile, "fence-release", "fence-release");
  const after = await connect(fixtureDb);
  try {
    assert.deepEqual(await snapshot(after), before);
    assert.deepEqual((await after.query(sessionSql)).rows,originalSessions);
    assert.equal((await after.query("SELECT operator_token IS NULL AS released FROM trading.maintenance_admission WHERE id=1")).rows[0].released, true);
  } finally { await after.end(); }
  const audit = orch.loadReceipts(ctx.auditDir).receipts;
  assert.deepEqual(orch.verifyAuditChain(audit), []);
  assert.deepEqual(orch.subsequentAuditOrderBlockers(audit,true), []);
  assert.ok(!audit.some(({receipt}) => receipt.phase.startsWith("adjudicate-")));
  const report = cp.execFileSync(process.execPath, [
    path.join(__dirname, "production-maintenance-orchestrator.cjs"),
    "--context", ctxFile, "--subsequent-release", "--preserve-sessions", "--audit-report",
  ], {encoding: "utf8"});
  write(path.join(work, "subsequent-audit-report.json"), JSON.parse(report));
  console.log("Subsequent-release disposable PostgreSQL rehearsal PASS; historical accounting and session authority unchanged.");
}

main().catch(error => { console.error("Subsequent rehearsal failed:", error.message); process.exitCode = 1; });
