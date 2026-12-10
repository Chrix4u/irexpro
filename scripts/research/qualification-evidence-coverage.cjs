'use strict';

// Offline evidence inventory only. No database, broker, strategy, or order
// dependencies. Never import this module into runtime admission or execution.
const { readFileSync } = require('node:fs');
const VERSION = 'qualification-evidence-coverage-v1';
const ACCOUNT_TYPES = new Set(['LIVE', 'DEMO', 'PAPER']);
const DIRECTIONS = new Set(['BUY', 'SELL']);
const OUTCOMES = new Set(['WIN', 'LOSS', 'EXPIRED', 'AMBIGUOUS']);

function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw Error('INVALID_' + name);
  return value;
}
function time(value, name) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) throw Error('INVALID_' + name);
  return parsed;
}
function inventory(input) {
  if (!input || !Array.isArray(input.rows)) throw Error('INVALID_ROWS');
  const from = time(input.from, 'FROM'), through = time(input.through, 'THROUGH');
  if (from > through) throw Error('INVALID_WINDOW');
  const modelVersion = requiredText(input.modelVersion, 'MODEL_VERSION');
  const outcomeVersion = requiredText(input.outcomeVersion, 'OUTCOME_VERSION');
  const engineCode = requiredText(input.engineCode, 'ENGINE_CODE');
  const groups = new Map();
  const seen = new Set();
  for (const row of input.rows) {
    if (!row || typeof row !== 'object') throw Error('INVALID_ROW');
    const id = requiredText(row.observationKey, 'OBSERVATION_KEY');
    if (seen.has(id)) throw Error('DUPLICATE_OBSERVATION');
    seen.add(id);
    const owner = requiredText(row.ownerScope, 'OWNER_SCOPE');
    const account = requiredText(row.accountScope, 'ACCOUNT_SCOPE');
    if (!ACCOUNT_TYPES.has(row.accountType)) throw Error('INVALID_ACCOUNT_TYPE');
    const instrument = requiredText(row.instrument, 'INSTRUMENT');
    if (!DIRECTIONS.has(row.direction)) throw Error('INVALID_DIRECTION');
    const at = time(row.evaluatedAt, 'EVALUATED_AT');
    if (at < from || at > through) throw Error('ROW_OUTSIDE_WINDOW');
    const key = JSON.stringify([owner,account,row.accountType,instrument,row.direction]);
    let g = groups.get(key);
    if (!g) {
      g = { ownerScope:owner, accountScope:account, accountType:row.accountType,
        instrument, direction:row.direction, observations:0, differentVersion:0,
        eligibilityFalse:0, eligibilityUnknown:0, eligibleFlagTrue:0,
        outcomeMissing:0, outcomeVersionMismatch:0, outcomeTimeUnverified:0,
        ambiguous:0, outcomeRecorded:0, eligibleRecordedOutcomeRows:0 };
      groups.set(key,g);
    }
    g.observations++;
    if (row.engineCode !== engineCode || row.modelVersion !== modelVersion) {
      g.differentVersion++; continue;
    }
    if (row.paperExecutionEligible === true) g.eligibleFlagTrue++;
    else if (row.paperExecutionEligible === false) g.eligibilityFalse++;
    else g.eligibilityUnknown++;
    const outcome = row.outcome;
    if (!outcome || typeof outcome !== 'object') { g.outcomeMissing++; continue; }
    if (outcome.version !== outcomeVersion) { g.outcomeVersionMismatch++; continue; }
    const resolved = typeof outcome.resolvedAt === 'string' ? Date.parse(outcome.resolvedAt) : NaN;
    if (!Number.isFinite(resolved) || resolved < at || resolved > through) {
      g.outcomeTimeUnverified++; continue;
    }
    if (outcome.status === 'AMBIGUOUS') { g.ambiguous++; continue; }
    if (!OUTCOMES.has(outcome.status) || !Number.isFinite(outcome.netR)) {
      g.outcomeTimeUnverified++; continue;
    }
    g.outcomeRecorded++;
    if (row.paperExecutionEligible === true) g.eligibleRecordedOutcomeRows++;
  }
  return { artifact:VERSION, executionAuthority:'NONE', modifiesExecution:false,
    from:input.from, through:input.through, engineCode, modelVersion, outcomeVersion,
    rowCount:input.rows.length,
    interpretation:'Inventory only; outcome rows are not independent episodes, qualification, account P&L or an execution decision.',
    groups:[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,g])=>g) };
}
module.exports = { inventory };
if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw Error('USAGE: node qualification-evidence-coverage.cjs <local-redacted-json>');
    console.log(JSON.stringify(inventory(JSON.parse(readFileSync(process.argv[2], 'utf8'))),null,2));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
