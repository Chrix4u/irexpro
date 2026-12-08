#!/usr/bin/env node
"use strict";

// Read-only preflight for a subsequent release after historical reconciliation.
// No repair, migration, service switch, fence mutation or trading action.
// This is not a replacement for protected production authorization.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { loadCompiledMigrationInventory } = require("./production-maintenance-orchestrator.cjs");
const { assertLedger } = require("./migration-ledger-contract.cjs");
const { accountingEvidenceSql, verifyAccountingIntegrity } = require("./maintenance-verify.cjs");
const { databaseConfig } = require("./maintenance-runtime-paths.cjs");

function reviewBaseline(inventory, ledger, evidence, expected) {
  const blockers = [];
  try {
    assertLedger(inventory, ledger);
  } catch {
    blockers.push("LEDGER_NOT_EXACT_COMPILED_INVENTORY");
  }
  const verdict = verifyAccountingIntegrity(evidence);
  if (verdict.status !== "PASS") blockers.push(...(verdict.blockers || ["ACCOUNTING_REFUSED"]));
  for (const key of ["disposedOrders", "closureObservations", "settlementReceipts", "unresolvedOrders", "exceptionOrders"]) {
    if (!Number.isSafeInteger(expected?.[key]) || expected[key] < 0 ||
        !Number.isSafeInteger(evidence?.[key]) || evidence[key] !== expected[key]) {
      blockers.push("BASELINE_MISMATCH:" + key);
    }
  }
  if (evidence?.disposedOrders !== evidence?.closureObservations) blockers.push("CLOSURE_COUNT_MISMATCH");
  if (evidence?.tradesClosedWithNullEconomics !== 0) blockers.push("NULL_ECONOMICS_REMAIN");
  if (evidence?.settlementTradeMismatches !== 0) blockers.push("SETTLEMENT_MISMATCH");
  return {
    status: blockers.length ? "HOLD" : "READ_ONLY_BASELINE_PASS_NOT_CUTOVER_AUTHORIZATION",
    blockers: [...new Set(blockers)],
    compiledMigrations: inventory.length,
    appliedMigrations: ledger.length,
    accounting: verdict.report ?? null,
  };
}

async function main(args) {
  if (args.length !== 6) throw new Error("USAGE");
  const [releaseArg, sha, runArg, disposedArg, settlementsArg, exceptionsArg] = args;
  const release = fs.realpathSync(releaseArg);
  if (!path.isAbsolute(releaseArg) || release !== releaseArg ||
      path.basename(release) !== sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("RELEASE_IDENTITY");
  const receipt = JSON.parse(fs.readFileSync(path.join(release, "release-evidence", "INSTALLATION.json"), "utf8"));
  const run = Number(runArg);
  if (!Number.isSafeInteger(run) || run <= 0 || receipt.sourceSha !== sha ||
      receipt.runId !== run || receipt.status !== "AUTHENTICATED_STAGED_NOT_ACTIVATED") throw new Error("RELEASE_RECEIPT");
  const counts = [disposedArg, settlementsArg, exceptionsArg].map(v => {
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) throw new Error("EXPECTED_COUNT");
    return Number(v);
  });
  const [disposed, settlements, exceptions] = counts;
  const api = path.join(release, "api");
  const inventory = loadCompiledMigrationInventory(path.join(api, "dist"));
  const load = createRequire(path.join(api, "package.json"));
  const { Client } = load("pg");
  const client = new Client(databaseConfig(api, process.env));
  let result;
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout='60s'");
    const ledger = (await client.query("SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name")).rows;
    const evidence = (await client.query(accountingEvidenceSql())).rows[0];
    result = reviewBaseline(inventory, ledger, evidence, {
      disposedOrders: disposed,
      closureObservations: disposed,
      settlementReceipts: settlements,
      unresolvedOrders: exceptions,
      exceptionOrders: exceptions,
    });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
  console.log(JSON.stringify({sourceSha: sha, runId: run, ...result}));
  if (result.status === "HOLD") process.exitCode = 12;
}

function selfTest() {
  const inventory = [{timestamp:"1796270005000",name:"RestoreOrderStatusConstraint1796270005000"}];
  const expected = {disposedOrders:248,closureObservations:248,settlementReceipts:3,unresolvedOrders:9,exceptionOrders:9};
  const evidence = {...expected,fillEvidenceRows:231,bookedOrders:1314,
    nativeBookedOrderLedgerMismatches:0,orphanFillEvidence:0,duplicateFillEvidenceDealIds:0,
    appendOnlyTriggersMissing:0,tradesClosedWithNullEconomics:0,
    legacyFilledOrdersWithoutNativeEvidence:1157,dispositionLedgerMismatches:0,
    orphanClosureObservations:0,settlementTradeMismatches:0};
  assert.equal(reviewBaseline(inventory, inventory, evidence, expected).status, "READ_ONLY_BASELINE_PASS_NOT_CUTOVER_AUTHORIZATION");
  assert.equal(reviewBaseline(inventory, [], evidence, expected).status, "HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,unresolvedOrders:10}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,closureObservations:247}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,settlementReceipts:2}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,tradesClosedWithNullEconomics:1}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,settlementTradeMismatches:1}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, {...evidence,dispositionLedgerMismatches:1}, expected).status,"HOLD");
  assert.equal(reviewBaseline(inventory, inventory, evidence, {}).status,"HOLD");
  console.log("Subsequent-release baseline self-test: 9 checks passed");
}
module.exports = {reviewBaseline};
if (require.main === module) {
  if (process.argv[2] === "--self-test" && process.argv.length === 3) selfTest();
  else main(process.argv.slice(2)).catch(() => {
    console.log(JSON.stringify({status:"HOLD",blockers:["READ_ONLY_PREFLIGHT_REFUSED"]}));
    process.exitCode = 12;
  });
}
