'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ENTRIES, discover, dependencies, inventory } = require('./bundle-observation-runtime.cjs');
test('all 19 declared observers are unique', () => {
  assert.equal(ENTRIES.length, 19);
  assert.equal(new Set(ENTRIES).size, 19);
});
test('static closure includes require and child-process script references', () => {
  const input = {
    'one.cjs': "require('./two.cjs'); path.join(__dirname,'three.cjs'); require('pg');",
    'two.cjs': "require('./one.cjs'); require('../dist/config/database-tls');",
    'three.cjs': "require('node:path');",
  };
  const result = discover(name => input[name], ['one.cjs']);
  assert.deepEqual([...result.files.keys()].sort(), Object.keys(input).sort());
  assert.equal(inventory('a'.repeat(40), result.files).files.length, 3);
});
test('unknown imports and path escapes are refused', () => {
  for (const source of ["require('/tmp/external.js')", "require('../outside')", "require('unknown-package')", "require('./nested/outside.cjs')"]) {
    assert.throws(() => discover(() => source, ['one.cjs']));
  }
});
test('missing child script is refused', () => {
  assert.throws(() => discover(name => name === 'one.cjs' ? "path.join(__dirname,'missing.cjs')" : undefined, ['one.cjs']));
});
test('builtin references are never loaded by the dependency scanner', () => {
  assert.deepEqual(dependencies("require('node:fs'); require('dotenv');"), ['node:fs', 'dotenv']);
});
