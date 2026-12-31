"use strict";

// Copy only tracked maintenance-window code from the exact hosted revision
// into the packaged API runtime (api/maintenance/), with a digest inventory
// (MAINTENANCE_RUNTIME.json) so every staged release independently
// authenticates the exact maintenance scripts the operator will execute.
// Static dependency checks never execute a planner, never connect to a
// database and never read private configuration.
//
// This closes the hosted-integration defect where the operator template
// assumed a repository checkout (scripts/deployment + apps/api/dist) while
// the authenticated runtime ships only api/dist + api/node_modules: the
// maintenance scripts now travel WITH the release, resolved against the
// packaged layout by maintenance-runtime-paths.cjs.
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const crypto = require("node:crypto");
const { createRequire, isBuiltin } = require("node:module");

const ENTRIES = [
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
];
const FILE = /^[a-z0-9][a-z0-9-]*\.(cjs|py)$/;
// External packages the maintenance code resolves from the packaged api
// runtime's own node_modules (never from a repository checkout).
const ALLOWED_EXTERNAL = new Set(["pg", "typeorm", "dotenv", "@nestjs/config"]);

function dependencies(source) {
  const refs = new Set();
  // Both require("x") and createRequire-based req("x") literals.
  for (const m of source.matchAll(
    /\b(?:require|req)\(\s*(['"])([^'"]+)\1\s*\)/g,
  ))
    refs.add(m[2]);
  // require(path.join(<apiRoot expr>, "node_modules/NAME")) patterns used by
  // the orchestrator's module resolution.
  for (const m of source.matchAll(
    /node_modules([\\/])([A-Za-z@][A-Za-z0-9_.\-]*(?:[\\/][A-Za-z0-9_.\-]+)?)/g,
  ))
    refs.add(m[2].replace(/\\/g, "/"));
  for (const m of source.matchAll(
    /\bpath\.(?:join|resolve)\(\s*__dirname\s*,\s*(['"])([^'"]+)\1\s*\)/g,
  )) {
    if (m[2].endsWith(".cjs")) refs.add("./" + m[2]);
  }
  return [...refs];
}

function inside(root, file) {
  return file === root || file.startsWith(root + path.sep);
}

function regular(root, file) {
  const st = fs.lstatSync(file);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    !inside(root, fs.realpathSync(file))
  ) {
    throw Error("unsafe packaged maintenance file");
  }
}

function discover(read, entries = ENTRIES) {
  const files = new Map(),
    refs = new Map();
  function visit(name) {
    if (!FILE.test(name)) throw Error("unexpected maintenance filename");
    if (files.has(name)) return;
    const source = read(name);
    if (typeof source !== "string" || !source.length)
      throw Error("empty maintenance source");
    files.set(name, source);
    const dependenciesForFile = dependencies(source);
    refs.set(name, dependenciesForFile);
    for (const dep of dependenciesForFile) {
      if (dep.startsWith("./")) {
        let local = dep.slice(2);
        if (!local.endsWith(".cjs") && !local.endsWith(".py")) local += ".cjs";
        visit(local);
      } else if (
        !isBuiltin(dep) &&
        !ALLOWED_EXTERNAL.has(dep) &&
        dep !== "../dist/config/database-tls"
      ) {
        throw Error("unapproved maintenance import: " + dep);
      }
    }
  }
  for (const entry of entries) visit(entry);
  return { files, refs };
}

function digest(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function inventory(sha, files) {
  return {
    sourceSha: sha,
    status: "MAINTENANCE_CODE_ONLY_NOT_ENABLED",
    entrypoints: ENTRIES,
    files: [...files]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, source]) => ({ name, sha256: digest(source) })),
  };
}

function validateSha(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error("full source SHA required");
}

function assemble(root, sha) {
  validateSha(sha);
  if (
    cp
      .execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" })
      .trim() !== sha
  )
    throw Error("checkout revision mismatch");
  const dir = path.join(root, "maintenance");
  if (fs.existsSync(dir)) throw Error("maintenance bundle already present");
  fs.mkdirSync(dir, { mode: 0o700 });
  const { files } = discover((name) => {
    const source = "scripts/deployment/" + name;
    const listing = cp.execFileSync("git", ["ls-tree", sha, "--", source], {
      encoding: "utf8",
    });
    if (!/^1006(44|755) blob [0-9a-f]{40}\t/.test(listing))
      throw Error("tracked regular maintenance script required: " + name);
    return cp.execFileSync("git", ["show", sha + ":" + source], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
  });
  for (const [name, source] of files)
    fs.writeFileSync(path.join(dir, name), source, { flag: "wx", mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, "MAINTENANCE_RUNTIME.json"),
    JSON.stringify(inventory(sha, files), null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

function verify(root, sha) {
  validateSha(sha);
  root = fs.realpathSync(root);
  const dir = path.join(root, "maintenance");
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir)
    throw Error("invalid packaged maintenance directory");
  const { files, refs } = discover((name) => {
    const target = path.join(dir, name);
    regular(root, target);
    return fs.readFileSync(target, "utf8");
  });
  const present = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".cjs") || name.endsWith(".py"))
    .sort();
  if (JSON.stringify(present) !== JSON.stringify([...files.keys()].sort()))
    throw Error("unexpected maintenance file");
  const manifest = path.join(dir, "MAINTENANCE_RUNTIME.json");
  regular(root, manifest);
  if (
    fs.readFileSync(manifest, "utf8") !==
    JSON.stringify(inventory(sha, files), null, 2) + "\n"
  )
    throw Error("maintenance manifest mismatch");
  const resolveApi = createRequire(path.join(root, "package.json")).resolve;
  for (const [name, imports] of refs) {
    const target = path.join(dir, name);
    if (name.endsWith(".py")) {
      cp.execFileSync("python3", ["-m", "py_compile", target], {
        stdio: "pipe",
      });
      continue;
    }
    cp.execFileSync(process.execPath, ["--check", target], { stdio: "pipe" });
    const resolve = createRequire(target).resolve;
    for (const dep of imports) {
      if (isBuiltin(dep)) continue;
      if (dep.startsWith("./")) {
        const resolved = fs.realpathSync(resolve(dep));
        if (!inside(dir, resolved))
          throw Error("maintenance local dependency escaped bundle");
        continue;
      }
      if (dep === "../dist/config/database-tls") continue;
      // The packaged runtime must satisfy every external dependency from its
      // OWN node_modules; a missing dependency fails closed here, before any
      // maintenance phase can run.
      const resolved = fs.realpathSync(resolveApi(dep));
      if (!inside(root, resolved))
        throw Error("maintenance dependency escaped runtime: " + dep);
    }
  }
  console.log(
    "Maintenance runtime static closure PASS: " +
      ENTRIES.length +
      " entrypoints, " +
      files.size +
      " tracked files; no maintenance phase executed",
  );
}

if (require.main === module) {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted"
  )
    throw Error("disposable hosted runner required");
  const [action, root, sha] = process.argv.slice(2);
  if (action === "assemble") assemble(root, sha);
  else if (action === "verify") verify(root, sha);
  else throw Error("expected assemble or verify");
}

module.exports = {
  ENTRIES,
  discover,
  dependencies,
  inventory,
  assemble,
  verify,
};
