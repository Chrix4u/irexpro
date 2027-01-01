const assert = require('node:assert/strict');
const {manifestFromEvidence} = require('./android-update-manifest.cjs');
const cfg = { version:'0.1.8', android:{ package:'com.irexpro.mobile',versionCode:9 } };
const ev = { packageName:'com.irexpro.mobile',versionName:'0.1.8',versionCode:9,
  signers:['fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c'] };
const apk = Buffer.from('test fixture');
const m = manifestFromEvidence(cfg,ev,apk);
assert.equal(m.apkSize,apk.length); assert.match(m.apkSha256,/^[a-f0-9]{64}$/);
assert.equal(m.versionCode,9); assert.equal(m.channel,'github-qa');
for (const bad of [{packageName:'other.app'},{versionName:'0.1.7'},{versionCode:8},{signers:['0'.repeat(64)]},{signers:[...ev.signers,...ev.signers]}]) {
  assert.throws(() => manifestFromEvidence(cfg,{...ev,...bad},apk));
}
console.log('Android update manifest evidence guard: PASS');

const {parseSignerEvidence} = require('./android-update-manifest.cjs');
const current = ev.signers[0];
assert.deepEqual(parseSignerEvidence('Verifies\nNumber of signers: 1\nV2 Signer: certificate SHA-256 digest: '+current+'\n'), [current]);
assert.deepEqual(parseSignerEvidence('Verifies\nNumber of signers: 1\nSigner #1 certificate SHA-256 digest: '+current+'\n'), [current]);
assert.throws(() => parseSignerEvidence('Number of signers: 2\nV2 Signer: certificate SHA-256 digest: '+current+'\n'));
assert.throws(() => parseSignerEvidence('Number of signers: 1\nV2 Signer: public key SHA-256 digest: '+current+'\n'));
assert.throws(() => parseSignerEvidence('Number of signers: 1\nV2 Signer: certificate SHA-256 digest: '+current+'\nV3 Signer: certificate SHA-256 digest: '+'f'.repeat(64)+'\n'));
console.log('Legacy and current Android build-tools signer parsing: PASS');
