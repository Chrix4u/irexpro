"use strict";

// Unit tests for the production maintenance rehearsal fixture and the
// orchestrator's approval construction against the REAL compiled validators.
// Pure logic only: no database, no network, no broker. The full transactional
// rehearsal runs in the disposable-PostgreSQL CI workflow.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "../..");
const fixture = require("./production-maintenance-rehearsal-fixture.cjs");
const { validatePlan } = require("./native-demo-repair-transaction.cjs");
const orchestrator = require("./production-maintenance-orchestrator.cjs");
const dist = (p) => require(path.join(root, "apps/api/dist", p));
const settlement = dist(
  "modules/broker/adapters/ctrader/ctrader-historical-settlement-repair",
);

const hash = (value) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

function syntheticState() {
  const ownerId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const account = {
    id: connectionId,
    user_id: ownerId,
    broker_id: "ctrader",
    account_id: "1234",
    account_currency: "USD",
    account_type: "DEMO",
    provider_broker_identity: null,
    credential_generation: 3,
    credential_status: "VERIFIED",
    authorization_status: "ACTIVE",
    status: "CONNECTED",
    deleted_at: null,
    encrypted_credentials: "fixture-only",
    credential_iv: "fixture-only",
    credential_tag: "fixture-only",
    encryption_key_id: "fixture-only",
  };
  const now = Date.now();
  const rows = [];
  for (let n = 0; n < 258; n++) {
    const isSettlementTarget = n >= 255;
    const shift = (n - 255) * 10;
    const row = {
      orderId: crypto.randomUUID(),
      tradeId: crypto.randomUUID(),
      connectionId,
    };
    if (isSettlementTarget) {
      rows.push({
        ...row,
        reason: "UNPROVEN",
        __settlementIndex: n - 255,
        __trade: {
          tradeId: row.tradeId,
          tradeVersion: String(1000 + n),
          positionId: 500000 + shift,
          openingOrderId: 500100 + shift,
          openedAt: now - 3600000 - n * 1000,
          localClosedAt: now - 3500000 - n * 1000,
        },
      });
    } else if (n >= 248) {
      rows.push({ ...row, reason: "UNPROVEN" });
    } else {
      rows.push({
        ...row,
        reason: "EXACT_PROOF_CANDIDATE",
        proof: {
          matched: true,
          quantity: "0.1",
          price: "1.1",
          dealId: String(200000 + n),
          orderId: String(300000 + n),
          positionRef: String(400000 + n),
          nativeMarketClose: {
            accountId: "1234",
            orderId: String(300000 + n),
            dealId: String(200000 + n),
            positionRef: String(400000 + n),
            orderType: 1,
            orderStatus: 2,
            closingOrder: true,
            dealStatus: 2,
            volume: 1000000,
            executedVolume: 1000000,
            closedVolume: 1000000,
            price: "1.1",
            executedAt: now - 3400000 - n * 1000,
          },
        },
        scope: {
          ownerId,
          accountId: "1234",
          currency: "USD",
          credentialGeneration: 3,
          accountIdentitySha256: hash(Object.values(account)),
          orderVersion: String(5000 + n),
          tradeVersion: String(1000 + n),
        },
      });
    }
  }
  return {
    owner: ownerId,
    connection: connectionId,
    account,
    accountVersion: "9",
    rows,
  };
}

const state = syntheticState();
const candidatesCount = state.rows.filter(
  (r) => r.reason === "EXACT_PROOF_CANDIDATE",
).length;

test("fixture cohort matches the certified historical evidence (248/10 + 3)", () => {
  assert.equal(candidatesCount, 248);
  assert.equal(state.rows.length, 258);
  assert.equal(
    state.rows.filter((r) => r.__settlementIndex !== undefined).length,
    3,
  );
});

test("native plan passes the real transaction-core validator", () => {
  const plan = fixture.nativePlan(state);
  assert.equal(plan.schema, 5);
  assert.equal(plan.readOnly, true);
  assert.equal(plan.rows.length, 258);
  const candidates = plan.rows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  assert.equal(candidates.length, 248);
  const approval = orchestrator.constructNativeApproval(
    plan,
    candidates,
    2,
    crypto.randomUUID(),
  );
  // The real fail-closed validator from the transaction core must accept it.
  validatePlan(plan, approval);
  assert.equal(approval.count, 248);
});

test("native plan survives the private-file round trip used by the orchestrator", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-roundtrip-"));
  try {
    const plan = fixture.nativePlan(state);
    const file = path.join(dir, "native-demo-maintenance-plan-1.json");
    fs.writeFileSync(file, JSON.stringify(plan, null, 2) + "\n", {
      mode: 0o600,
    });
    const loaded = JSON.parse(fs.readFileSync(file, "utf8"));
    const candidates = loaded.rows
      .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
      .sort((a, b) => a.orderId.localeCompare(b.orderId));
    const approval = orchestrator.constructNativeApproval(
      loaded,
      candidates,
      2,
      crypto.randomUUID(),
    );
    validatePlan(loaded, approval);
    assert.equal(approval.hash, loaded.planSha256);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("settlement plan survives the private-file round trip used by the orchestrator", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settlement-roundtrip-"));
  try {
    const plan = fixture.settlementPlan(state);
    const file = path.join(dir, "historical-settlement-plan-1.json");
    fs.writeFileSync(file, JSON.stringify(plan, null, 2) + "\n", {
      mode: 0o600,
    });
    const loaded = JSON.parse(fs.readFileSync(file, "utf8"));
    const approval = {
      ownerId: loaded.ownerId,
      receiptHash: settlement.historicalSettlementHash(loaded),
      count: loaded.rows.length,
      revision: "2",
      token: crypto.randomUUID(),
    };
    settlement.validateHistoricalSettlementPlan(loaded, approval);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native plan approval binding fails on any mutation", () => {
  const plan = fixture.nativePlan(state);
  const candidates = plan.rows.filter(
    (r) => r.reason === "EXACT_PROOF_CANDIDATE",
  );
  const approval = orchestrator.constructNativeApproval(
    plan,
    candidates,
    2,
    crypto.randomUUID(),
  );
  assert.throws(() => validatePlan({ ...plan, cohort: 257 }, approval));
  assert.throws(() => validatePlan(plan, { ...approval, count: 247 }));
  assert.throws(() =>
    validatePlan(plan, { ...approval, receiptHash: "0".repeat(64) }),
  );
});

test("settlement plan passes the real settlement validator", () => {
  const plan = fixture.settlementPlan(state);
  assert.equal(plan.schema, 1);
  assert.equal(plan.rows.length, 3);
  const approval = {
    ownerId: plan.ownerId,
    receiptHash: settlement.historicalSettlementHash(plan),
    count: plan.rows.length,
    revision: "2",
    token: crypto.randomUUID(),
  };
  settlement.validateHistoricalSettlementPlan(plan, approval);
});

test("settlement plan rejects stale, foreign and mutated approvals", () => {
  const plan = fixture.settlementPlan(state);
  const approval = {
    ownerId: plan.ownerId,
    receiptHash: settlement.historicalSettlementHash(plan),
    count: plan.rows.length,
    revision: "2",
    token: crypto.randomUUID(),
  };
  const stale = { ...plan, completedAt: Date.now() - 120000 };
  assert.throws(
    () =>
      settlement.validateHistoricalSettlementPlan(stale, {
        ...approval,
        receiptHash: settlement.historicalSettlementHash(stale),
      }),
    /SETTLEMENT_PLAN_STALE/,
  );
  assert.throws(() =>
    settlement.validateHistoricalSettlementPlan(plan, {
      ...approval,
      ownerId: crypto.randomUUID(),
    }),
  );
  assert.throws(() =>
    settlement.validateHistoricalSettlementPlan(
      { ...plan, rows: plan.rows.slice(0, 2) },
      approval,
    ),
  );
});

test("predecessor runtime contract verifies packaged releases and legacy checkouts", () => {
  // Packaged predecessor: release directory with compiled api + receipt.
  const releasesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "irexpro-pred-"));
  const packagedSha = "e".repeat(40);
  const packagedDir = path.join(releasesRoot, packagedSha);
  fs.mkdirSync(path.join(packagedDir, "api", "dist"), { recursive: true });
  fs.writeFileSync(path.join(packagedDir, "api", "dist", "main.js"), "");
  fs.mkdirSync(path.join(packagedDir, "release-evidence"), { recursive: true });
  fs.writeFileSync(
    path.join(packagedDir, "release-evidence", "INSTALLATION.json"),
    "{}",
  );
  const packagedCtx = {
    runtime: {
      releasesRoot,
      predecessorSha: packagedSha,
      predecessorKind: "packaged-release",
    },
  };
  assert.deepEqual(orchestrator.verifyPredecessorRuntime(packagedCtx), []);
  // Incomplete packaged predecessor fails closed.
  fs.rmSync(path.join(packagedDir, "release-evidence"), { recursive: true });
  assert.ok(
    orchestrator
      .verifyPredecessorRuntime(packagedCtx)
      .includes("PREDECESSOR_RELEASE_INCOMPLETE_FOR_ROLLBACK"),
  );
  // Legacy checkout predecessor: THIS repository checkout (a real source
  // checkout with a built api) verifies by exact git identity.
  const { execFileSync } = require("node:child_process");
  const repoRoot = path.resolve(__dirname, "..", "..");
  const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const legacyCtx = {
    runtime: {
      predecessorSha: head,
      predecessorKind: "legacy-checkout",
      predecessorRoot: repoRoot,
    },
  };
  assert.deepEqual(orchestrator.verifyPredecessorRuntime(legacyCtx), []);
  // A wrong legacy identity fails closed.
  const wrongLegacy = {
    runtime: {
      predecessorSha: "f".repeat(40),
      predecessorKind: "legacy-checkout",
      predecessorRoot: repoRoot,
    },
  };
  assert.ok(
    orchestrator
      .verifyPredecessorRuntime(wrongLegacy)
      .includes("PREDECESSOR_CHECKOUT_SHA_MISMATCH"),
  );
  // A non-git directory is not verifiable.
  const notGit = fs.mkdtempSync(path.join(os.tmpdir(), "irexpro-notgit-"));
  const notGitCtx = {
    runtime: {
      predecessorSha: head,
      predecessorKind: "legacy-checkout",
      predecessorRoot: notGit,
    },
  };
  assert.ok(
    orchestrator
      .verifyPredecessorRuntime(notGitCtx)
      .includes("PREDECESSOR_CHECKOUT_NOT_VERIFIABLE"),
  );
  fs.rmSync(releasesRoot, { recursive: true, force: true });
  fs.rmSync(notGit, { recursive: true, force: true });
});

test("orchestrator phase machine enforces order and immutability", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-test-"));
  try {
    const context = {
      operatorLabel: "unit",
      __startedAt: Date.now(),
      __contextDigest: "e".repeat(64),
    };
    const receipts = [];
    const run = (phase, status) => {
      const receipt = orchestrator.appendReceipt(
        dir,
        phase,
        status,
        { phase },
        context,
      );
      receipts.push({ fileName: "x", receipt });
      return receipt;
    };
    run("preverify", "PASS");
    assert.equal(orchestrator.nextPhase(receipts), "backup");
    assert.equal(
      orchestrator.canRunPhase(receipts, "adjudicate-apply").reason,
      "PHASE_OUT_OF_ORDER",
    );
    assert.equal(orchestrator.canRunPhase(receipts, "fence-release").ok, false);
    run("backup", "HOLD");
    // A HOLD does not advance the machine; the phase may be retried.
    assert.equal(orchestrator.nextPhase(receipts), "backup");
    assert.equal(orchestrator.canRunPhase(receipts, "backup").ok, true);
    run("backup", "PASS");
    run("drain", "PASS");
    run("fence-acquire", "PASS");
    // The verified database upgrade is mandatory before any adjudication.
    assert.equal(
      orchestrator.canRunPhase(receipts, "adjudicate-preview").reason,
      "PHASE_OUT_OF_ORDER",
    );
    run("migrate-apply", "PASS");
    // rollback verification is allowed mid-window but not before the fence.
    assert.equal(
      orchestrator.canRunPhase(receipts, "rollback-verify").ok,
      true,
    );
    run("rollback-verify", "PASS");
    assert.deepEqual(orchestrator.verifyAuditChain(receipts), []);
    // Every phase before release must pass; simulate full happy path.
    for (const phase of [
      "adjudicate-preview",
      "adjudicate-apply",
      "accounting-verify",
      "deliver-runtime",
      "health-verify",
    ])
      run(phase, "PASS");
    assert.equal(orchestrator.nextPhase(receipts), "fence-release");
    assert.equal(orchestrator.canRunPhase(receipts, "fence-release").ok, true);
    // Repairs and the release both require proven rollback readiness; a
    // history without a PASS rollback-verify receipt is refused.
    const noRollback = receipts.filter(
      (r) => r.receipt.phase !== "rollback-verify",
    );
    const applyChain = noRollback.filter(
      (r) => r.receipt.phase !== "adjudicate-apply",
    );
    assert.equal(
      orchestrator.canRunPhase(applyChain, "adjudicate-apply").reason,
      "ROLLBACK_VERIFICATION_REQUIRED",
    );
    assert.equal(
      orchestrator.canRunPhase(noRollback, "fence-release").reason,
      "ROLLBACK_VERIFICATION_REQUIRED",
    );
    // A HOLD in the middle blocks the release after a fresh audit dir replay.
    const blocked = [];
    for (const r of receipts) blocked.push(r);
    blocked.splice(
      blocked.findIndex((r) => r.receipt.phase === "health-verify"),
      1,
      {
        fileName: "x",
        receipt: {
          ...blocked.find((r) => r.receipt.phase === "health-verify").receipt,
          status: "HOLD",
        },
      },
    );
    assert.equal(orchestrator.canRunPhase(blocked, "fence-release").ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("audit chain verification detects tampering and reordering", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-tamper-"));
  try {
    const context = {
      operatorLabel: "unit",
      __startedAt: Date.now(),
      __contextDigest: "e".repeat(64),
    };
    orchestrator.appendReceipt(dir, "preverify", "PASS", {}, context);
    orchestrator.appendReceipt(dir, "backup", "PASS", {}, context);
    const problems = orchestrator.verifyAuditChain(
      orchestrator.loadReceipts(dir).receipts,
    );
    assert.deepEqual(problems, []);
    const second = path.join(dir, "0002-receipt.json");
    const receipt = JSON.parse(fs.readFileSync(second, "utf8"));
    receipt.evidence.sneaky = true;
    fs.writeFileSync(second, JSON.stringify(receipt, null, 2) + "\n");
    assert.ok(
      orchestrator
        .verifyAuditChain(orchestrator.loadReceipts(dir).receipts)
        .some((p) => p.startsWith("RECEIPT_DIGEST")),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("context validation accepts the clean rehearsal context shape", () => {
  const ctx = {
    mode: "rehearsal",
    operatorLabel: "rehearsal-operator",
    approvedSha: fixture.APPROVED_SHA,
    auditDir: "/tmp/audit",
    backup: { manifestDir: "/tmp/b", maxAgeMinutes: 240 },
    drain: { processStateFile: "/tmp/p.json", ingressStateFile: "/tmp/i.json" },
    adjudication: {
      planDir: "/tmp/plans",
      expectedCandidates: 248,
      expectedExceptions: 10,
      expectedSettlements: 3,
    },
    migration: { expectedPending: [] },
    runtime: {
      releasesRoot: "/tmp/releases",
      predecessorSha: fixture.PREDECESSOR_SHA,
    },
    health: { probeFile: "/tmp/probe.json" },
  };
  assert.deepEqual(orchestrator.validateContext(ctx), []);
});

test("production context requires hosted run, predecessor, migration plan and activation evidence file", () => {
  const productionCtx = {
    mode: "production",
    operatorLabel: "operator",
    approvedSha: "c".repeat(40),
    hostedRunId: 47120107095,
    auditDir: "/tmp/audit",
    backup: { manifestDir: "/tmp/b", maxAgeMinutes: 240 },
    drain: { processStateFile: "/tmp/p.json", ingressStateFile: "/tmp/i.json" },
    adjudication: {
      planDir: "/tmp/plans",
      expectedCandidates: 248,
      expectedExceptions: 10,
      expectedSettlements: 3,
    },
    migration: {
      expectedPending: ["CreateHistoricalDemoSettlementReceipts1796262000000"],
    },
    runtime: {
      releasesRoot: "/tmp/releases",
      predecessorSha: "b".repeat(40),
      activationFile: "/tmp/activation.json",
    },
    health: { probeFile: "/tmp/probe.json" },
  };
  assert.deepEqual(orchestrator.validateContext(productionCtx), []);
  // The reviewed pending-migration expectation is mandatory.
  const noMigration = structuredClone(productionCtx);
  delete noMigration.migration;
  assert.ok(
    orchestrator
      .validateContext(noMigration)
      .includes("MIGRATION_EXPECTED_PENDING_INVALID"),
  );
  // Predecessor kind must be known; legacy checkouts need an absolute root.
  const badKind = structuredClone(productionCtx);
  badKind.runtime.predecessorKind = "cloud-image";
  assert.ok(
    orchestrator
      .validateContext(badKind)
      .includes("RUNTIME_PREDECESSOR_KIND_INVALID"),
  );
  const legacyNoRoot = structuredClone(productionCtx);
  legacyNoRoot.runtime.predecessorKind = "legacy-checkout";
  assert.ok(
    orchestrator
      .validateContext(legacyNoRoot)
      .includes("RUNTIME_PREDECESSOR_ROOT_INVALID"),
  );
  // Missing activation evidence file is invalid in production.
  const noActivation = structuredClone(productionCtx);
  delete noActivation.runtime.activationFile;
  assert.ok(
    orchestrator
      .validateContext(noActivation)
      .includes("RUNTIME_ACTIVATION_FILE_INVALID"),
  );
  const relativeActivation = structuredClone(productionCtx);
  relativeActivation.runtime.activationFile = "activation.json";
  assert.ok(
    orchestrator
      .validateContext(relativeActivation)
      .includes("RUNTIME_ACTIVATION_FILE_INVALID"),
  );
  // Rehearsal mode never requires the activation file.
  const rehearsalNoActivation = structuredClone(productionCtx);
  rehearsalNoActivation.mode = "rehearsal";
  delete rehearsalNoActivation.runtime.activationFile;
  delete rehearsalNoActivation.hostedRunId;
  assert.deepEqual(orchestrator.validateContext(rehearsalNoActivation), []);
});

test("activation evidence binds sha, run, window ordering, exact release identity and live pids", () => {
  const approvedSha = "c".repeat(40);
  const releaseRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "irexpro-activation-test-"),
  );
  const releaseDir = path.join(releaseRoot, approvedSha);
  fs.mkdirSync(path.join(releaseDir, "api"), { recursive: true });
  fs.writeFileSync(
    path.join(releaseDir, "launch-plan.json"),
    JSON.stringify({
      services: {
        api: { cwd: "api", argv: ["node", "dist/main.js"] },
        web: { cwd: "web/apps/web", argv: ["node", "server.js"] },
        admin: { cwd: "admin/apps/admin", argv: ["node", "server.js"] },
        ai: { cwd: "ai", argv: [] },
      },
    }),
  );
  const ctx = {
    approvedSha,
    hostedRunId: 47120107095,
    runtime: { releasesRoot: releaseRoot },
  };
  const base = Date.now();
  const iso = (offsetMinutes) =>
    new Date(base + offsetMinutes * 60000).toISOString();
  const receipts = [
    {
      fileName: "x",
      receipt: {
        phase: "deliver-runtime",
        status: "PASS",
        completedAt: iso(-10),
      },
    },
    {
      fileName: "y",
      receipt: {
        phase: "health-verify",
        status: "PASS",
        completedAt: iso(-5),
      },
    },
  ];
  const good = {
    sourceSha: approvedSha,
    runId: 47120107095,
    activatedAt: iso(-8),
    services: Object.fromEntries(
      [
        ["api", "api"],
        ["web", path.join("web", "apps", "web")],
        ["admin", path.join("admin", "apps", "admin")],
        ["ai", "ai"],
      ].map(([name, cwd]) => [
        name,
        {
          status: "online",
          cwd: path.join(releaseDir, cwd),
          pid: process.pid,
          execPath: path.join(releaseDir, cwd, "server.js"),
        },
      ]),
    ),
  };
  assert.deepEqual(
    orchestrator.verifyActivationEvidence(good, ctx, receipts),
    [],
  );
  assert.ok(
    orchestrator
      .verifyActivationEvidence(
        { ...good, sourceSha: "d".repeat(40) },
        ctx,
        receipts,
      )
      .includes("ACTIVATION_SOURCE_SHA_MISMATCH"),
  );
  assert.ok(
    orchestrator
      .verifyActivationEvidence({ ...good, runId: 1 }, ctx, receipts)
      .includes("ACTIVATION_RUN_MISMATCH"),
  );
  // Activation before the delivery receipt or after health verification is
  // refused: the health proof must apply to the activated runtime.
  assert.ok(
    orchestrator
      .verifyActivationEvidence(
        { ...good, activatedAt: iso(-11) },
        ctx,
        receipts,
      )
      .includes("ACTIVATION_BEFORE_DELIVERY_RECEIPT"),
  );
  assert.ok(
    orchestrator
      .verifyActivationEvidence(
        { ...good, activatedAt: iso(-4) },
        ctx,
        receipts,
      )
      .includes("ACTIVATION_AFTER_HEALTH_VERIFICATION"),
  );
  assert.ok(
    orchestrator
      .verifyActivationEvidence(
        { ...good, activatedAt: "not-a-time" },
        ctx,
        receipts,
      )
      .includes("ACTIVATION_TIMESTAMP_INVALID"),
  );
  const offline = structuredClone(good);
  offline.services.ai.status = "stopped";
  assert.ok(
    orchestrator
      .verifyActivationEvidence(offline, ctx, receipts)
      .includes("ACTIVATION_SERVICE_NOT_ONLINE:ai"),
  );
  const wrongTree = structuredClone(good);
  wrongTree.services.web.cwd = path.join(releaseDir, "..", "web");
  assert.ok(
    orchestrator
      .verifyActivationEvidence(wrongTree, ctx, receipts)
      .includes("ACTIVATION_SERVICE_NOT_ON_APPROVED_RELEASE:web"),
  );
  // A record without live process identity is refused.
  const noPid = structuredClone(good);
  delete noPid.services.api.pid;
  assert.ok(
    orchestrator
      .verifyActivationEvidence(noPid, ctx, receipts)
      .includes("ACTIVATION_SERVICE_PID_MISSING:api"),
  );
  // An exec path outside the exact release service directory is refused.
  const outsideExec = structuredClone(good);
  outsideExec.services.api.execPath = "/usr/local/bin/rogue.js";
  assert.ok(
    orchestrator
      .verifyActivationEvidence(outsideExec, ctx, receipts)
      .includes("ACTIVATION_SERVICE_EXEC_OUTSIDE_RELEASE:api"),
  );
  fs.rmSync(releaseRoot, { recursive: true, force: true });
  assert.ok(
    orchestrator
      .verifyActivationEvidence(good, ctx, [])
      .includes("ACTIVATION_CHAIN_RECEIPTS_MISSING"),
  );
  assert.deepEqual(orchestrator.verifyActivationEvidence(null, ctx, receipts), [
    "ACTIVATION_EVIDENCE_INVALID",
  ]);
});

test("activation evidence pins the supervised system interpreter exactly (positive and negative)", () => {
  // The ai launch contract runs the supervised SYSTEM interpreter
  // (/usr/bin/python3.11, per render-runtime-supervision and the ABI
  // verifier) with release-bound code and dependencies, so its machine-
  // captured executable is never inside the release. The identity gate must
  // therefore bind it to the exact plan-pinned interpreter path - and to
  // nothing else.
  const approvedSha = "e".repeat(40);
  const releaseRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "irexpro-ai-interpreter-test-"),
  );
  const releaseDir = path.join(releaseRoot, approvedSha);
  fs.mkdirSync(path.join(releaseDir, "ai"), { recursive: true });
  const PIN = "/usr/bin/python3.11";
  const writePlan = (aiExecPath) => {
    fs.writeFileSync(
      path.join(releaseDir, "launch-plan.json"),
      JSON.stringify({
        services: {
          api: { cwd: "api", argv: ["node", "dist/main.js"] },
          web: { cwd: "web/apps/web", argv: ["node", "server.js"] },
          admin: { cwd: "admin/apps/admin", argv: ["node", "server.js"] },
          ai: {
            cwd: "ai",
            argv: ["python3.11", "-S", "-m", "uvicorn", "app.main:app"],
            pythonDependencies: "ai/deps",
            ...(aiExecPath === undefined ? {} : { execPath: aiExecPath }),
          },
        },
      }),
    );
  };
  writePlan(PIN);
  const ctx = {
    approvedSha,
    hostedRunId: 47657022396,
    runtime: { releasesRoot: releaseRoot },
  };
  const base = Date.now();
  const iso = (offsetMinutes) =>
    new Date(base + offsetMinutes * 60000).toISOString();
  const receipts = [
    {
      fileName: "x",
      receipt: {
        phase: "deliver-runtime",
        status: "PASS",
        completedAt: iso(-10),
      },
    },
    {
      fileName: "y",
      receipt: {
        phase: "health-verify",
        status: "PASS",
        completedAt: iso(-5),
      },
    },
  ];
  const record = {
    sourceSha: approvedSha,
    runId: 47657022396,
    activatedAt: iso(-8),
    services: {
      api: {
        status: "online",
        cwd: path.join(releaseDir, "api"),
        pid: process.pid,
        execPath: path.join(releaseDir, "api", "dist", "main.js"),
      },
      web: {
        status: "online",
        cwd: path.join(releaseDir, "web", "apps", "web"),
        pid: process.pid,
        execPath: path.join(releaseDir, "web", "apps", "web", "server.js"),
      },
      admin: {
        status: "online",
        cwd: path.join(releaseDir, "admin", "apps", "admin"),
        pid: process.pid,
        execPath: path.join(releaseDir, "admin", "apps", "admin", "server.js"),
      },
      ai: {
        status: "online",
        cwd: path.join(releaseDir, "ai"),
        pid: process.pid,
        execPath: PIN,
      },
    },
  };
  // POSITIVE: the supervised system interpreter matches the contract pin
  // exactly; the release-bound services stay inside the release.
  assert.deepEqual(
    orchestrator.verifyActivationEvidence(record, ctx, receipts),
    [],
  );
  // NEGATIVE 1: an outside-release interpreter that is NOT the pin is still
  // refused - the pin is not a general outside-release relaxation.
  const foreign = structuredClone(record);
  foreign.services.ai.execPath = "/usr/local/bin/python3.11";
  assert.ok(
    orchestrator
      .verifyActivationEvidence(foreign, ctx, receipts)
      .includes("ACTIVATION_SERVICE_EXEC_NOT_APPROVED_INTERPRETER:ai"),
  );
  // NEGATIVE 2: an inside-release executable that is NOT the pin is refused
  // too - exact match, no prefix laxity (the old release-dir rule alone
  // would have accepted this path).
  const lax = structuredClone(record);
  lax.services.ai.execPath = path.join(
    releaseDir,
    "ai",
    "deps",
    "bin",
    "python3.11",
  );
  assert.ok(
    orchestrator
      .verifyActivationEvidence(lax, ctx, receipts)
      .includes("ACTIVATION_SERVICE_EXEC_NOT_APPROVED_INTERPRETER:ai"),
  );
  // NEGATIVE 3: a missing executable record is an incomplete process
  // identity; it can never silently skip the binding.
  const noExec = structuredClone(record);
  delete noExec.services.ai.execPath;
  assert.ok(
    orchestrator
      .verifyActivationEvidence(noExec, ctx, receipts)
      .includes("ACTIVATION_SERVICE_EXEC_IDENTITY_MISSING:ai"),
  );
  // NEGATIVE 4: release-executable services keep the unchanged strict rule.
  const rogueNode = structuredClone(record);
  rogueNode.services.api.execPath = "/usr/local/bin/rogue.js";
  assert.ok(
    orchestrator
      .verifyActivationEvidence(rogueNode, ctx, receipts)
      .includes("ACTIVATION_SERVICE_EXEC_OUTSIDE_RELEASE:api"),
  );
  // NEGATIVE 5: a non-absolute pin in the plan fails the whole plan read.
  writePlan("python3.11");
  assert.ok(
    orchestrator
      .verifyActivationEvidence(record, ctx, receipts)
      .includes("ACTIVATION_LAUNCH_PLAN_UNREADABLE"),
  );
  fs.rmSync(releaseRoot, { recursive: true, force: true });
});

test("latestPassReceipt selects the most recent PASS of a phase", () => {
  const receipts = [
    { fileName: "a", receipt: { phase: "drain", status: "HOLD" } },
    { fileName: "b", receipt: { phase: "drain", status: "PASS", n: 1 } },
    { fileName: "c", receipt: { phase: "drain", status: "PASS", n: 2 } },
    { fileName: "d", receipt: { phase: "backup", status: "PASS", n: 3 } },
  ];
  assert.equal(orchestrator.latestPassReceipt(receipts, "drain").n, 2);
  assert.equal(orchestrator.latestPassReceipt(receipts, "backup").n, 3);
  assert.equal(orchestrator.latestPassReceipt(receipts, "fence-acquire"), null);
});

test("planner credential bundle round-trips through the real encryption service", () => {
  // The historical settlement planner maps a broker_connections cohort row
  // onto the EncryptedCredentialBundle contract via
  // historical-settlement-planner-contract.cjs; this pins that mapping
  // against the REAL compiled CredentialEncryptionService with synthetic
  // credentials only (no production secrets).
  const {
    credentialDecryptBundle,
  } = require("./historical-settlement-planner-contract.cjs");
  const { CredentialEncryptionService } = dist(
    "modules/broker/services/credential-encryption.service",
  );
  const syntheticKey = "r".repeat(48); // synthetic — never a production key
  const encryption = new CredentialEncryptionService({
    get: (name, fallback) =>
      name === "BROKER_ENCRYPTION_KEY" ? syntheticKey : fallback,
  });
  const syntheticCredentials = {
    accessToken: "synthetic-rehearsal-access-token",
    refreshToken: "synthetic-rehearsal-refresh-token",
    accountId: "300200901",
  };
  const stored = encryption.encrypt(syntheticCredentials);
  const row = {
    encrypted_credentials: stored.ciphertext,
    credential_iv: stored.iv,
    credential_tag: stored.tag,
    encryption_key_id: stored.keyId,
  };
  const bundle = credentialDecryptBundle(row);
  assert.deepEqual(Object.keys(bundle).sort(), [
    "ciphertext",
    "iv",
    "keyId",
    "tag",
  ]);
  assert.deepEqual(encryption.decrypt(bundle), syntheticCredentials);
  // The inherited encryptedCredentials/authTag mapping fails closed in the
  // real service: decrypt() reads undefined ciphertext/tag.
  assert.throws(
    () =>
      encryption.decrypt({
        encryptedCredentials: row.encrypted_credentials,
        iv: row.credential_iv,
        authTag: row.credential_tag,
        keyId: row.encryption_key_id,
      }),
    (error) => {
      assert.equal(error instanceof Error, true);
      assert.equal(error.message, "Failed to decrypt broker credentials");
      return true;
    },
  );
});

test("planner opening-evidence decision: retained local position id never needs the complete opening-deal history request", () => {
  // The retained-id (EURUSD-shaped) recovery proves its opening evidence from
  // the strictly position-scoped authenticated pages, so a previously refused
  // complete opening-deal history request can neither block the target nor
  // weaken any proof requirement; the missing-id path REQUIRES the complete
  // page proof and fails closed when it is refused.
  const {
    requiresCompleteOpeningDealProof,
  } = require("./historical-settlement-planner-contract.cjs");
  assert.equal(requiresCompleteOpeningDealProof("300200101"), false);
  assert.equal(requiresCompleteOpeningDealProof(null), true);
});

test("planner opening-evidence decision: a proven NULL-position candidate never needs the broad request either", () => {
  // Round 2 (legacy NULL-position reference): the actual local record has
  // external_position_id NULL while external_order_id retains the broker
  // POSITION reference, so requiresCompleteOpeningDealProof(localPositionId)
  // alone still routed it to the previously refused broad request. The
  // strictly position-scoped candidate proof
  // (adapter proveDemoPositionScopedIdentity) now runs FIRST for every
  // missing-position-id target: a WELL-FORMED proof (safe positive integers
  // on BOTH native ids) suppresses the broad request; a MALFORMED proof
  // object never suppresses it; the retained-id path is unchanged.
  // Synthetic identifiers only.
  const {
    positionScopedProofCandidate,
    requiresCompleteOpeningDealProof,
  } = require("./historical-settlement-planner-contract.cjs");
  const proof = { positionId: 300200101, openingOrderId: 5001 };
  assert.equal(positionScopedProofCandidate(proof), true);
  assert.equal(requiresCompleteOpeningDealProof(null, proof), false);
  assert.equal(requiresCompleteOpeningDealProof(null, null), true);
  assert.equal(requiresCompleteOpeningDealProof(null, undefined), true);
  // A malformed proof object is treated as NO proof at all — never as
  // identity — so the broad fallback requirement stands and the target
  // still fails closed when that page is refused.
  for (const bad of [
    "proof",
    {},
    { positionId: 300200101 },
    { positionId: 0, openingOrderId: 5001 },
    { positionId: 300200101, openingOrderId: 0 },
    { positionId: "300200101", openingOrderId: 5001 },
    { positionId: 300200101, openingOrderId: 5001.5 },
  ]) {
    assert.equal(positionScopedProofCandidate(bad), false);
    assert.equal(requiresCompleteOpeningDealProof(null, bad), true);
  }
  assert.equal(requiresCompleteOpeningDealProof("300200101", null), false);
});


// Subsequent-release regression cases are pure fixtures. No production DB,
// broker, credentials or historical repair operations are used.
test("subsequent windows replace both adjudication phases with fresh baseline evidence", () => {
  const phases = (...names) => names.map((phase, i) => ({
    receipt: { phase, status: "PASS", index: i + 1 },
  }));
  const fenced = phases("preverify", "backup", "drain", "fence-acquire");
  assert.equal(orchestrator.canRunPhase(fenced, "migrate-apply", true).reason,
    "ROLLBACK_VERIFICATION_REQUIRED");
  const migrated = phases("preverify", "backup", "drain", "fence-acquire",
    "rollback-verify", "migrate-apply");
  assert.equal(orchestrator.nextPhase(migrated, true), "baseline-verify");
  assert.equal(orchestrator.nextPhase(migrated), "adjudicate-preview");
  assert.equal(orchestrator.canRunPhase(migrated, "adjudicate-preview", true).ok, false);
  assert.equal(orchestrator.canRunPhase(migrated, "adjudicate-apply", true).ok, false);
  assert.equal(orchestrator.canRunPhase(migrated, "deliver-runtime", true).ok, false);
  const complete = phases("preverify", "backup", "drain", "fence-acquire",
    "rollback-verify", "migrate-apply", "baseline-verify", "accounting-verify",
    "deliver-runtime", "health-verify");
  assert.deepEqual(orchestrator.subsequentAuditOrderBlockers(complete), []);
  assert.equal(orchestrator.canRunPhase(complete, "fence-release", true).ok, true);
  assert.equal(orchestrator.canRunPhase(complete, "fence-release").ok, false);
  assert.equal(orchestrator.canRunPhase(complete.filter(x => x.receipt.phase !== "health-verify"),
    "fence-release", true).ok, false);
  assert.ok(orchestrator.subsequentAuditOrderBlockers(complete.filter(x => x.receipt.phase !== "baseline-verify")).length);
  assert.ok(orchestrator.subsequentAuditOrderBlockers([...migrated,
    ...phases("adjudicate-preview")]).length);
});

test("subsequent baseline rejects incomplete or altered historical accounting and ledger", () => {
  const ctx = {adjudication: {expectedCandidates: 2, expectedSettlements: 1, expectedExceptions: 1}};
  const ledger = [{timestamp: "1796270005000", name: "Fixture1796270005000"}];
  const evidence = {disposedOrders: 2, closureObservations: 2,
    settlementReceipts: 1, unresolvedOrders: 1, exceptionOrders: 1,
    fillEvidenceRows: 3, bookedOrders: 3, nativeBookedOrderLedgerMismatches: 0,
    orphanFillEvidence: 0, duplicateFillEvidenceDealIds: 0, appendOnlyTriggersMissing: 0,
    tradesClosedWithNullEconomics: 0, legacyFilledOrdersWithoutNativeEvidence: 0,
    dispositionLedgerMismatches: 0, orphanClosureObservations: 0,
    settlementTradeMismatches: 0};
  assert.deepEqual(orchestrator.subsequentBaselineBlockers(ctx, ledger, ledger, evidence), []);
  assert.ok(orchestrator.subsequentBaselineBlockers(ctx, ledger, [], evidence).length);
  for (const key of ["disposedOrders", "closureObservations", "settlementReceipts",
    "unresolvedOrders", "exceptionOrders", "tradesClosedWithNullEconomics",
    "settlementTradeMismatches", "nativeBookedOrderLedgerMismatches", "orphanClosureObservations",
    "appendOnlyTriggersMissing"]) {
    assert.ok(orchestrator.subsequentBaselineBlockers(ctx, ledger, ledger,
      {...evidence, [key]: evidence[key] + 1}).length, key);
  }
});

test("subsequent release proof binds candidate, run, ledger, fence and reviewed counts", () => {
  const ctx = {approvedSha: "a".repeat(40), hostedRunId: 123,
    adjudication: {expectedCandidates: 2, expectedSettlements: 1, expectedExceptions: 1}};
  const evidence = {windowKind: "subsequent", readOnly: true, approvedSha: ctx.approvedSha,
    hostedRunId: 123, fenceRevision: "7", ledgerDigest: "c".repeat(64),
    disposedOrders: 2, closureObservations: 2, settlementReceipts: 1,
    unresolvedOrders: 1, exceptionOrders: 1};
  const make = (proof) => [
    {receipt: {index: 4, phase: "fence-acquire", status: "PASS", evidence: {revision: "7"}}},
    {receipt: {index: 6, phase: "migrate-apply", status: "PASS", evidence: {ledgerDigestAfter: "c".repeat(64)}}},
    {receipt: {index: 7, phase: "baseline-verify", status: "PASS", evidence: proof}},
  ];
  assert.deepEqual(orchestrator.subsequentProofBlockers(ctx, make(evidence), {revision: "7"}), []);
  for (const [key, value] of Object.entries({readOnly: false, windowKind: "initial",
    approvedSha: "b".repeat(40), hostedRunId: 456, fenceRevision: "8",
    ledgerDigest: "d".repeat(64), disposedOrders: 3, closureObservations: 1,
    settlementReceipts: 0, unresolvedOrders: 2, exceptionOrders: 0})) {
    assert.ok(orchestrator.subsequentProofBlockers(ctx, make({...evidence, [key]: value}), {revision: "7"}).length, key);
  }
  assert.ok(orchestrator.subsequentProofBlockers(ctx, make(evidence).slice(0, 2), {revision: "7"}).length);
  assert.ok(orchestrator.subsequentProofBlockers(ctx, make(evidence), {revision: "8"}).length);
  const reordered = make(evidence); reordered[2].receipt.index = 5;
  assert.ok(orchestrator.subsequentProofBlockers(ctx, reordered, {revision: "7"}).length);
});

test("subsequent release refuses stale, substituted and tampered backup evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsequent-backup-test-"));
  try {
    const dumpPath = path.join(dir, "fixture.dump");
    fs.writeFileSync(dumpPath, "fixture", {mode: 0o600});
    const latest = {fileName: "backup.json", completedAt: "2026-01-01T00:00:00Z",
      dumpPath, dumpSha256: crypto.createHash("sha256").update("fixture").digest("hex"),
      dumpSizeBytes: 7, database: "fixture", migrationCount: 1, migrationDigest: "d".repeat(64)};
    const receipts = [{receipt: {phase: "backup", status: "PASS", evidence: {latest}}}];
    assert.deepEqual(orchestrator.subsequentBackupBlockers({}, receipts, {status: "PASS", latest}), []);
    assert.ok(orchestrator.subsequentBackupBlockers({}, receipts, {status: "HOLD"}).length);
    assert.ok(orchestrator.subsequentBackupBlockers({}, receipts, {status: "PASS",
      latest: {...latest, completedAt: "2026-01-01T01:00:00Z"}}).length);
    assert.ok(orchestrator.subsequentBackupBlockers({}, receipts, {status: "PASS",
      latest: {...latest, migrationDigest: "e".repeat(64)}}).length);
    assert.deepEqual(orchestrator.verifySubsequentBackupDump(latest), []);
    fs.writeFileSync(dumpPath, "altered");
    assert.ok(orchestrator.verifySubsequentBackupDump(latest).includes("SUBSEQUENT_BACKUP_DUMP_DIGEST_MISMATCH"));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test("session-preserving window fences before worker drain and preserves authority", () => {
  const phases = (...names) => names.map(phase => ({receipt:{phase,status:"PASS"}}));
  const prefix = phases("preverify","backup");
  assert.equal(orchestrator.nextPhase(prefix,true,true),"fence-acquire");
  assert.equal(orchestrator.canRunPhase(prefix,"drain",true,true).ok,false);
  const fenced = phases("preverify","backup","fence-acquire");
  assert.equal(orchestrator.nextPhase(fenced,true,true),"exposure-drain");
  assert.equal(orchestrator.canRunPhase(fenced,"drain",true,true).ok,false);
  assert.equal(orchestrator.nextPhase([...fenced,...phases("exposure-drain")],true,true),"drain");
  assert.equal(orchestrator.nextPhase(prefix,true,false),"drain");
  const authority = (hashes,unreadyBindings=0) => ({count:hashes.length,invalidBindings:0,unreadyBindings,authorityHashes:hashes});
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
  assert.deepEqual(orchestrator.preservedSessionBlockers(authority([a,b]),authority([a])),[]);
  assert.ok(orchestrator.preservedSessionBlockers(authority([a,b]),authority([a,c])).includes("PRESERVED_SESSION_AUTHORITY_CHANGED"));
  assert.ok(orchestrator.preservedSessionBlockers(authority([a]),authority([a],1)).includes("PRESERVED_ACTIVE_BROKER_NOT_READY"));
  assert.ok(orchestrator.preservedSessionBlockers(null,authority([a])).length);
});
