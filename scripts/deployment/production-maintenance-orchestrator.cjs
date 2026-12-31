#!/usr/bin/env node
"use strict";

// Controlled production maintenance phase machine with explicit operator
// approval, immutable hash-chained audit receipts and fail-closed safeguards.
//
// The orchestrator NEVER:
//   - contacts a broker, places, closes or cancels any order;
//   - activates a staged runtime or switches a service;
//   - releases the maintenance admission fence before every prior phase has
//     recorded a PASS receipt;
//   - writes anything to the database outside the two independently reviewed
//     transaction cores (native DEMO order repair, historical settlement).
//
// Repository-side GitHub workflow `production-maintenance.yml` supplies the
// protected-environment operator approval; this executable supplies the
// on-host phase order, evidence collection and the append-only audit chain.
//
// Every phase prints one sanitized JSON verdict (no tokens, account
// identifiers, credentials or monetary values) and appends one receipt.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");

const PHASE_ORDER = [
  "preverify",
  "backup",
  "drain",
  "fence-acquire",
  "migrate-apply",
  "adjudicate-preview",
  "adjudicate-apply",
  "accounting-verify",
  "deliver-runtime",
  "health-verify",
  "fence-release",
];
// A subsequent window proves the existing historical baseline under its own
// fence; it never records a synthetic adjudication receipt or repeats repairs.
const SUBSEQUENT_PHASE_ORDER = PHASE_ORDER.flatMap((phase) =>
  phase === "adjudicate-preview" ? ["baseline-verify"] :
  phase === "adjudicate-apply" ? [] : [phase],
);
// No-schema-change releases can hold the existing database admission fence
// while the predecessor continues managing exits. Only after exposure is
// flat may supervision stop; durable sessions are never ended or recreated.
const PRESERVING_PHASE_ORDER = SUBSEQUENT_PHASE_ORDER.flatMap((phase) =>
  phase === "drain" ? ["fence-acquire", "exposure-drain", "drain"] :
  phase === "fence-acquire" ? [] : [phase],
);
const phaseOrder = (subsequent = false, preserveSessions = false) =>
  preserveSessions ? PRESERVING_PHASE_ORDER :
  subsequent ? SUBSEQUENT_PHASE_ORDER : PHASE_ORDER;
const AUX_PHASES = ["rollback-verify"];
const PREDECESSOR_KINDS = ["packaged-release", "legacy-checkout"];
const SERVICE_NAMES = ["api", "web", "admin", "ai"];
const MIGRATIONS_TABLE = "migrations";
const HOLD_EXIT = 12;
const USAGE_EXIT = 64;
// The only additive schema exception to the preserved-session cutover is
// the independently reviewed, initially inactive managed authority migration.
const MANAGED_INITIAL_MIGRATION = "CreateAccountRuntimeHandover1798800000000";
const MANAGED_BOOTSTRAP_HISTORY_MIGRATION = "PreserveLegacyDemoBootstrapExceptions1798800001000";
const isUuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const managedInitialPlanAllowed = (ctx) =>
  ctx.managedInitialCommissioning === true &&
  ctx.preserveSessions === true && ctx.subsequentRelease === true &&
  isUuid(ctx.runtime?.managedInstanceId) &&
  [[MANAGED_INITIAL_MIGRATION, MANAGED_BOOTSTRAP_HISTORY_MIGRATION],
   [MANAGED_BOOTSTRAP_HISTORY_MIGRATION]].some((expected) =>
    JSON.stringify(ctx.migration?.expectedPending) === JSON.stringify(expected));


// ---------------------------------------------------------------------------
// canonical JSON + digest helpers
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
      .join(",") +
    "}"
  );
}

const digest = (value) =>
  crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");

const isHex40 = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

// ---------------------------------------------------------------------------
// audit ledger (append-only, hash-chained)
// ---------------------------------------------------------------------------

function receiptFileName(index) {
  return String(index).padStart(4, "0") + "-receipt.json";
}

function sealReceipt(receipt) {
  const payload = { ...receipt };
  delete payload.sha256;
  return { ...receipt, sha256: digest(payload) };
}

function ensurePrivateDir(dir) {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { mode: 0o700, recursive: true });
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory() || stat.mode & 0o077)
    throw new Error("AUDIT_DIR_NOT_PRIVATE");
  return resolved;
}

function loadReceipts(auditDir) {
  const resolved = ensurePrivateDir(auditDir);
  const files = fs
    .readdirSync(resolved)
    .filter((name) => /^\d{4}-receipt\.json$/.test(name))
    .sort();
  const receipts = [];
  for (const name of files) {
    const receipt = JSON.parse(
      fs.readFileSync(path.join(resolved, name), "utf8"),
    );
    receipts.push({ fileName: name, receipt });
  }
  return { dir: resolved, receipts };
}

/** Verifies the full hash chain and returns problems (empty = intact). */
function verifyAuditChain(receipts) {
  const problems = [];
  let expectedPrevious = null;
  let expectedIndex = 1;
  for (const { fileName, receipt } of receipts) {
    if (receipt.index !== expectedIndex)
      problems.push("RECEIPT_INDEX:" + fileName);
    if (receipt.previousReceiptSha256 !== expectedPrevious)
      problems.push("RECEIPT_CHAIN_BREAK:" + fileName);
    const { sha256, ...payload } = receipt;
    if (sha256 !== digest(payload)) problems.push("RECEIPT_DIGEST:" + fileName);
    if (!["PASS", "HOLD"].includes(receipt.status))
      problems.push("RECEIPT_STATUS:" + fileName);
    if (!PRESERVING_PHASE_ORDER.concat(SUBSEQUENT_PHASE_ORDER, PHASE_ORDER, AUX_PHASES).includes(receipt.phase))
      problems.push("RECEIPT_PHASE:" + fileName);
    if (
      !receipt.operatorLabel ||
      typeof receipt.completedAt !== "string" ||
      Number.isNaN(Date.parse(receipt.completedAt))
    )
      problems.push("RECEIPT_FIELDS:" + fileName);
    expectedPrevious = sha256;
    expectedIndex += 1;
  }
  return problems;
}

function appendReceipt(auditDir, phase, status, evidence, context) {
  const { dir, receipts } = loadReceipts(auditDir);
  const problems = verifyAuditChain(receipts);
  if (problems.length) throw new Error(problems.join(","));
  const receipt = sealReceipt({
    index: receipts.length + 1,
    phase,
    status,
    operatorLabel: context.operatorLabel,
    startedAt: new Date(context.__startedAt).toISOString(),
    completedAt: new Date().toISOString(),
    contextDigest: context.__contextDigest,
    evidence,
    previousReceiptSha256:
      receipts.length === 0
        ? null
        : receipts[receipts.length - 1].receipt.sha256,
  });
  const file = path.join(dir, receiptFileName(receipt.index));
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  return receipt;
}

// ---------------------------------------------------------------------------
// phase gating (pure)
// ---------------------------------------------------------------------------

function passMap(receipts) {
  const passed = new Map();
  for (const { receipt } of receipts)
    if (receipt.status === "PASS") passed.set(receipt.phase, receipt);
  return passed;
}

/** The first phase in order that has not yet recorded a PASS receipt. */
function nextPhase(receipts, subsequent = false, preserveSessions = false) {
  const passed = passMap(receipts);
  return phaseOrder(subsequent, preserveSessions).find((phase) => !passed.has(phase)) ?? null;
}

/** Pure decision whether `phase` may run given the receipt history. */
function canRunPhase(receipts, phase, subsequent = false, preserveSessions = false) {
  const order = phaseOrder(subsequent, preserveSessions);
  if (!order.includes(phase) && !AUX_PHASES.includes(phase))
    return { ok: false, reason: "UNKNOWN_PHASE" };
  if (receipts.some(({ receipt }) =>
    !order.includes(receipt.phase) && !AUX_PHASES.includes(receipt.phase)))
    return { ok: false, reason: "AUDIT_WINDOW_KIND_MISMATCH" };
  const passed = passMap(receipts);
  if (
    phase === "adjudicate-preview" &&
    passed.has(phase) &&
    !passed.has("adjudicate-apply")
  )
    // A failed apply (stale or refused plan) legitimately requires a fresh
    // plan and a fresh preview; once the apply has passed the preview is
    // immutable history.
    return { ok: true };
  if (passed.has(phase))
    return { ok: false, reason: "PHASE_ALREADY_PASSED_IMMUTABLE" };
  if (phase === "rollback-verify") {
    if (!passed.has("fence-acquire"))
      return { ok: false, reason: "FENCE_NOT_ACQUIRED" };
    if (passed.has("fence-release"))
      return { ok: false, reason: "FENCE_ALREADY_RELEASED" };
    return { ok: true };
  }
  const expected = nextPhase(receipts, subsequent, preserveSessions);
  if (expected !== phase)
    return {
      ok: false,
      reason: "PHASE_OUT_OF_ORDER",
      expected,
    };
  // Repairs and the release both require proven rollback readiness: the
  // restorable backup dump and the retained predecessor runtime.
  if (
    (phase === "adjudicate-apply" || phase === "fence-release" ||
      (subsequent && phase === "migrate-apply")) &&
    !passed.has("rollback-verify")
  )
    return { ok: false, reason: "ROLLBACK_VERIFICATION_REQUIRED" };
  if (phase === "fence-release") {
    // Requiring the next phase already implies every earlier phase passed;
    // keep an explicit belt-and-braces check for the critical release.
    for (const required of order)
      if (required !== "fence-release" && !passed.has(required))
        return { ok: false, reason: "RELEASE_BLOCKED_PENDING:" + required };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// context validation (pure)
// ---------------------------------------------------------------------------

function validateContext(ctx) {
  const problems = [];
  if (!ctx || typeof ctx !== "object") return ["CONTEXT_NOT_OBJECT"];
  if (!["production", "rehearsal"].includes(ctx.mode))
    problems.push("MODE_INVALID");
  if (
    typeof ctx.operatorLabel !== "string" ||
    !ctx.operatorLabel.trim() ||
    ctx.operatorLabel.length > 120
  )
    problems.push("OPERATOR_LABEL_INVALID");
  if (!isHex40(ctx.approvedSha)) problems.push("APPROVED_SHA_INVALID");
  if (
    ctx.existingFenceTokenFile !== undefined &&
    (typeof ctx.existingFenceTokenFile !== "string" ||
      !path.isAbsolute(ctx.existingFenceTokenFile))
  )
    problems.push("EXISTING_FENCE_TOKEN_FILE_INVALID");
  if (ctx.mode === "production" && !Number.isSafeInteger(ctx.hostedRunId))
    problems.push("HOSTED_RUN_ID_INVALID");
  if (typeof ctx.auditDir !== "string" || !path.isAbsolute(ctx.auditDir))
    problems.push("AUDIT_DIR_INVALID");
  const adj = ctx.adjudication ?? {};
  for (const key of [
    "expectedCandidates",
    "expectedExceptions",
    "expectedSettlements",
  ])
    if (!Number.isSafeInteger(adj[key]) || adj[key] < 0)
      problems.push("ADJUDICATION_" + key.toUpperCase() + "_INVALID");
  if (!ctx.backup || typeof ctx.backup.manifestDir !== "string")
    problems.push("BACKUP_MANIFEST_DIR_INVALID");
  if (!ctx.drain || typeof ctx.drain.processStateFile !== "string")
    problems.push("DRAIN_PROCESS_STATE_INVALID");
  if (!ctx.drain || typeof ctx.drain.ingressStateFile !== "string")
    problems.push("DRAIN_INGRESS_STATE_INVALID");
  if (!ctx.subsequentRelease &&
      (!ctx.adjudication || typeof ctx.adjudication.planDir !== "string"))
    problems.push("ADJUDICATION_PLAN_DIR_INVALID");
  if (ctx.subsequentRelease !== undefined &&
      typeof ctx.subsequentRelease !== "boolean")
    problems.push("SUBSEQUENT_RELEASE_MODE_INVALID");
  if (ctx.subsequentRelease === true) {
    // The expected counts are independently reviewed operator inputs, not
    // inferred from the live database to manufacture a successful baseline.
    if (!(adj.expectedCandidates > 0 && adj.expectedSettlements > 0))
      problems.push("HISTORICAL_RECONCILIATION_BASELINE_REQUIRED");
    if (!Number.isSafeInteger(ctx.backup?.maxAgeMinutes) ||
        ctx.backup.maxAgeMinutes <= 0 || ctx.backup.maxAgeMinutes > 240 ||
        typeof ctx.backup.expectedDatabase !== "string" ||
        !ctx.backup.expectedDatabase.trim())
      problems.push("SUBSEQUENT_BACKUP_POLICY_INVALID");
  }
  if (!ctx.runtime || typeof ctx.runtime.releasesRoot !== "string")
    problems.push("RUNTIME_RELEASES_ROOT_INVALID");
  if (ctx.mode === "production" && !isHex40(ctx.runtime?.predecessorSha))
    problems.push("RUNTIME_PREDECESSOR_SHA_INVALID");
  const predecessorKind = ctx.runtime?.predecessorKind ?? "packaged-release";
  if (!PREDECESSOR_KINDS.includes(predecessorKind))
    problems.push("RUNTIME_PREDECESSOR_KIND_INVALID");
  if (
    predecessorKind === "legacy-checkout" &&
    (typeof ctx.runtime?.predecessorRoot !== "string" ||
      !path.isAbsolute(ctx.runtime?.predecessorRoot ?? ""))
  )
    problems.push("RUNTIME_PREDECESSOR_ROOT_INVALID");
  if (
    ctx.mode === "production" &&
    (typeof ctx.runtime?.activationFile !== "string" ||
      !path.isAbsolute(ctx.runtime.activationFile))
  )
    problems.push("RUNTIME_ACTIVATION_FILE_INVALID");
  if (!ctx.health || typeof ctx.health.probeFile !== "string")
    problems.push("HEALTH_PROBE_FILE_INVALID");
  if (ctx.preserveSessions !== undefined && typeof ctx.preserveSessions !== "boolean")
    problems.push("PRESERVE_SESSIONS_MODE_INVALID");
  if (ctx.managedInitialCommissioning !== undefined && typeof ctx.managedInitialCommissioning !== "boolean")
    problems.push("MANAGED_INITIAL_MODE_INVALID");
  if (ctx.managedInitialCommissioning === true && !managedInitialPlanAllowed(ctx))
    problems.push("MANAGED_INITIAL_REQUIRES_EXACT_ADDITIVE_MIGRATION_AND_PRESERVED_SESSIONS");
  if (ctx.preserveSessions === true &&
      (ctx.subsequentRelease !== true ||
       !Array.isArray(ctx.migration?.expectedPending) ||
       (ctx.migration.expectedPending.length !== 0 && !managedInitialPlanAllowed(ctx))))
    problems.push("PRESERVE_SESSIONS_REQUIRES_SUBSEQUENT_NO_SCHEMA_CHANGE");
  const migration = ctx.migration ?? null;
  if (
    !migration ||
    !Array.isArray(migration.expectedPending) ||
    migration.expectedPending.some(
      (name) =>
        typeof name !== "string" || !/^[A-Za-z0-9_-]+\d{13}$/.test(name),
    )
  )
    problems.push("MIGRATION_EXPECTED_PENDING_INVALID");
  return problems;
}

// ---------------------------------------------------------------------------
// module resolution — BOTH supported maintenance layouts:
//   repository source checkout: <repo>/apps/api (rehearsal, development)
//   authenticated hosted runtime: <releases>/<sha>/api (production)
// The packaged runtime carries the maintenance scripts itself, in
// api/maintenance/, authenticated by MAINTENANCE_RUNTIME.json. Resolution is
// centralized in maintenance-runtime-paths.cjs (bundled alongside).
// ---------------------------------------------------------------------------

const maintenancePaths = require("./maintenance-runtime-paths.cjs");

function resolveRoots(ctx) {
  const apiRoot = ctx.apiRoot
    ? maintenancePaths.resolveApiRoot({
        IREXPRO_API_ROOT: path.resolve(ctx.apiRoot),
      })
    : maintenancePaths.resolveApiRoot(process.env);
  const distRoot = ctx.distRoot
    ? path.resolve(ctx.distRoot)
    : path.join(apiRoot, "dist");
  for (const probe of [
    "main.js",
    "database/data-source.js",
    "database/migrations",
  ])
    if (!fs.existsSync(path.join(distRoot, probe)))
      throw new Error("API_DIST_ROOT_INVALID: missing " + probe);
  return {
    apiRoot,
    distRoot,
    layout: maintenancePaths.resolveLayout(apiRoot),
  };
}

function loadDist(distRoot) {
  const dist = (p) => require(path.join(distRoot, p));
  return {
    Order: dist("modules/execution/orders/order.entity").Order,
    OrderService: dist("modules/execution/orders/order.service").OrderService,
    settlement: dist(
      "modules/broker/adapters/ctrader/ctrader-historical-settlement-repair",
    ),
    settlementFixture: dist(
      "modules/broker/adapters/ctrader/ctrader-historical-settlement-repair.fixture",
    ),
  };
}

function pgModule(apiRoot) {
  return require(path.join(apiRoot, "node_modules/pg"));
}

function typeormModule(apiRoot) {
  return require(path.join(apiRoot, "node_modules/typeorm"));
}

function dbConfig(apiRoot) {
  return maintenancePaths.databaseConfig(apiRoot, process.env);
}

async function withClient(apiRoot, fn) {
  const { Client } = pgModule(apiRoot);
  const client = new Client({
    ...dbConfig(apiRoot),
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    application_name: "irexpro_production_maintenance_orchestrator",
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// evidence readers
// ---------------------------------------------------------------------------

function readPrivateJson(file, what) {
  // One open() binds the privacy check and the content to the same inode;
  // a path cannot be swapped between the check and the read.
  const fd = fs.openSync(path.resolve(file), "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(what + "_FILE_NOT_FOUND");
    if (stat.mode & 0o077) throw new Error(what + "_FILE_NOT_PRIVATE");
    const chunks = [];
    let length = 0;
    const buffer = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, n)));
      length += n;
      if (length > 32 * 1024 * 1024) throw new Error(what + "_FILE_TOO_LARGE");
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

// Private audit records carry hashes, never user/account/session identifiers.
// Only ACTIVE sessions may regain entry eligibility when the fence opens.
// A session ended or paused by its owner during the window is not revived.
async function readActiveSessionAuthority(client) {
  const rows = (await client.query(`
    SELECT s.id::text AS id, s.user_id::text AS owner,
      s.broker_connection_id::text AS connection,
      s.execution_mode::text AS mode, s.authority_generation::text AS generation,
      COALESCE(c.id IS NOT NULL AND c.user_id=s.user_id AND c.deleted_at IS NULL
        AND c.account_type IN ('DEMO','LIVE'), false) AS bound,
      COALESCE(c.status='CONNECTED' AND
        (c.broker_id='paper-broker' OR
         (c.credential_status='VERIFIED' AND c.authorization_status='ACTIVE')), false) AS ready
    FROM trading.trading_sessions s
    LEFT JOIN broker.broker_connections c ON c.id=s.broker_connection_id
    WHERE s.status='ACTIVE'
    ORDER BY s.id
  `)).rows;
  return {
    count: rows.length,
    invalidBindings: rows.filter(r => !r.bound || !r.id || !r.owner || !r.connection ||
      !["PAPER_ONLY","SEMI_AUTO","FULL_AUTO"].includes(r.mode) ||
      !/^[1-9][0-9]*$/.test(r.generation ?? "")).length,
    unreadyBindings: rows.filter(r => !r.ready).length,
    authorityHashes: rows.map(({ id, owner, connection, mode, generation }) =>
      digest({id, owner, connection, mode, generation})).sort(),
  };
}

function preservedSessionBlockers(baseline, current) {
  if (!baseline || !Array.isArray(baseline.authorityHashes) ||
      !Number.isSafeInteger(baseline.count) ||
      baseline.count !== baseline.authorityHashes.length ||
      baseline.invalidBindings !== 0 ||
      baseline.authorityHashes.some(h => !isHex64(h)) ||
      new Set(baseline.authorityHashes).size !== baseline.count)
    return ["PRESERVED_SESSION_BASELINE_UNPROVEN"];
  if (!current || !Array.isArray(current.authorityHashes) ||
      !Number.isSafeInteger(current.count) ||
      current.count !== current.authorityHashes.length ||
      current.invalidBindings !== 0 ||
      current.authorityHashes.some(h => !isHex64(h)) ||
      new Set(current.authorityHashes).size !== current.count)
    return ["PRESERVED_SESSION_CURRENT_STATE_UNPROVEN"];
  const original = new Set(baseline.authorityHashes);
  const blockers = [];
  if (current.authorityHashes.some(h => !original.has(h)))
    blockers.push("PRESERVED_SESSION_AUTHORITY_CHANGED");
  if (current.unreadyBindings !== 0)
    blockers.push("PRESERVED_ACTIVE_BROKER_NOT_READY");
  return blockers;
}

async function maintenanceDrainEvidence(apiRoot, preserveSessions = false) {
  return withClient(apiRoot, async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const result = await client.query(`
        SELECT
          (SELECT count(*)::int FROM trading.trading_sessions WHERE status <> 'ENDED') non_ended_sessions,
          (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) open_or_pending_trades,
          (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) inflight_orders,
          (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') reconciliation_pending_orders,
          (SELECT count(*)::int FROM trading.orders WHERE status='PROVIDER_CLOSED_UNATTRIBUTED') dispositioned_orders,
          (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) unexpired_grants,
          (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) unexpired_confirmations
      `);
      const fence = await client.query(
        'SELECT revision::text, operator_token IS NOT NULL AS held, operator_label AS "operatorLabel" FROM trading.maintenance_admission WHERE id=1',
      );
      const sessionAuthority = preserveSessions ? await readActiveSessionAuthority(client) : null;
      return { counts: result.rows[0], fence: fence.rows[0] ?? null, sessionAuthority };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
}

// ---------------------------------------------------------------------------
// adjudication plan loading + approval construction
// ---------------------------------------------------------------------------

function latestPlanFile(planDir, prefix) {
  const resolved = path.resolve(planDir);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory() || stat.mode & 0o077)
    throw new Error("PLAN_DIR_NOT_PRIVATE");
  const matches = fs
    .readdirSync(resolved)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    .sort();
  if (matches.length === 0) throw new Error("PLAN_FILE_MISSING:" + prefix);
  return {
    file: path.join(resolved, matches[matches.length - 1]),
    fileName: matches[matches.length - 1],
  };
}

function loadNativePlan(planDir) {
  const { file, fileName } = latestPlanFile(
    planDir,
    "native-demo-maintenance-plan-",
  );
  const plan = readPrivateJson(file, "NATIVE_PLAN");
  const candidates = plan.rows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  return { plan, fileName, candidates };
}

function constructNativeApproval(plan, candidates, revision, token) {
  return {
    hash: plan.planSha256,
    // The transaction core digests plans with plain JSON.stringify; this
    // must stay byte-identical to the core's convention, not canonical JSON.
    receiptHash: crypto
      .createHash("sha256")
      .update(JSON.stringify(plan))
      .digest("hex"),
    ownerId: candidates[0]?.scope?.ownerId ?? plan.rows[0]?.scope?.ownerId,
    count: candidates.length,
    revision: String(revision),
    token,
  };
}

function loadSettlementPlan(planDir) {
  const { file, fileName } = latestPlanFile(
    planDir,
    "historical-settlement-plan-",
  );
  const plan = readPrivateJson(file, "SETTLEMENT_PLAN");
  return { plan, fileName };
}

function typeormDataSourceConfig(apiRoot, typeorm, entities) {
  const cfg = dbConfig(apiRoot);
  // TypeORM's postgres driver expects `username`; the pg Client uses `user`.
  return new typeorm.DataSource({
    type: "postgres",
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    username: cfg.user,
    password: cfg.password,
    ssl: cfg.ssl,
    entities,
    synchronize: false,
    logging: false,
  });
}

function readFenceToken(auditDir) {
  const file = path.join(path.resolve(auditDir), "fence-token.json");
  const record = readPrivateJson(file, "FENCE_TOKEN");
  if (
    !record ||
    !/^[0-9a-f-]{36}$/.test(record.token ?? "") ||
    !/^[1-9][0-9]*$/.test(String(record.revision ?? ""))
  )
    throw new Error("FENCE_TOKEN_RECORD_INVALID");
  return record;
}

// ---------------------------------------------------------------------------
// phase implementations
// ---------------------------------------------------------------------------

function runPreverify(ctx, roots) {
  const problems = validateContext(ctx);
  if (problems.length) return { status: "HOLD", blockers: problems };
  if (ctx.mode === "production") {
    const { execFileSync } = require("node:child_process");
    const mainSha = execFileSync(
      "git",
      ["ls-remote", "https://github.com/Chrix4u/irexpro.git", "main"],
      { encoding: "utf8", timeout: 30000 },
    )
      .split("\t")[0]
      .trim();
    if (mainSha !== ctx.approvedSha)
      return { status: "HOLD", blockers: ["APPROVED_SHA_NOT_CURRENT_MAIN"] };
  }
  return {
    status: "PASS",
    mode: ctx.mode,
    approvedSha: ctx.approvedSha,
    auditChain: "initialized",
  };
}

function runBackup(ctx) {
  const verify = require("./maintenance-verify.cjs");
  const manifests = fs
    .readdirSync(path.resolve(ctx.backup.manifestDir))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      fileName: name,
      manifest: readPrivateJson(
        path.join(ctx.backup.manifestDir, name),
        "BACKUP_MANIFEST",
      ),
    }));
  const verdict = verify.verifyBackupFreshness(manifests, {
    maxAgeMinutes: Number(ctx.backup.maxAgeMinutes ?? 24 * 60),
    expectedDatabase: ctx.backup.expectedDatabase ?? null,
  });
  if (ctx.subsequentRelease && verdict.status === "PASS") {
    const selected = manifests.find(({fileName}) => fileName === verdict.latest.fileName);
    verdict.latest.migrationDigest = selected.manifest.migrationDigest;
  }
  return verdict;
}

async function verifyExistingFence(ctx, client, record) {
  const result = await client.query(
    "SELECT revision::text FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 AND operator_label=$3 FOR SHARE",
    [record.revision, record.token, ctx.operatorLabel],
  );
  return result.rows.length === 1;
}

function loadExistingFence(ctx) {
  const record = readPrivateJson(ctx.existingFenceTokenFile, "EXISTING_FENCE");
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      record?.token ?? "",
    ) ||
    !/^[1-9][0-9]*$/.test(String(record?.revision ?? ""))
  )
    throw new Error("EXISTING_FENCE_RECORD_INVALID");
  return { revision: String(record.revision), token: record.token };
}

// A separate, read-only gate precedes stopping the old protection workers.
// Local database flatness alone is not native broker proof; the protected
// operator instructions also require current broker-native read-only review.
async function runExposureDrain(ctx, roots) {
  const tokenRecord = readFenceToken(ctx.auditDir);
  const db = await maintenanceDrainEvidence(roots.apiRoot, true);
  const owned = await withClient(roots.apiRoot, (client) =>
    verifyExistingFence(ctx, client, tokenRecord));
  const blockers = [];
  if (!owned || db.fence?.held !== true || String(db.fence.revision) !== String(tokenRecord.revision))
    blockers.push("EXPOSURE_DRAIN_FENCE_UNPROVEN");
  for (const key of ["open_or_pending_trades", "inflight_orders"])
    if (db.counts?.[key] !== 0) blockers.push("EXPOSURE_DRAIN_NONZERO:" + key);
  if (db.counts?.reconciliation_pending_orders !== ctx.adjudication.expectedExceptions)
    blockers.push("EXPOSURE_DRAIN_RECONCILIATION_RESIDUE_CHANGED");
  if (db.sessionAuthority?.invalidBindings !== 0)
    blockers.push("EXPOSURE_DRAIN_SESSION_BINDING_UNPROVEN");
  return blockers.length ? {status:"HOLD", blockers, protectionWorkersMustRemainRunning:true} :
    {status:"PASS", fenceRevision:String(tokenRecord.revision),
      nonEndedSessions:db.counts.non_ended_sessions,
      nativeBrokerReview:"REQUIRED_BEFORE_STOPPING_PROTECTION_WORKERS"};
}

function runDrain(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const processes = readPrivateJson(
    ctx.drain.processStateFile,
    "PROCESS_STATE",
  );
  const ingress = readPrivateJson(ctx.drain.ingressStateFile, "INGRESS_STATE");
  const worker = verify.verifyWorkerDrain(processes, {
    processNamePrefix: ctx.drain.processNamePrefix,
  });
  const ingressVerdict = verify.verifyIngressDrain(ingress, {
    expectedServices: ctx.drain.expectedServices,
  });
  const evidence = maintenanceDrainEvidence(roots.apiRoot, ctx.preserveSessions === true);
  return evidence.then(async (db) => {
    const blockers = [
      ...(worker.blockers ?? []),
      ...(ingressVerdict.blockers ?? []),
    ];
    const counts = db.counts ?? {};
    for (const field of [
      "non_ended_sessions",
      "open_or_pending_trades",
      "inflight_orders",
      "unexpired_grants",
      "unexpired_confirmations",
    ]) {
      if (ctx.preserveSessions && field === "non_ended_sessions") {
        if (!Number.isSafeInteger(counts[field]) || counts[field] < 0)
          blockers.push("DB_DRAIN_COUNT_INVALID:" + field);
        continue;
      }
      if (counts[field] !== 0) blockers.push("DB_DRAIN_NONZERO:" + field);
    }
    if (ctx.preserveSessions) {
      const tokenRecord = readFenceToken(ctx.auditDir);
      const owned = await withClient(roots.apiRoot, (client) =>
        verifyExistingFence(ctx, client, tokenRecord));
      const exposure = latestPassReceipt(loadReceipts(ctx.auditDir).receipts, "exposure-drain");
      if (!owned || db.fence?.held !== true ||
          String(db.fence.revision) !== String(tokenRecord.revision) ||
          exposure?.evidence?.fenceRevision !== String(tokenRecord.revision))
        blockers.push("PRESERVED_DRAIN_FENCE_UNPROVEN");
      const fence = latestPassReceipt(loadReceipts(ctx.auditDir).receipts, "fence-acquire");
      blockers.push(...preservedSessionBlockers(fence?.evidence?.sessionAuthority, db.sessionAuthority));
    } else if (db.fence?.held === true && ctx.existingFenceTokenFile) {
      const record = loadExistingFence(ctx);
      const owned = await withClient(roots.apiRoot, (client) =>
        verifyExistingFence(ctx, client, record),
      );
      if (!owned) blockers.push("EXISTING_FENCE_OWNERSHIP_UNPROVEN");
    } else if (db.fence?.held !== false || ctx.existingFenceTokenFile) {
      blockers.push("FENCE_STATE_MISMATCH");
    }
    return blockers.length
      ? {
          status: "HOLD",
          blockers: [...new Set(blockers)],
          reconciliationPendingOrders: counts.reconciliation_pending_orders,
        }
      : {
          status: "PASS",
          processes: worker.processes,
          reconciliationPendingOrders: counts.reconciliation_pending_orders,
          ...(ctx.preserveSessions ? {
            sessionPolicy:"PRESERVE_DURABLE_AUTHORITY",
            nonEndedSessions:counts.non_ended_sessions,
            sessionAuthority:db.sessionAuthority,
          } : {}),
        };
  });
}

async function runFenceAcquire(ctx, roots) {
  if (ctx.preserveSessions) {
    const predecessorBlockers = verifyPredecessorRuntime(ctx);
    if (predecessorBlockers.length) return {status:"HOLD",blockers:predecessorBlockers};
    const ledger = await readMigrationLedger(roots.apiRoot);
    const { assertLedger, planUpgrade } = require("./migration-ledger-contract.cjs");
    try {
      const inventory = loadCompiledMigrationInventory(roots.distRoot);
      if (managedInitialPlanAllowed(ctx)) {
        if (JSON.stringify(planUpgrade(inventory, ledger).map(m => m.name)) !== JSON.stringify(ctx.migration.expectedPending))
          throw new Error("MANAGED_INITIAL_MIGRATION_PREFIX_MISMATCH");
      } else assertLedger(inventory, ledger);
    }
    catch { return {status:"HOLD",blockers:[managedInitialPlanAllowed(ctx) ? "MANAGED_INITIAL_MIGRATION_PREFIX_MISMATCH" : "PRESERVE_SESSIONS_REQUIRES_EXACT_NO_PENDING_MIGRATION_LEDGER"]}; }
  }
  const existing = ctx.existingFenceTokenFile ? loadExistingFence(ctx) : null;
  const token = existing?.token ?? crypto.randomUUID();
  const result = await withClient(roots.apiRoot, async (client) => {
    await client.query("BEGIN");
    try {
      const current = await client.query(
        "SELECT revision::text, operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1 FOR UPDATE",
      );
      if (current.rows.length !== 1)
        throw new Error("MAINTENANCE_ADMISSION_MISSING");
      if (existing) {
        if (
          !current.rows[0].held ||
          !(await verifyExistingFence(ctx, client, existing))
        )
          throw new Error("EXISTING_FENCE_OWNERSHIP_UNPROVEN");
        const sessionAuthority = ctx.preserveSessions ? await readActiveSessionAuthority(client) : null;
        await client.query("COMMIT");
        return { revision: existing.revision, adopted: true, sessionAuthority };
      }
      if (current.rows[0].held)
        throw new Error("MAINTENANCE_FENCE_ALREADY_HELD");
      const acquired = await client.query(
        "SELECT trading.acquire_maintenance_admission($1,$2,$3) AS revision",
        [current.rows[0].revision, token, ctx.operatorLabel],
      );
      const sessionAuthority = ctx.preserveSessions ? await readActiveSessionAuthority(client) : null;
      if (sessionAuthority && sessionAuthority.invalidBindings !== 0)
        throw new Error("PRESERVED_SESSION_BASELINE_UNPROVEN");
      await client.query("COMMIT");
      return { revision: String(acquired.rows[0].revision), sessionAuthority };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
  const tokenFile = path.join(path.resolve(ctx.auditDir), "fence-token.json");
  fs.writeFileSync(
    tokenFile,
    JSON.stringify(
      {
        revision: result.revision,
        token,
        acquiredAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  return {
    status: "PASS",
    revision: result.revision,
    operatorLabel: ctx.operatorLabel,
    adopted: result.adopted === true,
    ...(ctx.preserveSessions ? {sessionAuthority:result.sessionAuthority} : {}),
    tokenDigest: crypto
      .createHash("sha256")
      .update(result.revision + ":" + token)
      .digest("hex"),
  };
}

// ---------------------------------------------------------------------------
// migrate-apply: the verified, fail-closed production database upgrade.
// Runs INSIDE the maintenance window (fence held). Refuses to touch the
// ledger unless: the current ledger is an EXACT prefix of the compiled
// inventory (migration-ledger-contract.planUpgrade), the planned pending set
// equals the reviewed expectation from the maintenance context, and every
// applied migration is executed by the packaged DataSource itself.
// ---------------------------------------------------------------------------

async function readMigrationLedger(apiRoot) {
  return withClient(apiRoot, async (client) => {
    const result = await client.query(
      `SELECT timestamp::text AS timestamp, name FROM ${MIGRATIONS_TABLE} ORDER BY timestamp, name`,
    );
    return result.rows.map((row) => ({
      timestamp: String(row.timestamp),
      name: row.name,
    }));
  });
}

/** Identity-bound inventory compiled from the packaged dist migrations. */
function loadCompiledMigrationInventory(distRoot) {
  const dir = path.join(distRoot, "database", "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((name) => /^\d{13}-[A-Za-z0-9_-]+\.js$/.test(name))
    .sort();
  if (!files.length) throw new Error("COMPILED_MIGRATIONS_ABSENT");
  return files.map((fileName) => {
    const module = require(path.join(dir, fileName));
    const exported = Object.values(module).find(
      (value) => typeof value === "function",
    );
    if (!exported) throw new Error("MIGRATION_CLASS_MISSING:" + fileName);
    const instance = new exported();
    const migrationName = instance.name ?? exported.name;
    const timestamp = String(instance.timestamp ?? fileName.slice(0, 13));
    // File convention: <timestamp>-<Base>.js with class <Base><timestamp>.
    if (migrationName !== fileName.slice(14, -3) + timestamp)
      throw new Error("MIGRATION_IDENTITY_MISMATCH:" + fileName);
    if (!/^\d{13}$/.test(timestamp) || !migrationName.endsWith(timestamp))
      throw new Error("MIGRATION_TIMESTAMP_INVALID:" + fileName);
    return {
      timestamp,
      name: migrationName,
      file: path.join(dir, fileName),
    };
  });
}

const ledgerDigest = (rows) =>
  crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex");

async function runMigrateApply(ctx, roots) {
  const {
    planUpgrade,
    assertLedger,
  } = require("./migration-ledger-contract.cjs");
  const inventory = loadCompiledMigrationInventory(roots.distRoot);
  const tokenRecord = readFenceToken(ctx.auditDir);
  // The fence must be held for the whole upgrade; migrations never run
  // against an unfenced database.
  const fence = await withClient(roots.apiRoot, async (client) => {
    const result = await client.query(
      "SELECT revision::text AS revision, operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 AND operator_label=$3 FOR SHARE",
      [tokenRecord.revision, tokenRecord.token, ctx.operatorLabel],
    );
    return result.rows[0] ?? null;
  });
  if (!fence || fence.held !== true)
    return { status: "HOLD", blockers: ["MIGRATION_FENCE_NOT_HELD"] };
  const before = await readMigrationLedger(roots.apiRoot);
  if (ctx.subsequentRelease) {
    const backup = runBackup(ctx);
    if (backup.status !== "PASS")
      return { status: "HOLD", blockers: ["SUBSEQUENT_BACKUP_NOT_FRESH"] };
    if (backup.latest.migrationCount !== before.length ||
        backup.latest.migrationDigest !== ledgerDigest(before))
      return { status: "HOLD", blockers: ["SUBSEQUENT_BACKUP_LEDGER_MISMATCH"] };
  }
  let pending;
  try {
    pending = planUpgrade(inventory, before);
  } catch (error) {
    return {
      status: "HOLD",
      blockers: ["MIGRATION_LEDGER_NOT_EXACT_PREFIX"],
      detail: String(error?.message ?? error),
      ledgerRecords: before.length,
      compiledMigrations: inventory.length,
    };
  }
  const pendingNames = pending.map((migration) => migration.name);
  if (
    JSON.stringify(pendingNames) !==
    JSON.stringify(ctx.migration.expectedPending)
  )
    return {
      status: "HOLD",
      blockers: ["PENDING_MIGRATIONS_MISMATCH"],
      plannedPending: pendingNames,
      expectedPending: ctx.migration.expectedPending,
      ledgerRecords: before.length,
      compiledMigrations: inventory.length,
    };
  if (pending.length > 0) {
    const typeorm = typeormModule(roots.apiRoot);
    const cfg = dbConfig(roots.apiRoot);
    // planUpgrade returns contract-normalized {timestamp, name} rows; the
    // executable files are resolved back from the identity-bound inventory.
    const pendingFiles = pending.map((migration) => {
      const entry = inventory.find((item) => item.name === migration.name);
      if (!entry)
        throw new Error("PENDING_MIGRATION_FILE_UNRESOLVED:" + migration.name);
      return entry.file;
    });
    const ds = new typeorm.DataSource({
      type: "postgres",
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      username: cfg.user,
      password: cfg.password,
      ssl: cfg.ssl,
      entities: [],
      migrations: pendingFiles,
      synchronize: false,
      logging: false,
    });
    try {
      await ds.initialize();
      const applied = await ds.runMigrations({ transaction: "each" });
      const appliedNames = applied.map(
        (migration) => migration.name ?? migration.constructor.name,
      );
      if (JSON.stringify(appliedNames) !== JSON.stringify(pendingNames)) {
        return {
          status: "HOLD",
          blockers: ["APPLIED_MIGRATIONS_DIVERGED"],
          plannedPending: pendingNames,
          applied: appliedNames,
        };
      }
    } finally {
      if (ds.isInitialized) await ds.destroy();
    }
  }
  const after = await readMigrationLedger(roots.apiRoot);
  try {
    assertLedger(inventory, after);
  } catch (error) {
    return {
      status: "HOLD",
      blockers: ["MIGRATION_LEDGER_MISMATCH_AFTER_APPLY"],
      detail: String(error?.message ?? error),
    };
  }
  return {
    status: "PASS",
    fenceRevision: String(tokenRecord.revision),
    ledgerBefore: before.length,
    ledgerAfter: after.length,
    applied: pendingNames,
    ledgerDigestBefore: ledgerDigest(before),
    ledgerDigestAfter: ledgerDigest(after),
    compiledMigrations: inventory.length,
    note: "Ledger records are never deleted or fabricated; the upgrade only appends verified pending migrations.",
  };
}

async function runAdjudicatePreview(ctx, roots, phase) {
  const load = loadDist(roots.distRoot);
  const native = loadNativePlan(ctx.adjudication.planDir);
  const tokenRecord = readFenceToken(ctx.auditDir);
  const approval = constructNativeApproval(
    native.plan,
    native.candidates,
    tokenRecord.revision,
    tokenRecord.token,
  );
  const { validatePlan } = require("./native-demo-repair-transaction.cjs");
  validatePlan(native.plan, approval);
  const exceptions = native.plan.rows.length - native.candidates.length;
  const blockers = [];
  if (native.candidates.length !== ctx.adjudication.expectedCandidates)
    blockers.push("NATIVE_CANDIDATES_COUNT_MISMATCH");
  if (exceptions !== ctx.adjudication.expectedExceptions)
    blockers.push("NATIVE_EXCEPTIONS_COUNT_MISMATCH");
  let settlementEvidence = null;
  if (ctx.adjudication.expectedSettlements > 0) {
    const settlement = loadSettlementPlan(ctx.adjudication.planDir);
    const settlementApproval = {
      ownerId: settlement.plan.ownerId,
      receiptHash: load.settlement.historicalSettlementHash(settlement.plan),
      count: settlement.plan.rows.length,
      revision: String(tokenRecord.revision),
      token: tokenRecord.token,
    };
    load.settlement.validateHistoricalSettlementPlan(
      settlement.plan,
      settlementApproval,
    );
    if (settlement.plan.rows.length !== ctx.adjudication.expectedSettlements)
      blockers.push("SETTLEMENT_COUNT_MISMATCH");
    settlementEvidence = {
      fileName: settlement.fileName,
      rowCount: settlement.plan.rows.length,
      planDigest: settlementApproval.receiptHash,
    };
  }
  if (blockers.length) return { status: "HOLD", blockers };
  return {
    status: "PASS",
    readOnly: true,
    // The apply path is mode-bound: production records authenticated closure
    // observations, completes the historical settlements and dispositions the
    // observed orders WITHOUT recording any local fill; rehearsal additionally
    // proves the fill-booking transaction core on synthetic data.
    applyPath:
      ctx.mode === "production"
        ? "OBSERVATION_DISPOSITION_NO_LOCAL_FILLS"
        : "REHEARSAL_FILL_BOOKING",
    native: {
      fileName: native.fileName,
      cohort: native.plan.rows.length,
      candidates: native.candidates.length,
      exceptions,
      planDigest: native.plan.planSha256,
      receiptDigest: approval.receiptHash,
    },
    settlement: settlementEvidence,
    fenceRevision: String(tokenRecord.revision),
  };
}

async function runAdjudicateApply(ctx, roots) {
  const load = loadDist(roots.distRoot);
  const { executeRepair } = require("./native-demo-repair-transaction.cjs");
  const {
    recordClosureObservations,
    disposeObservedHistoricalOrders,
  } = require("./historical-demo-closure-observations.cjs");
  const typeorm = typeormModule(roots.apiRoot);
  const native = loadNativePlan(ctx.adjudication.planDir);
  const tokenRecord = readFenceToken(ctx.auditDir);
  // The applied plan must be byte-identical to the independently previewed
  // plan; a swapped or regenerated plan after preview is refused.
  const { receipts } = loadReceipts(ctx.auditDir);
  const previews = receipts
    .map((r) => r.receipt)
    .filter((r) => r.phase === "adjudicate-preview" && r.status === "PASS");
  const preview = previews[previews.length - 1];
  if (!preview) return { status: "HOLD", blockers: ["NO_PREVIEW_RECEIPT"] };
  if (preview.evidence?.native?.planDigest !== native.plan.planSha256)
    return { status: "HOLD", blockers: ["PLAN_CHANGED_SINCE_PREVIEW"] };
  const approval = constructNativeApproval(
    native.plan,
    native.candidates,
    tokenRecord.revision,
    tokenRecord.token,
  );
  const settlement =
    ctx.adjudication.expectedSettlements > 0
      ? loadSettlementPlan(ctx.adjudication.planDir)
      : null;
  const settlementApproval = settlement
    ? {
        ownerId: settlement.plan.ownerId,
        receiptHash: load.settlement.historicalSettlementHash(settlement.plan),
        count: settlement.plan.rows.length,
        revision: String(tokenRecord.revision),
        token: tokenRecord.token,
      }
    : null;
  if (
    settlementApproval &&
    preview.evidence?.settlement?.planDigest !== settlementApproval.receiptHash
  )
    return {
      status: "HOLD",
      blockers: ["SETTLEMENT_PLAN_CHANGED_SINCE_PREVIEW"],
    };
  const ds = typeormDataSourceConfig(roots.apiRoot, typeorm, [load.Order]);
  let runner;
  try {
    await ds.initialize();
    runner = ds.createQueryRunner();
    await runner.connect();
    await runner.startTransaction("READ COMMITTED");
    if (ctx.mode === "production") {
      // PRODUCTION DISPOSITION — no local fill is ever recorded. Schema 5
      // proves native market closure, never which local request caused it,
      // so production (unlike the synthetic rehearsal) must not book fills:
      // it archives the authenticated closure observations, completes the
      // three historical settlements from authenticated broker history and
      // terminally dispositions the observed orders. Any premise drift
      // rolls the whole transaction back.
      const observed = await recordClosureObservations(
        runner,
        native.plan,
        approval,
      );
      let settlements = 0;
      if (settlementApproval) {
        const applied = await load.settlement.applyHistoricalDemoSettlement(
          ds,
          settlement.plan,
          settlementApproval,
          runner,
        );
        settlements = applied.corrected;
      }
      const disposition = await disposeObservedHistoricalOrders(
        runner,
        native.plan,
        approval,
      );
      await runner.commitTransaction();
      return {
        status: "PASS",
        mode: "production",
        disposition: "PROVIDER_CLOSURE_OBSERVED_UNATTRIBUTED",
        observed: observed.recorded,
        dispositioned: disposition.dispositioned,
        exceptions: native.plan.rows.length - native.candidates.length,
        settlements,
        localFillsRecorded: 0,
        transactional: true,
        planDigest: native.plan.planSha256,
      };
    }
    // REHEARSAL — additionally proves the fill-booking transaction core on
    // the disposable synthetic database.
    const repair = await executeRepair(
      ds,
      load.Order,
      load.OrderService,
      native.plan,
      approval,
      runner,
    );
    let settlements = 0;
    if (settlementApproval) {
      const applied = await load.settlement.applyHistoricalDemoSettlement(
        ds,
        settlement.plan,
        settlementApproval,
        runner,
      );
      settlements = applied.corrected;
    }
    await runner.commitTransaction();
    return {
      status: "PASS",
      mode: "rehearsal",
      booked: repair.booked,
      exceptions: repair.exceptions,
      settlements,
      transactional: true,
      planDigest: native.plan.planSha256,
    };
  } catch (error) {
    if (runner?.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    if (runner) await runner.release();
    if (ds.isInitialized) await ds.destroy();
  }
}

// This phase is deliberately observational: no planner, settlement, fill,
// disposition, or historical mutation functions are invoked.
function subsequentBaselineBlockers(ctx, inventory, ledger, evidence) {
  const { assertLedger } = require("./migration-ledger-contract.cjs");
  const verify = require("./maintenance-verify.cjs");
  const blockers = [];
  try { assertLedger(inventory, ledger); }
  catch { blockers.push("SUBSEQUENT_LEDGER_NOT_EXACT"); }
  const verdict = verify.verifyAccountingIntegrity(evidence);
  if (verdict.status !== "PASS")
    blockers.push(...(verdict.blockers || ["SUBSEQUENT_ACCOUNTING_REFUSED"]));
  const expected = {
    disposedOrders: ctx.adjudication.expectedCandidates,
    closureObservations: ctx.adjudication.expectedCandidates,
    settlementReceipts: ctx.adjudication.expectedSettlements,
    unresolvedOrders: ctx.adjudication.expectedExceptions,
    exceptionOrders: ctx.adjudication.expectedExceptions,
  };
  for (const [key, count] of Object.entries(expected))
    if (!Number.isSafeInteger(count) || count < 0 || evidence?.[key] !== count)
      blockers.push("SUBSEQUENT_BASELINE_MISMATCH:" + key);
  if (evidence?.tradesClosedWithNullEconomics !== 0)
    blockers.push("SUBSEQUENT_NULL_ECONOMICS");
  if (evidence?.settlementTradeMismatches !== 0)
    blockers.push("SUBSEQUENT_SETTLEMENT_MISMATCH");
  return [...new Set(blockers)];
}

async function runSubsequentBaseline(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const inventory = loadCompiledMigrationInventory(roots.distRoot);
  const token = readFenceToken(ctx.auditDir);
  return withClient(roots.apiRoot, async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const fence = await client.query(
        "SELECT revision::text FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 AND operator_label=$3",
        [token.revision, token.token, ctx.operatorLabel],
      );
      if (fence.rows.length !== 1)
        return { status: "HOLD", blockers: ["SUBSEQUENT_FENCE_OWNERSHIP_UNPROVEN"] };
      const ledger = (await client.query(
        "SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name"
      )).rows;
      const evidence = (await client.query(verify.accountingEvidenceSql())).rows[0];
      const blockers = subsequentBaselineBlockers(ctx, inventory, ledger, evidence);
      if (blockers.length) return { status: "HOLD", blockers };
      return {
        status: "PASS", readOnly: true, windowKind: "subsequent",
        approvedSha: ctx.approvedSha, hostedRunId: ctx.hostedRunId ?? null,
        fenceRevision: String(token.revision), ledgerDigest: ledgerDigest(ledger),
        disposedOrders: evidence.disposedOrders,
        closureObservations: evidence.closureObservations,
        settlementReceipts: evidence.settlementReceipts,
        unresolvedOrders: evidence.unresolvedOrders,
        exceptionOrders: evidence.exceptionOrders,
      };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
}

function subsequentProofBlockers(ctx, receipts, token) {
  const baseline = latestPassReceipt(receipts, "baseline-verify");
  const migration = latestPassReceipt(receipts, "migrate-apply");
  const fence = latestPassReceipt(receipts, "fence-acquire");
  const proof = baseline?.evidence;
  if (!proof || proof.readOnly !== true || proof.windowKind !== "subsequent" ||
      proof.approvedSha !== ctx.approvedSha ||
      proof.hostedRunId !== (ctx.hostedRunId ?? null) ||
      proof.fenceRevision !== String(token.revision) ||
      proof.fenceRevision !== String(fence?.evidence?.revision) ||
      !isHex64(proof.ledgerDigest) ||
      proof.ledgerDigest !== migration?.evidence?.ledgerDigestAfter ||
      baseline.index <= migration.index || migration.index <= fence.index ||
      proof.disposedOrders !== ctx.adjudication.expectedCandidates ||
      proof.closureObservations !== ctx.adjudication.expectedCandidates ||
      proof.settlementReceipts !== ctx.adjudication.expectedSettlements ||
      proof.unresolvedOrders !== ctx.adjudication.expectedExceptions ||
      proof.exceptionOrders !== ctx.adjudication.expectedExceptions)
    return ["SUBSEQUENT_BASELINE_PROOF_MISSING_OR_MISMATCHED"];
  return [];
}

// The original, already-recorded backup is pinned to this audit window.
// Do not substitute a different backup or extend the original freshness time.
function subsequentBackupBlockers(ctx, receipts, fresh) {
  const original = latestPassReceipt(receipts, "backup")?.evidence?.latest;
  if (fresh?.status !== "PASS" || !original || !fresh.latest)
    return ["SUBSEQUENT_BACKUP_NOT_FRESH"];
  if (!isHex64(original.migrationDigest) || !isHex64(fresh.latest.migrationDigest))
    return ["SUBSEQUENT_BACKUP_LEDGER_DIGEST_MISSING"];
  for (const key of ["fileName", "completedAt", "dumpPath", "dumpSha256", "dumpSizeBytes", "database", "migrationCount", "migrationDigest"])
    if (original[key] !== fresh.latest[key])
      return ["SUBSEQUENT_BACKUP_CHANGED"];
  return [];
}

function verifySubsequentBackupDump(latest) {
  let fd;
  try {
    if (!path.isAbsolute(latest.dumpPath)) throw new Error("invalid path");
    fd = fs.openSync(latest.dumpPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.mode & 0o077 || st.uid !== process.geteuid() ||
        st.nlink !== 1 || st.size !== latest.dumpSizeBytes)
      return ["SUBSEQUENT_BACKUP_DUMP_INVALID"];
    const hash = crypto.createHash("sha256");
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0)
      hash.update(buf.subarray(0, n));
    if (hash.digest("hex") !== latest.dumpSha256)
      return ["SUBSEQUENT_BACKUP_DUMP_DIGEST_MISMATCH"];
    return [];
  } catch {
    return ["SUBSEQUENT_BACKUP_DUMP_UNAVAILABLE"];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function subsequentAuditOrderBlockers(receipts, preserveSessions = false) {
  const prefix = [];
  for (const entry of receipts) {
    const gate = canRunPhase(prefix, entry.receipt.phase, true, preserveSessions);
    if (!gate.ok) return ["SUBSEQUENT_AUDIT_PHASE_ORDER:" + entry.receipt.phase];
    prefix.push(entry);
  }
  return [];
}

async function runAccountingVerify(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const evidence = await withClient(roots.apiRoot, async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const result = await client.query(verify.accountingEvidenceSql());
      const pending = await client.query(
        "SELECT count(*)::int AS n FROM trading.orders WHERE status='RECONCILIATION_PENDING'",
      );
      return {
        ...result.rows[0],
        reconciliationPendingOrders: pending.rows[0].n,
      };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
  const verdict = verify.verifyAccountingIntegrity(evidence);
  const blockers = [...(verdict.blockers ?? [])];
  if (
    evidence.reconciliationPendingOrders !== ctx.adjudication.expectedExceptions
  )
    blockers.push("PENDING_RESIDUE_NOT_EXACT_PRESERVED_EXCEPTIONS");
  if (evidence.tradesClosedWithNullEconomics !== 0)
    blockers.push("NULL_ECONOMICS_TRADES_REMAIN");
  return blockers.length
    ? {
        status: "HOLD",
        blockers: [...new Set(blockers)],
        report: verdict.report,
      }
    : { status: "PASS", report: verdict.report };
}

// ---------------------------------------------------------------------------
// hosted release layout verification (both modes): the approved release
// must carry the independently authenticated maintenance script bundle and
// the compiled runtime the maintenance window depends on.
// ---------------------------------------------------------------------------

const O_RDONLY_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * fd-bound regular-file reader: one open (O_NOFOLLOW) binds the symlink
 * refusal and the content to the same inode, so the path cannot be swapped
 * between the check and the read.
 */
function readBoundFile(file) {
  const fd = fs.openSync(file, O_RDONLY_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("NOT_A_REGULAR_FILE");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyMaintenanceBundle(releaseDir) {
  const blockers = [];
  const dir = path.join(releaseDir, "api", "maintenance");
  const manifestFile = path.join(dir, "MAINTENANCE_RUNTIME.json");
  let manifest = null;
  try {
    manifest = JSON.parse(readBoundFile(manifestFile).toString("utf8"));
  } catch {
    return { blockers: ["MAINTENANCE_BUNDLE_MANIFEST_ABSENT"], entryCount: 0 };
  }
  if (
    !Array.isArray(manifest?.files) ||
    manifest?.status !== "MAINTENANCE_CODE_ONLY_NOT_ENABLED"
  ) {
    return { blockers: ["MAINTENANCE_BUNDLE_MANIFEST_INVALID"], entryCount: 0 };
  }
  const required = new Set([
    "production-maintenance-orchestrator.cjs",
    "maintenance-verify.cjs",
    "maintenance-drain-audit.cjs",
    "maintenance-runtime-paths.cjs",
    "migration-ledger-contract.cjs",
    "native-demo-repair-transaction.cjs",
    "historical-demo-closure-observations.cjs",
    "plan-native-demo-order-repair.cjs",
    "plan-historical-settlement-repair.cjs",
    "measure-service-probes.cjs",
    "verify-hosted-maintenance-layout.py",
    "managed-proxy-render.py",
  ]);
  const listed = manifest.files.map((entry) => entry?.name);
  for (const name of required)
    if (!listed.includes(name))
      blockers.push("MAINTENANCE_SCRIPT_MISSING:" + name);
  const actual = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".cjs") || name.endsWith(".py"))
    : [];
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...listed].sort()))
    blockers.push("MAINTENANCE_BUNDLE_FILE_SET_MISMATCH");
  for (const entry of manifest.files) {
    try {
      const digest = crypto
        .createHash("sha256")
        .update(readBoundFile(path.join(dir, entry.name)))
        .digest("hex");
      if (digest !== entry.sha256)
        blockers.push("MAINTENANCE_SCRIPT_DIGEST_MISMATCH:" + entry.name);
    } catch {
      blockers.push("MAINTENANCE_SCRIPT_UNREADABLE:" + entry.name);
    }
  }
  return { blockers, entryCount: manifest.files.length };
}

function verifyPredecessorRuntime(ctx) {
  const kind = ctx.runtime.predecessorKind ?? "packaged-release";
  const sha = ctx.runtime.predecessorSha;
  if (!sha) return [];
  const blockers = [];
  if (kind === "packaged-release") {
    const dir = path.join(path.resolve(ctx.runtime.releasesRoot), sha);
    const present =
      fs.existsSync(dir) &&
      !fs.lstatSync(dir).isSymbolicLink() &&
      fs.statSync(dir).isDirectory();
    if (!present) blockers.push("PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK");
    else {
      try {
        readBoundFile(path.join(dir, "api", "dist", "main.js"));
        JSON.parse(
          readBoundFile(
            path.join(dir, "release-evidence", "INSTALLATION.json"),
          ).toString("utf8"),
        );
      } catch {
        blockers.push("PREDECESSOR_RELEASE_INCOMPLETE_FOR_ROLLBACK");
      }
    }
  } else {
    // Legacy runtime: a source checkout (the currently deployed shape before
    // the first packaged cutover). Rollback compatibility is proven by the
    // exact git identity of that checkout and its built API output.
    const root = ctx.runtime.predecessorRoot;
    if (typeof root !== "string" || !path.isAbsolute(root))
      return ["PREDECESSOR_ROOT_INVALID"];
    try {
      const { execFileSync } = require("node:child_process");
      const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8",
        timeout: 30000,
      }).trim();
      if (head !== sha) blockers.push("PREDECESSOR_CHECKOUT_SHA_MISMATCH");
      try {
        readBoundFile(path.join(root, "apps", "api", "dist", "main.js"));
      } catch {
        blockers.push("PREDECESSOR_CHECKOUT_BUILD_ABSENT");
      }
    } catch {
      blockers.push("PREDECESSOR_CHECKOUT_NOT_VERIFIABLE");
    }
  }
  return blockers;
}

function runDeliverRuntime(ctx, roots) {
  const blockers = [];
  const releases = path.resolve(ctx.runtime.releasesRoot);
  const releaseDir = path.join(releases, ctx.approvedSha);
  const installation = path.join(
    releaseDir,
    "release-evidence",
    "INSTALLATION.json",
  );
  try {
    const record = readPrivateJson(installation, "INSTALLATION");
    if (record.sourceSha !== ctx.approvedSha)
      blockers.push("INSTALLATION_SHA_MISMATCH");
    if (record.status !== "AUTHENTICATED_STAGED_NOT_ACTIVATED")
      blockers.push("INSTALLATION_NOT_STAGED_INACTIVE");
    if (record.runId !== ctx.hostedRunId && ctx.mode === "production")
      blockers.push("INSTALLATION_RUN_MISMATCH");
  } catch (error) {
    blockers.push("STAGED_RELEASE_ABSENT");
  }
  // The release the operator is about to activate must itself carry the
  // authenticated maintenance bundle this window runs from, plus the
  // packaged compiled runtime the adjudication cores execute.
  const bundle = verifyMaintenanceBundle(releaseDir);
  blockers.push(...bundle.blockers);
  for (const probe of [
    path.join("api", "dist", "main.js"),
    path.join("api", "dist", "database", "data-source.js"),
    path.join("api", "dist", "database", "migrations"),
    path.join("api", "node_modules"),
    path.join("api", "package.json"),
    "launch-plan.json",
  ]) {
    const target = path.join(releaseDir, probe);
    if (fs.existsSync(target) && !fs.lstatSync(target).isSymbolicLink())
      continue;
    blockers.push("STAGED_RELEASE_LAYOUT_INCOMPLETE:" + probe);
  }
  if (ctx.managedInitialCommissioning === true) {
    for (const name of ["managed-worker.js","managed-initial-operator.js","managed-rollout-operator.js"]) {
      try { readBoundFile(path.join(releaseDir,"api","dist",name)); }
      catch { blockers.push("MANAGED_INITIAL_ENTRYPOINT_MISSING:"+name); }
    }
  }
  if (ctx.mode === "production" || ctx.runtime.predecessorSha)
    blockers.push(...verifyPredecessorRuntime(ctx));
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : {
        status: "PASS",
        approvedSha: ctx.approvedSha,
        staged: true,
        activated: false,
        maintenanceBundleEntries: bundle.entryCount,
        predecessorKind: ctx.runtime.predecessorKind ?? "packaged-release",
        rollbackPredecessorRetained: true,
      };
}

async function runHealthVerify(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const probes = readPrivateJson(ctx.health.probeFile, "PROBE");
  const evidence = await withClient(roots.apiRoot, async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const fence = await client.query(
        "SELECT operator_token IS NOT NULL AS held FROM trading.maintenance_admission WHERE id=1",
      );
      const accounts = await client.query(verify.readinessEvidenceSql());
      const sessionAuthority = ctx.preserveSessions ? await readActiveSessionAuthority(client) : null;
      return { fence: fence.rows[0] ?? null, accounts: accounts.rows, sessionAuthority };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
  // The fence is intentionally still held during health verification; the
  // readiness proof here is the per-account DEMO/LIVE evidence.
  const readiness = verify.verifyDeploymentReadiness(
    { probes, fence: evidence.fence, accounts: evidence.accounts },
    { requireFenceReleased: false, preserveSessions: ctx.preserveSessions === true },
  );
  if (!ctx.preserveSessions) return readiness;
  const drain = latestPassReceipt(loadReceipts(ctx.auditDir).receipts, "drain");
  const blockers = [...(readiness.blockers ?? []),
    ...preservedSessionBlockers(drain?.evidence?.sessionAuthority, evidence.sessionAuthority)];
  if (evidence.fence?.held !== true) blockers.push("PRESERVED_HEALTH_FENCE_NOT_HELD");
  return blockers.length ? { status:"HOLD", blockers:[...new Set(blockers)] } :
    {...readiness, preservedActiveSessions:evidence.sessionAuthority.count};
}

function latestPassReceipt(receipts, phase) {
  const passes = receipts
    .map((r) => r.receipt)
    .filter((r) => r.phase === phase && r.status === "PASS");
  return passes[passes.length - 1] ?? null;
}

/**
 * Expected exact per-service runtime identity of the approved release, read
 * from the release's own bound launch plan (api → <release>/api,
 * web → <release>/web/apps/web, admin → <release>/admin/apps/admin,
 * ai → <release>/ai). Never a heuristic path-segment match.
 *
 * A service whose reviewed launch contract pins a supervised SYSTEM
 * interpreter (today: ai → /usr/bin/python3.11) additionally carries the
 * exact absolute `execPath` pin in the plan; the machine-captured process
 * listing must reproduce that pin exactly. Services without a pin are
 * release-executable services whose executable must live inside the
 * release's own service directory.
 */
function expectedActivationServiceBindings(ctx) {
  const releaseDir = path.join(
    path.resolve(ctx.runtime.releasesRoot),
    ctx.approvedSha,
  );
  const planFile = path.join(releaseDir, "launch-plan.json");
  const plan = JSON.parse(readBoundFile(planFile).toString("utf8"));
  const services = plan?.services;
  if (!services || typeof services !== "object")
    throw new Error("LAUNCH_PLAN_SERVICES_INVALID");
  const expected = {};
  for (const name of SERVICE_NAMES) {
    const cwd = services[name]?.cwd;
    if (typeof cwd !== "string" || !cwd.length)
      throw new Error("LAUNCH_PLAN_SERVICE_CWD_INVALID:" + name);
    let execPath = null;
    if (services[name].execPath !== undefined) {
      const pin = services[name].execPath;
      if (typeof pin !== "string" || !pin.length || !path.isAbsolute(pin))
        throw new Error("LAUNCH_PLAN_SERVICE_EXEC_PIN_INVALID:" + name);
      execPath = path.resolve(pin);
    }
    expected[name] = { cwd: path.resolve(releaseDir, cwd), execPath };
  }
  return expected;
}

/**
 * Pure, fail-closed verification of the operator's private activation
 * evidence for the production fence release. Independently binds:
 *   - the activated release to the approved certified SHA and hosted run;
 *   - the activation moment INTO this maintenance window (strictly after the
 *     deliver-runtime PASS receipt, strictly before the health-verify PASS
 *     receipt — so the recorded health proof applies to the ACTIVATED
 *     runtime, never its predecessor);
 *   - every supervised service to the RESOLVED EXACT working directory of
 *     the approved release (launch-plan bound, canonicalized — not merely a
 *     SHA path segment), to a live process identity (recorded pid AND
 *     executable), and to the online state;
 *   - the recorded executable to the release's own service directory, or —
 *     where the launch contract pins a supervised system interpreter — to
 *     that EXACT approved pin (no prefix match, no alias, no heuristic).
 */
function verifyActivationEvidence(record, ctx, receipts) {
  const blockers = [];
  if (!record || typeof record !== "object")
    return ["ACTIVATION_EVIDENCE_INVALID"];
  if (record.sourceSha !== ctx.approvedSha)
    blockers.push("ACTIVATION_SOURCE_SHA_MISMATCH");
  if (String(record.runId) !== String(ctx.hostedRunId))
    blockers.push("ACTIVATION_RUN_MISMATCH");
  const activatedAt = Date.parse(record.activatedAt ?? "");
  if (!Number.isFinite(activatedAt) || activatedAt > Date.now() + 60_000)
    blockers.push("ACTIVATION_TIMESTAMP_INVALID");
  else {
    const deliver = latestPassReceipt(receipts, "deliver-runtime");
    const health = latestPassReceipt(receipts, "health-verify");
    if (!deliver || !health) blockers.push("ACTIVATION_CHAIN_RECEIPTS_MISSING");
    else {
      if (!(Date.parse(deliver.completedAt) < activatedAt))
        blockers.push("ACTIVATION_BEFORE_DELIVERY_RECEIPT");
      if (!(activatedAt < Date.parse(health.completedAt)))
        blockers.push("ACTIVATION_AFTER_HEALTH_VERIFICATION");
    }
  }
  let expected = null;
  try {
    expected = expectedActivationServiceBindings(ctx);
  } catch {
    blockers.push("ACTIVATION_LAUNCH_PLAN_UNREADABLE");
  }
  const services = record.services;
  if (!services || typeof services !== "object")
    blockers.push("ACTIVATION_SERVICES_MISSING");
  else
    for (const name of SERVICE_NAMES) {
      const service = services[name];
      if (service?.status !== "online")
        blockers.push("ACTIVATION_SERVICE_NOT_ONLINE:" + name);
      // A live supervised process identity is mandatory: the record must be
      // machine-captured from the actual process listing, not hand-written.
      if (!Number.isSafeInteger(service?.pid) || service?.pid <= 0)
        blockers.push("ACTIVATION_SERVICE_PID_MISSING:" + name);
      if (typeof service?.cwd !== "string")
        blockers.push("ACTIVATION_SERVICE_NOT_ON_APPROVED_RELEASE:" + name);
      else if (expected) {
        const resolved = path.resolve(service.cwd);
        if (resolved !== expected[name].cwd)
          blockers.push("ACTIVATION_SERVICE_NOT_ON_APPROVED_RELEASE:" + name);
      }
      // The recorded executable is part of the mandatory process identity;
      // its absence can never silently skip the identity binding below.
      if (typeof service?.execPath !== "string")
        blockers.push("ACTIVATION_SERVICE_EXEC_IDENTITY_MISSING:" + name);
      else if (expected) {
        const resolved = path.resolve(service.execPath);
        if (expected[name].execPath) {
          // Pinned system interpreter (launch-contract bound, e.g. the ai
          // service's /usr/bin/python3.11): the recorded executable must be
          // EXACTLY the approved pin - no prefix match, no alias, no
          // heuristic widening of the release-only rule.
          if (resolved !== expected[name].execPath)
            blockers.push(
              "ACTIVATION_SERVICE_EXEC_NOT_APPROVED_INTERPRETER:" + name,
            );
        } else if (name === "api" && ctx.managedInitialCommissioning === true &&
            resolved !== path.join(expected[name].cwd, "dist", "managed-worker.js")) {
          blockers.push("MANAGED_INITIAL_API_ENTRYPOINT_NOT_MANAGED");
        } else if (!resolved.startsWith(expected[name].cwd + path.sep)) {
          // Release-executable service: unchanged strict release binding.
          blockers.push("ACTIVATION_SERVICE_EXEC_OUTSIDE_RELEASE:" + name);
        }
      }
    }
  return blockers;
}

async function runFenceRelease(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const tokenRecord = readFenceToken(ctx.auditDir);
  const probes = readPrivateJson(ctx.health.probeFile, "PROBE");
  // Production release always requires current-window evidence: either the
  // original transactional adjudication OR the explicit subsequent baseline,
  // plus exact activated runtime identity and health proof. Never import a
  // historical receipt as a substitute for a current-window phase.
  const preReleaseBlockers = [];
  if (ctx.subsequentRelease) {
    const { receipts } = loadReceipts(ctx.auditDir);
    preReleaseBlockers.push(...subsequentProofBlockers(ctx, receipts, tokenRecord));
    const backup = runBackup(ctx);
    preReleaseBlockers.push(...subsequentBackupBlockers(ctx, receipts, backup));
    if (backup.status === "PASS")
      preReleaseBlockers.push(...verifySubsequentBackupDump(backup.latest));
  }
  if (ctx.mode === "production") {
    const { receipts } = loadReceipts(ctx.auditDir);
    if (!ctx.subsequentRelease) {
      const apply = latestPassReceipt(receipts, "adjudicate-apply");
      if (!apply || apply.evidence?.mode !== "production" ||
          apply.evidence?.localFillsRecorded !== 0 ||
          apply.evidence?.transactional !== true)
        preReleaseBlockers.push("PRODUCTION_ADJUDICATION_PROOF_MISSING");
    }
    let activation = null;
    try {
      activation = readPrivateJson(ctx.runtime.activationFile, "ACTIVATION");
    } catch {
      preReleaseBlockers.push("ACTIVATION_EVIDENCE_MISSING");
    }
    if (activation)
      preReleaseBlockers.push(
        ...verifyActivationEvidence(activation, ctx, receipts),
      );
  }
  if (preReleaseBlockers.length)
    return { status: "HOLD", blockers: [...new Set(preReleaseBlockers)] };
  return withClient(roots.apiRoot, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout='2s'");
      const fence = await client.query(
        "SELECT revision::text FROM trading.maintenance_admission WHERE id=1 AND revision=$1 AND operator_token=$2 FOR UPDATE",
        [tokenRecord.revision, tokenRecord.token],
      );
      if (fence.rows.length !== 1)
        throw new Error("MAINTENANCE_OWNERSHIP_UNPROVEN");
      await client.query(
        "LOCK TABLE broker.broker_connections, trading.trading_sessions, trading.trades, trading.orders, trading.risk_grants, trading.execution_confirmations, trading.order_fill_evidence, trading.historical_demo_settlement_receipts, trading.historical_demo_closure_observations, trading.account_performance_reporting_periods IN SHARE ROW EXCLUSIVE MODE",
      );
      const counts = (
        await client.query(`
        SELECT
          (SELECT count(*)::int FROM trading.trading_sessions WHERE status <> 'ENDED') non_ended_sessions,
          (SELECT count(*)::int FROM trading.trades WHERE status IN ('PENDING','OPEN','RECONCILIATION_PENDING')) open_or_pending_trades,
          (SELECT count(*)::int FROM trading.orders WHERE status NOT IN ('FILLED','REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING','PROVIDER_CLOSED_UNATTRIBUTED')) inflight_orders,
          (SELECT count(*)::int FROM trading.risk_grants WHERE status='ACTIVE' AND expires_at>now()) unexpired_grants,
          (SELECT count(*)::int FROM trading.execution_confirmations WHERE status='PENDING' AND expires_at>now()) unexpired_confirmations
      `)
      ).rows[0];
      const evidence = (await client.query(verify.accountingEvidenceSql()))
        .rows[0];
      const accounting = verify.verifyAccountingIntegrity(evidence);
      const readiness = verify.verifyDeploymentReadiness(
        {
          probes,
          fence: { held: true },
          accounts: (await client.query(verify.readinessEvidenceSql())).rows,
        },
        { requireFenceReleased: false, preserveSessions: ctx.preserveSessions === true },
      );
      const blockers = [
        ...(accounting.blockers ?? []),
        ...(readiness.blockers ?? []),
      ];
      for (const [key, value] of Object.entries(counts)) {
        if (ctx.preserveSessions && key === "non_ended_sessions") {
          if (!Number.isSafeInteger(value) || value < 0)
            blockers.push("PRE_RELEASE_DRAIN_COUNT_INVALID:" + key);
          continue;
        }
        if (value !== 0) blockers.push("PRE_RELEASE_DRAIN:" + key);
      }
      let preservedActiveSessions = 0;
      if (ctx.preserveSessions) {
        const drain = latestPassReceipt(loadReceipts(ctx.auditDir).receipts, "drain");
        const current = await readActiveSessionAuthority(client);
        blockers.push(...preservedSessionBlockers(drain?.evidence?.sessionAuthority, current));
        preservedActiveSessions = current.count;
      }
      if (ctx.managedInitialCommissioning === true) {
        // No fence release to a legacy executable, partial commissioning, or
        // mismatched global owner. The bootstrap receipt is per exact account
        // and this exact maintenance window; no synthetic counts or flag.
        const managed = await client.query(`
          SELECT
            (SELECT count(*)::int FROM broker.broker_connections WHERE deleted_at IS NULL) accounts,
            (SELECT count(*)::int FROM broker.broker_connections b
              JOIN trading.account_runtime_ownership o ON o.broker_connection_id=b.id
              JOIN trading.account_runtime_bootstrap_receipts r ON r.broker_connection_id=b.id
              JOIN trading.account_runtime_workers w ON w.instance_id=o.owner_instance AND w.source_sha=o.owner_source_sha
              WHERE b.deleted_at IS NULL AND o.owner_instance=$1 AND o.owner_source_sha=$2
                AND o.generation=1 AND o.phase='ACTIVE'
                AND r.initial_worker=$1 AND r.initial_source_sha=$2 AND r.fence_revision=$3
                AND w.state='READ_READY' AND w.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()) verified,
            EXISTS(SELECT 1 FROM trading.account_runtime_control_plane c WHERE c.id=1 AND c.owner_instance=$1
              AND c.owner_source_sha=$2 AND c.generation=1 AND c.initial_fence_revision=$3) global_verified
        `, [ctx.runtime.managedInstanceId, ctx.approvedSha, tokenRecord.revision]);
        const proof=managed.rows[0];
        if (managed.rows.length !== 1 || !Number.isSafeInteger(proof?.accounts) || proof.accounts < 1 ||
            proof.verified !== proof.accounts || proof.global_verified !== true)
          blockers.push("MANAGED_INITIAL_COMMISSIONING_UNVERIFIED");
      }
      if (evidence.unresolvedOrders !== ctx.adjudication.expectedExceptions)
        blockers.push("PRE_RELEASE_EXCEPTION_RESIDUE_CHANGED");
      if (
        ctx.mode === "production" &&
        evidence.disposedOrders !== ctx.adjudication.expectedCandidates
      )
        blockers.push("PRE_RELEASE_DISPOSITION_RESIDUE_CHANGED");
      if (evidence.tradesClosedWithNullEconomics !== 0)
        blockers.push("PRE_RELEASE_NULL_ECONOMICS");
      if (ctx.subsequentRelease) {
        // Recheck every reviewed count and the migration ledger under the
        // existing release transaction, before admitting any new activity.
        const ledger = (await client.query(
          "SELECT timestamp::text AS timestamp,name FROM migrations ORDER BY timestamp,name"
        )).rows;
        const inventory = loadCompiledMigrationInventory(roots.distRoot);
        blockers.push(...subsequentBaselineBlockers(ctx, inventory, ledger, evidence));
        const proof = latestPassReceipt(loadReceipts(ctx.auditDir).receipts, "baseline-verify");
        if (ledgerDigest(ledger) !== proof?.evidence?.ledgerDigest)
          blockers.push("SUBSEQUENT_LEDGER_CHANGED_SINCE_BASELINE");
        blockers.push(...subsequentBackupBlockers(ctx, loadReceipts(ctx.auditDir).receipts, runBackup(ctx)));
      }
      if (blockers.length) {
        await client.query("ROLLBACK");
        return { status: "HOLD", blockers: [...new Set(blockers)] };
      }
      await client.query(
        "SELECT trading.release_maintenance_admission($1,$2)",
        [tokenRecord.revision, tokenRecord.token],
      );
      const post = await client.query(
        "SELECT operator_token IS NULL AS released FROM trading.maintenance_admission WHERE id=1",
      );
      if (post.rows[0]?.released !== true)
        throw new Error("FENCE_RELEASE_READBACK_FAILED");
      await client.query("COMMIT");
      return {
        status: "PASS",
        mode: ctx.mode,
        releasedRevision: tokenRecord.revision,
        tradingAdmission: "RE-ENABLED",
        accounts: readiness.accounts,
        dispositionedOrders: evidence.disposedOrders ?? 0,
        preservedExceptions: evidence.unresolvedOrders,
        ...(ctx.preserveSessions ? {preservedActiveSessions, sessionPolicy:"UNCHANGED_DURABLE_AUTHORITY"} : {}),
        note:
          ctx.preserveSessions
            ? "Admission re-enabled for unchanged, previously ACTIVE sessions only; no session created, resumed or promoted by maintenance."
            : ctx.mode === "production"
              ? "Trading admission re-enabled; DEMO/LIVE sessions start manually by the owner only."
              : "Disposable rehearsal only; no trading session starts.",
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function runRollbackVerify(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const blockers = [];
  const manifests = fs
    .readdirSync(path.resolve(ctx.backup.manifestDir))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      fileName: name,
      manifest: readPrivateJson(
        path.join(ctx.backup.manifestDir, name),
        "BACKUP_MANIFEST",
      ),
    }));
  const backup = verify.verifyBackupFreshness(manifests, {
    maxAgeMinutes: Number(ctx.backup.maxAgeMinutes ?? 24 * 60),
    expectedDatabase: ctx.backup.expectedDatabase ?? null,
  });
  if (backup.status !== "PASS") blockers.push("BACKUP_NOT_RESTORABLE_FRESH");
  else {
    const dumpPath = backup.latest?.dumpPath ?? null;
    if (typeof dumpPath !== "string" || !path.isAbsolute(dumpPath))
      blockers.push("BACKUP_DUMP_FILE_MISSING");
    else {
      let fd;
      try {
        fd = fs.openSync(dumpPath, "r");
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size !== backup.latest.dumpSizeBytes)
          blockers.push("BACKUP_DUMP_SIZE_MISMATCH");
      } catch {
        blockers.push("BACKUP_DUMP_FILE_MISSING");
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
  }
  if (ctx.runtime.predecessorSha)
    blockers.push(...verifyPredecessorRuntime(ctx));
  const { receipts } = loadReceipts(ctx.auditDir);
  const chainProblems = verifyAuditChain(receipts);
  if (chainProblems.length) blockers.push("AUDIT_CHAIN_BROKEN");
  if (ctx.managedInitialCommissioning === true) {
    const managed = await withClient(roots.apiRoot, async client => {
      const installed=(await client.query("SELECT to_regclass('trading.account_runtime_ownership') IS NOT NULL AS installed")).rows[0];
      if (!installed?.installed) return false;
      return (await client.query("SELECT EXISTS(SELECT 1 FROM trading.account_runtime_ownership) OR EXISTS(SELECT 1 FROM trading.account_runtime_control_plane) AS active")).rows[0]?.active === true;
    });
    if (managed) blockers.push("MANAGED_OWNERSHIP_PRESENT_LEGACY_ROLLBACK_REFUSED");
  }

  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : {
        status: "PASS",
        backupRestoreReady: true,
        predecessorKind: ctx.runtime.predecessorKind ?? "packaged-release",
        predecessorRuntimeRetained: true,
        auditReceiptsRetained: receipts.length,
        note: "Rollback remains an explicit operator action; it is never automatic.",
      };
}

// ---------------------------------------------------------------------------
// self-test (pure logic)
// ---------------------------------------------------------------------------

function selfTest() {
  const assert = require("node:assert/strict");
  const baseCtx = {
    mode: "rehearsal",
    operatorLabel: "test-operator",
    approvedSha: "a".repeat(40),
    auditDir: "/tmp/audit",
    backup: { manifestDir: "/tmp/backup" },
    drain: {
      processStateFile: "/tmp/p.json",
      ingressStateFile: "/tmp/i.json",
    },
    adjudication: {
      planDir: "/tmp/plans",
      expectedCandidates: 248,
      expectedExceptions: 10,
      expectedSettlements: 3,
    },
    migration: { expectedPending: [] },
    runtime: { releasesRoot: "/tmp/releases", predecessorSha: "b".repeat(40) },
    health: { probeFile: "/tmp/probe.json" },
  };
  assert.deepEqual(validateContext(baseCtx), []);
  const subsequentCtx = structuredClone(baseCtx);
  subsequentCtx.subsequentRelease = true;
  delete subsequentCtx.adjudication.planDir;
  subsequentCtx.backup.maxAgeMinutes = 240;
  subsequentCtx.backup.expectedDatabase = "irexpro_maintenance_rehearsal";
  assert.deepEqual(validateContext(subsequentCtx), []);
  const managedCtx = {...structuredClone(subsequentCtx), preserveSessions:true,
    managedInitialCommissioning:true,
    migration:{expectedPending:[MANAGED_INITIAL_MIGRATION,MANAGED_BOOTSTRAP_HISTORY_MIGRATION]},
    runtime:{...subsequentCtx.runtime,managedInstanceId:"12345678-1234-4234-8234-123456789abc"}};
  assert.deepEqual(validateContext(managedCtx),[]);
  assert.equal(managedInitialPlanAllowed(managedCtx),true);
  assert.deepEqual(validateContext({...managedCtx,migration:{expectedPending:[MANAGED_BOOTSTRAP_HISTORY_MIGRATION]}}),[]);
  for (const bad of [
    {...managedCtx,managedInitialCommissioning:false},
    {...managedCtx,preserveSessions:false},
    {...managedCtx,migration:{expectedPending:["OtherMigration1798800000001"]}},
    {...managedCtx,migration:{expectedPending:[MANAGED_INITIAL_MIGRATION]}},
    {...managedCtx,migration:{expectedPending:[]}},
    {...managedCtx,runtime:{...managedCtx.runtime,managedInstanceId:"invalid"}},
  ]) {
    assert.equal(managedInitialPlanAllowed(bad),false);
    assert.ok(validateContext(bad).length>0);
  }

  assert.ok(validateContext({...subsequentCtx, backup: {...subsequentCtx.backup, maxAgeMinutes: 241}}).includes("SUBSEQUENT_BACKUP_POLICY_INVALID"));
  assert.ok(validateContext({...subsequentCtx, adjudication: {...subsequentCtx.adjudication, expectedCandidates: 0}}).includes("HISTORICAL_RECONCILIATION_BASELINE_REQUIRED"));
  const passedPhases = (...phases) => phases.map((phase) => ({receipt: {phase, status: "PASS"}}));
  const fenced = passedPhases("preverify", "backup", "drain", "fence-acquire");
  assert.equal(canRunPhase(fenced, "migrate-apply", true).reason, "ROLLBACK_VERIFICATION_REQUIRED");
  const migrated = [...fenced, ...passedPhases("rollback-verify", "migrate-apply")];
  assert.equal(nextPhase(migrated, true), "baseline-verify");
  assert.equal(nextPhase(migrated), "adjudicate-preview");
  assert.equal(canRunPhase(migrated, "adjudicate-preview", true).ok, false);
  assert.equal(canRunPhase(migrated, "adjudicate-apply", true).ok, false);
  assert.equal(canRunPhase(migrated, "accounting-verify", true).ok, false);
  assert.equal(canRunPhase([...migrated, ...passedPhases("adjudicate-preview")], "baseline-verify", true).reason, "AUDIT_WINDOW_KIND_MISMATCH");
  const baseline = [...migrated, ...passedPhases("baseline-verify", "accounting-verify", "deliver-runtime", "health-verify")];
  assert.equal(canRunPhase(baseline, "fence-release", true).ok, true);
  assert.equal(canRunPhase(baseline, "fence-release").ok, false);
  assert.deepEqual(subsequentProofBlockers(subsequentCtx, [], {revision: "1"}), ["SUBSEQUENT_BASELINE_PROOF_MISSING_OR_MISMATCHED"]);
  assert.deepEqual(subsequentBackupBlockers(subsequentCtx, [], {status: "PASS"}), ["SUBSEQUENT_BACKUP_NOT_FRESH"]);
  for (const mutation of [
    (c) => void (c.mode = "invalid"),
    (c) => void (c.operatorLabel = " "),
    (c) => void (c.approvedSha = "xyz"),
    (c) => void delete c.backup,
    (c) => void (c.adjudication.expectedCandidates = -1),
    (c) => void (c.runtime.predecessorSha = "short"),
    (c) => void (c.runtime.predecessorKind = "unknown"),
    (c) =>
      void ((c.runtime.predecessorKind = "legacy-checkout"),
      delete c.runtime.predecessorRoot),
    (c) => void (c.migration.expectedPending = "not-an-array"),
    (c) => void (c.migration.expectedPending = ["bad name"]),
  ])
    assert.ok(validateContext(mutation(structuredClone(baseCtx))).length > 0);

  // audit chain: build synthetic receipts
  const dir = fs.mkdtempSync("/tmp/audit-selftest-");
  try {
    const context = {
      operatorLabel: "op",
      __startedAt: Date.now(),
      __contextDigest: "c".repeat(64),
    };
    const first = appendReceipt(dir, "preverify", "PASS", { a: 1 }, context);
    assert.equal(first.index, 1);
    assert.equal(first.previousReceiptSha256, null);
    assert.equal(
      fs.statSync(path.join(dir, "0001-receipt.json")).mode & 0o077,
      0,
    );
    const second = appendReceipt(dir, "backup", "HOLD", { b: 2 }, context);
    assert.equal(second.previousReceiptSha256, first.sha256);
    const { receipts } = loadReceipts(dir);
    assert.deepEqual(verifyAuditChain(receipts), []);
    // tamper detection
    const file = path.join(dir, "0002-receipt.json");
    const tampered = JSON.parse(fs.readFileSync(file, "utf8"));
    tampered.evidence.b = 99;
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2) + "\n");
    const reloaded = loadReceipts(dir).receipts;
    assert.ok(
      verifyAuditChain(reloaded).includes("RECEIPT_DIGEST:0002-receipt.json"),
    );
    // append after tamper is refused
    assert.throws(() => appendReceipt(dir, "drain", "PASS", {}, context));
    // duplicate phase file refused by 'wx'
    assert.throws(() =>
      fs.writeFileSync(path.join(dir, "0001-receipt.json"), "{}", {
        flag: "wx",
      }),
    );

    // phase gating on the clean first receipt only
    const clean = [{ fileName: "x", receipt: first }];
    assert.equal(nextPhase([clean[0]]), "backup");
    assert.deepEqual(canRunPhase([clean[0]], "backup"), { ok: true });
    assert.equal(canRunPhase([clean[0]], "drain").ok, false);
    assert.equal(
      canRunPhase([clean[0]], "adjudicate-apply").reason,
      "PHASE_OUT_OF_ORDER",
    );
    assert.equal(canRunPhase([clean[0]], "fence-release").ok, false);
    assert.equal(canRunPhase([clean[0]], "rollback-verify").ok, false);
    const acquired = sealReceipt({
      index: 2,
      phase: "fence-acquire",
      status: "PASS",
      operatorLabel: "op",
      startedAt: "2026-12-03T00:00:00.000Z",
      completedAt: "2026-12-03T00:00:01.000Z",
      contextDigest: "c".repeat(64),
      evidence: {},
      previousReceiptSha256: first.sha256,
    });
    assert.equal(
      canRunPhase([clean[0], { receipt: acquired }], "rollback-verify").ok,
      true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.stdout.write("production-maintenance-orchestrator self-test OK\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return [
    "usage: production-maintenance-orchestrator.cjs --context FILE --phase NAME",
    "       production-maintenance-orchestrator.cjs --context FILE --verify-audit",
    "       production-maintenance-orchestrator.cjs --context FILE --audit-report",
    "       add --subsequent-release only with a context explicitly enabling subsequentRelease",
    "       add --preserve-sessions only with preserveSessions=true and no pending migrations",
    "session-preserving phases: " + PRESERVING_PHASE_ORDER.join(", "),
    "initial phases: " + PHASE_ORDER.join(", ") + ", " + AUX_PHASES.join(", "),
    "subsequent phases: " + SUBSEQUENT_PHASE_ORDER.join(", ") + ", " + AUX_PHASES.join(", "),
    "exit:   0 PASS, 12 HOLD, 64 usage",
  ].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) return selfTest();
  const contextIndex = argv.indexOf("--context");
  if (contextIndex === -1 || !argv[contextIndex + 1]) {
    process.stderr.write(usage() + "\n");
    process.exitCode = USAGE_EXIT;
    return;
  }
  const ctx = readPrivateJson(argv[contextIndex + 1], "CONTEXT");
  if (argv.includes("--subsequent-release") !== (ctx.subsequentRelease === true)) {
    process.stdout.write(JSON.stringify({ status: "HOLD", blockers: ["SUBSEQUENT_FLAG_CONTEXT_MISMATCH"] }) + "\n");
    process.exitCode = HOLD_EXIT;
    return;
  }
  if (argv.includes("--preserve-sessions") !== (ctx.preserveSessions === true)) {
    process.stdout.write(JSON.stringify({status:"HOLD",blockers:["PRESERVE_SESSIONS_FLAG_CONTEXT_MISMATCH"]}) + "\n");
    process.exitCode = HOLD_EXIT;
    return;
  }
  ctx.__startedAt = Date.now();
  ctx.__contextDigest = digest({ ...ctx, __startedAt: undefined });
  if (argv.includes("--verify-audit")) {
    const { receipts } = loadReceipts(ctx.auditDir);
    const problems = verifyAuditChain(receipts);
    if (ctx.subsequentRelease) {
      problems.push(...subsequentAuditOrderBlockers(receipts, ctx.preserveSessions === true));
      if (receipts.some((r) => r.receipt.contextDigest !== ctx.__contextDigest))
        problems.push("AUDIT_CONTEXT_CHANGED");
    }
    process.stdout.write(
      JSON.stringify(
        {
          auditChain: problems.length ? "BROKEN" : "INTACT",
          problems,
          receipts: receipts.length,
        },
        null,
        2,
      ) + "\n",
    );
    if (problems.length) process.exitCode = HOLD_EXIT;
    return;
  }
  if (argv.includes("--audit-report")) {
    const { receipts } = loadReceipts(ctx.auditDir);
    const problems = verifyAuditChain(receipts);
    if (ctx.subsequentRelease) {
      problems.push(...subsequentAuditOrderBlockers(receipts, ctx.preserveSessions === true));
      if (receipts.some((r) => r.receipt.contextDigest !== ctx.__contextDigest))
        problems.push("AUDIT_CONTEXT_CHANGED");
    }
    process.stdout.write(
      JSON.stringify(
        {
          auditChain: problems.length ? "BROKEN" : "INTACT",
          operatorLabel: ctx.operatorLabel,
          approvedSha: ctx.approvedSha,
          mode: ctx.mode,
          windowKind: ctx.preserveSessions ? "session-preserving" : ctx.subsequentRelease ? "subsequent" : "initial",
          phases: receipts.map((r) => ({
            index: r.receipt.index,
            phase: r.receipt.phase,
            status: r.receipt.status,
            completedAt: r.receipt.completedAt,
            receiptSha256: r.receipt.sha256,
          })),
        },
        null,
        2,
      ) + "\n",
    );
    if (problems.length) process.exitCode = HOLD_EXIT;
    return;
  }
  const phaseIndex = argv.indexOf("--phase");
  const phase = phaseIndex === -1 ? null : argv[phaseIndex + 1];
  if (!phase) {
    process.stderr.write(usage() + "\n");
    process.exitCode = USAGE_EXIT;
    return;
  }
  const contextProblems = validateContext(ctx);
  if (contextProblems.length) {
    process.stdout.write(
      JSON.stringify({ phase, status: "HOLD", blockers: contextProblems }) +
        "\n",
    );
    process.exitCode = HOLD_EXIT;
    return;
  }
  const { receipts } = loadReceipts(ctx.auditDir);
  const chainProblems = verifyAuditChain(receipts);
  if (receipts.some((r) => r.receipt.contextDigest !== ctx.__contextDigest))
    chainProblems.push("AUDIT_CONTEXT_CHANGED");
  if (ctx.subsequentRelease)
    chainProblems.push(...subsequentAuditOrderBlockers(receipts, ctx.preserveSessions === true));
  if (chainProblems.length) {
    process.stdout.write(
      JSON.stringify({
        phase,
        status: "HOLD",
        blockers: chainProblems,
      }) + "\n",
    );
    process.exitCode = HOLD_EXIT;
    return;
  }
  const gate = canRunPhase(receipts, phase, ctx.subsequentRelease === true, ctx.preserveSessions === true);
  if (!gate.ok) {
    const verdict = { phase, status: "HOLD", blockers: [gate.reason] };
    if (gate.expected) verdict.expectedPhase = gate.expected;
    process.stdout.write(JSON.stringify(verdict) + "\n");
    process.exitCode = HOLD_EXIT;
    return;
  }
  const roots = resolveRoots(ctx);
  if (ctx.subsequentRelease && dbConfig(roots.apiRoot).database !== ctx.backup.expectedDatabase) {
    process.stdout.write(JSON.stringify({phase, status: "HOLD", blockers: ["SUBSEQUENT_BACKUP_DATABASE_MISMATCH"]}) + "\n");
    process.exitCode = HOLD_EXIT;
    return;
  }
  if (ctx.mode === "rehearsal") {
    const cfg = dbConfig(roots.apiRoot);
    // Disposable named rehearsal fixtures only: the base cohort fixture and
    // suffixed variants (for example the packaged-layout upgrade window on
    // irexpro_maintenance_rehearsal_upgrade). Never a production name.
    if (
      !/^irexpro_maintenance_rehearsal(_[a-z0-9_]+)?$/.test(cfg.database) ||
      !["localhost", "127.0.0.1", "::1"].includes(cfg.host)
    ) {
      process.stdout.write(
        JSON.stringify({
          phase,
          status: "HOLD",
          blockers: ["REHEARSAL_DATABASE_NOT_DISPOSABLE"],
        }) + "\n",
      );
      process.exitCode = HOLD_EXIT;
      return;
    }
  }
  const runners = {
    preverify: () => Promise.resolve(runPreverify(ctx, roots)),
    backup: () => Promise.resolve(runBackup(ctx)),
    drain: () => runDrain(ctx, roots),
    "exposure-drain": () => runExposureDrain(ctx, roots),
    "fence-acquire": () => runFenceAcquire(ctx, roots),
    "migrate-apply": () => runMigrateApply(ctx, roots),
    "adjudicate-preview": () => runAdjudicatePreview(ctx, roots, phase),
    "adjudicate-apply": () => runAdjudicateApply(ctx, roots),
    "baseline-verify": () => runSubsequentBaseline(ctx, roots),
    "accounting-verify": () => runAccountingVerify(ctx, roots),
    "deliver-runtime": () => Promise.resolve(runDeliverRuntime(ctx, roots)),
    "health-verify": () => runHealthVerify(ctx, roots),
    "fence-release": () => runFenceRelease(ctx, roots),
    "rollback-verify": () => Promise.resolve(runRollbackVerify(ctx, roots)),
  };
  try {
    const backupBlockers = [];
    if (ctx.subsequentRelease && !["preverify", "backup"].includes(phase)) {
      const backup = runBackup(ctx);
      backupBlockers.push(...subsequentBackupBlockers(ctx, receipts, backup));
      if (phase === "rollback-verify" && backup.status === "PASS")
        backupBlockers.push(...verifySubsequentBackupDump(backup.latest));
    }
    const verdict = backupBlockers.length
      ? { status: "HOLD", blockers: backupBlockers }
      : await runners[phase]();
    const receipt = appendReceipt(
      ctx.auditDir,
      phase,
      verdict.status === "PASS" ? "PASS" : "HOLD",
      verdict,
      ctx,
    );
    process.stdout.write(
      JSON.stringify(
        { phase, ...verdict, receiptSha256: receipt.sha256 },
        null,
        2,
      ) + "\n",
    );
    if (verdict.status !== "PASS") process.exitCode = HOLD_EXIT;
  } catch (error) {
    const verdict = {
      phase,
      status: "HOLD",
      blockers: ["PHASE_EXECUTION_FAILED"],
      detail: String(error?.message ?? error),
    };
    try {
      appendReceipt(ctx.auditDir, phase, "HOLD", verdict, ctx);
    } catch {
      // A broken chain or unwritable audit directory is itself a hard stop;
      // the verdict below still reports the failure honestly.
      verdict.blockers.push("AUDIT_RECEIPT_NOT_WRITTEN");
    }
    process.stdout.write(JSON.stringify(verdict, null, 2) + "\n");
    process.exitCode = HOLD_EXIT;
  }
}

module.exports = {
  managedInitialPlanAllowed,
  PHASE_ORDER,
  SUBSEQUENT_PHASE_ORDER,
  PRESERVING_PHASE_ORDER,
  preservedSessionBlockers,
  subsequentBaselineBlockers,
  subsequentProofBlockers,
  subsequentBackupBlockers,
  subsequentAuditOrderBlockers,
  verifySubsequentBackupDump,
  AUX_PHASES,
  PREDECESSOR_KINDS,
  canonicalJson,
  digest,
  sealReceipt,
  verifyAuditChain,
  loadReceipts,
  appendReceipt,
  nextPhase,
  canRunPhase,
  validateContext,
  constructNativeApproval,
  latestPassReceipt,
  verifyActivationEvidence,
  expectedActivationServiceBindings,
  verifyMaintenanceBundle,
  verifyPredecessorRuntime,
  loadCompiledMigrationInventory,
};

if (require.main === module) void main();
