// Check the actual bundled native entry (Hermes or JS), not just source/tests.
// This gate prevents an otherwise valid APK from silently omitting the
// workspace UI again. Device acceptance remains a separate requirement.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = process.argv[2];
assert(path, 'Usage: verify-native-workspace-bundle.cjs <extracted bundle>');
const bundle = fs.readFileSync(path);
for (const label of [
  'Open navigation menu',
  'Workspace navigation',
  'Trade summary',
  'Find a cTrader broker',
  'Select a broker',
  'Follow device',
  'Light mode',
  'Dark mode',
  'iRexPro update available',
  'Download update',
  'Create your account',
  'Continue to trader profile',
  'Contact verification',
  'Trade Readiness',
  'Recent Performance',
  'Open Positions',
  'Closed Trades',
  'Current AI view',
  'Recent AI Activity',
  'Show multi-horizon forecasts',
  'Explain ',
  'Close displayed',
]) {
  assert(bundle.includes(Buffer.from(label)) || bundle.includes(Buffer.from(label, 'utf16le')),
    'Native workspace bundle missing: ' + label);
}
console.log('Native workspace bundle labels verified.');
