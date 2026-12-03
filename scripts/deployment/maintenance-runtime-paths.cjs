"use strict";

// Shared source-of-truth for resolving the API runtime root and the private
// configuration from BOTH supported maintenance layouts:
//
//   1. repository source checkout (rehearsal / development):
//        <repo>/apps/api/{dist,node_modules,package.json,.env}
//      scripts live in <repo>/scripts/deployment/
//
//   2. authenticated hosted runtime package (production):
//        <releases>/<sha>/api/{dist,node_modules,package.json}
//      maintenance scripts live in <releases>/<sha>/api/maintenance/
//      (authenticated by MAINTENANCE_RUNTIME.json; no .env is ever packaged)
//
// Resolution order (first match wins, all fail closed):
//   IREXPRO_API_ROOT   explicit absolute API root (fixtures and rehearsals)
//   STAGING_ROOT       repository root containing apps/api
//   packaged layout    <parent of this module> is an @irexpro/api root
//   repository layout  <grandparent of this module>/apps/api
//
// Private configuration (DB credentials, broker encryption material) is NEVER
// packaged. It is loaded from IREXPRO_PRIVATE_CONFIG (operator-managed file,
// owner-only) or, in a source checkout only, from apps/api/.env. DB_* process
// environment variables always win for the database connection, which is how
// every disposable rehearsal provides its fixture database.

const fs = require("node:fs");
const path = require("node:path");

const MODULE_DIR = __dirname;

const O_RDONLY_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Read a regular file with the symlink refusal, regular-file check and the
 * content bound to ONE open file descriptor: the path cannot be swapped
 * between the check and the read (TOCTOU-safe).
 */
function readBoundFile(file) {
  const fd = fs.openSync(file, O_RDONLY_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("NOT_A_REGULAR_FILE");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** fd-bound existence probe for a required regular file. */
function isBoundRegularFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY_NOFOLLOW);
    return fs.fstatSync(fd).isFile();
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function isApiRoot(candidate) {
  try {
    const root = path.resolve(candidate);
    if (!fs.statSync(root).isDirectory()) return null;
    const pkg = JSON.parse(readBoundFile(path.join(root, "package.json")));
    if (pkg.name !== "@irexpro/api") return null;
    if (
      !isBoundRegularFile(path.join(root, "dist", "database", "data-source.js"))
    )
      return null;
    return root;
  } catch {
    return null;
  }
}

function resolveApiRoot(env) {
  if (env.IREXPRO_API_ROOT) {
    const explicit = isApiRoot(env.IREXPRO_API_ROOT);
    if (!explicit) throw new Error("IREXPRO_API_ROOT_NOT_AN_API_RUNTIME");
    return explicit;
  }
  if (env.STAGING_ROOT) {
    const staged = isApiRoot(
      path.join(path.resolve(env.STAGING_ROOT), "apps/api"),
    );
    if (!staged) throw new Error("STAGING_ROOT_HAS_NO_APPS_API_RUNTIME");
    return staged;
  }
  // Packaged hosted runtime: this module sits in <release>/api/maintenance.
  const packaged = isApiRoot(path.join(MODULE_DIR, ".."));
  if (packaged) return packaged;
  // Repository checkout: this module sits in <repo>/scripts/deployment.
  const checkout = isApiRoot(path.join(MODULE_DIR, "..", "..", "apps", "api"));
  if (checkout) return checkout;
  throw new Error("API_RUNTIME_ROOT_NOT_RESOLVED");
}

function resolveLayout(apiRoot) {
  // <repo>/apps/api  -> repository-checkout
  // <release>/api    -> packaged-runtime
  return path.basename(path.dirname(path.resolve(apiRoot))) === "apps"
    ? "repository-checkout"
    : "packaged-runtime";
}

function readPrivateEnvFile(file) {
  const resolved = path.resolve(file);
  // One open (O_NOFOLLOW) binds the symlink refusal, the owner-only mode
  // check and the content to the same inode.
  const fd = fs.openSync(resolved, O_RDONLY_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("PRIVATE_CONFIG_NOT_REGULAR_FILE");
    if (stat.mode & 0o077) throw new Error("PRIVATE_CONFIG_NOT_OWNER_ONLY");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Parse a dotenv-format string without third-party code, preserving the
 * semantics the planners relied on (KEY=VALUE, quotes, # comments).
 */
function parseDotenv(source) {
  const parsed = {};
  for (const rawLine of String(source).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    )
      value = value.slice(1, -1);
    parsed[match[1]] = value;
  }
  return parsed;
}

const DB_KEYS = [
  "DB_HOST",
  "DB_PORT",
  "DB_NAME",
  "DB_USER",
  "DB_PASSWORD",
  "DB_SSL",
];

/**
 * Load the private configuration for maintenance execution. Precedence for
 * the database connection: DB_* process environment, then the private file.
 * Non-DB keys (BROKER_ENCRYPTION_KEY, CTRADER_*, VPS_*) come from the file
 * only; the packaged runtime never contains them.
 */
function loadPrivateEnvironment(apiRoot, env) {
  const root = path.resolve(apiRoot);
  let fileEnv = {};
  if (env.IREXPRO_PRIVATE_CONFIG) {
    fileEnv = parseDotenv(readPrivateEnvFile(env.IREXPRO_PRIVATE_CONFIG));
  } else {
    const checkoutEnv = path.join(root, ".env");
    // Only a source checkout may carry a colocated .env; the packaged
    // runtime must be pointed at the operator-managed private file.
    if (fs.existsSync(checkoutEnv))
      fileEnv = parseDotenv(readPrivateEnvFile(checkoutEnv));
    else {
      const missing = ["DB_HOST", "DB_NAME", "DB_USER"].filter((k) => !env[k]);
      if (missing.length)
        throw new Error(
          "PRIVATE_CONFIGURATION_REQUIRED: set IREXPRO_PRIVATE_CONFIG or DB_* environment variables",
        );
    }
  }
  const merged = { ...fileEnv };
  for (const key of DB_KEYS) if (env[key] !== undefined) merged[key] = env[key];
  for (const key of ["DB_HOST", "DB_NAME", "DB_USER"])
    if (!merged[key]) throw new Error("PRIVATE_CONFIG_MISSING_" + key);
  return merged;
}

/** pg-Client-shaped connection config from the private environment. */
function databaseConfig(apiRoot, env) {
  const conf = loadPrivateEnvironment(apiRoot, env);
  return {
    host: conf.DB_HOST,
    port: Number(conf.DB_PORT || 5432),
    database: conf.DB_NAME,
    user: conf.DB_USER,
    password: conf.DB_PASSWORD,
    ssl: conf.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
  };
}

function selfTest() {
  const assert = require("node:assert/strict");
  const os = require("node:os");
  // parseDotenv semantics
  const parsed = parseDotenv(
    "A=1\nB=\"two words\"\n# comment\nC='x'\ninvalid\n",
  );
  assert.deepEqual(parsed, { A: "1", B: "two words", C: "x" });
  // packaged layout detection via a synthetic api root
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "irexpro-paths-"));
  try {
    const release = path.join(tmp, "release");
    const api = path.join(release, "api");
    fs.mkdirSync(path.join(api, "dist", "database"), { recursive: true });
    fs.mkdirSync(path.join(api, "maintenance"));
    fs.writeFileSync(
      path.join(api, "package.json"),
      JSON.stringify({ name: "@irexpro/api" }),
    );
    fs.writeFileSync(path.join(api, "dist", "database", "data-source.js"), "");
    fs.writeFileSync(path.join(api, "maintenance", "x.cjs"), "");
    const resolved = resolveApiRoot({ IREXPRO_API_ROOT: api });
    assert.equal(resolved, api);
    assert.throws(() => resolveApiRoot({ IREXPRO_API_ROOT: tmp }));
    assert.throws(() => resolveApiRoot({ STAGING_ROOT: tmp }));
    // DB_* environment only (packaged runtime without any private file)
    process.env.IREXPRO_API_ROOT = api;
    delete process.env.IREXPRO_PRIVATE_CONFIG;
    const conf = databaseConfig(api, {
      DB_HOST: "localhost",
      DB_PORT: "5433",
      DB_NAME: "fixture",
      DB_USER: "u",
      DB_PASSWORD: "p",
    });
    assert.deepEqual(
      { ...conf, ssl: Boolean(conf.ssl) },
      {
        host: "localhost",
        port: 5433,
        database: "fixture",
        user: "u",
        password: "p",
        ssl: false,
      },
    );
    // private file precedence and owner-only enforcement
    const privateFile = path.join(tmp, "private.env");
    fs.writeFileSync(
      privateFile,
      "DB_HOST=db.example\nDB_NAME=prod\nDB_USER=op\nBROKER_ENCRYPTION_KEY=k\n",
      { mode: 0o600 },
    );
    const fromFile = loadPrivateEnvironment(api, {
      IREXPRO_PRIVATE_CONFIG: privateFile,
      DB_PORT: "6543",
    });
    assert.equal(fromFile.DB_HOST, "db.example");
    assert.equal(fromFile.DB_PORT, "6543");
    assert.equal(fromFile.BROKER_ENCRYPTION_KEY, "k");
    fs.chmodSync(privateFile, 0o644);
    assert.throws(() =>
      loadPrivateEnvironment(api, { IREXPRO_PRIVATE_CONFIG: privateFile }),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    delete process.env.IREXPRO_API_ROOT;
  }
  process.stdout.write("maintenance-runtime-paths self-test OK\n");
}

module.exports = {
  resolveApiRoot,
  resolveLayout,
  parseDotenv,
  loadPrivateEnvironment,
  databaseConfig,
  selfTest,
};

if (require.main === module) selfTest();
