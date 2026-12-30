#!/usr/bin/env node
"use strict";

// Read-only maintenance verification domains. Every domain classifies evidence
// and fails closed (HOLD) on anything that cannot be proven. No script in this
// file writes to the database, starts or stops a service, contacts a broker,
// or releases the maintenance admission fence.
//
// Domains:
//   backup     - freshness and integrity of the last recorded pg_dump manifest
//   drain      - worker process and ingress quiescence evidence
//   fence      - maintenance admission ownership plus strict drain counts
//   accounting - post-repair accounting integrity invariants (read-only)
//   readiness  - post-deployment health and independent DEMO/LIVE readiness
//
// Manifest recording (--record) only writes a private JSON manifest next to
// the operator's own backup directory; it never mutates trading data.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
// Shared resolution for BOTH maintenance layouts (repository checkout and
// authenticated hosted runtime package).
const maintenancePaths = require("./maintenance-runtime-paths.cjs");

const DOMAINS = ["backup", "drain", "fence", "accounting", "readiness"];
const HOLD_EXIT = 12;

function hashOpenFile(fd) {
  // Hash the already-open descriptor: content and identity cannot diverge.
  const h = crypto.createHash("sha256");
  const buffer = Buffer.alloc(65536);
  for (;;) {
    const n = fs.readSync(fd, buffer, 0, buffer.length, null);
    if (n === 0) return h.digest("hex");
    h.update(buffer.subarray(0, n));
  }
}

function inspectPrivateFile(file, what) {
  // One open() binds the privacy check and the content to the same inode;
  // a path cannot be swapped between the check and the read.
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(what + "_FILE_NOT_FOUND");
    if (stat.mode & 0o077) throw new Error(what + "_FILE_NOT_PRIVATE");
    return { fd, stat };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readPrivateFile(file, what, limitBytes = 16 * 1024 * 1024) {
  const { fd } = inspectPrivateFile(file, what);
  try {
    const chunks = [];
    let length = 0;
    const buffer = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, n)));
      length += n;
      if (length > limitBytes) throw new Error(what + "_FILE_TOO_LARGE");
    }
    return Buffer.concat(chunks);
  } finally {
    fs.closeSync(fd);
  }
}

const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isIsoTime = (v) =>
  typeof v === "string" &&
  !Number.isNaN(Date.parse(v)) &&
  /^2[0-9]{3}-[0-9]{2}-[0-9]{2}T/.test(v);

// ---------------------------------------------------------------------------
// backup
// ---------------------------------------------------------------------------

function validateBackupManifest(manifest, expectedDatabase) {
  if (!manifest || typeof manifest !== "object") return "MANIFEST_NOT_OBJECT";
  if (manifest.schema !== 1) return "MANIFEST_SCHEMA";
  if (!isIsoTime(manifest.completedAt)) return "MANIFEST_COMPLETED_AT";
  if (!isHex64(manifest.dumpSha256)) return "MANIFEST_DUMP_SHA256";
  if (
    !Number.isSafeInteger(manifest.dumpSizeBytes) ||
    manifest.dumpSizeBytes <= 0
  )
    return "MANIFEST_DUMP_SIZE";
  if (typeof manifest.database !== "string" || manifest.database.length === 0)
    return "MANIFEST_DATABASE";
  if (expectedDatabase && manifest.database !== expectedDatabase)
    return "MANIFEST_DATABASE_MISMATCH";
  if (
    typeof manifest.operatorLabel !== "string" ||
    !manifest.operatorLabel.trim()
  )
    return "MANIFEST_OPERATOR_LABEL";
  if (
    !Number.isSafeInteger(manifest.migrationCount) ||
    manifest.migrationCount < 0
  )
    return "MANIFEST_MIGRATION_COUNT";
  if (!isHex64(manifest.migrationDigest)) return "MANIFEST_MIGRATION_DIGEST";
  if (!isIsoTime(manifest.recordedAt)) return "MANIFEST_RECORDED_AT";
  return null;
}

/** Pure classification of backup evidence. */
function verifyBackupFreshness(manifests, options) {
  const now = options?.now ?? Date.now();
  const maxAgeMinutes = options?.maxAgeMinutes ?? 24 * 60;
  const expectedDatabase = options?.expectedDatabase ?? null;
  const blockers = [];
  if (!Array.isArray(manifests) || manifests.length === 0) {
    return { status: "HOLD", blockers: ["NO_BACKUP_MANIFEST"] };
  }
  const parsed = [];
  for (const entry of manifests) {
    const manifest = entry?.manifest;
    const problem = validateBackupManifest(manifest, expectedDatabase);
    if (problem) {
      blockers.push(problem);
      continue;
    }
    if (entry.fileName === undefined || entry.fileName === null)
      blockers.push("MANIFEST_FILE_NAME");
    parsed.push({ manifest, fileName: entry.fileName });
  }
  if (parsed.length === 0)
    return { status: "HOLD", blockers: [...new Set(blockers)] };
  parsed.sort((a, b) =>
    a.manifest.completedAt < b.manifest.completedAt ? 1 : -1,
  );
  const latest = parsed[0].manifest;
  const ageMinutes = (now - Date.parse(latest.completedAt)) / 60000;
  if (!(ageMinutes >= 0)) blockers.push("BACKUP_COMPLETED_IN_FUTURE");
  if (ageMinutes > maxAgeMinutes) blockers.push("BACKUP_STALE");
  if (
    Date.parse(latest.recordedAt) < Date.parse(latest.completedAt) - 1000 ||
    Date.parse(latest.recordedAt) > now + 1000
  )
    blockers.push("BACKUP_RECORDED_AT_IMPLAUSIBLE");
  if (blockers.length)
    return { status: "HOLD", blockers: [...new Set(blockers)] };
  return {
    status: "PASS",
    latest: {
      fileName: parsed[0].fileName,
      completedAt: latest.completedAt,
      dumpPath: latest.dumpPath,
      dumpSha256: latest.dumpSha256,
      dumpSizeBytes: latest.dumpSizeBytes,
      database: latest.database,
      migrationCount: latest.migrationCount,
      ageMinutes: Math.round(ageMinutes * 10) / 10,
    },
  };
}

function readBackupManifests(dir) {
  const resolved = path.resolve(dir);
  // Directory privacy is verified on an open descriptor; each manifest file
  // is separately privacy-checked through its own descriptor when read.
  const dirFd = fs.openSync(resolved, "r");
  try {
    const stat = fs.fstatSync(dirFd);
    if (!stat.isDirectory())
      throw new Error("BACKUP_MANIFEST_DIR_NOT_DIRECTORY");
    if (stat.mode & 0o077) throw new Error("BACKUP_MANIFEST_DIR_NOT_PRIVATE");
  } finally {
    fs.closeSync(dirFd);
  }
  return fs
    .readdirSync(resolved)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      fileName: name,
      manifest: JSON.parse(
        readPrivateFile(path.join(resolved, name), "BACKUP_MANIFEST").toString(
          "utf8",
        ),
      ),
    }));
}

function recordBackupManifest(options) {
  const dump = path.resolve(options.dumpFile);
  const fd = fs.openSync(dump, "r");
  let dumpSha256;
  let dumpSizeBytes;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) throw new Error("DUMP_FILE_INVALID");
    dumpSizeBytes = stat.size;
    dumpSha256 = hashOpenFile(fd);
  } finally {
    fs.closeSync(fd);
  }
  const manifest = {
    schema: 1,
    database: options.database,
    dumpPath: dump,
    dumpSha256,
    dumpSizeBytes,
    completedAt: new Date(options.completedAt ?? Date.now()).toISOString(),
    migrationCount: options.migrationCount,
    migrationDigest: options.migrationDigest,
    operatorLabel: options.operatorLabel,
    recordedAt: new Date().toISOString(),
  };
  const problem = validateBackupManifest(manifest, options.database);
  if (problem) throw new Error("RECORDED_MANIFEST_INVALID: " + problem);
  const dir = path.resolve(options.manifestDir);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const fileName =
    "backup-" +
    manifest.completedAt.replace(/[^0-9]/g, "").slice(0, 14) +
    ".json";
  const target = path.join(dir, fileName);
  try {
    // 'wx' is the exclusive-creation guarantee itself; no separate probe.
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("MANIFEST_ALREADY_EXISTS");
    throw error;
  }
  return { fileName, manifest };
}

// ---------------------------------------------------------------------------
// drain (worker processes + ingress)
// ---------------------------------------------------------------------------

/** Pure classification of pm2-jlist-shaped process evidence. */
function verifyWorkerDrain(processes, options) {
  const scope = options?.processNamePrefix ?? "irexpro-";
  const blockers = [];
  if (!Array.isArray(processes))
    return { status: "HOLD", blockers: ["PROCESS_EVIDENCE_NOT_ARRAY"] };
  const relevant = processes.filter((p) =>
    typeof p?.name === "string" ? p.name.startsWith(scope) : true,
  );
  if (relevant.length === 0) blockers.push("NO_SCOPED_PROCESS_EVIDENCE");
  for (const p of relevant) {
    const name = typeof p?.name === "string" ? p.name : "<unnamed>";
    if (typeof p?.name !== "string") blockers.push("PROCESS_NAME_INVALID");
    const status = p?.pm2_env?.status;
    if (status !== "stopped") blockers.push("PROCESS_NOT_STOPPED:" + name);
  }
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : {
        status: "PASS",
        processes: relevant.map((p) => ({
          name: p.name,
          status: p.pm2_env.status,
        })),
      };
}

/** Pure classification of ingress probe evidence. */
function verifyIngressDrain(probes, options) {
  const expectedServices = options?.expectedServices ?? [
    "api",
    "web",
    "admin",
    "ai",
  ];
  const blockers = [];
  if (!probes || typeof probes !== "object")
    return { status: "HOLD", blockers: ["INGRESS_EVIDENCE_NOT_OBJECT"] };
  for (const service of expectedServices) {
    const probe = probes[service];
    // Quiescent ingress is proven by connection refusal (service down) or an
    // explicit unavailable/maintenance response. A 200 proves the opposite.
    const quiescent =
      probe?.status === "connection_refused" ||
      probe?.status === "maintenance" ||
      (probe?.status === "http" && [503, 502].includes(probe?.httpStatus));
    if (!quiescent) blockers.push("INGRESS_NOT_QUIESCENT:" + service);
  }
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : { status: "PASS", probes };
}

// ---------------------------------------------------------------------------
// fence (admission ownership + strict drain counts)
// ---------------------------------------------------------------------------

const DRAIN_COUNT_FIELDS = [
  "non_ended_sessions",
  "open_or_pending_trades",
  "unresolved_orders",
  "unexpired_grants",
  "unexpired_confirmations",
];

/** Pure classification of fence + drain-count evidence. */
function verifyFenceOwnership(evidence, options) {
  const expectedRevision = options?.expectedRevision;
  const expectedOwnerLabel = options?.expectedOwnerLabel ?? null;
  const blockers = [];
  const fence = evidence?.fence;
  if (!fence || fence.held !== true)
    return { status: "HOLD", blockers: ["MAINTENANCE_FENCE_NOT_HELD"] };
  if (!expectedRevision || !/^[1-9][0-9]*$/.test(String(expectedRevision)))
    blockers.push("EXPECTED_REVISION_INVALID");
  else if (String(fence.revision) !== String(expectedRevision))
    blockers.push("FENCE_REVISION_MISMATCH");
  if (expectedOwnerLabel && fence.operatorLabel !== expectedOwnerLabel)
    blockers.push("FENCE_OWNER_LABEL_MISMATCH");
  const counts = evidence?.counts;
  if (!counts || typeof counts !== "object")
    blockers.push("DRAIN_COUNTS_MISSING");
  else
    for (const field of DRAIN_COUNT_FIELDS)
      if (!Number.isSafeInteger(counts[field]) || counts[field] < 0)
        blockers.push("DRAIN_COUNT_INVALID:" + field);
      else if (counts[field] !== 0)
        blockers.push("DRAIN_COUNT_NONZERO:" + field);
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : { status: "PASS", fence };
}

// ---------------------------------------------------------------------------
// accounting (post-repair integrity invariants)
// ---------------------------------------------------------------------------

/**
 * Pure classification of accounting integrity evidence collected by the SQL
 * reader below. Every invariant must be provable; report fields are carried
 * for the audit receipt but never alone authorize a PASS.
 */
function verifyAccountingIntegrity(evidence) {
  const blockers = [];
  if (!evidence || typeof evidence !== "object")
    return { status: "HOLD", blockers: ["ACCOUNTING_EVIDENCE_MISSING"] };
  const required = [
    "unresolvedOrders",
    "exceptionOrders",
    "fillEvidenceRows",
    "bookedOrders",
    "nativeBookedOrderLedgerMismatches",
    "orphanFillEvidence",
    "duplicateFillEvidenceDealIds",
    "appendOnlyTriggersMissing",
    "tradesClosedWithNullEconomics",
    "legacyFilledOrdersWithoutNativeEvidence",
    "disposedOrders",
    "dispositionLedgerMismatches",
    "orphanClosureObservations",
  ];
  for (const field of required)
    if (!Number.isSafeInteger(evidence[field]) || evidence[field] < 0)
      blockers.push("ACCOUNTING_FIELD_INVALID:" + field);
  if (blockers.length)
    return { status: "HOLD", blockers: [...new Set(blockers)] };
  if (evidence.nativeBookedOrderLedgerMismatches !== 0)
    blockers.push("NATIVE_BOOKED_ORDER_LEDGER_MISMATCH");
  if (evidence.orphanFillEvidence !== 0) blockers.push("ORPHAN_FILL_EVIDENCE");
  if (evidence.duplicateFillEvidenceDealIds !== 0)
    blockers.push("DUPLICATE_FILL_EVIDENCE_DEAL");
  if (
    evidence.settlementReceipts > 0 &&
    evidence.settlementTradeMismatches !== 0
  )
    blockers.push("SETTLEMENT_RECEIPT_TRADE_MISMATCH");
  if (evidence.appendOnlyTriggersMissing !== 0)
    blockers.push("APPEND_ONLY_TRIGGER_MISSING");
  // Disposition ledger invariants: every terminally dispositioned order
  // carries its authenticated closure observation with zero fill state, and
  // every closure observation belongs to a dispositioned order.
  if (evidence.dispositionLedgerMismatches !== 0)
    blockers.push("DISPOSITION_LEDGER_MISMATCH");
  if (evidence.orphanClosureObservations !== 0)
    blockers.push("ORPHAN_CLOSURE_OBSERVATION");
  return {
    status: blockers.length ? "HOLD" : "PASS",
    blockers: [...new Set(blockers)],
    report: {
      unresolvedOrders: evidence.unresolvedOrders,
      exceptionOrders: evidence.exceptionOrders,
      bookedOrders: evidence.bookedOrders,
      fillEvidenceRows: evidence.fillEvidenceRows,
      settlementReceipts: evidence.settlementReceipts,
      disposedOrders: evidence.disposedOrders,
      closureObservations: evidence.closureObservations,
      tradesClosedWithNullEconomics: evidence.tradesClosedWithNullEconomics,
      legacyFilledOrdersWithoutNativeEvidence:
        evidence.legacyFilledOrdersWithoutNativeEvidence,
    },
  };
}

function accountingEvidenceSql() {
  return `
    SELECT
      (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') AS "unresolvedOrders",
      (SELECT count(*)::int FROM trading.orders o WHERE o.status='RECONCILIATION_PENDING'
         AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id)) AS "exceptionOrders",
      (SELECT count(*)::int FROM trading.orders WHERE status='FILLED') AS "bookedOrders",
      (SELECT count(*)::int FROM trading.orders WHERE status='FILLED' AND provider_deal_id IS NULL) AS "legacyFilledOrdersWithoutNativeEvidence",
      (SELECT count(*)::int FROM trading.order_fill_evidence) AS "fillEvidenceRows",
      (SELECT count(*)::int FROM trading.historical_demo_settlement_receipts) AS "settlementReceipts",
      (SELECT count(*)::int FROM trading.historical_demo_settlement_receipts r
         JOIN trading.trades t ON t.id=r.trade_id
         WHERE t.exit_price IS DISTINCT FROM (r.economics->>'exitPrice')::numeric
            OR t.realised_pnl IS DISTINCT FROM (r.economics->>'realisedPnl')::numeric
            OR t.commission IS DISTINCT FROM (r.economics->>'commission')::numeric
            OR t.swap IS DISTINCT FROM (r.economics->>'swap')::numeric) AS "settlementTradeMismatches",
      (SELECT count(*)::int FROM trading.orders o
         WHERE o.status='FILLED' AND o.provider_deal_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM trading.order_fill_evidence f
              WHERE f.order_id=o.id AND f.broker_connection_id=o.broker_connection_id
                AND f.quantity=o.filled_quantity AND f.price=o.avg_fill_price
                AND f.provider_deal_id=o.provider_deal_id
                AND f.provider_order_id=o.provider_order_id
                AND f.provider_position_id=o.provider_position_id)) AS "nativeBookedOrderLedgerMismatches",
      (SELECT count(*)::int FROM trading.order_fill_evidence f
         WHERE NOT EXISTS (SELECT 1 FROM trading.orders o WHERE o.id=f.order_id)) AS "orphanFillEvidence",
      (SELECT count(*)::int FROM (
         SELECT provider_deal_id, broker_connection_id FROM trading.order_fill_evidence
         WHERE provider_deal_id IS NOT NULL
         GROUP BY provider_deal_id, broker_connection_id HAVING count(*)>1) d) AS "duplicateFillEvidenceDealIds",
      (SELECT count(*)::int FROM trading.trades WHERE status='CLOSED'
         AND exit_price IS NULL AND realised_pnl IS NULL AND commission IS NULL AND swap IS NULL) AS "tradesClosedWithNullEconomics",
      (SELECT count(*)::int FROM (
         SELECT 'trading.order_fill_evidence' AS t UNION ALL
         SELECT 'trading.historical_demo_settlement_receipts' UNION ALL
         SELECT 'trading.historical_demo_closure_observations' UNION ALL
         SELECT 'trading.account_performance_reporting_periods') expected(t)
         WHERE NOT EXISTS (
           SELECT 1 FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid
           JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname||'.'||c.relname=t AND NOT g.tgisinternal AND g.tgenabled='O')) AS "appendOnlyTriggersMissing",
      (SELECT count(*)::int FROM trading.orders WHERE status='PROVIDER_CLOSED_UNATTRIBUTED') AS "disposedOrders",
      (SELECT count(*)::int FROM trading.historical_demo_closure_observations) AS "closureObservations",
      (SELECT count(*)::int FROM trading.orders o
         WHERE o.status='PROVIDER_CLOSED_UNATTRIBUTED'
           AND (o.filled_quantity<>0 OR o.avg_fill_price IS NOT NULL
                OR o.provider_order_id IS NOT NULL OR o.provider_position_id IS NOT NULL
                OR o.provider_deal_id IS NOT NULL
                OR o.finalized_at IS NULL
                OR NOT EXISTS (SELECT 1 FROM trading.historical_demo_closure_observations r
                   WHERE r.order_id=o.id AND r.classification='PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN')
                OR EXISTS (SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id))) AS "dispositionLedgerMismatches",
      (SELECT count(*)::int FROM trading.historical_demo_closure_observations r
         WHERE NOT EXISTS (SELECT 1 FROM trading.orders o
           WHERE o.id=r.order_id AND o.status='PROVIDER_CLOSED_UNATTRIBUTED')) AS "orphanClosureObservations"
  `;
}

// ---------------------------------------------------------------------------
// readiness (post-deployment health + independent DEMO/LIVE checks)
// ---------------------------------------------------------------------------

const HEALTH_SERVICES = ["apiLive", "apiReady", "web", "admin", "ai"];

/** Pure classification of health probes + per-account-type readiness. */
function verifyDeploymentReadiness(evidence, options) {
  const requireFenceReleased = options?.requireFenceReleased ?? true;
  const preserveSessions = options?.preserveSessions === true;
  const blockers = [];
  if (!evidence || typeof evidence !== "object")
    return { status: "HOLD", blockers: ["READINESS_EVIDENCE_MISSING"] };
  const probes = evidence.probes ?? {};
  for (const service of HEALTH_SERVICES) {
    const probe = probes[service];
    if (probe?.status !== "http" || probe?.httpStatus !== 200)
      blockers.push("HEALTH_PROBE_NOT_OK:" + service);
  }
  if (requireFenceReleased) {
    const fence = evidence.fence;
    if (!fence || fence.held !== false)
      blockers.push("MAINTENANCE_FENCE_STILL_HELD");
  }
  const accounts = evidence.accounts;
  if (!Array.isArray(accounts) || (!preserveSessions && accounts.length === 0))
    blockers.push("ACCOUNT_READINESS_EVIDENCE_MISSING");
  else {
    const seen = new Set();
    for (const account of accounts) {
      const type = account?.accountType;
      if (!["DEMO", "LIVE"].includes(type)) {
        blockers.push("ACCOUNT_TYPE_INVALID:" + String(type));
        continue;
      }
      seen.add(type);
      if (
        !Number.isSafeInteger(account?.connections) ||
        account.connections <= 0
      )
        blockers.push("ACCOUNT_CONNECTIONS_INVALID:" + type);
      else {
        if (!preserveSessions && account.connected !== account.connections)
          blockers.push("ACCOUNT_NOT_CONNECTED:" + type);
        if (!preserveSessions && account.credentialsVerified !== account.connections)
          blockers.push("ACCOUNT_CREDENTIALS_NOT_VERIFIED:" + type);
      }
      if (preserveSessions && account.activeUnreadySessions !== 0)
        blockers.push("ACTIVE_ACCOUNT_NOT_READY:" + type);
      if (!Number.isSafeInteger(account.nonEndedSessions) || account.nonEndedSessions < 0 ||
          (!preserveSessions && account.nonEndedSessions !== 0))
        blockers.push("ACCOUNT_SESSION_ACTIVE_DURING_READINESS:" + type);
    }
    for (const type of ["DEMO", "LIVE"])
      if (!preserveSessions && !seen.has(type)) blockers.push("ACCOUNT_TYPE_ABSENT:" + type);
  }
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : {
        status: "PASS",
        accounts: accounts.map((a) => ({
          accountType: a.accountType,
          connections: a.connections,
        })),
      };
}

function readinessEvidenceSql() {
  return `
    SELECT c.account_type AS "accountType",
      count(*)::int AS "connections",
      count(*) FILTER (WHERE c.status='CONNECTED')::int AS "connected",
      count(*) FILTER (WHERE c.credential_status='VERIFIED')::int AS "credentialsVerified",
      (SELECT count(*)::int FROM trading.trading_sessions s
         WHERE s.status <> 'ENDED' AND EXISTS (
           SELECT 1 FROM broker.broker_connections c2
           WHERE c2.id = s.broker_connection_id
             AND c2.account_type = c.account_type
             AND c2.deleted_at IS NULL)) AS "nonEndedSessions",
      (SELECT count(*)::int FROM trading.trading_sessions s
        JOIN broker.broker_connections c2 ON s.broker_connection_id=c2.id
        WHERE s.status='ACTIVE' AND c2.account_type=c.account_type
          AND NOT COALESCE(c2.deleted_at IS NULL AND s.user_id=c2.user_id AND
            c2.status='CONNECTED' AND (c2.broker_id='paper-broker' OR
            (c2.credential_status='VERIFIED' AND c2.authorization_status='ACTIVE')),false))
        AS "activeUnreadySessions"
    FROM broker.broker_connections c
    WHERE c.account_type IN ('DEMO','LIVE') AND c.deleted_at IS NULL
    GROUP BY c.account_type ORDER BY c.account_type
  `;
}

// ---------------------------------------------------------------------------
// database access (read-only)
// ---------------------------------------------------------------------------

function resolveClientModule() {
  const api = maintenancePaths.resolveApiRoot(process.env);
  const config = maintenancePaths.databaseConfig(api, process.env);
  const { Client } = require(path.join(api, "node_modules/pg"));
  return { Client, config };
}

async function withClient(fn) {
  const { Client, config } = resolveClientModule();
  const client = new Client({
    ...config,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    application_name: "irexpro_maintenance_verify_readonly",
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function readFenceEvidence(client, expectedRevision) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM trading.trading_sessions WHERE status <> 'ENDED') non_ended_sessions,
        (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) open_or_pending_trades,
        (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','PROVIDER_CLOSED_UNATTRIBUTED')) unresolved_orders,
        (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) unexpired_grants,
        (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) unexpired_confirmations
    `);
    const fence = await client.query(
      'SELECT revision::text, operator_token IS NOT NULL AS held, operator_label AS "operatorLabel" FROM trading.maintenance_admission WHERE id=1',
    );
    return { counts: counts.rows[0], fence: fence.rows[0] ?? null };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) {
      args._.push(key);
      continue;
    }
    const next = argv[i + 1];
    if (key === "--self-test") {
      args.selfTest = true;
      i++;
      continue;
    }
    if (next === undefined || next.startsWith("--")) {
      args[key.slice(2)] = true;
      continue;
    }
    args[key.slice(2)] = next;
    i++;
  }
  return args;
}

function usage() {
  return [
    "usage: maintenance-verify.cjs --domain <backup|drain|fence|accounting|readiness> [options]",
    "  backup:     --manifest-dir DIR [--max-age-minutes N] [--expected-database NAME]",
    "              [--record --dump-file F --database NAME --operator-label L]",
    "                          --migration-count N --migration-digest SHA256]",
    "  drain:      --process-state FILE --ingress-state FILE [--process-name-prefix P]",
    "  fence:      --expected-revision N [--expected-owner-label L]",
    "  accounting: (database evidence only)",
    "  readiness:  --probe-file FILE [--allow-fence-held] [--preserve-sessions]",
    "  --self-test runs the pure-logic unit tests",
  ].join("\n");
}

function readJsonFile(file, what) {
  return JSON.parse(readPrivateFile(path.resolve(file), what).toString("utf8"));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) return selfTest();
  if (!args.domain || !DOMAINS.includes(args.domain)) {
    process.stderr.write(usage() + "\n");
    process.exitCode = 64;
    return;
  }
  try {
    const verdict = await runDomain(args);
    const output = {
      domain: args.domain,
      status: verdict.status,
      blockers: verdict.blockers ?? [],
      ...verdict,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    if (verdict.status !== "PASS") process.exitCode = HOLD_EXIT;
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        domain: args.domain,
        status: "HOLD",
        blockers: ["EVIDENCE_UNAVAILABLE"],
        detail: String(error?.message ?? error),
      }) + "\n",
    );
    process.exitCode = HOLD_EXIT;
  }
}

async function runDomain(args) {
  if (args.domain === "backup") {
    if (args.record) {
      const recorded = recordBackupManifest({
        dumpFile: args["dump-file"],
        database: args.database,
        operatorLabel: args["operator-label"],
        migrationCount: Number(args["migration-count"]),
        migrationDigest: args["migration-digest"],
        manifestDir: args["manifest-dir"],
      });
      return { status: "PASS", recorded: recorded.fileName };
    }
    return verifyBackupFreshness(readBackupManifests(args["manifest-dir"]), {
      maxAgeMinutes: Number(args["max-age-minutes"] ?? 24 * 60),
      expectedDatabase: args["expected-database"] ?? null,
    });
  }
  if (args.domain === "drain") {
    const processes = readJsonFile(args["process-state"], "PROCESS_STATE");
    const ingress = readJsonFile(args["ingress-state"], "INGRESS_STATE");
    const worker = verifyWorkerDrain(processes, {
      processNamePrefix: args["process-name-prefix"],
    });
    const ingressVerdict = verifyIngressDrain(ingress);
    const blockers = [
      ...(worker.blockers ?? []),
      ...(ingressVerdict.blockers ?? []),
    ];
    return blockers.length
      ? { status: "HOLD", blockers: [...new Set(blockers)] }
      : { status: "PASS", processes: worker.processes, probes: ingress };
  }
  if (args.domain === "fence") {
    const evidence = await withClient((client) =>
      readFenceEvidence(client, args["expected-revision"]),
    );
    return verifyFenceOwnership(evidence, {
      expectedRevision: args["expected-revision"],
      expectedOwnerLabel: args["expected-owner-label"] ?? null,
    });
  }
  if (args.domain === "accounting") {
    const evidence = await withClient(async (client) => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const result = await client.query(accountingEvidenceSql());
        return result.rows[0];
      } finally {
        await client.query("ROLLBACK").catch(() => {});
      }
    });
    return verifyAccountingIntegrity(evidence);
  }
  // readiness
  const probes = readJsonFile(args["probe-file"], "PROBE");
  const accounts = await withClient(async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const fence = await client.query(
        "SELECT operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1",
      );
      const accountRows = await client.query(readinessEvidenceSql());
      return {
        fence: fence.rows[0] ?? null,
        accounts: accountRows.rows,
      };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
  return verifyDeploymentReadiness(
    { probes, fence: accounts.fence, accounts: accounts.accounts },
    { requireFenceReleased: !args["allow-fence-held"], preserveSessions: args["preserve-sessions"] === true },
  );
}

// ---------------------------------------------------------------------------
// self-test (pure logic only; exercised by CI on every push)
// ---------------------------------------------------------------------------

function selfTest() {
  const assert = require("node:assert/strict");
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const good = (over = {}) => ({
    schema: 1,
    database: "irexpro_prod",
    dumpSha256: "a".repeat(64),
    dumpSizeBytes: 1024,
    completedAt: "2026-12-03T11:30:00.000Z",
    migrationCount: 86,
    migrationDigest: "b".repeat(64),
    operatorLabel: "operator",
    recordedAt: "2026-12-03T11:30:05.000Z",
    ...over,
  });

  // backup
  assert.equal(
    verifyBackupFreshness([{ fileName: "a.json", manifest: good() }], {
      now,
      maxAgeMinutes: 60,
    }).status,
    "PASS",
  );
  assert.deepEqual(verifyBackupFreshness([], {}).blockers, [
    "NO_BACKUP_MANIFEST",
  ]);
  assert.ok(
    verifyBackupFreshness(
      [
        {
          fileName: "a.json",
          manifest: good({ completedAt: "2026-12-02T11:30:00.000Z" }),
        },
      ],
      { now, maxAgeMinutes: 60 },
    ).blockers.includes("BACKUP_STALE"),
  );
  assert.ok(
    verifyBackupFreshness(
      [{ fileName: "a.json", manifest: good({ dumpSha256: "zz" }) }],
      {
        now,
      },
    ).blockers.includes("MANIFEST_DUMP_SHA256"),
  );
  assert.ok(
    verifyBackupFreshness(
      [{ fileName: "a.json", manifest: good({ database: "other" }) }],
      { now, expectedDatabase: "irexpro_prod" },
    ).blockers.includes("MANIFEST_DATABASE_MISMATCH"),
  );
  assert.ok(
    verifyBackupFreshness(
      [
        {
          fileName: "a.json",
          manifest: good({ recordedAt: "2026-12-03T10:00:00.000Z" }),
        },
      ],
      { now },
    ).blockers.includes("BACKUP_RECORDED_AT_IMPLAUSIBLE"),
  );
  // newest manifest wins even when a stale one exists
  assert.equal(
    verifyBackupFreshness(
      [
        {
          fileName: "old.json",
          manifest: good({
            completedAt: "2026-12-01T00:00:00.000Z",
            recordedAt: "2026-12-01T00:00:05.000Z",
          }),
        },
        { fileName: "new.json", manifest: good() },
      ],
      { now, maxAgeMinutes: 60 },
    ).status,
    "PASS",
  );

  // drain
  const pm2 = (name, status) => ({
    name,
    pm2_env: { status },
  });
  assert.equal(
    verifyWorkerDrain([
      pm2("irexpro-api-staging", "stopped"),
      pm2("other", "online"),
    ]).status,
    "PASS",
  );
  assert.ok(
    verifyWorkerDrain([pm2("irexpro-api-staging", "online")]).blockers.includes(
      "PROCESS_NOT_STOPPED:irexpro-api-staging",
    ),
  );
  assert.deepEqual(verifyWorkerDrain([]).blockers, [
    "NO_SCOPED_PROCESS_EVIDENCE",
  ]);
  const okProbe = {
    api: { status: "connection_refused" },
    web: { status: "maintenance" },
    admin: { status: "http", httpStatus: 503 },
    ai: { status: "http", httpStatus: 502 },
  };
  assert.equal(verifyIngressDrain(okProbe).status, "PASS");
  assert.ok(
    verifyIngressDrain({
      ...okProbe,
      api: { status: "http", httpStatus: 200 },
    }).blockers.includes("INGRESS_NOT_QUIESCENT:api"),
  );
  assert.ok(
    verifyIngressDrain({ api: { status: "http", httpStatus: 200 } }).blockers
      .length >= 3,
  );

  // fence
  const zero = Object.fromEntries(DRAIN_COUNT_FIELDS.map((k) => [k, 0]));
  assert.equal(
    verifyFenceOwnership(
      {
        fence: { held: true, revision: "2", operatorLabel: "op" },
        counts: zero,
      },
      { expectedRevision: "2", expectedOwnerLabel: "op" },
    ).status,
    "PASS",
  );
  assert.deepEqual(
    verifyFenceOwnership(
      { fence: null, counts: zero },
      { expectedRevision: "2" },
    ).blockers,
    ["MAINTENANCE_FENCE_NOT_HELD"],
  );
  assert.ok(
    verifyFenceOwnership(
      { fence: { held: true, revision: "3" }, counts: zero },
      { expectedRevision: "2" },
    ).blockers.includes("FENCE_REVISION_MISMATCH"),
  );
  assert.ok(
    verifyFenceOwnership(
      {
        fence: { held: true, revision: "2", operatorLabel: "x" },
        counts: { ...zero, unexpired_grants: 2 },
      },
      { expectedRevision: "2" },
    ).blockers.includes("DRAIN_COUNT_NONZERO:unexpired_grants"),
  );

  // accounting
  const goodAccounting = {
    unresolvedOrders: 10,
    exceptionOrders: 10,
    fillEvidenceRows: 248,
    bookedOrders: 248,
    legacyFilledOrdersWithoutNativeEvidence: 0,
    settlementReceipts: 3,
    settlementTradeMismatches: 0,
    nativeBookedOrderLedgerMismatches: 0,
    orphanFillEvidence: 0,
    duplicateFillEvidenceDealIds: 0,
    appendOnlyTriggersMissing: 0,
    tradesClosedWithNullEconomics: 0,
    disposedOrders: 0,
    closureObservations: 0,
    dispositionLedgerMismatches: 0,
    orphanClosureObservations: 0,
  };
  assert.equal(verifyAccountingIntegrity(goodAccounting).status, "PASS");
  const productionDispositionAccounting = {
    ...goodAccounting,
    fillEvidenceRows: 0,
    bookedOrders: 0,
    disposedOrders: 248,
    closureObservations: 248,
  };
  assert.equal(
    verifyAccountingIntegrity(productionDispositionAccounting).status,
    "PASS",
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...productionDispositionAccounting,
      dispositionLedgerMismatches: 1,
    }).blockers.includes("DISPOSITION_LEDGER_MISMATCH"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...productionDispositionAccounting,
      orphanClosureObservations: 3,
    }).blockers.includes("ORPHAN_CLOSURE_OBSERVATION"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...goodAccounting,
      nativeBookedOrderLedgerMismatches: 1,
    }).blockers.includes("NATIVE_BOOKED_ORDER_LEDGER_MISMATCH"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...goodAccounting,
      orphanFillEvidence: 2,
    }).blockers.includes("ORPHAN_FILL_EVIDENCE"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...goodAccounting,
      settlementReceipts: 3,
      settlementTradeMismatches: 2,
    }).blockers.includes("SETTLEMENT_RECEIPT_TRADE_MISMATCH"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...goodAccounting,
      appendOnlyTriggersMissing: 1,
    }).blockers.includes("APPEND_ONLY_TRIGGER_MISSING"),
  );
  assert.ok(
    verifyAccountingIntegrity({
      ...goodAccounting,
      fillEvidenceRows: "x",
    }).blockers.includes("ACCOUNTING_FIELD_INVALID:fillEvidenceRows"),
  );

  // readiness
  const okProbes = Object.fromEntries(
    HEALTH_SERVICES.map((s) => [s, { status: "http", httpStatus: 200 }]),
  );
  const okAccounts = [
    {
      accountType: "DEMO",
      connections: 1,
      connected: 1,
      credentialsVerified: 1,
      nonEndedSessions: 0,
    },
    {
      accountType: "LIVE",
      connections: 1,
      connected: 1,
      credentialsVerified: 1,
      nonEndedSessions: 0,
    },
  ];
  assert.equal(
    verifyDeploymentReadiness(
      { probes: okProbes, fence: { held: false }, accounts: okAccounts },
      {},
    ).status,
    "PASS",
  );
  assert.ok(
    verifyDeploymentReadiness(
      { probes: okProbes, fence: { held: true }, accounts: okAccounts },
      {},
    ).blockers.includes("MAINTENANCE_FENCE_STILL_HELD"),
  );
  assert.ok(
    verifyDeploymentReadiness(
      {
        probes: { ...okProbes, apiLive: { status: "http", httpStatus: 503 } },
        fence: { held: false },
        accounts: okAccounts,
      },
      {},
    ).blockers.includes("HEALTH_PROBE_NOT_OK:apiLive"),
  );
  assert.ok(
    verifyDeploymentReadiness(
      { probes: okProbes, fence: { held: false }, accounts: [okAccounts[0]] },
      {},
    ).blockers.includes("ACCOUNT_TYPE_ABSENT:LIVE"),
  );
  assert.ok(
    verifyDeploymentReadiness(
      {
        probes: okProbes,
        fence: { held: false },
        accounts: okAccounts.map((a, i) => (i ? { ...a, connected: 0 } : a)),
      },
      {},
    ).blockers.includes("ACCOUNT_NOT_CONNECTED:LIVE"),
  );
  assert.ok(
    verifyDeploymentReadiness(
      {
        probes: okProbes,
        fence: { held: false },
        accounts: okAccounts.map((a, i) =>
          i ? { ...a, credentialsVerified: 0 } : a,
        ),
      },
      {},
    ).blockers.includes("ACCOUNT_CREDENTIALS_NOT_VERIFIED:LIVE"),
  );
  assert.ok(
    verifyDeploymentReadiness(
      {
        probes: okProbes,
        fence: { held: false },
        accounts: okAccounts.map((a, i) =>
          i ? { ...a, nonEndedSessions: 1 } : a,
        ),
      },
      {},
    ).blockers.includes("ACCOUNT_SESSION_ACTIVE_DURING_READINESS:LIVE"),
  );
  assert.equal(
    verifyDeploymentReadiness(
      { probes: okProbes, fence: { held: true }, accounts: okAccounts },
      { requireFenceReleased: false },
    ).status,
    "PASS",
  );

  const preservedAccounts = okAccounts.map(a => ({...a, nonEndedSessions: 2, activeUnreadySessions: 0}));
  assert.equal(verifyDeploymentReadiness({probes: okProbes, fence:{held:false}, accounts:preservedAccounts}, {preserveSessions:true}).status, "PASS");
  assert.equal(verifyDeploymentReadiness({probes: okProbes, fence:{held:false}, accounts:preservedAccounts.map(a=>({...a, activeUnreadySessions:1}))}, {preserveSessions:true}).status, "HOLD");
  process.stdout.write("maintenance-verify self-test OK\n");
}

module.exports = {
  DOMAINS,
  DRAIN_COUNT_FIELDS,
  HEALTH_SERVICES,
  verifyBackupFreshness,
  validateBackupManifest,
  verifyWorkerDrain,
  verifyIngressDrain,
  verifyFenceOwnership,
  verifyAccountingIntegrity,
  verifyDeploymentReadiness,
  accountingEvidenceSql,
  readinessEvidenceSql,
  recordBackupManifest,
};

if (require.main === module) void main();
