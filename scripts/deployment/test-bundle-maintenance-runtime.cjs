"use strict";

// Regression coverage for the authenticated maintenance runtime bundle: the
// packaged api/ tree must carry the exact tracked maintenance scripts with a
// digest inventory, resolve every external dependency from its OWN
// node_modules, and refuse tampering, extra files, symlinks and missing
// dependencies. Pure static checks; no maintenance phase ever executes here.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const here = path.dirname(__filename);
const m = require(path.join(here, "bundle-maintenance-runtime.cjs"));

function apiFixture(withDeps = true) {
  const api = fs.mkdtempSync(path.join(os.tmpdir(), "irexpro-maint-"));
  fs.mkdirSync(path.join(api, "dist", "database"), { recursive: true });
  fs.writeFileSync(
    path.join(api, "package.json"),
    JSON.stringify({ name: "@irexpro/api" }),
  );
  fs.writeFileSync(path.join(api, "dist", "database", "data-source.js"), "");
  if (withDeps) {
    for (const name of ["pg", "typeorm", "dotenv", "@nestjs/config"]) {
      const dir = path.join(api, "node_modules", ...name.split("/"));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name, main: "index.js" }),
      );
      fs.writeFileSync(path.join(dir, "index.js"), "module.exports = {};\n");
    }
  }
  return api;
}

const HEAD = cp
  .execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: path.join(here, "..", ".."),
    encoding: "utf8",
  })
  .trim();

test("dependency scan covers require, createRequire and node_modules path forms", () => {
  const source = [
    'const fs = require("node:fs");',
    'const { Client } = req("pg");',
    'require(path.join(api, "node_modules/dotenv"))',
    'require("./maintenance-verify.cjs")',
    'const x = require(path.join(apiRoot, "node_modules/typeorm"));',
  ].join("\n");
  assert.deepEqual(m.dependencies(source).sort(), [
    "./maintenance-verify.cjs",
    "dotenv",
    "node:fs",
    "pg",
    "typeorm",
  ]);
});

test("discover refuses unapproved external imports", () => {
  assert.throws(
    () => m.discover(() => 'const x = require("aws-sdk");'),
    /unapproved maintenance import/,
  );
});

test("assemble from the exact tracked revision produces a digest inventory", () => {
  const api = apiFixture();
  try {
    m.assemble(api, HEAD);
    const dir = path.join(api, "maintenance");
    for (const entry of m.ENTRIES)
      assert.ok(fs.statSync(path.join(dir, entry)).isFile(), entry);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(api, "maintenance", "MAINTENANCE_RUNTIME.json"),
        "utf8",
      ),
    );
    assert.equal(manifest.sourceSha, HEAD);
    assert.equal(manifest.status, "MAINTENANCE_CODE_ONLY_NOT_ENABLED");
    assert.equal(manifest.entrypoints.length, m.ENTRIES.length);
    assert.deepEqual(
      manifest.files.map((f) => f.name).sort(),
      fs
        .readdirSync(dir)
        .filter((name) => name !== "MAINTENANCE_RUNTIME.json")
        .sort(),
    );
    // Re-assembly is refused: the bundle is written exactly once.
    assert.throws(() => m.assemble(api, HEAD), /already present/);
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});

test("verify passes on the assembled bundle and closes over the packaged runtime", () => {
  const api = apiFixture();
  try {
    m.assemble(api, HEAD);
    m.verify(api, HEAD);
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});

test("verify refuses a tampered maintenance script", () => {
  const api = apiFixture();
  try {
    m.assemble(api, HEAD);
    fs.appendFileSync(
      path.join(api, "maintenance", "maintenance-verify.cjs"),
      "\n// tampered\n",
    );
    assert.throws(() => m.verify(api, HEAD), /maintenance manifest mismatch/);
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});

test("verify refuses a missing runtime dependency", () => {
  const api = apiFixture(false);
  try {
    m.assemble(api, HEAD);
    assert.throws(() => m.verify(api, HEAD));
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});

test("verify refuses an unexpected extra file in the bundle", () => {
  const api = apiFixture();
  try {
    m.assemble(api, HEAD);
    fs.writeFileSync(
      path.join(api, "maintenance", "rogue.cjs"),
      "module.exports = 1;\n",
    );
    assert.throws(() => m.verify(api, HEAD), /unexpected maintenance file/);
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});

test("verify refuses a symlinked maintenance script", () => {
  const api = apiFixture();
  try {
    m.assemble(api, HEAD);
    const target = path.join(api, "maintenance", "maintenance-verify.cjs");
    const real = fs.readFileSync(target, "utf8");
    fs.rmSync(target);
    fs.writeFileSync(path.join(api, "maintenance", "real-target.cjs"), real);
    fs.symlinkSync(path.join(api, "maintenance", "real-target.cjs"), target);
    assert.throws(
      () => m.verify(api, HEAD),
      /unsafe packaged maintenance file|unexpected maintenance file|maintenance manifest mismatch/,
    );
  } finally {
    fs.rmSync(api, { recursive: true, force: true });
  }
});
