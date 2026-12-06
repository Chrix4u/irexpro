"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { operationalDomainReport } = require("./operational-domain-report.cjs");
const { HEALTH_SERVICES, verifyDeploymentReadiness, verifyAccountingIntegrity } =
  require("./maintenance-verify.cjs");

function fixture() {
  return {
    readiness: {
      probes: Object.fromEntries(HEALTH_SERVICES.map((s) => [s, { status: "http", httpStatus: 200 }])),
      fence: { held: true },
      accounts: ["DEMO", "LIVE"].map((accountType) => ({
        accountType, connections: 1, connected: 1, credentialsVerified: 1, nonEndedSessions: 0,
      })),
    },
    accounting: {
      unresolvedOrders: 4, exceptionOrders: 4, fillEvidenceRows: 0, bookedOrders: 0,
      nativeBookedOrderLedgerMismatches: 0, orphanFillEvidence: 0,
      duplicateFillEvidenceDealIds: 0, appendOnlyTriggersMissing: 0,
      tradesClosedWithNullEconomics: 1, legacyFilledOrdersWithoutNativeEvidence: 0,
      disposedOrders: 0, dispositionLedgerMismatches: 0, orphanClosureObservations: 0,
      settlementReceipts: 0, settlementTradeMismatches: 0, closureObservations: 0,
    },
    accountingByType: {
      DEMO: { unresolvedOrders: 4, tradesClosedWithNullEconomics: 1 },
      LIVE: { unresolvedOrders: 0, tradesClosedWithNullEconomics: 0 },
    },
  };
}

test("separates reported DEMO residue without granting LIVE admission", () => {
  const input = fixture();
  const before = structuredClone(input);
  const report = operationalDomainReport(input);
  assert.deepEqual(input, before);
  assert.equal(report.existingReadinessStatus, "HOLD");
  assert.ok(report.sharedIssues.includes("MAINTENANCE_FENCE_STILL_HELD"));
  assert.equal(report.accountDomains.DEMO.historicalAccounting.unresolvedOrders, 4);
  assert.equal(report.accountDomains.LIVE.historicalAccounting.unresolvedOrders, 0);
  assert.equal(report.tradingAdmission, "UNCHANGED_EXISTING_CONTROLS");
  assert.equal(report.productionCertification, "NOT_EVALUATED");
});

test("account-specific failures stay attributed while shared health remains shared", () => {
  const input = fixture();
  input.readiness.accounts[0].connected = 0;
  input.readiness.accounts[1].credentialsVerified = 0;
  input.readiness.probes.apiReady.httpStatus = 503;
  const report = operationalDomainReport(input);
  assert.deepEqual(report.accountDomains.DEMO.readinessIssues, ["ACCOUNT_NOT_CONNECTED:DEMO"]);
  assert.deepEqual(report.accountDomains.LIVE.readinessIssues, ["ACCOUNT_CREDENTIALS_NOT_VERIFIED:LIVE"]);
  assert.ok(report.sharedIssues.includes("HEALTH_PROBE_NOT_OK:apiReady"));
});

test("missing, mismatched or extra accounting cohorts remain unverified", () => {
  for (const change of [
    (x) => delete x.accountingByType,
    (x) => x.accountingByType.DEMO.unresolvedOrders++,
    (x) => x.accountingByType.UNKNOWN = {},
    (x) => x.accountingByType.LIVE.unresolvedOrders = -1,
  ]) {
    const input = fixture(); change(input);
    const report = operationalDomainReport(input);
    assert.equal(report.historicalAttribution, "UNVERIFIED");
    assert.equal(report.accountDomains.LIVE.historicalAccounting.status, "UNVERIFIED");
  }
});

test("global accounting integrity failure remains shared and invalidates attribution", () => {
  const input = fixture(); input.accounting.orphanFillEvidence = 1;
  const report = operationalDomainReport(input);
  assert.equal(report.existingAccountingIntegrityStatus, "HOLD");
  assert.ok(report.sharedIssues.includes("ORPHAN_FILL_EVIDENCE"));
  assert.equal(report.historicalAttribution, "UNVERIFIED");
});

test("duplicate, missing and inconsistent account records are surfaced", () => {
  const input = fixture();
  input.readiness.accounts = [input.readiness.accounts[0], {...input.readiness.accounts[0], connected: 2}];
  const report = operationalDomainReport(input);
  assert.ok(report.sharedIssues.includes("DUPLICATE_ACCOUNT_TYPE_EVIDENCE:DEMO"));
  assert.ok(report.sharedIssues.includes("ACCOUNT_COUNTS_INCONSISTENT:DEMO"));
  assert.ok(report.accountDomains.LIVE.readinessIssues.includes("ACCOUNT_TYPE_ABSENT:LIVE"));
});

test("missing evidence never becomes readiness certification", () => {
  const report = operationalDomainReport(null);
  assert.equal(report.existingReadinessStatus, "HOLD");
  assert.equal(report.existingAccountingIntegrityStatus, "HOLD");
  assert.equal(report.historicalAttribution, "UNVERIFIED");
});

test("even passing existing validators is not trading authorization", () => {
  const input = fixture(); input.readiness.fence.held = false;
  const report = operationalDomainReport(input);
  assert.equal(report.existingReadinessStatus, verifyDeploymentReadiness(input.readiness).status);
  assert.equal(report.existingAccountingIntegrityStatus, verifyAccountingIntegrity(input.accounting).status);
  assert.equal(report.status, "DIAGNOSTIC_ONLY_NOT_AUTHORIZATION");
  assert.equal(report.tradingAdmission, "UNCHANGED_EXISTING_CONTROLS");
});
