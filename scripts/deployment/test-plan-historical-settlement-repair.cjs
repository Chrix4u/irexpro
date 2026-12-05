"use strict";

// Planner-level regression tests for the historical settlement planner's
// credential bundle contract and opening-evidence decision logic.
//
// Pure synthetic assertions only: no database, no network, no broker, no
// private configuration and NO production secrets — every credential below
// is synthetic. The AES-256-GCM parameters mirror the pinned
// CredentialEncryptionService contract (aes-256-gcm, 12-byte IV, 32-byte key
// taken from the first KEY_LENGTH characters of BROKER_ENCRYPTION_KEY); the
// round-trip through the REAL compiled service runs in
// test-production-maintenance-rehearsal.cjs against the rebuilt dist.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  credentialDecryptBundle,
  requiresCompleteOpeningDealProof,
} = require("./historical-settlement-planner-contract.cjs");

// Same constants the service pins (credential-encryption.service.ts):
// ALGORITHM aes-256-gcm, IV_LENGTH 12, KEY_LENGTH 32.
const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const KEY_LENGTH = 32;
const syntheticKey = "k".repeat(48); // synthetic — never a production key
const key = Buffer.from(syntheticKey.slice(0, KEY_LENGTH), "utf8");

function encryptSyntheticCredentials(value) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    encrypted_credentials: ciphertext.toString("hex"),
    credential_iv: iv.toString("hex"),
    credential_tag: cipher.getAuthTag().toString("hex"),
    encryption_key_id: "env-key-v1",
  };
}

test("credentialDecryptBundle maps the cohort row onto the decrypt() contract", () => {
  const row = {
    encrypted_credentials: "ab",
    credential_iv: "cd",
    credential_tag: "ef",
    encryption_key_id: "env-key-v2",
  };
  assert.deepEqual(credentialDecryptBundle(row), {
    ciphertext: "ab",
    iv: "cd",
    tag: "ef",
    keyId: "env-key-v2",
  });
  // Exact property set: the inherited defect passed encryptedCredentials /
  // authTag, which decrypt() reads as undefined ciphertext / tag.
  assert.deepEqual(Object.keys(credentialDecryptBundle(row)).sort(), [
    "ciphertext",
    "iv",
    "keyId",
    "tag",
  ]);
  // A missing key id falls back exactly like the working native DEMO
  // reconciliation planner (plan-native-demo-order-repair.cjs).
  assert.equal(
    credentialDecryptBundle({ ...row, encryption_key_id: null }).keyId,
    "env-key-v1",
  );
  assert.equal(
    credentialDecryptBundle({ ...row, encryption_key_id: "" }).keyId,
    "env-key-v1",
  );
});

test("the planner bundle round-trips synthetic credentials through AES-256-GCM", () => {
  const syntheticCredentials = {
    accessToken: "synthetic-access-token",
    refreshToken: "synthetic-refresh-token",
    accountId: "300200901",
    expiresAt: 1790000000000,
  };
  const row = encryptSyntheticCredentials(syntheticCredentials);
  const bundle = credentialDecryptBundle(row);
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(bundle.iv, "hex"),
  );
  decipher.setAuthTag(Buffer.from(bundle.tag, "hex"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(bundle.ciphertext, "hex")),
    decipher.final(),
  ]);
  assert.deepEqual(
    JSON.parse(plaintext.toString("utf8")),
    syntheticCredentials,
  );
});

test("the inherited encryptedCredentials/authTag mapping cannot decrypt (defect pinned)", () => {
  const row = encryptSyntheticCredentials({ accessToken: "synthetic" });
  const inheritedDefect = {
    encryptedCredentials: row.encrypted_credentials,
    iv: row.credential_iv,
    authTag: row.credential_tag,
    keyId: row.encryption_key_id,
  };
  // decrypt() reads bundle.ciphertext / bundle.tag — both undefined here,
  // exactly the fail-closed DECRYPTION_FAILED the inherited defect produced.
  assert.equal(inheritedDefect.ciphertext, undefined);
  assert.equal(inheritedDefect.tag, undefined);
  assert.throws(
    () => Buffer.from(inheritedDefect.ciphertext, "hex"),
    TypeError,
  );
  assert.throws(() => Buffer.from(inheritedDefect.tag, "hex"), TypeError);
});

test("a retained local position id never needs the complete opening-deal history request", () => {
  // Retained-id (EURUSD-shaped) recovery: the opening evidence is proven
  // from the strictly position-scoped authenticated pages, so a previously
  // refused complete opening-deal history request can neither block the
  // target nor weaken any proof requirement.
  assert.equal(requiresCompleteOpeningDealProof("300200101"), false);
  assert.equal(requiresCompleteOpeningDealProof("1"), false);
  // Missing local position id: the complete native opening-deal page proof
  // (getDemoOpeningPositionRef) is REQUIRED, and an unproven or refused page
  // fails the target (OPENING_POSITION_ID_UNPROVEN) — never guessed.
  assert.equal(requiresCompleteOpeningDealProof(null), true);
  assert.equal(requiresCompleteOpeningDealProof(""), true);
  assert.equal(requiresCompleteOpeningDealProof(undefined), true);
});

test("the planner still stops at its private-directory gate when required", () => {
  // Requiring the planner without IREXPRO_SETTLEMENT_PLAN_DIR must refuse
  // before any database, broker or credential work — unchanged fail-closed
  // load behaviour of the read-only plan producer. A synthetic minimal API
  // runtime root (package.json "@irexpro/api" + dist/database/data-source.js,
  // exactly what maintenance-runtime-paths.isApiRoot accepts) makes the
  // refusal deterministic in EVERY environment, including a bare CI checkout
  // where no installed API runtime exists (that would otherwise refuse even
  // earlier with API_RUNTIME_ROOT_NOT_RESOLVED).
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planner-gate-"));
  const apiRoot = path.join(root, "apps", "api");
  fs.mkdirSync(path.join(apiRoot, "dist", "database"), { recursive: true });
  fs.writeFileSync(
    path.join(apiRoot, "package.json"),
    JSON.stringify({ name: "@irexpro/api" }) + "\n",
  );
  fs.writeFileSync(
    path.join(apiRoot, "dist", "database", "data-source.js"),
    "// synthetic api runtime marker\n",
  );
  const previous = process.env.IREXPRO_API_ROOT;
  process.env.IREXPRO_API_ROOT = apiRoot;
  try {
    assert.throws(
      () => require("./plan-historical-settlement-repair.cjs"),
      /PRIVATE_PLAN_DIRECTORY_REQUIRED/,
    );
  } finally {
    if (previous === undefined) delete process.env.IREXPRO_API_ROOT;
    else process.env.IREXPRO_API_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
