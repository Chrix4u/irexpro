/** Generate release metadata only for the inspected exact QA-signed APK. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const signer = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';
function manifestFromEvidence(config, evidence, apk) {
  assert.equal(evidence.packageName, 'com.irexpro.mobile');
  assert.equal(config.android.package, evidence.packageName);
  assert.equal(evidence.versionName, config.version);
  assert.equal(evidence.versionCode, config.android.versionCode);
  assert.match(evidence.versionName, /^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
  assert(Number.isSafeInteger(evidence.versionCode) && evidence.versionCode > 0 && evidence.versionCode <= 2100000000);
  assert.equal(evidence.signers.length, 1);
  assert.equal(evidence.signers[0], signer);
  assert(apk.length > 0 && apk.length <= 250 * 1024 * 1024);
  return {
    schemaVersion: 1, channel: 'github-qa', packageName: evidence.packageName,
    versionName: evidence.versionName, versionCode: evidence.versionCode, signerSha256: signer,
    apkSha256: createHash('sha256').update(apk).digest('hex'), apkSize: apk.length,
  };
}
/** Older apksigner names numbered certificates; newer Android Build Tools
 * emit the verified scheme (e.g. V2 Signer). Never confuse a public key digest
 * for the signing certificate; conflicting verified scheme certs fail closed. */
function parseSignerEvidence(verified) {
  const count = /^Number of signers: (\d+)\s*$/m.exec(verified);
  assert(count && Number(count[1]) === 1, 'Expected exactly one APK signer');
  const digests = [...verified.matchAll(/^(?:Signer #1|V[1234](?:\.[012])? Signer(?: #1)?:) certificate SHA-256 digest: ([a-fA-F0-9]{64})\s*$/gm)].map(x => x[1].toLowerCase());
  const unique = [...new Set(digests)];
  assert.equal(unique.length, 1, 'Expected one consistent verified signer certificate');
  return unique;
}
function inspect(apkPath, buildTools) {
  const badging = execFileSync(path.join(buildTools, 'aapt'), ['dump', 'badging', apkPath], {encoding:'utf8'});
  const m = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(badging);
  assert(m, 'Unable to read Android package/version');
  // apksigner returns nonzero if the actual APK signature is invalid.
  const verified = execFileSync(path.join(buildTools, 'apksigner'), ['verify','--verbose','--print-certs',apkPath], {encoding:'utf8'});
  return { packageName:m[1], versionCode:Number(m[2]), versionName:m[3],
    signers:parseSignerEvidence(verified) };
}
if (require.main === module) {
  const [apkPath, buildTools, out] = process.argv.slice(2);
  assert(apkPath && buildTools && out, 'Usage: android-update-manifest.cjs <apk> <build-tools-dir> <output-json>');
  const config = require('../app.json').expo;
  const manifest = manifestFromEvidence(config, inspect(apkPath,buildTools),fs.readFileSync(apkPath));
  fs.writeFileSync(out, JSON.stringify(manifest,null,2)+'\n');
  console.log(`Verified QA update manifest: v${manifest.versionName} build ${manifest.versionCode}`);
}
module.exports = { manifestFromEvidence, parseSignerEvidence };
