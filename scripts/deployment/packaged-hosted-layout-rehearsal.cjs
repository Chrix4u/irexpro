#!/usr/bin/env node
"use strict";

// End-to-end regression of the REAL hosted deployment architecture.
//
// Unlike the source-checkout rehearsal, this driver executes the complete
// maintenance window from an ACTUAL PACKAGED RUNTIME layout:
//   <workdir>/releases/<sha>/api/{dist,node_modules,package.json,maintenance}
//   <workdir>/releases/<sha>/web/apps/web/server.js
//   <workdir>/releases/<sha>/admin/apps/admin/server.js
//   <workdir>/releases/<sha>/ai/app/main.py
//   <workdir>/releases/<sha>/{launch-plan.json,SOURCE_SHA,STATUS}
//   <workdir>/releases/<sha>/release-evidence/INSTALLATION.json
//
// It proves: (1) the packaged maintenance bundle runs the full phase machine
// with module resolution against the packaged api (never a checkout);
// (2) the production-like migration upgrade 86-record predecessor ledger ->
// full inventory applies exactly the reviewed pending set on a representative
// disposable PostgreSQL; (3) measured (never synthetic) ingress and health
// evidence; (4) fail-closed negatives: incomplete staged evidence, migration
// ledger mismatch, pending-set mismatch, missing packaged dependency, missing
// rollback predecessor and broken hosted layout.
//
// Disposable fixtures only: synthetic cohort, local HTTP stubs, no broker, no
// production records, no trading, no fence release outside the fixture DB.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const fixture = require("./production-maintenance-rehearsal-fixture.cjs");
const maintenanceBundle = require("./bundle-maintenance-runtime.cjs");

const UPGRADE_DB = "irexpro_maintenance_rehearsal_upgrade";
const PREDECESSOR_COUNT = 86; // production ledger record count (85 repo + 1 orphan)
const SERVICE_PORT_BASE = 39160;

function fail(message) {
  process.stderr.write("PACKAGED_REHEARSAL_FAILED " + message + "\n");
  process.exit(1);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--workdir") args.workdir = argv[++i];
    else if (argv[i] === "--api-root") args.apiRoot = argv[++i];
    else if (argv[i] === "--hosted-run-id")
      args.hostedRunId = Number(argv[++i]);
    else if (argv[i] === "--skip-upgrade-window") args.skipUpgrade = true;
    else fail("unknown argument " + argv[i]);
  }
  if (!args.workdir || !path.isAbsolute(args.workdir))
    fail("--workdir absolute path required");
  if (!args.apiRoot || !path.isAbsolute(args.apiRoot))
    fail("--api-root absolute path required");
  args.hostedRunId = args.hostedRunId ?? fixture.HOSTED_RUN_ID;
  return args;
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
}

function moveOrCopy(from, to) {
  // Always copy, never consume: the materialized api root stays reusable and
  // repeated rehearsals against one deployment remain possible.
  spawnSync("cp", ["-a", from, to], { stdio: "inherit" });
}

/** Canonicalize the packaged api copy inside the release: dist + bundle. */
function assembleReleaseApi(apiRoot, sha) {
  const distSource = path.join(REPO_ROOT, "apps/api", "dist");
  const distTarget = path.join(apiRoot, "dist");
  if (!fs.existsSync(distTarget)) {
    spawnSync("cp", ["-a", distSource, distTarget], { stdio: "inherit" });
  }
  for (const probe of [
    "main.js",
    "database/data-source.js",
    "database/migrations",
  ]) {
    if (!fs.existsSync(path.join(distTarget, probe)))
      fail("materialized api dist incomplete: missing " + probe);
  }
  const compiled = fs
    .readdirSync(path.join(distTarget, "database", "migrations"))
    .filter((name) => /^\d{13}-[A-Za-z0-9_-]+\.js$/.test(name)).length;
  const source = fs
    .readdirSync(path.join(distSource, "database", "migrations"))
    .filter((name) => /^\d{13}-[A-Za-z0-9_-]+\.js$/.test(name)).length;
  if (compiled !== source)
    fail(
      "materialized dist migration count " + compiled + " != built " + source,
    );
  maintenanceBundle.assemble(apiRoot, sha);
}

function buildReleaseLayout(
  releaseDir,
  sha,
  runId,
  { maintenance = true } = {},
) {
  ensureDir(releaseDir);
  for (const dir of [
    "api/dist/database/migrations",
    "api/node_modules",
    "web/apps/web",
    "admin/apps/admin",
    "ai/app",
    "ai/deps",
    "release-evidence",
  ])
    ensureDir(path.join(releaseDir, dir));
  // Marker files only fill gaps: for the approved release the api component
  // is the REAL materialized runtime (dist + node_modules), never a fixture.
  for (const file of [
    "api/package.json",
    "api/dist/main.js",
    "api/dist/database/data-source.js",
    "web/apps/web/server.js",
    "admin/apps/admin/server.js",
    "ai/app/main.py",
  ]) {
    const target = path.join(releaseDir, file);
    if (!fs.existsSync(target)) writePrivate(target, "fixture\n");
  }
  writePrivate(path.join(releaseDir, "SOURCE_SHA"), sha + "\n");
  writePrivate(
    path.join(releaseDir, "STATUS"),
    "CANDIDATE_ONLY_NOT_DEPLOYABLE\n",
  );
  writePrivate(
    path.join(releaseDir, "launch-plan.json"),
    JSON.stringify(
      {
        sourceSha: sha,
        status: "CANDIDATE_ONLY_NOT_DEPLOYABLE",
        services: {
          api: { cwd: "api", argv: ["node", "dist/main.js"] },
          web: { cwd: "web/apps/web", argv: ["node", "server.js"] },
          admin: { cwd: "admin/apps/admin", argv: ["node", "server.js"] },
          ai: {
            cwd: "ai",
            argv: ["python3.11", "-S", "-m", "uvicorn", "app.main:app"],
            pythonDependencies: "ai/deps",
            execPath: "/usr/bin/python3.11",
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
  writePrivate(
    path.join(releaseDir, "release-evidence", "INSTALLATION.json"),
    JSON.stringify(
      {
        sourceSha: sha,
        runId,
        status: "AUTHENTICATED_STAGED_NOT_ACTIVATED",
        artifacts: {},
        targetAbi: { node: process.versions.node, python: "3.11.13" },
        requires: [
          "operator and independent release approval",
          "private configuration and model compatibility",
          "maintenance coordination and quiescence",
          "approved rollback and service cutover",
        ],
      },
      null,
      2,
    ) + "\n",
  );
  if (maintenance) {
    const dir = path.join(releaseDir, "api", "maintenance");
    ensureDir(dir);
    const inventory = fixture.MAINTENANCE_BUNDLE.map((name) => ({
      name,
      sha256: crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(__dirname, name)))
        .digest("hex"),
    }));
    for (const entry of inventory) {
      fs.copyFileSync(
        path.join(__dirname, entry.name),
        path.join(dir, entry.name),
      );
      fs.chmodSync(path.join(dir, entry.name), 0o600);
    }
    writePrivate(
      path.join(dir, "MAINTENANCE_RUNTIME.json"),
      JSON.stringify(
        {
          sourceSha: sha,
          status: "MAINTENANCE_CODE_ONLY_NOT_ENABLED",
          entrypoints: fixture.MAINTENANCE_BUNDLE,
          files: inventory,
        },
        null,
        2,
      ) + "\n",
    );
  }
}

/** Run one packaged orchestrator phase; returns {code, verdict}. */
function runPhase(releaseDir, contextFile, phase, env = {}) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(
        releaseDir,
        "api",
        "maintenance",
        "production-maintenance-orchestrator.cjs",
      ),
      "--context",
      contextFile,
      "--phase",
      phase,
    ],
    { encoding: "utf8", env: { ...process.env, ...env }, timeout: 300000 },
  );
  let verdict = null;
  try {
    verdict = JSON.parse(result.stdout);
  } catch {
    verdict = {
      status: "UNPARSED",
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }
  return { code: result.status, verdict };
}

function expectPass(releaseDir, contextFile, phase, env, label) {
  const { code, verdict } = runPhase(releaseDir, contextFile, phase, env);
  assert(
    code === 0 && verdict.status === "PASS",
    label + " expected PASS, got " + JSON.stringify(verdict).slice(0, 1200),
  );
  return verdict;
}

function expectHold(releaseDir, contextFile, phase, env, blocker, label) {
  const { code, verdict } = runPhase(releaseDir, contextFile, phase, env);
  assert(
    code === 12 && verdict.status === "HOLD",
    label + " expected HOLD, got " + JSON.stringify(verdict).slice(0, 1200),
  );
  assert(
    JSON.stringify(verdict.blockers ?? []).includes(blocker),
    label +
      " expected blocker " +
      blocker +
      ", got " +
      JSON.stringify(verdict).slice(0, 1200),
  );
  return verdict;
}

/** Tiny disposable HTTP stubs: maintenance mode (503) or healthy (200). */
async function startStubs(mode) {
  const servers = [];
  const ports = {};
  await Promise.all(
    ["api", "web", "admin", "ai"].map(
      (name) =>
        new Promise((resolve) => {
          const server = http.createServer((request, response) => {
            response.statusCode = mode === "maintenance" ? 503 : 200;
            response.end(mode === "maintenance" ? "maintenance" : "ok");
          });
          server.listen(0, "127.0.0.1", () => {
            ports[name] = server.address().port;
            servers.push(server);
            resolve();
          });
        }),
    ),
  );
  return { servers, ports, stop: () => servers.forEach((s) => s.close()) };
}

function measureProbes(releaseDir, out, probes) {
  const args = [
    path.join(releaseDir, "api", "maintenance", "measure-service-probes.cjs"),
    "--out",
    out,
  ];
  for (const [name, url] of Object.entries(probes))
    args.push("--probe", name + "=" + url);
  return new Promise((resolve, reject) => {
    // Async spawn: a synchronous spawnSync would freeze this process's event
    // loop and the local service stubs could never answer the probe requests.
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0)
        return reject(new Error("probe measurement failed: " + stderr));
      try {
        resolve(JSON.parse(fs.readFileSync(out, "utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * Mutate one file inside a hardlinked copy WITHOUT touching the shared
 * inode: write the new content to a fresh temporary file and rename it over
 * the target, so the original release tree is never modified.
 */
function mutateFile(root, relative, transform) {
  const target = path.join(root, relative);
  const content = fs.readFileSync(target, "utf8");
  const temp = target + ".mutation";
  fs.writeFileSync(temp, transform(content), { mode: 0o600 });
  fs.renameSync(temp, target);
}

async function connectTo(database) {
  const { Client } = require(path.join(REPO_ROOT, "apps/api/node_modules/pg"));
  const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  await client.connect();
  return client;
}

/** Apply exactly the first `count` compiled migrations (predecessor state). */
async function seedPredecessorLedger(packagedApi, database, count) {
  const typeorm = require(path.join(packagedApi, "node_modules", "typeorm"));
  const dir = path.join(packagedApi, "dist", "database", "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((name) => /^\d{13}-[A-Za-z0-9_-]+\.js$/.test(name))
    .sort();
  assert(
    files.length > count,
    "compiled migrations fewer than predecessor count",
  );
  const ds = new typeorm.DataSource({
    type: "postgres",
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database,
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    entities: [],
    migrations: files.slice(0, count).map((name) => path.join(dir, name)),
    synchronize: false,
    logging: false,
  });
  await ds.initialize();
  try {
    await ds.runMigrations({ transaction: "each" });
  } finally {
    await ds.destroy();
  }
  return files;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  process.chdir(REPO_ROOT); // git-tracked maintenance bundle assembly runs here
  const sha = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) fail("git HEAD unavailable");
  ensureDir(args.workdir);

  // --- 1. assemble the actual hosted release layout ---------------------
  const releases = path.join(args.workdir, "releases");
  ensureDir(releases);
  const releaseDir = path.join(releases, sha);
  if (fs.existsSync(releaseDir)) fail("release already staged in workdir");
  ensureDir(releaseDir);
  // Copy the materialized runtime first, then canonicalize the COPY: the
  // materialized deployment stays pristine and reusable for repeated runs.
  spawnSync("cp", ["-a", args.apiRoot, path.join(releaseDir, "api")], {
    stdio: "inherit",
  });
  spawnSync("rm", ["-rf", path.join(releaseDir, "api", "maintenance")]);
  assembleReleaseApi(path.join(releaseDir, "api"), sha);
  buildReleaseLayout(releaseDir, sha, args.hostedRunId, { maintenance: false });
  const predecessorDir = path.join(releases, fixture.PREDECESSOR_SHA);
  buildReleaseLayout(
    predecessorDir,
    fixture.PREDECESSOR_SHA,
    args.hostedRunId,
    {
      maintenance: false,
    },
  );
  // Remove the api/node_modules marker dir in the marker-only predecessor;
  // a real predecessor ships a complete api tree (dist marker is enough for
  // the rollback contract checks).
  const bundleDir = path.join(releaseDir, "api", "maintenance");
  assert(
    fs.existsSync(path.join(bundleDir, "MAINTENANCE_RUNTIME.json")),
    "bundle missing",
  );
  const packagedApi = path.join(releaseDir, "api");
  maintenanceBundle.verify(packagedApi, sha);

  // --- 2. read-only hosted layout verification from the packaged bundle --
  const layout = spawnSync(
    "python3",
    [
      path.join(bundleDir, "verify-hosted-maintenance-layout.py"),
      "--release",
      releaseDir,
      "--sha",
      sha,
      "--run-id",
      String(args.hostedRunId),
    ],
    { encoding: "utf8", timeout: 30000 },
  );
  assert(
    layout.status === 0,
    "hosted layout verifier failed: " + layout.stdout + layout.stderr,
  );
  const layoutVerdict = JSON.parse(layout.stdout);
  assert(
    layoutVerdict.status === "PACKAGED_LAYOUT_PASS_NOT_DEPLOYMENT_APPROVAL",
    "layout verdict",
  );

  // --- 3. seed the disposable cohort fixture (synthetic 258 orders) ------
  process.env.DB_NAME = fixture.FIXTURE_DB;
  const fixtureClient = await fixture.connect();
  await fixture.seedDatabase(fixtureClient, true);
  const state = await fixture.seedCohort(fixtureClient, {});
  await fixtureClient.end();
  fixture.backupManifest(
    args.workdir,
    path.join(args.workdir, "backup-manifests"),
    Date.now(),
  );
  fixture.writeEnvironmentFiles(args.workdir);

  // Maintenance-mode ingress measured against real local stubs.
  const maintenanceStubs = await startStubs("maintenance");
  const ingressFile = path.join(args.workdir, "ingress-measured.json");
  const ingress = await measureProbes(releaseDir, ingressFile, {
    api: "http://127.0.0.1:" + maintenanceStubs.ports.api + "/",
    web: "http://127.0.0.1:" + maintenanceStubs.ports.web + "/",
    admin: "http://127.0.0.1:" + maintenanceStubs.ports.admin + "/",
    ai: "http://127.0.0.1:" + maintenanceStubs.ports.ai + "/",
  });
  assert(
    ingress.api.httpStatus === 503,
    "measured ingress must record the real 503",
  );
  maintenanceStubs.stop();

  const planDir = fixture.writePlans(args.workdir, state);
  const contextA = {
    mode: "rehearsal",
    operatorLabel: "packaged-rehearsal-operator",
    approvedSha: sha,
    auditDir: path.join(args.workdir, "audit-a"),
    backup: {
      manifestDir: path.join(args.workdir, "backup-manifests"),
      maxAgeMinutes: 240,
      expectedDatabase: fixture.FIXTURE_DB,
    },
    drain: {
      processStateFile: path.join(args.workdir, "process-state.json"),
      ingressStateFile: ingressFile,
    },
    adjudication: {
      planDir,
      expectedCandidates: 248,
      expectedExceptions: 10,
      expectedSettlements: 3,
    },
    migration: { expectedPending: [] },
    runtime: {
      releasesRoot: releases,
      predecessorSha: fixture.PREDECESSOR_SHA,
    },
    health: { probeFile: path.join(args.workdir, "health-probes.json") },
    apiRoot: packagedApi,
  };
  const contextAFile = path.join(args.workdir, "context-a.json");
  writePrivate(contextAFile, JSON.stringify(contextA, null, 2) + "\n");
  const envFixture = { DB_NAME: fixture.FIXTURE_DB };

  // --- 4. full maintenance window from the packaged bundle ---------------
  for (const phase of [
    "preverify",
    "backup",
    "drain",
    "fence-acquire",
    "migrate-apply",
  ])
    expectPass(
      releaseDir,
      contextAFile,
      phase,
      envFixture,
      "window A " + phase,
    );

  // Negative: missing rollback predecessor fails closed, then recovers.
  fs.renameSync(predecessorDir, predecessorDir + ".hidden");
  expectHold(
    releaseDir,
    contextAFile,
    "rollback-verify",
    envFixture,
    "PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK",
    "window A rollback negative",
  );
  fs.renameSync(predecessorDir + ".hidden", predecessorDir);
  expectPass(
    releaseDir,
    contextAFile,
    "rollback-verify",
    envFixture,
    "window A rollback-verify",
  );

  expectPass(
    releaseDir,
    contextAFile,
    "adjudicate-preview",
    envFixture,
    "window A preview",
  );
  expectPass(
    releaseDir,
    contextAFile,
    "adjudicate-apply",
    envFixture,
    "window A apply",
  );
  expectPass(
    releaseDir,
    contextAFile,
    "accounting-verify",
    envFixture,
    "window A accounting",
  );

  // Negative: incomplete staged release evidence fails closed, then recovers.
  const installation = path.join(
    releaseDir,
    "release-evidence",
    "INSTALLATION.json",
  );
  const installationBackup = fs.readFileSync(installation);
  fs.rmSync(installation);
  expectHold(
    releaseDir,
    contextAFile,
    "deliver-runtime",
    envFixture,
    "STAGED_RELEASE_ABSENT",
    "window A deliver negative",
  );
  fs.writeFileSync(installation, installationBackup, { mode: 0o600 });
  expectPass(
    releaseDir,
    contextAFile,
    "deliver-runtime",
    envFixture,
    "window A deliver",
  );

  // Healthy service stubs + MEASURED health probes (never synthetic).
  const healthyStubs = await startStubs("healthy");
  const healthFile = path.join(args.workdir, "health-probes.json");
  const healthyProbeMap = {
    apiLive: "http://127.0.0.1:" + healthyStubs.ports.api + "/api/v1/live",
    apiReady: "http://127.0.0.1:" + healthyStubs.ports.api + "/api/v1/ready",
    web: "http://127.0.0.1:" + healthyStubs.ports.web + "/login",
    admin: "http://127.0.0.1:" + healthyStubs.ports.admin + "/",
    ai: "http://127.0.0.1:" + healthyStubs.ports.ai + "/health",
  };
  const probes = await measureProbes(releaseDir, healthFile, healthyProbeMap);
  for (const name of ["apiLive", "apiReady", "web", "admin", "ai"])
    assert(
      probes[name].status === "http" && probes[name].httpStatus === 200,
      "measured probe " +
        name +
        " not healthy: " +
        JSON.stringify(probes[name]),
    );
  expectPass(
    releaseDir,
    contextAFile,
    "health-verify",
    envFixture,
    "window A health",
  );

  // Negative: a MEASURED non-200 probe must refuse the release. The healthy
  // stubs stay up; the degraded evidence comes from separate 503 stubs.
  const degradedStubs = await startStubs("maintenance");
  await measureProbes(releaseDir, healthFile, {
    apiLive: "http://127.0.0.1:" + degradedStubs.ports.api + "/api/v1/live",
    apiReady: "http://127.0.0.1:" + degradedStubs.ports.api + "/api/v1/ready",
    web: "http://127.0.0.1:" + degradedStubs.ports.web + "/login",
    admin: "http://127.0.0.1:" + degradedStubs.ports.admin + "/",
    ai: "http://127.0.0.1:" + degradedStubs.ports.ai + "/health",
  });
  degradedStubs.stop();
  expectHold(
    releaseDir,
    contextAFile,
    "fence-release",
    envFixture,
    "HEALTH_PROBE_NOT_OK:apiLive",
    "window A degraded health negative",
  );
  // Re-measure the still-running healthy services, then release.
  await measureProbes(releaseDir, healthFile, healthyProbeMap);
  healthyStubs.stop();

  expectPass(
    releaseDir,
    contextAFile,
    "fence-release",
    envFixture,
    "window A fence-release",
  );

  // Final state verification on the disposable fixture database.
  const finalClient = await connectTo(fixture.FIXTURE_DB);
  const counts = {};
  for (const [label, sql] of [
    [
      "filled",
      "SELECT count(*)::int n FROM trading.orders WHERE status='FILLED'",
    ],
    [
      "pending",
      "SELECT count(*)::int n FROM trading.orders WHERE status='RECONCILIATION_PENDING'",
    ],
    ["fills", "SELECT count(*)::int n FROM trading.order_fill_evidence"],
    [
      "receipts",
      "SELECT count(*)::int n FROM trading.historical_demo_settlement_receipts",
    ],
    [
      "fence",
      "SELECT count(*)::int n FROM trading.maintenance_admission WHERE id=1 AND operator_token IS NOT NULL",
    ],
  ])
    counts[label] = (await finalClient.query(sql)).rows[0].n;
  await finalClient.end();
  assert(counts.filled === 248, "filled orders " + counts.filled);
  assert(counts.pending === 10, "preserved exceptions " + counts.pending);
  assert(counts.fills === 248, "fill evidence " + counts.fills);
  assert(counts.receipts === 3, "settlement receipts " + counts.receipts);
  assert(counts.fence === 0, "fence must be released");

  const audit = spawnSync(
    process.execPath,
    [
      path.join(bundleDir, "production-maintenance-orchestrator.cjs"),
      "--context",
      contextAFile,
      "--verify-audit",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...envFixture },
      timeout: 30000,
    },
  );
  assert(
    JSON.parse(audit.stdout).auditChain === "INTACT",
    "window A audit chain",
  );

  // --- 5. packaged planner smoke: module resolution from the package ----
  // The read-only settlement planner must fail with the honest empty-cohort
  // refusal (SETTLEMENT_COHORT_OUT_OF_RANGE) — proving every dist module,
  // pg and the private-config path resolved from the packaged runtime. A
  // module-resolution failure would be a different, failing verdict.
  const privateConfig = path.join(args.workdir, "private-config.env");
  writePrivate(
    privateConfig,
    [
      "DB_HOST=" + process.env.DB_HOST,
      "DB_PORT=" + (process.env.DB_PORT ?? 5432),
      "DB_NAME=" + fixture.FIXTURE_DB,
      "DB_USER=" + process.env.DB_USER,
      "DB_PASSWORD=" + process.env.DB_PASSWORD,
      "BROKER_ENCRYPTION_KEY=fixture-only",
      "CTRADER_CLIENT_ID=fixture-only",
      "CTRADER_CLIENT_SECRET=fixture-only",
    ].join("\n") + "\n",
  );
  const plannerDir = path.join(args.workdir, "planner-smoke");
  ensureDir(plannerDir);
  const planner = spawnSync(
    process.execPath,
    [path.join(bundleDir, "plan-historical-settlement-repair.cjs")],
    {
      encoding: "utf8",
      timeout: 60000,
      env: {
        ...process.env,
        IREXPRO_PRIVATE_CONFIG: privateConfig,
        IREXPRO_SETTLEMENT_PLAN_DIR: plannerDir,
      },
    },
  );
  assert(
    planner.status !== 0,
    "packaged planner must refuse the empty cohort, not succeed",
  );
  const plannerOutput = (planner.stdout || "") + (planner.stderr || "");
  assert(
    plannerOutput.includes("SETTLEMENT_COHORT_OUT_OF_RANGE"),
    "packaged planner failed for the wrong reason: " +
      plannerOutput.slice(0, 800),
  );

  if (!args.skipUpgrade) {
    // --- 6. production-like migration upgrade on disposable PostgreSQL ---
    const admin = await connectTo("postgres");
    await admin.query("CREATE DATABASE " + UPGRADE_DB).catch((error) => {
      if (error.code !== "42P04") throw error;
    });
    await admin.end();
    const upgradeClient = await connectTo(UPGRADE_DB);
    await upgradeClient.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    const files = await seedPredecessorLedger(
      packagedApi,
      UPGRADE_DB,
      PREDECESSOR_COUNT,
    );
    const ledgerRows = await upgradeClient.query(
      "SELECT timestamp::text t, name FROM migrations ORDER BY timestamp",
    );
    assert(
      ledgerRows.rows.length === PREDECESSOR_COUNT,
      "predecessor ledger size",
    );
    assert(
      ledgerRows.rows.some(
        (row) => row.name === "BackfillBrokerCloseBarrierReasons1793495100000",
      ),
      "predecessor ledger must contain the production orphan record",
    );
    const pendingNames = files
      .slice(PREDECESSOR_COUNT)
      .map((name) => name.slice(14, -3) + name.slice(0, 13));
    // Require the exact reviewed suffix, not merely its length.
    // AddProviderQuoteHistoricalFinalization1798700000000 (telemetry recovery,
    // PR #1105 P0 finding 2): durable historical-finalization provenance for
    // market_data.provider_quote_candles. Additive column + conservative
    // backfill + partial index; rollback drops them cleanly. Rehearsed here
    // end-to-end: apply/rollback/reapply on disposable PostgreSQL 18.1.
    const reviewedPending = [
      "CreateHistoricalDemoSettlementReceipts1796262000000",
      "ConcurrentAccountSessionAuthority1796270000000",
      "ScopeConcurrentSessionGrants1796270001000",
      "CreateHistoricalDemoClosureObservations1796270002000",
      "CreateAccountPerformanceReportingPeriods1796270003000",
      "AddProviderClosedUnattributedOrderDisposition1796270004000",
      "RestoreOrderStatusConstraint1796270005000",
      "AddCountedBrokerPositionIdentities1796270006000",
      "CreateDailyLossProtectionDecisions1796280000000",
      "CreateLiveDailyLossRecovery1796280001000",
      "CreateApgDecisionEvidence1796300000000",
      "CreateAtiStores1796400000000",
      "CreateF6bShadowEvidence1798500000000",
      "AddProviderQuoteHistoricalFinalization1798700000000",
      // Additive, deliberately unseeded handover foundation. No existing
      // account is authorized for overlapping workers by this migration.
      "CreateAccountRuntimeHandover1798800000000",
      "PreserveLegacyDemoBootstrapExceptions1798800001000",
      // Multi-engine runtime foundation (PR #1114): per-user per-account-type
      // engine configs; additive nullable engine-ownership columns on
      // trading.trades (+ partial indexes); append-only exit-arbitration
      // evidence (SHADOW-safe trigger); durable trade-level close
      // coordination intents (P0-5); engine-slot reservations with TTL.
      // All additive; down() restores prior schema (spec-verified).
      "CreateEngineRuntimeFoundation1799000000000",
      "CreateExitArbitrationEvidence1799000001000",
      "CreateEngineCloseIntents1799000001500",
      "CreateEngineSlotReservations1799000002000",
      // Scalping engines + Smart Recovery Manager (PR #1115): append-only
      // RSE decision evidence, durable restart-safe recovery states,
      // append-only ESE decision evidence. All new tables; additive only.
      "CreateRseEvidence1799000003000",
      "CreateSmartRecoveryStates1799000004000",
      "CreateEseEvidence1799000005000",
      // Micro-horizon APG research candidate (PR #1116): append-only,
      // SHADOW-only evidence ledger (operating_mode CHECK-constrained to
      // SHADOW; append-only trigger). Research line, no execution surface.
      "CreateApgMicroShadowEvidence1799000006000",
      "AddApgEnginePolicyEvidence1799000006500",
      // Independent re-review corrections (integrated PR #1124): recovery
      // account scope + pending terminal state + CLOSED_EXTERNAL
      // reconciliation state (additive columns/index/CHECK on an engine-only
      // table); durable order-free counterfactual SHADOW store (new
      // research-only table, DEMO-only CHECK, no execution surface).
      // Both additive; down() restores prior schema (spec-verified).
      "AddSmartRecoveryAccountScope1799000007000",
      "CreateEngineShadowCounterfactuals1799000008000",
    ];
    assert(
      JSON.stringify(pendingNames) === JSON.stringify(reviewedPending),
      "unexpected reviewed migration suffix",
    );
    await upgradeClient.end();

    const upgradeBackupDir = path.join(
      args.workdir,
      "backup-manifests-upgrade",
    );
    fixture.backupManifest(
      args.workdir,
      upgradeBackupDir,
      Date.now(),
      UPGRADE_DB,
    );
    const baseContext = (auditSuffix, expectedPending) => ({
      mode: "rehearsal",
      operatorLabel: "packaged-rehearsal-operator",
      approvedSha: sha,
      auditDir: path.join(args.workdir, auditSuffix),
      backup: {
        manifestDir: upgradeBackupDir,
        maxAgeMinutes: 240,
        expectedDatabase: UPGRADE_DB,
      },
      drain: {
        processStateFile: path.join(args.workdir, "process-state.json"),
        ingressStateFile: ingressFile,
      },
      adjudication: {
        planDir,
        expectedCandidates: 0,
        expectedExceptions: 0,
        expectedSettlements: 0,
      },
      migration: { expectedPending },
      runtime: {
        releasesRoot: releases,
        predecessorSha: fixture.PREDECESSOR_SHA,
      },
      health: { probeFile: healthFile },
      apiRoot: packagedApi,
    });
    const envUpgrade = { DB_NAME: UPGRADE_DB };

    const windowB = async (auditSuffix, expectedPending) => {
      const context = baseContext(auditSuffix, expectedPending);
      const file = path.join(args.workdir, auditSuffix + "-context.json");
      writePrivate(file, JSON.stringify(context, null, 2) + "\n");
      for (const phase of ["preverify", "backup", "drain", "fence-acquire"])
        expectPass(
          releaseDir,
          file,
          phase,
          envUpgrade,
          auditSuffix + " " + phase,
        );
      return { context, file };
    };
    const releaseFence = async () => {
      const client = await connectTo(UPGRADE_DB);
      await client.query(
        "UPDATE trading.maintenance_admission SET operator_token=NULL, operator_label=NULL WHERE id=1",
      );
      await client.end();
    };

    const { file: contextBFile } = await windowB("audit-b", pendingNames);
    const applied = expectPass(
      releaseDir,
      contextBFile,
      "migrate-apply",
      envUpgrade,
      "window B upgrade",
    );
    assert(
      JSON.stringify(applied.applied) === JSON.stringify(pendingNames),
      "upgrade applied set mismatch: " + JSON.stringify(applied.applied),
    );
    assert(applied.ledgerBefore === PREDECESSOR_COUNT, "ledger before");
    assert(applied.ledgerAfter === files.length, "ledger after");
    const migratedSnapshot = await connectTo(UPGRADE_DB);
    const positionIdentityColumn = await migratedSnapshot.query(
      "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema='broker' AND table_name='broker_account_snapshots' AND column_name='provider_position_ids'",
    );
    const protectionLedger = await migratedSnapshot.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='trading' AND table_name IN ('daily_loss_protection_decisions','daily_loss_protection_requests','daily_loss_protection_settings','daily_loss_protection_settings_audit','live_daily_loss_recovery_approvals') ORDER BY table_name",
    );
    assert(
      JSON.stringify(protectionLedger.rows.map((row) => row.table_name)) ===
        JSON.stringify([
          "daily_loss_protection_decisions",
          "daily_loss_protection_requests",
          "daily_loss_protection_settings",
          "daily_loss_protection_settings_audit",
          "live_daily_loss_recovery_approvals",
        ]),
      "daily-loss protection evidence tables must be present",
    );
    const protectionTriggers = await migratedSnapshot.query(
      "SELECT tgname FROM pg_trigger WHERE tgrelid IN ('trading.daily_loss_protection_decisions'::regclass,'trading.daily_loss_protection_requests'::regclass,'trading.daily_loss_protection_settings_audit'::regclass) AND NOT tgisinternal AND tgenabled='O' ORDER BY tgname",
    );
    assert(
      JSON.stringify(protectionTriggers.rows.map((row) => row.tgname)) ===
        JSON.stringify([
          "trg_daily_loss_protection_decisions_append_only",
          "trg_daily_loss_protection_requests_append_only",
          "trg_daily_loss_protection_settings_audit_append_only",
        ]),
      "daily-loss protection append-only triggers must be enabled",
    );
    const f6bLedger = await migratedSnapshot.query(
      "SELECT to_regclass('trading.f6b_shadow_evidence') IS NOT NULL AS present",
    );
    assert(
      f6bLedger.rows[0].present === true,
      "standalone F6B SHADOW evidence table must be present",
    );
    const f6bTrigger = await migratedSnapshot.query(
      "SELECT tgname FROM pg_trigger WHERE tgrelid='trading.f6b_shadow_evidence'::regclass AND NOT tgisinternal AND tgenabled='O' ORDER BY tgname",
    );
    assert(
      JSON.stringify(f6bTrigger.rows.map((row) => row.tgname)) ===
        JSON.stringify(["trg_f6b_shadow_append_only"]),
      "F6B SHADOW append-only trigger must be enabled",
    );
    const runtimeHandover = await migratedSnapshot.query(`
      SELECT (SELECT count(*)::int FROM trading.account_runtime_ownership) AS ownership_rows,
             (SELECT count(*)::int FROM trading.account_runtime_operation_receipts) AS operation_rows,
             (SELECT count(*)::int FROM trading.account_runtime_work_claims) AS work_rows,
             (SELECT count(*)::int FROM trading.account_runtime_lifecycle_receipts) AS lifecycle_rows,
             (SELECT count(*)::int FROM trading.account_runtime_demo_stop_resolutions) AS stop_resolution_rows,
             to_regprocedure('trading.has_unresolved_runtime_demo_stop(uuid)') IS NOT NULL AS stop_obligation_present,
             to_regprocedure('trading.runtime_demo_stop_obligation_ids(uuid)') IS NOT NULL AS stop_obligation_ids_present,
             to_regprocedure('trading.reconcile_runtime_demo_stop_obligation(uuid,uuid,text,bigint,uuid,uuid,bigint,uuid)') IS NOT NULL AS stop_resolution_present,
             to_regprocedure('trading.authorize_managed_owner_credential_refresh(uuid,uuid,uuid,text,bigint,uuid,integer)') IS NOT NULL AS owner_refresh_authority_present,
             to_regprocedure('trading.authorize_managed_initial_credential_refresh(uuid,uuid,uuid,text,bigint,uuid,integer)') IS NOT NULL AS initial_refresh_authority_present,
             (SELECT count(*)::int FROM trading.account_runtime_credential_rotations) AS rotation_rows,
             (SELECT count(*)::int FROM trading.account_runtime_unassigned_credential_rotations) AS unassigned_rotation_rows,
             to_regprocedure('trading.eligible_managed_unassigned_credential_rotation(uuid,uuid,uuid,text,integer)') IS NOT NULL AS unassigned_rotation_eligible,
             to_regprocedure('trading.commit_managed_unassigned_credential_rotation(uuid,uuid,uuid,uuid,text,integer,text,text,text,text)') IS NOT NULL AS unassigned_rotation_commit,
             to_regprocedure('trading.enqueue_runtime_credential_rotation(uuid,uuid,text,uuid,text,bigint,uuid,uuid,integer,text,text,text,text)') IS NOT NULL AS rotation_enqueue_present,
             to_regprocedure('trading.consume_runtime_credential_rotation(uuid,uuid,text,bigint,uuid)') IS NOT NULL AS rotation_consume_present,
             to_regprocedure('trading.commit_runtime_credential_rotation(uuid,uuid,text,bigint,uuid,integer,text,text,text,text)') IS NOT NULL AS rotation_commit_present,
             to_regprocedure('trading.purge_expired_runtime_credential_rotations(uuid,text)') IS NOT NULL AS rotation_purge_present,
             to_regprocedure('trading.begin_account_runtime_lifecycle(uuid,uuid,uuid,bigint,uuid,uuid,text)') IS NOT NULL AS lifecycle_begin_present,
             to_regprocedure('trading.confirm_account_runtime_lifecycle_flat(uuid,uuid,bigint,uuid,text,timestamp with time zone,integer,integer)') IS NOT NULL AS lifecycle_confirm_present,
             to_regprocedure('trading.finish_account_runtime_lifecycle(uuid,uuid,bigint,uuid,text)') IS NOT NULL AS lifecycle_finish_present,
             (SELECT count(*)::int FROM trading.account_runtime_workers) AS worker_rows,
             (SELECT count(*)::int FROM trading.account_runtime_bootstrap_receipts) AS bootstrap_rows,
             (SELECT count(*)::int FROM trading.account_runtime_emergency_targets) AS emergency_target_rows,
             to_regprocedure('trading.capture_runtime_emergency_targets(uuid,bigint)') IS NOT NULL AS emergency_capture_present,
             to_regprocedure('trading.claim_runtime_emergency_target(uuid,uuid,bigint,uuid,uuid)') IS NOT NULL AS emergency_claim_present,
             to_regprocedure('trading.finish_runtime_emergency_target(uuid,uuid,bigint,uuid,uuid)') IS NOT NULL AS emergency_finish_present,
             to_regprocedure('trading.settle_terminal_runtime_emergency_target(uuid,uuid,bigint,uuid)') IS NOT NULL AS emergency_settle_present,
             to_regprocedure('trading.register_account_runtime_worker(uuid,text)') IS NOT NULL AS worker_register_present,
             (SELECT count(*)::int FROM trading.account_runtime_control_plane) AS control_plane_rows,
             to_regprocedure('trading.enable_managed_control_plane(uuid,text,bigint,uuid)') IS NOT NULL AS control_plane_enable,
             to_regprocedure('trading.transfer_managed_control_plane(uuid,bigint,uuid,text)') IS NOT NULL AS control_plane_transfer,
             to_regprocedure('trading.heartbeat_account_runtime_worker(uuid,text)') IS NOT NULL AS worker_heartbeat_present,
             to_regprocedure('trading.retire_account_runtime_worker(uuid,text)') IS NOT NULL AS worker_retire_present,
             to_regprocedure('trading.route_account_runtime_owner(uuid,uuid)') IS NOT NULL AS worker_route_present,
             to_regprocedure('trading.bootstrap_flat_account_runtime(uuid,uuid,text,bigint,uuid,text,timestamp with time zone,integer,integer)') IS NOT NULL AS worker_bootstrap_present,
             to_regprocedure('trading.prepare_account_runtime_handover(uuid,uuid,bigint,uuid,text,text,timestamp with time zone,integer)') IS NOT NULL AS credential_prepare_present,
             EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='trading' AND table_name='account_runtime_ownership' AND column_name='candidate_credential_generation' AND data_type='integer') AS credential_binding_present,
             (SELECT count(*)::int FROM trading.account_runtime_new_accounts) AS new_account_rows,
             to_regprocedure('trading.claim_managed_new_accounts(uuid,text,bigint)') IS NOT NULL AS new_account_claim_present,
             to_regprocedure('trading.request_managed_new_account_connect(uuid,uuid,uuid,text,uuid)') IS NOT NULL AS new_account_connect_request_present,
             to_regprocedure('trading.begin_managed_new_account_connect_dispatch(uuid,uuid,uuid,text,bigint,uuid)') IS NOT NULL AS new_account_connect_dispatch_present,
             to_regprocedure('trading.finish_managed_new_account_connect(uuid,uuid,uuid,text,bigint,uuid,text)') IS NOT NULL AS new_account_connect_finish_present,
             to_regprocedure('trading.admit_managed_new_account(uuid,uuid,uuid,text,bigint,integer,text,timestamp with time zone,integer)') IS NOT NULL AS new_account_admit_present,
             to_regprocedure('trading.is_uninitialized_new_paper_account(uuid)') IS NOT NULL AS paper_init_proof_present,
             EXISTS(SELECT 1 FROM information_schema.triggers WHERE event_object_schema='broker' AND event_object_table='broker_connections' AND trigger_name='stage_managed_new_account' AND event_manipulation='INSERT') AS new_account_stage_present,
             to_regprocedure('trading.lock_paper_runtime_proof(uuid)') IS NOT NULL AS paper_proof_present,
             (SELECT count(*)::int FROM trading.account_runtime_paper_dispatches) AS paper_dispatch_rows,
             to_regprocedure('trading.reserve_paper_order_runtime_operation(uuid,uuid,bigint,uuid,text)') IS NOT NULL AS paper_reserve_present,
             to_regprocedure('trading.claim_paper_order_runtime_dispatch(uuid,uuid,bigint,uuid,uuid,text,jsonb)') IS NOT NULL AS paper_claim_present,
             (SELECT count(*)::int FROM trading.account_runtime_paper_outcomes) AS paper_outcome_rows,
             to_regprocedure('trading.commit_paper_runtime_outcome(uuid,uuid,bigint,uuid,uuid,jsonb)') IS NOT NULL AS paper_commit_present,
             to_regprocedure('trading.settle_paper_order_runtime_operation(uuid,uuid,bigint,uuid)') IS NOT NULL AS paper_settle_present,
             (SELECT count(*)::int FROM trading.account_runtime_manual_close_commands) AS manual_close_rows,
             to_regprocedure('trading.enqueue_runtime_manual_close(uuid,uuid,text,uuid,text,bigint,uuid,uuid,uuid,boolean)') IS NOT NULL AS manual_close_enqueue,
             to_regprocedure('trading.claim_runtime_manual_close(uuid,uuid,text,bigint)') IS NOT NULL AS manual_close_claim,
             to_regprocedure('trading.finish_runtime_manual_close(uuid,uuid,text,bigint,text,jsonb)') IS NOT NULL AS manual_close_finish,
             (SELECT count(*)::int FROM trading.account_runtime_owner_commands) AS owner_command_rows,
             to_regprocedure('trading.enqueue_runtime_owner_command(uuid,uuid,text,uuid,text,bigint,uuid,uuid,text,uuid,text)') IS NOT NULL AS owner_command_enqueue,
             to_regprocedure('trading.claim_runtime_owner_command(uuid,uuid,text,bigint)') IS NOT NULL AS owner_command_claim,
             to_regprocedure('trading.finish_runtime_owner_command(uuid,uuid,text,bigint,text,jsonb)') IS NOT NULL AS owner_command_finish,
             EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='trading' AND table_name='account_runtime_ownership' AND column_name='provider_kind' AND is_nullable='NO') AS provider_kind_present,
             (SELECT count(*)::int FROM trading.account_runtime_protection_repairs) AS repair_rows,
             to_regprocedure('trading.reserve_protection_runtime_repair(uuid,uuid,bigint,uuid,uuid,numeric,numeric,jsonb)') IS NOT NULL AS repair_reserve_present,
             to_regprocedure('trading.reserve_demo_positive_stop_runtime(uuid,uuid,bigint,uuid,uuid,integer,jsonb)') IS NOT NULL AS positive_stop_reserve_present,
             to_regprocedure('trading.claim_demo_positive_stop_runtime(uuid,uuid,bigint,uuid,text,numeric,numeric,jsonb)') IS NOT NULL AS positive_stop_claim_present,
             to_regprocedure('trading.claim_protection_runtime_repair(uuid,uuid,bigint,uuid,text,numeric,numeric,jsonb)') IS NOT NULL AS repair_claim_present,
             to_regprocedure('trading.defer_protection_runtime_repair(uuid,uuid,bigint,uuid)') IS NOT NULL AS repair_defer_present,
             to_regprocedure('trading.settle_protection_runtime_repair(uuid,uuid,bigint,uuid,jsonb)') IS NOT NULL AS repair_settle_present,
             to_regprocedure('trading.begin_account_runtime_work(uuid,uuid,bigint,uuid)') IS NOT NULL AS begin_work_present,
             to_regprocedure('trading.finish_account_runtime_work(uuid,uuid,bigint,uuid)') IS NOT NULL AS finish_work_present,
             to_regprocedure('trading.reserve_order_runtime_operation(uuid,uuid,bigint,uuid,text)') IS NOT NULL AS reserve_order_present,
             to_regprocedure('trading.defer_order_runtime_settlement(uuid,uuid,bigint,uuid)') IS NOT NULL AS defer_order_present,
             to_regprocedure('trading.settle_order_runtime_operation(uuid,uuid,bigint,uuid)') IS NOT NULL AS settle_order_present,
             to_regprocedure('trading.claim_account_runtime_operation_dispatch(uuid,uuid,bigint,uuid)') IS NOT NULL AS dispatch_claim_present,
             to_regprocedure('trading.claim_bound_order_runtime_dispatch(uuid,uuid,bigint,uuid,text,jsonb)') IS NOT NULL AS bound_claim_present,
             to_regprocedure('trading.transfer_account_runtime_handover(uuid,uuid,bigint,uuid,text,timestamp with time zone,integer)') IS NOT NULL AS transfer_present
    `);
    assert(
      runtimeHandover.rows[0].ownership_rows === 0 &&
        runtimeHandover.rows[0].operation_rows === 0 &&
        runtimeHandover.rows[0].work_rows === 0 &&
        runtimeHandover.rows[0].lifecycle_rows === 0 &&
        runtimeHandover.rows[0].stop_resolution_rows === 0 &&
        runtimeHandover.rows[0].stop_obligation_present === true &&
        runtimeHandover.rows[0].stop_obligation_ids_present === true &&
        runtimeHandover.rows[0].stop_resolution_present === true &&
        runtimeHandover.rows[0].owner_refresh_authority_present === true &&
        runtimeHandover.rows[0].initial_refresh_authority_present === true &&
        runtimeHandover.rows[0].rotation_rows === 0 &&
        runtimeHandover.rows[0].unassigned_rotation_rows === 0 &&
        runtimeHandover.rows[0].unassigned_rotation_eligible === true &&
        runtimeHandover.rows[0].unassigned_rotation_commit === true &&
        runtimeHandover.rows[0].rotation_enqueue_present === true &&
        runtimeHandover.rows[0].rotation_consume_present === true &&
        runtimeHandover.rows[0].rotation_commit_present === true &&
        runtimeHandover.rows[0].rotation_purge_present === true &&
        runtimeHandover.rows[0].lifecycle_begin_present === true &&
        runtimeHandover.rows[0].lifecycle_confirm_present === true &&
        runtimeHandover.rows[0].lifecycle_finish_present === true &&
        runtimeHandover.rows[0].worker_rows === 0 &&
        runtimeHandover.rows[0].bootstrap_rows === 0 &&
        runtimeHandover.rows[0].emergency_target_rows === 0 &&
        runtimeHandover.rows[0].emergency_capture_present === true &&
        runtimeHandover.rows[0].emergency_claim_present === true &&
        runtimeHandover.rows[0].emergency_finish_present === true &&
        runtimeHandover.rows[0].emergency_settle_present === true &&
        runtimeHandover.rows[0].worker_register_present === true &&
        runtimeHandover.rows[0].control_plane_rows === 0 &&
        runtimeHandover.rows[0].control_plane_enable === true &&
        runtimeHandover.rows[0].control_plane_transfer === true &&
        runtimeHandover.rows[0].worker_heartbeat_present === true &&
        runtimeHandover.rows[0].worker_retire_present === true &&
        runtimeHandover.rows[0].worker_route_present === true &&
        runtimeHandover.rows[0].worker_bootstrap_present === true &&
        runtimeHandover.rows[0].credential_prepare_present === true &&
        runtimeHandover.rows[0].credential_binding_present === true &&
        runtimeHandover.rows[0].new_account_rows === 0 &&
        runtimeHandover.rows[0].new_account_claim_present === true &&
        runtimeHandover.rows[0].new_account_connect_request_present === true &&
        runtimeHandover.rows[0].new_account_connect_dispatch_present === true &&
        runtimeHandover.rows[0].new_account_connect_finish_present === true &&
        runtimeHandover.rows[0].new_account_admit_present === true &&
        runtimeHandover.rows[0].paper_init_proof_present === true &&
        runtimeHandover.rows[0].new_account_stage_present === true &&
        runtimeHandover.rows[0].paper_proof_present === true &&
        runtimeHandover.rows[0].paper_dispatch_rows === 0 &&
        runtimeHandover.rows[0].paper_reserve_present === true &&
        runtimeHandover.rows[0].paper_claim_present === true &&
        runtimeHandover.rows[0].paper_outcome_rows === 0 &&
        runtimeHandover.rows[0].paper_commit_present === true &&
        runtimeHandover.rows[0].paper_settle_present === true &&
        runtimeHandover.rows[0].manual_close_rows === 0 &&
        runtimeHandover.rows[0].manual_close_enqueue === true &&
        runtimeHandover.rows[0].manual_close_claim === true &&
        runtimeHandover.rows[0].manual_close_finish === true &&
        runtimeHandover.rows[0].owner_command_rows === 0 &&
        runtimeHandover.rows[0].owner_command_enqueue === true &&
        runtimeHandover.rows[0].owner_command_claim === true &&
        runtimeHandover.rows[0].owner_command_finish === true &&
        runtimeHandover.rows[0].provider_kind_present === true &&
        runtimeHandover.rows[0].repair_rows === 0 &&
        runtimeHandover.rows[0].repair_reserve_present === true &&
        runtimeHandover.rows[0].positive_stop_reserve_present === true &&
        runtimeHandover.rows[0].positive_stop_claim_present === true &&
        runtimeHandover.rows[0].repair_claim_present === true &&
        runtimeHandover.rows[0].repair_defer_present === true &&
        runtimeHandover.rows[0].repair_settle_present === true &&
        runtimeHandover.rows[0].begin_work_present === true &&
        runtimeHandover.rows[0].finish_work_present === true &&
        runtimeHandover.rows[0].reserve_order_present === true &&
        runtimeHandover.rows[0].defer_order_present === true &&
        runtimeHandover.rows[0].settle_order_present === true &&
        runtimeHandover.rows[0].dispatch_claim_present === true &&
        runtimeHandover.rows[0].bound_claim_present === true &&
        runtimeHandover.rows[0].transfer_present === true,
      "runtime handover additive migration must remain unseeded with exact guarded functions",
    );
    await migratedSnapshot.end();
    assert(
      positionIdentityColumn.rows.length === 1 &&
        positionIdentityColumn.rows[0].data_type === "text" &&
        positionIdentityColumn.rows[0].is_nullable === "YES",
      "counted position identity migration must be present and nullable",
    );
    await releaseFence();

    // Negative: a tampered (non-prefix) ledger refuses the upgrade.
    const tamper = await connectTo(UPGRADE_DB);
    await tamper.query("TRUNCATE migrations");
    for (let i = 0; i < PREDECESSOR_COUNT; i++)
      await tamper.query(
        "INSERT INTO migrations (timestamp, name) VALUES ($1, $2)",
        [files[i].slice(0, 13), files[i].slice(14, -3) + files[i].slice(0, 13)],
      );
    await tamper.query(
      "INSERT INTO migrations (timestamp, name) VALUES ($1, $2)",
      ["1799999999999", "ForeignOperatorMigration1799999999999"],
    );
    await tamper.end();
    const { file: contextB2File } = await windowB("audit-b2", pendingNames);
    expectHold(
      releaseDir,
      contextB2File,
      "migrate-apply",
      envUpgrade,
      "MIGRATION_LEDGER_NOT_EXACT_PREFIX",
      "window B ledger mismatch negative",
    );
    await releaseFence();

    // Negative: a wrong reviewed pending expectation refuses the upgrade.
    const reset = await connectTo(UPGRADE_DB);
    await reset.query("TRUNCATE migrations");
    for (let i = 0; i < PREDECESSOR_COUNT; i++)
      await reset.query(
        "INSERT INTO migrations (timestamp, name) VALUES ($1, $2)",
        [files[i].slice(0, 13), files[i].slice(14, -3) + files[i].slice(0, 13)],
      );
    await reset.end();
    const flipped = [...pendingNames];
    flipped[flipped.length - 1] = "NotARealMigration" + "9".repeat(13);
    const { file: contextB3File } = await windowB("audit-b3", flipped);
    expectHold(
      releaseDir,
      contextB3File,
      "migrate-apply",
      envUpgrade,
      "PENDING_MIGRATIONS_MISMATCH",
      "window B pending mismatch negative",
    );
    await releaseFence();
  }

  // --- 7. missing packaged dependency fails closed ------------------------
  const brokenRoot = path.join(args.workdir, "broken-release");
  spawnSync("cp", ["-a", "--link", releaseDir, brokenRoot], {
    stdio: "inherit",
  });
  const brokenApi = path.join(brokenRoot, "api");
  const pgPath = fs.realpathSync(path.join(brokenApi, "node_modules", "pg"));
  fs.rmSync(pgPath, { recursive: true, force: true });
  let bundleRefused = false;
  try {
    maintenanceBundle.verify(brokenApi, sha);
  } catch {
    bundleRefused = true;
  }
  assert(
    bundleRefused,
    "bundle verifier must refuse a missing packaged dependency",
  );
  const contextC = {
    ...JSON.parse(fs.readFileSync(contextAFile, "utf8")),
    auditDir: path.join(args.workdir, "audit-c"),
    apiRoot: brokenApi,
  };
  const contextCFile = path.join(args.workdir, "context-c.json");
  writePrivate(contextCFile, JSON.stringify(contextC, null, 2) + "\n");
  expectPass(
    releaseDir,
    contextCFile,
    "preverify",
    envFixture,
    "window C preverify",
  );
  expectPass(releaseDir, contextCFile, "backup", envFixture, "window C backup");
  const brokenRun = runPhase(releaseDir, contextCFile, "drain", envFixture);
  assert(
    brokenRun.code === 12 && brokenRun.verdict.status === "HOLD",
    "missing dependency must HOLD, got " +
      JSON.stringify(brokenRun.verdict).slice(0, 600),
  );
  assert(
    JSON.stringify(brokenRun.verdict).includes("PHASE_EXECUTION_FAILED"),
    "missing dependency must fail closed at execution",
  );

  // --- 8. broken hosted layout refuses the read-only layout verifier ------
  for (const [label, mutate] of [
    [
      "missing-frontend-entrypoint",
      (root) => fs.rmSync(path.join(root, "web", "apps", "web", "server.js")),
    ],
    [
      "tampered-maintenance-script",
      (root) =>
        mutateFile(
          root,
          path.join("api", "maintenance", "maintenance-verify.cjs"),
          (content) => content + "\n// tampered\n",
        ),
    ],
    [
      "missing-compatibility-migration",
      (root) =>
        fs.rmSync(
          path.join(
            root,
            "api",
            "dist",
            "database",
            "migrations",
            "1793495100000-BackfillBrokerCloseBarrierReasons.js",
          ),
        ),
    ],
  ]) {
    const broken = path.join(args.workdir, "broken-" + label);
    spawnSync("cp", ["-a", "--link", releaseDir, broken], { stdio: "inherit" });
    mutate(broken);
    const verdict = spawnSync(
      "python3",
      [
        path.join(bundleDir, "verify-hosted-maintenance-layout.py"),
        "--release",
        broken,
        "--sha",
        sha,
        "--run-id",
        String(args.hostedRunId),
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert(
      verdict.status !== 0 &&
        /HOLD: hosted maintenance layout/.test(verdict.stdout + verdict.stderr),
      "layout negative " + label + " must HOLD",
    );
    fs.rmSync(broken, { recursive: true, force: true });
  }

  process.stdout.write(
    "PACKAGED_REHEARSAL_PASS " +
      JSON.stringify({
        sourceSha: sha,
        releaseLayout: "api/dist+api/node_modules+api/maintenance",
        maintenanceBundleEntries: layoutVerdict.maintenanceBundleEntries,
        compiledMigrations: layoutVerdict.compiledMigrationFiles,
        predecessorLedgerRecords: PREDECESSOR_COUNT,
        measuredEvidence: ["ingress-503", "health-200", "health-503-refused"],
        negatives: [
          "STAGED_RELEASE_ABSENT",
          "PREDECESSOR_RELEASE_ABSENT_FOR_ROLLBACK",
          "HEALTH_PROBE_NOT_OK",
          ...(args.skipUpgrade
            ? []
            : [
                "MIGRATION_LEDGER_NOT_EXACT_PREFIX",
                "PENDING_MIGRATIONS_MISMATCH",
              ]),
          "MISSING_DEPENDENCY_PHASE_EXECUTION_FAILED",
          "LAYOUT_HOLD_missing-frontend-entrypoint",
          "LAYOUT_HOLD_tampered-maintenance-script",
          "LAYOUT_HOLD_missing-compatibility-migration",
        ],
        upgradeWindow: !args.skipUpgrade,
      }) +
      "\n",
  );
}

main().catch((error) => fail(String(error?.stack ?? error)));
