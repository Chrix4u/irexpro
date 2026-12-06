"use strict";

// Offline diagnostic projection, never an admission/activation decision.
// No database, broker, process control or configuration access.
const {
  verifyDeploymentReadiness,
  verifyAccountingIntegrity,
} = require("./maintenance-verify.cjs");

const TYPES = ["DEMO", "LIVE"];
const COUNTS = ["unresolvedOrders", "tradesClosedWithNullEconomics"];
const ACCOUNT_CODES = new Set([
  "ACCOUNT_CONNECTIONS_INVALID",
  "ACCOUNT_NOT_CONNECTED",
  "ACCOUNT_CREDENTIALS_NOT_VERIFIED",
  "ACCOUNT_SESSION_ACTIVE_DURING_READINESS",
  "ACCOUNT_TYPE_ABSENT",
]);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

function operationalDomainReport(input) {
  const evidence = input && typeof input === "object" ? input : {};
  const readiness = verifyDeploymentReadiness(evidence.readiness);
  const accounting = verifyAccountingIntegrity(evidence.accounting);
  const shared = [];
  const domains = Object.fromEntries(TYPES.map((type) => [type, {
    readinessIssues: [],
    historicalAccounting: { status: "UNVERIFIED" },
  }]));

  // Attribute only known account-scoped messages. Unknown/malformed
  // evidence remains shared; never convert a global HOLD into a pass.
  for (const issue of readiness.blockers ?? []) {
    const [code, type, extra] = issue.split(":");
    if (ACCOUNT_CODES.has(code) && TYPES.includes(type) && extra === undefined)
      domains[type].readinessIssues.push(issue);
    else shared.push(code === "ACCOUNT_TYPE_INVALID" ? "ACCOUNT_TYPE_INVALID" : issue);
  }

  const accounts = evidence.readiness?.accounts;
  if (Array.isArray(accounts)) {
    for (const type of TYPES) {
      const rows = accounts.filter((row) => row?.accountType === type);
      if (rows.length > 1) shared.push("DUPLICATE_ACCOUNT_TYPE_EVIDENCE:" + type);
      for (const row of rows) {
        if (["connections", "connected", "credentialsVerified", "nonEndedSessions"]
          .some((key) => !isCount(row[key]))) {
          shared.push("ACCOUNT_COUNTS_INVALID:" + type);
        } else if (row.connected > row.connections ||
                   row.credentialsVerified > row.connections) {
          shared.push("ACCOUNT_COUNTS_INCONSISTENT:" + type);
        }
      }
    }
  }

  for (const issue of accounting.blockers ?? []) shared.push(issue);
  // Current integrity gate does not, by itself, certify all historical
  // settlements. Display residue explicitly, with no authority implications.
  const global = Object.fromEntries(COUNTS.map((key) => [
    key, isCount(evidence.accounting?.[key]) ? evidence.accounting[key] : null,
  ]));
  const buckets = evidence.accountingByType;
  const partitionComplete =
    accounting.status === "PASS" &&
    buckets && typeof buckets === "object" && !Array.isArray(buckets) &&
    Object.keys(buckets).length === TYPES.length &&
    TYPES.every((type) => COUNTS.every((key) => isCount(buckets[type]?.[key]))) &&
    COUNTS.every((key) => global[key] !== null &&
      TYPES.reduce((sum, type) => sum + buckets[type][key], 0) === global[key]);

  if (partitionComplete) {
    for (const type of TYPES) {
      const counts = Object.fromEntries(COUNTS.map((key) => [key, buckets[type][key]]));
      domains[type].historicalAccounting = {
        status: "REPORTED_COUNTS_ONLY_NOT_CERTIFIED", ...counts,
      };
    }
  } else {
    shared.push("HISTORICAL_ACCOUNTING_ATTRIBUTION_UNVERIFIED");
  }

  return {
    status: "DIAGNOSTIC_ONLY_NOT_AUTHORIZATION",
    existingReadinessStatus: readiness.status,
    existingAccountingIntegrityStatus: accounting.status,
    sharedIssues: [...new Set(shared)],
    accountDomains: domains,
    globalHistoricalAccounting: global,
    historicalAttribution: partitionComplete ?
      "TOTALS_MATCH_REPORTED_PARTITION_NOT_PROOF" : "UNVERIFIED",
    tradingAdmission: "UNCHANGED_EXISTING_CONTROLS",
    productionCertification: "NOT_EVALUATED",
  };
}

module.exports = { operationalDomainReport };
