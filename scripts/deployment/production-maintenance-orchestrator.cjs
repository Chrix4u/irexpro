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
  "adjudicate-preview",
  "adjudicate-apply",
  "accounting-verify",
  "deliver-runtime",
  "health-verify",
  "fence-release",
];
const AUX_PHASES = ["rollback-verify"];
const HOLD_EXIT = 12;
const USAGE_EXIT = 64;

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
    if (!PHASE_ORDER.concat(AUX_PHASES).includes(receipt.phase))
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
function nextPhase(receipts) {
  const passed = passMap(receipts);
  return PHASE_ORDER.find((phase) => !passed.has(phase)) ?? null;
}

/** Pure decision whether `phase` may run given the receipt history. */
function canRunPhase(receipts, phase) {
  if (!PHASE_ORDER.includes(phase) && !AUX_PHASES.includes(phase))
    return { ok: false, reason: "UNKNOWN_PHASE" };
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
  const expected = nextPhase(receipts);
  if (expected !== phase)
    return {
      ok: false,
      reason: "PHASE_OUT_OF_ORDER",
      expected,
    };
  // Repairs and the release both require proven rollback readiness: the
  // restorable backup dump and the retained predecessor runtime.
  if (
    (phase === "adjudicate-apply" || phase === "fence-release") &&
    !passed.has("rollback-verify")
  )
    return { ok: false, reason: "ROLLBACK_VERIFICATION_REQUIRED" };
  if (phase === "fence-release") {
    // Requiring the next phase already implies every earlier phase passed;
    // keep an explicit belt-and-braces check for the critical release.
    for (const required of PHASE_ORDER)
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
  if (!ctx.adjudication || typeof ctx.adjudication.planDir !== "string")
    problems.push("ADJUDICATION_PLAN_DIR_INVALID");
  if (!ctx.runtime || typeof ctx.runtime.releasesRoot !== "string")
    problems.push("RUNTIME_RELEASES_ROOT_INVALID");
  if (ctx.mode === "production" && !isHex40(ctx.runtime?.predecessorSha))
    problems.push("RUNTIME_PREDECESSOR_SHA_INVALID");
  if (
    ctx.mode === "production" &&
    (typeof ctx.runtime?.activationFile !== "string" ||
      !path.isAbsolute(ctx.runtime.activationFile))
  )
    problems.push("RUNTIME_ACTIVATION_FILE_INVALID");
  if (!ctx.health || typeof ctx.health.probeFile !== "string")
    problems.push("HEALTH_PROBE_FILE_INVALID");
  return problems;
}

// ---------------------------------------------------------------------------
// module resolution (dist for app modules, workspace node_modules for pg)
// ---------------------------------------------------------------------------

function resolveRoots(ctx) {
  const repoRoot = process.env.STAGING_ROOT
    ? path.resolve(process.env.STAGING_ROOT)
    : path.resolve(__dirname, "../..");
  const apiRoot = path.join(repoRoot, "apps/api");
  const distRoot = ctx.distRoot
    ? path.resolve(ctx.distRoot)
    : path.join(apiRoot, "dist");
  return { repoRoot, apiRoot, distRoot };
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
  if (process.env.DB_HOST) {
    return {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      ssl: false,
    };
  }
  const env = require(path.join(apiRoot, "node_modules/dotenv")).parse(
    fs.readFileSync(path.join(apiRoot, ".env")),
  );
  return {
    host: env.DB_HOST,
    port: Number(env.DB_PORT || 5432),
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  };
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

async function maintenanceDrainEvidence(apiRoot) {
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
      return { counts: result.rows[0], fence: fence.rows[0] ?? null };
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
  return verify.verifyBackupFreshness(manifests, {
    maxAgeMinutes: Number(ctx.backup.maxAgeMinutes ?? 24 * 60),
    expectedDatabase: ctx.backup.expectedDatabase ?? null,
  });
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
  const evidence = maintenanceDrainEvidence(roots.apiRoot);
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
    ])
      if (counts[field] !== 0) blockers.push("DB_DRAIN_NONZERO:" + field);
    if (db.fence?.held === true && ctx.existingFenceTokenFile) {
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
        };
  });
}

async function runFenceAcquire(ctx, roots) {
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
        await client.query("COMMIT");
        return { revision: existing.revision, adopted: true };
      }
      if (current.rows[0].held)
        throw new Error("MAINTENANCE_FENCE_ALREADY_HELD");
      const acquired = await client.query(
        "SELECT trading.acquire_maintenance_admission($1,$2,$3) AS revision",
        [current.rows[0].revision, token, ctx.operatorLabel],
      );
      await client.query("COMMIT");
      return { revision: String(acquired.rows[0].revision) };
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
    tokenDigest: crypto
      .createHash("sha256")
      .update(result.revision + ":" + token)
      .digest("hex"),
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
  if (ctx.mode === "production") {
    const predecessor = path.join(releases, ctx.runtime.predecessorSha);
    if (!fs.existsSync(predecessor))
      blockers.push("PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK");
  } else if (ctx.runtime.predecessorSha) {
    const predecessor = path.join(releases, ctx.runtime.predecessorSha);
    if (!fs.existsSync(predecessor))
      blockers.push("PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK");
  }
  return blockers.length
    ? { status: "HOLD", blockers }
    : {
        status: "PASS",
        approvedSha: ctx.approvedSha,
        staged: true,
        activated: false,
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
      return { fence: fence.rows[0] ?? null, accounts: accounts.rows };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  });
  // The fence is intentionally still held during health verification; the
  // readiness proof here is the per-account DEMO/LIVE evidence.
  return verify.verifyDeploymentReadiness(
    { probes, fence: evidence.fence, accounts: evidence.accounts },
    { requireFenceReleased: false },
  );
}

function latestPassReceipt(receipts, phase) {
  const passes = receipts
    .map((r) => r.receipt)
    .filter((r) => r.phase === phase && r.status === "PASS");
  return passes[passes.length - 1] ?? null;
}

/**
 * Pure, fail-closed verification of the operator's private activation
 * evidence for the production fence release. Independently binds:
 *   - the activated release to the approved certified SHA and hosted run;
 *   - the activation moment INTO this maintenance window (strictly after the
 *     deliver-runtime PASS receipt, strictly before the health-verify PASS
 *     receipt — so the recorded health proof applies to the ACTIVATED
 *     runtime, never its predecessor);
 *   - every supervised service to the approved release tree and to the
 *     online state.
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
  const services = record.services;
  if (!services || typeof services !== "object")
    blockers.push("ACTIVATION_SERVICES_MISSING");
  else
    for (const name of ["api", "web", "admin", "ai"]) {
      const service = services[name];
      if (service?.status !== "online")
        blockers.push("ACTIVATION_SERVICE_NOT_ONLINE:" + name);
      if (
        typeof service?.cwd !== "string" ||
        !service.cwd.split(path.sep).includes(ctx.approvedSha)
      )
        blockers.push("ACTIVATION_SERVICE_NOT_ON_APPROVED_RELEASE:" + name);
    }
  return blockers;
}

async function runFenceRelease(ctx, roots) {
  const verify = require("./maintenance-verify.cjs");
  const tokenRecord = readFenceToken(ctx.auditDir);
  const probes = readPrivateJson(ctx.health.probeFile, "PROBE");
  // Production release requires the two independently verified proofs the
  // previous unconditional HOLD demanded: (1) the production adjudication
  // actually ran the no-fill disposition inside THIS audit chain, and (2)
  // the currently activated runtime is the approved certified release,
  // switched on inside this window and covered by the recorded health proof.
  const preReleaseBlockers = [];
  if (ctx.mode === "production") {
    const { receipts } = loadReceipts(ctx.auditDir);
    const apply = latestPassReceipt(receipts, "adjudicate-apply");
    if (
      !apply ||
      apply.evidence?.mode !== "production" ||
      apply.evidence?.localFillsRecorded !== 0 ||
      apply.evidence?.transactional !== true
    )
      preReleaseBlockers.push("PRODUCTION_ADJUDICATION_PROOF_MISSING");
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
        { requireFenceReleased: false },
      );
      const blockers = [
        ...(accounting.blockers ?? []),
        ...(readiness.blockers ?? []),
      ];
      for (const [key, value] of Object.entries(counts))
        if (value !== 0) blockers.push("PRE_RELEASE_DRAIN:" + key);
      if (evidence.unresolvedOrders !== ctx.adjudication.expectedExceptions)
        blockers.push("PRE_RELEASE_EXCEPTION_RESIDUE_CHANGED");
      if (
        ctx.mode === "production" &&
        evidence.disposedOrders !== ctx.adjudication.expectedCandidates
      )
        blockers.push("PRE_RELEASE_DISPOSITION_RESIDUE_CHANGED");
      if (evidence.tradesClosedWithNullEconomics !== 0)
        blockers.push("PRE_RELEASE_NULL_ECONOMICS");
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
        note:
          ctx.mode === "production"
            ? "Trading admission re-enabled; DEMO/LIVE sessions start manually by the owner only."
            : "Disposable rehearsal only; no trading session starts.",
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

function runRollbackVerify(ctx, roots) {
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
  const predecessor = path.join(
    path.resolve(ctx.runtime.releasesRoot),
    ctx.runtime.predecessorSha ?? "",
  );
  if (ctx.runtime.predecessorSha && !fs.existsSync(predecessor))
    blockers.push("PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK");
  const { receipts } = loadReceipts(ctx.auditDir);
  const chainProblems = verifyAuditChain(receipts);
  if (chainProblems.length) blockers.push("AUDIT_CHAIN_BROKEN");
  return blockers.length
    ? { status: "HOLD", blockers: [...new Set(blockers)] }
    : {
        status: "PASS",
        backupRestoreReady: true,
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
    runtime: { releasesRoot: "/tmp/releases", predecessorSha: "b".repeat(40) },
    health: { probeFile: "/tmp/probe.json" },
  };
  assert.deepEqual(validateContext(baseCtx), []);
  for (const mutation of [
    (c) => void (c.mode = "invalid"),
    (c) => void (c.operatorLabel = " "),
    (c) => void (c.approvedSha = "xyz"),
    (c) => void delete c.backup,
    (c) => void (c.adjudication.expectedCandidates = -1),
    (c) => void (c.runtime.predecessorSha = "short"),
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
    "phases: " + PHASE_ORDER.join(", ") + ", " + AUX_PHASES.join(", "),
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
  ctx.__startedAt = Date.now();
  ctx.__contextDigest = digest({ ...ctx, __startedAt: undefined });
  if (argv.includes("--verify-audit")) {
    const { receipts } = loadReceipts(ctx.auditDir);
    const problems = verifyAuditChain(receipts);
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
    process.stdout.write(
      JSON.stringify(
        {
          auditChain: problems.length ? "BROKEN" : "INTACT",
          operatorLabel: ctx.operatorLabel,
          approvedSha: ctx.approvedSha,
          mode: ctx.mode,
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
  const gate = canRunPhase(receipts, phase);
  if (!gate.ok) {
    const verdict = { phase, status: "HOLD", blockers: [gate.reason] };
    if (gate.expected) verdict.expectedPhase = gate.expected;
    process.stdout.write(JSON.stringify(verdict) + "\n");
    process.exitCode = HOLD_EXIT;
    return;
  }
  const roots = resolveRoots(ctx);
  if (ctx.mode === "rehearsal") {
    const cfg = dbConfig(roots.apiRoot);
    if (
      cfg.database !== "irexpro_maintenance_rehearsal" ||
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
    "fence-acquire": () => runFenceAcquire(ctx, roots),
    "adjudicate-preview": () => runAdjudicatePreview(ctx, roots, phase),
    "adjudicate-apply": () => runAdjudicateApply(ctx, roots),
    "accounting-verify": () => runAccountingVerify(ctx, roots),
    "deliver-runtime": () => Promise.resolve(runDeliverRuntime(ctx, roots)),
    "health-verify": () => runHealthVerify(ctx, roots),
    "fence-release": () => runFenceRelease(ctx, roots),
    "rollback-verify": () => Promise.resolve(runRollbackVerify(ctx, roots)),
  };
  try {
    const verdict = await runners[phase]();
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
  PHASE_ORDER,
  AUX_PHASES,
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
};

if (require.main === module) void main();
