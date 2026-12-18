'use strict';
/**
 * V2 immutable research baseline freeze (PI-0, directive 2026-11-28;
 * RH-9 generation succession 2026-11-28).
 *
 * The delivered V2 generation — P1 consolidation plus the E-10 evaluation
 * campaign at commit 559d4d06, with its honest negative after-cost results
 * and its frozen pre-registered challenger preset/policy — was preserved as
 * the immutable research baseline "V2-G1". This contract pins the SHA-256
 * of every core runnable artifact and refuses drift: later phases may ADD
 * artifacts but must never modify the frozen generation in place.
 *
 * V2-G2 succession (2026-11-28, directive item 9 — RH-9 completion): two
 * pinned artifacts were modified DELIBERATELY and with documented
 * provenance, as the sanitization completion requires: both carried
 * account-provenance-adjacent text/defaults tied to the original broker
 * evidence (the "broker-calibrated" cost-model label and the 50,000 USD
 * synthetic starting balance echoing the account's opening deposit).
 * `v2-paired-engine-simulator.cjs`: starting-balance default 50000 →
 * 100000 + comment relabeled to a frozen research cost model;
 * `v2-e10-campaign.cjs` (and the e10 run label): cost-model label
 * relabeled the same way. The E-10 results artifact
 * (`runs/v2-e10-campaign-20261128/e10-results.json`) is UNCHANGED from
 * V2-G1 (byte-intact, hash 50c7ef8b…) — the honest negative results of the
 * E-10 campaign remain the frozen record. Any FUTURE in-place change to
 * a pinned artifact still breaks verifyBaselineIntegrity()
 * (BASELINE_TAMPERED); baseline changes only happen as documented
 * generation successions like this one.
 *
 * Research-only authority; no production runtime changes; no LIVE
 * promotion; the freeze is a research-integrity guard, not a deployment
 * control.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

const BASELINE_GENERATION = Object.freeze({
  generationId: 'V2-G2',
  freezeCommit: '8e4ab72117855417f5b5245d24e692f6df40e788',
  frozenAt: '2026-11-28',
  description: 'V2-G1 successor generation after the RH-9 sanitization '
    + 'completion: identical engine/harness semantics; two pinned artifacts '
    + 'de-provenanced (broker-evidence-adjacent label and the 50000 starting-'
    + 'balance echo removed); the E-10 results artifact is byte-identical to '
    + 'V2-G1. The E-10 generation itself — honest negative after-cost '
    + 'results (challenger netR negative in every matrix cell), frozen pre-'
    + 'registered challenger preset/policy, no promoted arm, no broker-'
    + 'connected evaluation authority — is unchanged by the succession.',
  superseded: Object.freeze({
    generationId: 'V2-G1',
    freezeCommit: '559d4d06d8a6fa8b35e27b2e1058f9bd5ae7d638',
    frozenAt: '2026-11-28',
    description: 'V2 generation after P1 consolidation and the E-10 '
      + 'evaluation campaign: honest negative after-cost results (challenger '
      + 'netR negative in every matrix cell), frozen pre-registered challenger '
      + 'preset/policy, no promoted arm, no broker-connected evaluation '
      + 'authority.',
  }),
  succession: Object.freeze({
    directive: '2026-11-28 directive item 9 (RH-9 completion: removal of '
      + 'original broker financial values and statement provenance)',
    changedArtifacts: Object.freeze([
      Object.freeze({
        path: 'apps/api/scripts/research/v2-paired-engine-simulator.cjs',
        change: 'synthetic starting-balance default 50000 -> 100000 (removing '
          + 'the echo of the real account opening deposit) and cost-model '
          + 'comment relabeled from broker-calibrated to a frozen research '
          + 'cost model; no simulation semantics changed',
      }),
      Object.freeze({
        path: 'apps/api/scripts/research/v2-e10-campaign.cjs',
        change: 'cost-model label relabeled from broker-calibrated to a '
          + 'frozen research cost model (docblock and serialized label text); '
          + 'no campaign semantics changed',
      }),
    ]),
    unchangedArtifactsNote: 'v2-intelligence-engine.cjs, v2-engine-features.cjs, '
      + 'v2-offline-evaluation-harness.cjs and runs/v2-e10-campaign-20261128/'
      + 'e10-results.json are byte-identical to V2-G1 (e10-results hash '
      + '50c7ef8b… preserved); frozen hash-pinned artifacts were NOT '
      + 'regenerated.',
  }),
});

/** Pinned core runnable artifacts of V2-G1 (repo-root-relative paths). */
const BASELINE_FILES = Object.freeze([
  'apps/api/scripts/research/v2-intelligence-engine.cjs',
  'apps/api/scripts/research/v2-engine-features.cjs',
  'apps/api/scripts/research/v2-paired-engine-simulator.cjs',
  'apps/api/scripts/research/v2-offline-evaluation-harness.cjs',
  'apps/api/scripts/research/v2-e10-campaign.cjs',
  'runs/v2-e10-campaign-20261128/e10-results.json',
]);

/**
 * Frozen manifest — SHA-256 of each pinned artifact of V2-G2. The four
 * unchanged artifacts keep their V2-G1 hashes; the two de-provenanced
 * artifacts carry their V2-G2 hashes (see BASELINE_GENERATION.succession).
 * Any in-place modification of a pinned file breaks
 * verifyBaselineIntegrity() (typed refusal BASELINE_TAMPERED).
 */
const FROZEN_MANIFEST = Object.freeze([
  Object.freeze({
    path: 'apps/api/scripts/research/v2-intelligence-engine.cjs',
    sha256: 'ab7c83e0c5758b69db26e226fe15be334ed6dc07a1bdd060117336d9c3055493',
  }),
  Object.freeze({
    path: 'apps/api/scripts/research/v2-engine-features.cjs',
    sha256: 'db43840c3ab6764ff5af0624e056952e765017289423d51a80515f83b7ca2d01',
  }),
  Object.freeze({
    path: 'apps/api/scripts/research/v2-paired-engine-simulator.cjs',
    sha256: '8ff96998de3606086dbae08b8144a34d4848eb14672e96a2f77bc835f1588119',
  }),
  Object.freeze({
    path: 'apps/api/scripts/research/v2-offline-evaluation-harness.cjs',
    sha256: 'ecbbce45cac7806d793f90c419da9d4070b4f8786bd2fc94cd4d28fcc1c2fa7c',
  }),
  Object.freeze({
    path: 'apps/api/scripts/research/v2-e10-campaign.cjs',
    sha256: '075521978e7e2d51f3d684c211d5e5e118e8a4219f25c06dd362279c5772ad55',
  }),
  Object.freeze({
    path: 'runs/v2-e10-campaign-20261128/e10-results.json',
    sha256: '50c7ef8b97205ca882583e632db8e05677a39fb2ba7bd60502f7c6a12f56121b',
  }),
]);

/** Compute the current manifest of the pinned baseline artifacts. */
function computeBaselineManifest() {
  const entries = BASELINE_FILES.map((rel) => {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`BASELINE_FILE_MISSING:${rel}`);
    }
    const buf = fs.readFileSync(abs);
    return Object.freeze({
      path: rel,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      bytes: buf.length,
    });
  });
  return Object.freeze({
    generation: Object.freeze({ ...BASELINE_GENERATION }),
    entries: Object.freeze(entries),
  });
}

/** Compare a current manifest against a frozen one. Pure; no filesystem. */
function compareManifests(current, frozen) {
  const frozenEntries = Array.isArray(frozen) ? frozen : frozen && frozen.entries;
  if (!current || !Array.isArray(current.entries) || !Array.isArray(frozenEntries)) {
    throw new Error('BASELINE_MANIFEST_REQUIRED');
  }
  const frozenByPath = new Map(frozenEntries.map((e) => [e.path, e.sha256]));
  const mismatches = [];
  for (const entry of current.entries) {
    const frozenHash = frozenByPath.get(entry.path);
    if (frozenHash === undefined) {
      mismatches.push({ path: entry.path, kind: 'UNPINNED', detail: 'artifact not in frozen manifest' });
    } else if (frozenHash !== entry.sha256) {
      mismatches.push({
        path: entry.path,
        kind: 'HASH_MISMATCH',
        detail: `frozen ${frozenHash.slice(0, 16)}… vs current ${entry.sha256.slice(0, 16)}…`,
      });
    }
  }
  return Object.freeze({ ok: mismatches.length === 0, mismatches: Object.freeze(mismatches) });
}

/**
 * Verify the V2-G2 baseline is byte-intact. Returns the verified manifest
 * when intact; throws BASELINE_TAMPERED (with the mismatch inventory) when
 * any pinned artifact drifted. Preserving the immutable baseline (through
 * documented generation successions only) is a hard precondition for every
 * later research phase.
 */
function verifyBaselineIntegrity() {
  const current = computeBaselineManifest();
  const comparison = compareManifests(current, { entries: FROZEN_MANIFEST });
  if (!comparison.ok) {
    const detail = comparison.mismatches
      .map((m) => `${m.path}:${m.kind}`).join('; ');
    throw new Error(`BASELINE_TAMPERED:${detail}`);
  }
  return current;
}

/** Stable fingerprint of the frozen generation (hash of canonical JSON). */
function baselineFingerprint() {
  const canonical = JSON.stringify({
    generation: BASELINE_GENERATION,
    entries: FROZEN_MANIFEST.map((e) => ({ path: e.path, sha256: e.sha256 })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

module.exports = {
  BASELINE_GENERATION,
  BASELINE_FILES,
  FROZEN_MANIFEST,
  computeBaselineManifest,
  compareManifests,
  verifyBaselineIntegrity,
  baselineFingerprint,
};
