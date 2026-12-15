'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const SYNTHETIC_DIGESTS = new Set([
  '5ac38ffca1e58c978a51d28267c173e9d2d7268dc11356e50afdd49eec15d5d8',
  '7bc6c6d024f6823f956613a28a67548f593826d8f7764af3b17bd3b89e00b3a3',
]);
function readPrivateEvidence(file) {
  if (typeof file !== 'string' || !file) throw Error('EXPLICIT_EVIDENCE_FILE_REQUIRED');
  const canonical = fs.realpathSync(file);
  const repo = fs.realpathSync(path.resolve(__dirname, '../../..'));
  if (canonical === repo || canonical.startsWith(repo + path.sep)) throw Error('PRIVATE_EVIDENCE_OUTSIDE_CHECKOUT_REQUIRED');
  // TOCTOU-safe validation and read: open once, stat and read through the
  // SAME file descriptor so the file cannot change between the size/type
  // check and the read (CodeQL js/overwritten-file-read).
  const fd = fs.openSync(canonical, 'r');
  let contents;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 32 * 1024 * 1024) throw Error('INVALID_EVIDENCE_FILE');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const bytes = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (bytes <= 0) break;
      offset += bytes;
    }
    contents = buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const normalized = contents.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  for (const candidate of [contents, normalized, normalized.trimEnd() + '\n', normalized.trimEnd()]) {
    if (SYNTHETIC_DIGESTS.has(crypto.createHash('sha256').update(candidate).digest('hex'))) throw Error('KNOWN_SYNTHETIC_FIXTURE_NOT_BROKER_EVIDENCE');
  }
  return { canonical, contents };
}
module.exports = { readPrivateEvidence };
