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

test("a proven NULL-position candidate suppresses the broad request; a malformed proof never does", () => {
  // Round 2 (legacy NULL-position reference): the actual EURUSD-shaped
  // local record has external_position_id NULL while external_order_id
  // retains the broker POSITION reference, so the missing-id path applied.
  // The adapter's strictly position-scoped identity proof
  // (proveDemoPositionScopedIdentity) runs FIRST; a WELL-FORMED proof
  // (safe positive integers on BOTH native ids — exactly what the adapter
  // proof returns) suppresses the previously refused broad complete
  // opening-deal history request; a MALFORMED proof object never
  // suppresses it. Synthetic identifiers only.
  const {
    positionScopedProofCandidate,
    requiresCompleteOpeningDealProof,
  } = require("./historical-settlement-planner-contract.cjs");
  const proof = { positionId: 300200101, openingOrderId: 5001 };
  assert.equal(positionScopedProofCandidate(proof), true);
  assert.equal(requiresCompleteOpeningDealProof(null, proof), false);
  // No proof (or an unproven candidate): the missing-id path still
  // REQUIRES the complete opening-deal page proof and fails closed when
  // it is refused (OPENING_POSITION_ID_UNPROVEN).
  assert.equal(requiresCompleteOpeningDealProof(null, null), true);
  assert.equal(requiresCompleteOpeningDealProof(null, undefined), true);
  const malformed = [
    null,
    undefined,
    "proof",
    42,
    {},
    { positionId: 300200101 },
    { openingOrderId: 5001 },
    { positionId: 0, openingOrderId: 5001 },
    { positionId: -1, openingOrderId: 5001 },
    { positionId: 300200101, openingOrderId: 0 },
    { positionId: 300200101, openingOrderId: -5001 },
    { positionId: "300200101", openingOrderId: 5001 },
    { positionId: 300200101.5, openingOrderId: 5001 },
    { positionId: 300200101, openingOrderId: "5001" },
    { positionId: 300200101, openingOrderId: 5001.5 },
  ];
  for (const bad of malformed) {
    assert.equal(positionScopedProofCandidate(bad), false);
    assert.equal(requiresCompleteOpeningDealProof(null, bad), true);
  }
  // The retained-id path is unchanged: it never issues the broad request
  // regardless of any proof.
  assert.equal(requiresCompleteOpeningDealProof("300200101", null), false);
  assert.equal(requiresCompleteOpeningDealProof("300200101", proof), false);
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

test("linked order position hints are candidates only, and conflicts fail closed", () => {
  const { linkedPositionHint } = require("./historical-settlement-planner-contract.cjs");
  assert.equal(linkedPositionHint(null, []), null);
  assert.equal(linkedPositionHint(null, ["123", "123"]), "123");
  assert.equal(linkedPositionHint("123", ["123"]), "123");
  assert.throws(() => linkedPositionHint(null, ["123", "456"]), /POSITION_HINT_CONFLICT/);
  assert.throws(() => linkedPositionHint("123", ["456"]), /POSITION_HINT_CONFLICT/);
  for (const bad of ["0", "-1", "001", "1.5", "9007199254740992", null, 123]) {
    assert.throws(() => linkedPositionHint(null, [bad]), /POSITION_HINT_INVALID/);
  }
  assert.throws(() => linkedPositionHint(null, undefined), /POSITION_HINT_INVALID/);
  assert.equal(requiresCompleteOpeningDealProof(null, null), true);
});

test("linked position hints include filled orders without widening the pending settlement cohort", () => {
  // Source-level SQL contract: no production database, credential or broker access.
  const fs = require("node:fs");
  const path = require("node:path");
  const planner = fs.readFileSync(path.join(__dirname, "plan-historical-settlement-repair.cjs"), "utf8");
  const hint = planner.match(/ARRAY\(SELECT DISTINCT o\.provider_position_id([\s\S]*?)\) AS linked_position_hints/);
  assert.ok(hint, "position hint subquery missing");
  for (const condition of [
    "o.trade_id=t.id",
    "o.user_id=t.user_id",
    "o.broker_connection_id=t.broker_connection_id",
    "o.status IN ('FILLED', 'RECONCILIATION_PENDING')",
    "o.provider_position_id IS NOT NULL",
  ]) assert.ok(hint[1].includes(condition), "missing hint scope: " + condition);
  assert.match(planner, /AND EXISTS \(SELECT 1 FROM trading\.orders o\s+WHERE o\.trade_id=t\.id AND o\.user_id=t\.user_id\s+AND o\.broker_connection_id=t\.broker_connection_id\s+AND o\.status='RECONCILIATION_PENDING'\)/);
});
