#!/usr/bin/env node
"use strict";

// Seeds a disposable PostgreSQL database and a simulated production
// environment for the full production-maintenance rehearsal.
//
// Synthetic data only: no broker credentials, no production records, no
// network access, no trading. The database must be a named disposable local
// fixture (DB_NAME guard) exactly like the existing PostgreSQL integration
// suites.
//
// Outputs (under --workdir, all owner-only):
//   backup-manifests/            fresh backup manifests (+ dump file)
//   backup-manifests-stale/      deliberately stale manifests (negative case)
//   process-state.json           all irexpro-* workers stopped
//   process-state-running.json   one worker still online (negative case)
//   ingress-state.json           quiescent ingress probes
//   health-probes.json           all services healthy 200
//   releases/<approved>/         staged authenticated release (not activated)
//   releases/<predecessor>/      retained predecessor release (rollback)
//   plans/                       fresh native + settlement plans (0600)
//   context.json                 clean rehearsal context
//   context-stale-backup.json    negative: stale backup
//   context-running-worker.json  negative: worker still running
//
// --refresh-plans rewrites only the plan files with fresh timestamps.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "../..");
const apiRoot = path.join(root, "apps/api");
const req = createRequire(path.join(apiRoot, "package.json"));
const { Client } = req("pg");

const FIXTURE_DB = "irexpro_maintenance_rehearsal";
const APPROVED_SHA = "abad1dea" + "0".repeat(32);
const PREDECESSOR_SHA = "b0b5eede" + "0".repeat(32);
const HOSTED_RUN_ID = 47120107095;
const PRODUCTION_SHAPE_SERVICES = ["api", "web", "admin", "ai"];

const hash = (value) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const ACCOUNT_FIELDS = [
  "id",
  "user_id",
  "broker_id",
  "account_id",
  "account_currency",
  "account_type",
  "provider_broker_identity",
  "credential_generation",
  "credential_status",
  "authorization_status",
  "status",
  "deleted_at",
  "encrypted_credentials",
  "credential_iv",
  "credential_tag",
  "encryption_key_id",
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--refresh-plans") args.refreshPlans = true;
    else if (argv[i] === "--reseed") args.reseed = true;
    else if (argv[i] === "--production-context-sha")
      args.productionContextSha = argv[++i];
    else if (argv[i] === "--write-activation-evidence")
      args.writeActivationEvidence = true;
    else if (argv[i] === "--hosted-run-id") args.hostedRunId = argv[++i];
    else if (argv[i] === "--workdir") args.workdir = argv[++i];
  }
  if (!args.workdir) throw new Error("--workdir required");
  args.workdir = path.resolve(args.workdir);
  if (
    args.productionContextSha !== undefined &&
    !/^[0-9a-f]{40}$/.test(args.productionContextSha)
  )
    throw new Error("--production-context-sha requires 40 hex characters");
  if (args.writeActivationEvidence && !args.productionContextSha)
    throw new Error(
      "--write-activation-evidence requires --production-context-sha",
    );
  return args;
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600, flag: "wx" });
}

function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { mode, recursive: true });
}

// ---------------------------------------------------------------------------
// database seeding
// ---------------------------------------------------------------------------

const MIGRATION_NAMES = [
  "1753600000000-CreateNormalizedOrderDomain",
  "1795220000000-AddOrderProviderNativeIdentifiers",
  "1795564800000-CreateOrderFillEvidenceLedger",
  "1795628400000-HardenOrderFillEvidenceLedger",
  "1796241600000-AddMaintenanceAdmissionBarrier",
  "1796262000000-CreateHistoricalDemoSettlementReceipts",
  "1796270002000-CreateHistoricalDemoClosureObservations",
  "1796270003000-CreateAccountPerformanceReportingPeriods",
  "1796270004000-AddProviderClosedUnattributedOrderDisposition",
  "1796270005000-RestoreOrderStatusConstraint",
];

// Maintenance scripts copied into every synthetic release so the window
// exercises the SAME authenticated api/maintenance bundle contract as the
// real hosted layout.
const MAINTENANCE_BUNDLE = [
  "production-maintenance-orchestrator.cjs",
  "maintenance-verify.cjs",
  "maintenance-drain-audit.cjs",
  "maintenance-runtime-paths.cjs",
  "migration-ledger-contract.cjs",
  "native-demo-repair-transaction.cjs",
  "historical-demo-closure-observations.cjs",
  "plan-native-demo-order-repair.cjs",
  "plan-historical-settlement-repair.cjs",
  "historical-settlement-planner-contract.cjs",
  "measure-service-probes.cjs",
  "verify-hosted-maintenance-layout.py",
  "managed-proxy-render.py",
];
const MIGRATIONS = MIGRATION_NAMES.map((name) => {
  const module = require(
    path.join(apiRoot, "dist/database/migrations", name + ".js"),
  );
  const exported = Object.values(module).find(
    (value) => typeof value === "function",
  );
  if (!exported) throw new Error("MIGRATION_CLASS_MISSING: " + name);
  return exported;
});

async function connect() {
  if (process.env.DB_NAME !== FIXTURE_DB)
    throw new Error("DISPOSABLE_FIXTURE_DATABASE_REQUIRED");
  if (!["localhost", "127.0.0.1"].includes(process.env.DB_HOST ?? ""))
    throw new Error("LOCAL_DISPOSABLE_DATABASE_REQUIRED");
  const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  await client.connect();
  const [db] = (await client.query("SELECT current_database() AS name")).rows;
  if (db.name !== FIXTURE_DB) throw new Error("WRONG_DATABASE");
  return client;
}

async function seedDatabase(client, reseed) {
  if (reseed)
    await client.query(
      "DROP SCHEMA IF EXISTS trading CASCADE; DROP SCHEMA IF EXISTS broker CASCADE",
    );
  await client.query("CREATE SCHEMA trading");
  await client.query("CREATE SCHEMA broker");
  // Synthetic full-state migration ledger (fixture-owned, disposable): the
  // migrate-apply phase proves prefix compatibility and applies zero
  // pending migrations here; the real production-like 86-record upgrade is
  // proven separately by the packaged-layout rehearsal.
  const compiled = fs
    .readdirSync(path.join(apiRoot, "dist/database/migrations"))
    .filter((name) => /^\d{13}-[A-Za-z0-9_-]+\.js$/.test(name))
    .sort();
  if (!compiled.length) throw new Error("COMPILED_MIGRATIONS_ABSENT");
  await client.query(
    "CREATE TABLE IF NOT EXISTS migrations (id serial PRIMARY KEY, timestamp bigint NOT NULL, name text NOT NULL)",
  );
  const current = await client.query(
    "SELECT count(*)::int AS n FROM migrations",
  );
  if (current.rows[0].n !== compiled.length) {
    await client.query("TRUNCATE migrations");
    for (const fileName of compiled)
      await client.query(
        "INSERT INTO migrations (timestamp, name) VALUES ($1, $2)",
        // Ledger names are the full migration class names (<Base><timestamp>),
        // exactly as TypeORM records them.
        [fileName.slice(0, 13), fileName.slice(14, -3) + fileName.slice(0, 13)],
      );
  }
  await client.query(`CREATE TABLE broker.broker_connections (
    id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_id text,account_id text,account_currency text,
    account_type text,provider_broker_identity text,credential_generation integer,credential_status text,
    authorization_status text,status text,deleted_at timestamptz,encrypted_credentials text,credential_iv text,
    credential_tag text,encryption_key_id text)`);
  await client.query(`CREATE TABLE trading.trades (
    id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,status text,
    account_currency text,instrument text,direction text,lot_size numeric(10,4),
    fill_price numeric(18,8),exit_price numeric(18,8),realised_pnl numeric(18,8),
    commission numeric(18,8),swap numeric(18,8),external_position_id text,
    external_order_id text,opened_at timestamptz,closed_at timestamptz,updated_at timestamptz)`);
  await client.query(
    "CREATE TABLE trading.trading_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, status text, broker_connection_id uuid, execution_mode text NOT NULL DEFAULT 'PAPER_ONLY', authority_generation integer NOT NULL DEFAULT 1)",
  );
  await client.query(
    "CREATE TABLE trading.risk_grants (status text, expires_at timestamptz)",
  );
  await client.query(
    "CREATE TABLE trading.execution_confirmations (status text, expires_at timestamptz)",
  );
  for (const migration of MIGRATIONS) {
    const instance = new migration();
    const runner = {
      query: (sql, params) => client.query(sql, params),
    };
    await instance.up(runner);
  }
}

function demoAccount(ownerId, connectionId) {
  return {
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
}

async function seedCohort(client, state) {
  const owner = crypto.randomUUID();
  const connection = crypto.randomUUID();
  const account = demoAccount(owner, connection);
  await client.query(
    `INSERT INTO broker.broker_connections (${ACCOUNT_FIELDS.join(",")})
     VALUES (${ACCOUNT_FIELDS.map((_, i) => "$" + (i + 1)).join(",")})`,
    ACCOUNT_FIELDS.map((k) => account[k]),
  );
  const live = {
    ...demoAccount(crypto.randomUUID(), crypto.randomUUID()),
    account_id: "5678",
    account_type: "LIVE",
  };
  await client.query(
    `INSERT INTO broker.broker_connections (${ACCOUNT_FIELDS.join(",")})
     VALUES (${ACCOUNT_FIELDS.map((_, i) => "$" + (i + 1)).join(",")})`,
    ACCOUNT_FIELDS.map((k) => live[k]),
  );
  await client.query(
    "INSERT INTO trading.trading_sessions (status, broker_connection_id, user_id) VALUES ('ENDED', $1, $2)",
    [connection, owner],
  );

  const now = Date.now();
  const rows = [];
  // 248 exact proof candidates + 7 plain exceptions + 3 NULL-only settlement
  // targets (also exceptions of the order cohort) = 258 unresolved orders.
  for (let n = 0; n < 258; n++) {
    const isSettlementTarget = n >= 255;
    const orderId = crypto.randomUUID();
    const tradeId = crypto.randomUUID();
    const settlementShift = (n - 255) * 10;
    const position = isSettlementTarget
      ? String(500000 + settlementShift)
      : String(400000 + n);
    const openedAt = new Date(now - 3600000 - n * 1000);
    const closedAt = new Date(now - 3500000 - n * 1000);
    const [t] = (
      await client.query(
        `INSERT INTO trading.trades
        (id,user_id,broker_connection_id,status,account_currency,instrument,direction,lot_size,
         fill_price,exit_price,realised_pnl,commission,swap,external_position_id,external_order_id,
         opened_at,closed_at,updated_at)
        VALUES($1,$2,$3,'CLOSED','USD','EURUSD','BUY',0.1,1.1,$4,$5,$6,$7,$8,$9,$10,$11,$11)
        RETURNING xmin::text AS version`,
        isSettlementTarget
          ? [
              tradeId,
              owner,
              connection,
              null,
              null,
              null,
              null,
              position,
              String(500100 + (n - 255) * 10),
              openedAt,
              closedAt,
            ]
          : [
              tradeId,
              owner,
              connection,
              1.1,
              1,
              0,
              0,
              position,
              position,
              openedAt,
              closedAt,
            ],
      )
    ).rows;
    const [o] = (
      await client.query(
        `INSERT INTO trading.orders
        (id,user_id,broker_connection_id,trade_id,client_order_id,idempotency_key,order_kind,time_in_force,instrument,direction,requested_quantity,status,submitted_at)
        VALUES($1,$2,$3,$4,$5,$5,'MARKET','IOC','EURUSD','SELL',0.1,'RECONCILIATION_PENDING',NOW())
        RETURNING xmin::text AS version`,
        [orderId, owner, connection, tradeId, orderId],
      )
    ).rows;
    const row = { orderId, tradeId, connectionId: connection };
    if (isSettlementTarget) {
      rows.push({
        ...row,
        reason: "UNPROVEN",
        __settlementIndex: n - 255,
        __trade: {
          tradeId,
          tradeVersion: t.version,
          positionId: 500000 + settlementShift,
          openingOrderId: 500100 + settlementShift,
          openedAt: openedAt.getTime(),
          localClosedAt: closedAt.getTime(),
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
          positionRef: position,
          nativeMarketClose: {
            accountId: "1234",
            orderId: String(300000 + n),
            dealId: String(200000 + n),
            positionRef: position,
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
          ownerId: owner,
          accountId: "1234",
          currency: "USD",
          credentialGeneration: 3,
          accountIdentitySha256: hash(ACCOUNT_FIELDS.map((k) => account[k])),
          orderVersion: o.version,
          tradeVersion: t.version,
        },
      });
    }
  }
  const [accountVersion] = (
    await client.query(
      "SELECT xmin::text AS version FROM broker.broker_connections WHERE id=$1",
      [connection],
    )
  ).rows;
  return {
    owner,
    connection,
    account,
    accountVersion: accountVersion.version,
    rows,
  };
}

// ---------------------------------------------------------------------------
// plan generation
// ---------------------------------------------------------------------------

function nativePlan(state) {
  const at = new Date().toISOString();
  const publicRows = state.rows.map(
    ({ __settlementIndex, __trade, ...rest }) => rest,
  );
  const candidates = publicRows
    .filter((r) => r.reason === "EXACT_PROOF_CANDIDATE")
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  const plan = {
    schema: 5,
    readOnly: true,
    cohort: publicRows.length,
    rows: publicRows,
    accounts: [
      {
        connectionId: state.connection,
        accountIdentitySha256: hash(
          ACCOUNT_FIELDS.map((k) => state.account[k]),
        ),
        cohort: publicRows.length,
        verified: true,
        openPositions: 0,
        workingOrders: 0,
        completeWindows: 1,
        incompleteWindows: 0,
        finalSnapshotAt: at,
      },
    ],
    completedAt: at,
    currentIdentityAndVersionsVerifiedAt: at,
    currentIdentityAndVersionsVerifiedCount: candidates.length,
    planSha256: hash(candidates),
  };
  return plan;
}

function settlementPlan(state) {
  const now = Date.now();
  const rows = state.rows
    .filter((r) => r.__settlementIndex !== undefined)
    .map((r, i) => {
      const shift = r.__settlementIndex * 10;
      const entry = {
        positionId: 500000 + shift,
        orderId: 500100 + shift,
        dealId: 600000 + shift,
        symbolId: 30,
        tradeSide: 1,
        volume: 1000000,
        filledVolume: 1000000,
        dealStatus: 2,
        executionPrice: 1.1,
        executionTimestamp: r.__trade.openedAt,
        commission: -7,
        moneyDigits: 2,
      };
      const close = {
        ...entry,
        orderId: 500140 + shift,
        dealId: 600040 + shift,
        tradeSide: 2,
        executionPrice: 1.2,
        executionTimestamp: r.__trade.localClosedAt - 1000,
        commission: -13,
        closePositionDetail: {
          closedVolume: 1000000,
          entryPrice: 1.1,
          grossProfit: 200,
          commission: -20,
          swap: -10,
          moneyDigits: 2,
          pnlConversionFee: 0,
        },
      };
      const opening = {
        positionId: 500000 + shift,
        orderId: 500100 + shift,
        orderStatus: 2,
        orderType: 1,
        executedVolume: 1000000,
        executionPrice: 1.1,
        tradeData: { symbolId: 30, tradeSide: 1 },
      };
      return {
        tradeId: r.__trade.tradeId,
        tradeVersion: r.__trade.tradeVersion,
        connectionId: state.connection,
        accountVersion: state.accountVersion,
        accountId: "1234",
        currency: "USD",
        instrument: "EURUSD",
        providerInstrument: "EURUSD",
        symbolLotSizeCents: 10000000,
        snapshotAt: now - 50,
        openPositions: 0,
        workingOrders: 0,
        anchor: {
          positionId: 500000 + shift,
          openingOrderId: 500100 + shift,
          symbolId: 30,
          openingSide: 1,
          volumeCents: 1000000,
          entryPrice: "1.1",
          observedAt: now - 40,
          localClosedAt: r.__trade.localClosedAt,
          economics: {
            exitPrice: null,
            realisedPnl: null,
            commission: null,
            swap: null,
          },
        },
        localOpenedAt: r.__trade.openedAt,
        historyFrom: r.__trade.openedAt - 60000,
        historyTo: now - 100,
        dealPage: {
          payloadType: 2180,
          payload: {
            ctidTraderAccountId: 1234,
            hasMore: false,
            deal: [entry, close],
          },
        },
        orderPage: {
          payloadType: 2184,
          payload: {
            ctidTraderAccountId: 1234,
            hasMore: false,
            order: [
              { ...opening, utcLastUpdateTimestamp: r.__trade.openedAt },
              {
                ...opening,
                orderId: 500140 + shift,
                orderType: 4,
                closingOrder: true,
                executionPrice: 1.2,
                tradeData: { symbolId: 30, tradeSide: 2 },
                utcLastUpdateTimestamp: r.__trade.localClosedAt - 1000,
              },
            ],
          },
        },
      };
    });
  return { schema: 1, ownerId: state.owner, completedAt: now, rows };
}

function writePlans(workdir, state) {
  const planDir = path.join(workdir, "plans");
  ensureDir(planDir, 0o700);
  for (const name of fs.readdirSync(planDir)) {
    if (
      name.startsWith("native-demo-maintenance-plan-") ||
      name.startsWith("historical-settlement-plan-")
    )
      fs.rmSync(path.join(planDir, name));
  }
  const stamp = Date.now();
  writePrivate(
    path.join(planDir, `native-demo-maintenance-plan-${stamp}.json`),
    JSON.stringify(nativePlan(state), null, 2) + "\n",
  );
  writePrivate(
    path.join(planDir, `historical-settlement-plan-${stamp}.json`),
    JSON.stringify(settlementPlan(state), null, 2) + "\n",
  );
  return planDir;
}

// ---------------------------------------------------------------------------
// simulated environment files
// ---------------------------------------------------------------------------

function dumpFile(workdir, sizeBytes) {
  const file = path.join(workdir, "backup.dump");
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return file;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(sizeBytes);
    crypto.randomFillSync(buffer);
    fs.writeSync(fd, buffer);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

function dumpEvidence(dump) {
  // One descriptor binds identity, size and digest of the same bytes.
  const fd = fs.openSync(dump, "r");
  try {
    const stat = fs.fstatSync(fd);
    const h = crypto.createHash("sha256");
    const buffer = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      h.update(buffer.subarray(0, n));
    }
    return { sha256: h.digest("hex"), sizeBytes: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function backupManifest(workdir, dir, completedAt, database = FIXTURE_DB) {
  ensureDir(dir, 0o700);
  const dump = dumpFile(workdir, 4096);
  const evidence = dumpEvidence(dump);
  const manifest = {
    schema: 1,
    database,
    dumpPath: dump,
    dumpSha256: evidence.sha256,
    dumpSizeBytes: evidence.sizeBytes,
    completedAt: new Date(completedAt).toISOString(),
    migrationCount: 86,
    migrationDigest: "d".repeat(64),
    operatorLabel: "rehearsal-operator",
    // Recording happens after the dump completes: never in the future.
    recordedAt: new Date(completedAt + 1000).toISOString(),
  };
  writePrivate(
    path.join(dir, "backup-" + String(completedAt).slice(-8) + ".json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}

const STOPPED_WORKERS = [
  "irexpro-api-staging",
  "irexpro-ai-staging",
  "irexpro-web-staging",
  "irexpro-admin-staging",
].map((name) => ({ name, pm2_env: { status: "stopped" } }));

function writeEnvironmentFiles(workdir) {
  writePrivate(
    path.join(workdir, "process-state.json"),
    JSON.stringify(STOPPED_WORKERS, null, 2) + "\n",
  );
  writePrivate(
    path.join(workdir, "process-state-running.json"),
    JSON.stringify(
      [
        ...STOPPED_WORKERS.slice(0, 3),
        { name: "irexpro-admin-staging", pm2_env: { status: "online" } },
      ],
      null,
      2,
    ) + "\n",
  );
  writePrivate(
    path.join(workdir, "ingress-state.json"),
    JSON.stringify(
      {
        api: { status: "connection_refused" },
        web: { status: "maintenance" },
        admin: { status: "http", httpStatus: 503 },
        ai: { status: "connection_refused" },
      },
      null,
      2,
    ) + "\n",
  );
  writePrivate(
    path.join(workdir, "health-probes.json"),
    JSON.stringify(
      Object.fromEntries(
        ["apiLive", "apiReady", "web", "admin", "ai"].map((s) => [
          s,
          { status: "http", httpStatus: 200 },
        ]),
      ),
      null,
      2,
    ) + "\n",
  );
}

function writeReleases(workdir, shas) {
  const releases = path.join(workdir, "releases");
  for (const sha of shas) {
    const evidence = path.join(releases, sha, "release-evidence");
    ensureDir(evidence, 0o700);
    const installation = path.join(evidence, "INSTALLATION.json");
    if (!fs.existsSync(installation))
      writePrivate(
        installation,
        JSON.stringify(
          {
            sourceSha: sha,
            runId: HOSTED_RUN_ID,
            status: "AUTHENTICATED_STAGED_NOT_ACTIVATED",
            artifacts: {},
            targetAbi: { node: "22.23.5", python: "3.11.13" },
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
    // Hosted packaged layout: api/dist markers, launch plan and the
    // authenticated maintenance bundle (same file set the real candidate
    // ships, digest-inventoried).
    const release = path.join(releases, sha);
    ensureDir(path.join(release, "api", "maintenance"), 0o700);
    for (const dir of [
      "api/node_modules",
      "api/dist/database/migrations",
      "web/apps/web",
      "admin/apps/admin",
      "ai/app",
    ])
      ensureDir(path.join(release, dir), 0o700);
    for (const probe of [
      "api/package.json",
      "api/dist/main.js",
      "api/dist/database/data-source.js",
      "web/apps/web/server.js",
      "admin/apps/admin/server.js",
      "ai/app/main.py",
    ]) {
      const target = path.join(release, probe);
      if (!fs.existsSync(target)) writePrivate(target, "fixture\n");
    }
    const inventory = MAINTENANCE_BUNDLE.map((name) => ({
      name,
      sha256: crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(__dirname, name)))
        .digest("hex"),
    }));
    for (const entry of inventory) {
      const target = path.join(release, "api", "maintenance", entry.name);
      if (!fs.existsSync(target))
        fs.copyFileSync(path.join(__dirname, entry.name), target);
      fs.chmodSync(target, 0o600);
    }
    writePrivate(
      path.join(release, "api", "maintenance", "MAINTENANCE_RUNTIME.json"),
      JSON.stringify(
        {
          sourceSha: sha,
          status: "MAINTENANCE_CODE_ONLY_NOT_ENABLED",
          entrypoints: MAINTENANCE_BUNDLE,
          files: inventory,
        },
        null,
        2,
      ) + "\n",
    );
    if (!fs.existsSync(path.join(release, "launch-plan.json")))
      writePrivate(
        path.join(release, "launch-plan.json"),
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
  }
  return releases;
}

function writeContexts(workdir, planDir, releases) {
  const base = {
    mode: "rehearsal",
    operatorLabel: "rehearsal-operator",
    approvedSha: APPROVED_SHA,
    hostedRunId: HOSTED_RUN_ID,
    auditDir: path.join(workdir, "audit"),
    backup: {
      manifestDir: path.join(workdir, "backup-manifests"),
      maxAgeMinutes: 240,
      expectedDatabase: FIXTURE_DB,
    },
    drain: {
      processStateFile: path.join(workdir, "process-state.json"),
      ingressStateFile: path.join(workdir, "ingress-state.json"),
    },
    adjudication: {
      planDir,
      expectedCandidates: 248,
      expectedExceptions: 10,
      expectedSettlements: 3,
    },
    migration: { expectedPending: [] },
    runtime: { releasesRoot: releases, predecessorSha: PREDECESSOR_SHA },
    health: { probeFile: path.join(workdir, "health-probes.json") },
    distRoot: path.join(apiRoot, "dist"),
  };
  writePrivate(
    path.join(workdir, "context.json"),
    JSON.stringify(base, null, 2) + "\n",
  );
  // Each negative case gets its own audit directory so its phase prefix can
  // be replayed without polluting the main rehearsal chain.
  writePrivate(
    path.join(workdir, "context-stale-backup.json"),
    JSON.stringify(
      {
        ...base,
        auditDir: path.join(workdir, "audit-neg-backup"),
        backup: {
          ...base.backup,
          manifestDir: path.join(workdir, "backup-manifests-stale"),
        },
      },
      null,
      2,
    ) + "\n",
  );
  writePrivate(
    path.join(workdir, "context-running-worker.json"),
    JSON.stringify(
      {
        ...base,
        auditDir: path.join(workdir, "audit-neg-drain"),
        drain: {
          ...base.drain,
          processStateFile: path.join(workdir, "process-state-running.json"),
        },
      },
      null,
      2,
    ) + "\n",
  );
  return base;
}

/**
 * Production-mode context for the disposable rehearsal of the REAL
 * production path: approvedSha bound to the current main revision (verified
 * again by the preverify phase via git ls-remote), activation evidence file
 * the "operator" writes between deliver-runtime and health-verify, and its
 * own audit chain directory.
 */
function writeProductionContext(workdir, planDir, releases, sha, hostedRunId) {
  const context = {
    mode: "production",
    operatorLabel: "rehearsal-production-operator",
    approvedSha: sha,
    hostedRunId,
    auditDir: path.join(workdir, "audit-prod"),
    backup: {
      manifestDir: path.join(workdir, "backup-manifests"),
      maxAgeMinutes: 240,
      expectedDatabase: FIXTURE_DB,
    },
    drain: {
      processStateFile: path.join(workdir, "process-state.json"),
      ingressStateFile: path.join(workdir, "ingress-state.json"),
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
      predecessorSha: PREDECESSOR_SHA,
      activationFile: path.join(workdir, "activation-evidence.json"),
    },
    health: { probeFile: path.join(workdir, "health-probes.json") },
    distRoot: path.join(apiRoot, "dist"),
  };
  const file = path.join(workdir, "context-prod.json");
  fs.writeFileSync(file, JSON.stringify(context, null, 2) + "\n", {
    mode: 0o600,
  });
  return context;
}

/**
 * Simulated runtime-cutover activation evidence: the record a production
 * operator captures when switching the supervised services onto the staged
 * authenticated release. activatedAt is the capture moment, so the workflow
 * must invoke this between the deliver-runtime and health-verify phases for
 * the fence-release ordering proof to hold.
 */
function writeActivationEvidence(workdir, sha, hostedRunId) {
  const releases = path.join(workdir, "releases");
  // Working directories EXACTLY as the release launch plan defines them
  // (api, web/apps/web, admin/apps/admin, ai) plus a live process id: the
  // production fence release resolves the exact runtime identity, never a
  // heuristic path segment.
  const serviceCwd = {
    api: path.join(releases, sha, "api"),
    web: path.join(releases, sha, "web", "apps", "web"),
    admin: path.join(releases, sha, "admin", "apps", "admin"),
    ai: path.join(releases, sha, "ai"),
  };
  const record = {
    sourceSha: sha,
    runId: hostedRunId,
    activatedAt: new Date().toISOString(),
    services: Object.fromEntries(
      PRODUCTION_SHAPE_SERVICES.map((name) => [
        name,
        {
          status: "online",
          cwd: serviceCwd[name],
          pid: process.pid,
          // Machine-captured executable identity EXACTLY as production
          // supervision renders it: release executables for api/web/admin,
          // the contract-pinned system interpreter for ai (the ai service's
          // process executable is never inside the release).
          execPath:
            name === "ai"
              ? "/usr/bin/python3.11"
              : path.join(
                  serviceCwd[name],
                  name === "api" ? "dist/main.js" : "server.js",
                ),
        },
      ]),
    ),
  };
  const file = path.join(workdir, "activation-evidence.json");
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", {
    mode: 0o600,
  });
  return record;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateFile = path.join(args.workdir, "fixture-state.json");
  if (args.refreshPlans) {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const planDir = writePlans(args.workdir, state);
    process.stdout.write("PLANS_REFRESHED " + planDir + "\n");
    return;
  }
  const hostedRunId = Number(args.hostedRunId ?? HOSTED_RUN_ID);
  if (args.writeActivationEvidence) {
    const record = writeActivationEvidence(
      args.workdir,
      args.productionContextSha,
      hostedRunId,
    );
    process.stdout.write(
      "ACTIVATION_EVIDENCE_READY " +
        JSON.stringify({ sourceSha: record.sourceSha, runId: record.runId }) +
        "\n",
    );
    return;
  }
  ensureDir(args.workdir, 0o700);
  const client = await connect();
  let state;
  try {
    await seedDatabase(
      client,
      args.reseed || Boolean(args.productionContextSha),
    );
    state = await seedCohort(client, {});
  } finally {
    await client.end();
  }
  fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
  backupManifest(
    args.workdir,
    path.join(args.workdir, "backup-manifests"),
    Date.now(),
  );
  backupManifest(
    args.workdir,
    path.join(args.workdir, "backup-manifests-stale"),
    Date.now() - 3 * 24 * 60 * 60000,
  );
  writeEnvironmentFiles(args.workdir);
  const shas = [APPROVED_SHA, PREDECESSOR_SHA];
  if (args.productionContextSha) shas.push(args.productionContextSha);
  const releases = writeReleases(args.workdir, shas);
  const planDir = writePlans(args.workdir, state);
  writeContexts(args.workdir, planDir, releases);
  if (args.productionContextSha)
    writeProductionContext(
      args.workdir,
      planDir,
      releases,
      args.productionContextSha,
      hostedRunId,
    );
  process.stdout.write(
    "FIXTURE_READY " +
      JSON.stringify({
        database: FIXTURE_DB,
        unresolvedOrders: 258,
        candidates: 248,
        exceptions: 10,
        settlementTargets: 3,
        liveAccountPresent: true,
        productionContext: Boolean(args.productionContextSha),
      }) +
      "\n",
  );
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      "FIXTURE_FAILED " + String(error?.message ?? error) + "\n",
    );
    process.exitCode = 1;
  });
}

module.exports = {
  APPROVED_SHA,
  PREDECESSOR_SHA,
  FIXTURE_DB,
  HOSTED_RUN_ID,
  MAINTENANCE_BUNDLE,
  nativePlan,
  settlementPlan,
  seedDatabase,
  seedCohort,
  backupManifest,
  writeEnvironmentFiles,
  writePlans,
  writePrivate,
  ensureDir,
  connect,
};
