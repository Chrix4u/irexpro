'use strict';

/**
 * SIG-TM2 — V1 Champion signal-history export (OPERATOR-RUN ONLY).
 *
 * Exports the V1 production paper-champion's historical entry signals from
 * the production evidence database (trading.trades + trading.trade_intents,
 * paper-broker scope, external-provider ensemble engine) into a frozen
 * CSV + manifest consumed by the research-only TM2 replay
 * (apps/api/scripts/research/v2_tm2_run.py).
 *
 * This script is the ONLY sanctioned path from the production evidence
 * base into research. It is READ-ONLY: no writes, no state changes, no
 * trading authority. Run it on the production host (or wherever the
 * production DB is reachable) and copy BOTH output files into
 * /home/z/my-project/data/v1-signal-history/ in the research sandbox.
 *
 * Usage:
 *   node apps/api/scripts/research/v1_signal_history_export.cjs \
 *        <user-id> <broker-connection-id> [--out-dir DIR]
 *
 * Environment: DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, DB_SSL
 * (same variables as apps/api; see apps/api/.env.example).
 *
 * Output (fail-closed — any anomaly aborts with a non-zero exit):
 *   v1_signal_history_<yyyymmdd>.csv      one row per closed paper trade
 *   v1_signal_history_<yyyymmdd>.manifest.json  scope, counts, sha256
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ACTIVE_ENGINE = 'irexpro-multimodel-ensemble-v1';
const SUPPORTED_INSTRUMENTS = new Set([
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF',
]);

const SCOPE_SQL = `
  SELECT CURRENT_TIMESTAMP AS "snapshotAt"
  FROM broker.broker_connections
  WHERE user_id = $1
    AND id = $2
    AND broker_id = 'paper-broker'
    AND deleted_at IS NULL
`;

// Closed champion-engine paper trades, oldest first. realised_pnl may be
// zero (legitimate) but must exist; fill_price must exist (the entry was
// filled). Descriptive exit/management columns are exported for the
// comparison narrative; the replay itself uses only instrument /
// direction / opened_at (see the TM2 pre-registration).
const TRADES_SQL = `
  SELECT
    t.id                                                       AS "tradeId",
    t.instrument,
    t.direction,
    t.opened_at                                                AS "openedAt",
    t.closed_at                                                AS "closedAt",
    t.fill_price                                               AS "fillPrice",
    t.exit_price                                               AS "exitPrice",
    t.lot_size                                                 AS "lotSize",
    t.stop_loss                                                AS "stopLoss",
    t.take_profit                                              AS "takeProfit",
    t.trailing_stop_pips                                       AS "trailingStopPips",
    t.realised_pnl                                             AS "realisedPnl",
    t.max_favorable_pnl                                        AS "maxFavorablePnl",
    t.max_adverse_pnl                                          AS "maxAdversePnl",
    t.status                                                   AS "status",
    ti.timeframe,
    ti.model_version                                           AS "modelVersion",
    ti.metadata->>'plan_b_ensemble_strategy_route'             AS "strategyRoute",
    ti.metadata->>'decision_policy_version'                    AS "decisionPolicyVersion"
  FROM trading.trades t
  JOIN trading.trade_intents ti
    ON ti.id = t.trade_intent_id
    AND ti.user_id = $1
    AND ti.broker_connection_id = $2
  JOIN broker.broker_connections bc
    ON bc.id = t.broker_connection_id
    AND bc.user_id = $1
    AND bc.id = $2
    AND bc.broker_id = 'paper-broker'
    AND bc.deleted_at IS NULL
  WHERE t.user_id = $1
    AND t.broker_connection_id = $2
    AND t.status = 'CLOSED'
    AND t.realised_pnl IS NOT NULL
    AND t.fill_price IS NOT NULL
    AND ti.status = 'EXECUTED'
    AND ti.metadata->>'signal_source' = 'EXTERNAL_PROVIDER'
    AND ti.metadata->>'external_provider_code' = '${ACTIVE_ENGINE}'
  ORDER BY t.opened_at ASC, t.id ASC
`;

function fail(code, detail) {
  console.error(`EXPORT_ABORTED(${code})${detail ? `: ${detail}` : ''}`);
  process.exit(1);
}

function requireArgs() {
  const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (positional.length !== 2) {
    console.error(
      'Usage: node v1_signal_history_export.cjs <user-id> ' +
      '<broker-connection-id> [--out-dir DIR]',
    );
    process.exit(2);
  }
  const outDirFlag = process.argv.indexOf('--out-dir');
  const outDir = outDirFlag >= 0 ? process.argv[outDirFlag + 1] : 'export-out';
  return { userId: positional[0], connectionId: positional[1], outDir };
}

function esc(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const COLUMNS = [
  'tradeId', 'instrument', 'direction', 'openedAt', 'closedAt',
  'fillPrice', 'exitPrice', 'lotSize', 'stopLoss', 'takeProfit',
  'trailingStopPips', 'realisedPnl', 'maxFavorablePnl', 'maxAdversePnl',
  'status', 'timeframe', 'modelVersion', 'strategyRoute',
  'decisionPolicyVersion',
];

function validateRows(rows) {
  const seen = new Set();
  let n = 0;
  for (const row of rows) {
    n += 1;
    if (seen.has(row.tradeId)) fail('DUPLICATE_TRADE_ID', row.tradeId);
    seen.add(row.tradeId);
    if (!SUPPORTED_INSTRUMENTS.has(row.instrument)) {
      fail('UNSUPPORTED_INSTRUMENT', row.instrument);
    }
    if (row.direction !== 'BUY' && row.direction !== 'SELL') {
      fail('INVALID_DIRECTION', String(row.direction));
    }
    const t = Date.parse(row.openedAt);
    if (!Number.isFinite(t)) fail('INVALID_OPENED_AT', row.openedAt);
    if (row.closedAt !== null && Date.parse(row.closedAt) < t) {
      fail('CLOSED_BEFORE_OPENED', row.tradeId);
    }
    if (!(Number(row.fillPrice) > 0)) fail('INVALID_FILL_PRICE', row.tradeId);
  }
  return n;
}

async function main() {
  const { userId, connectionId, outDir } = requireArgs();
  if (!userId || !connectionId) fail('INVALID_SCOPE');

  // Same env contract as apps/api (see audit-paper-champion-evidence.cjs).
  const envPath = process.env.IREXPRO_API_ENV_PATH
    || path.join(__dirname, '../../../.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
  const { Client } = require('pg');

  const client = new Client({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? 'irexpro',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME ?? 'irexpro_dev',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false }
      : undefined,
    connectionTimeoutMillis: 10000,
  });

  await client.connect();
  try {
    const scope = (await client.query(SCOPE_SQL, [userId, connectionId]))
      .rows[0];
    if (!scope) fail('SCOPE_NOT_FOUND');
    const snapshotAt = scope.snapshotAt;

    const raw = (await client.query(TRADES_SQL, [userId, connectionId]))
      .rows;
    const n = validateRows(raw);
    if (n === 0) fail('EMPTY_EXPORT');

    const byInstrument = {};
    const byDirection = { BUY: 0, SELL: 0 };
    for (const r of raw) {
      byInstrument[r.instrument] = (byInstrument[r.instrument] ?? 0) + 1;
      byDirection[r.direction] += 1;
    }
    const first = raw[0].openedAt;
    const last = raw[n - 1].openedAt;

    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const csvPath = path.join(outDir, `v1_signal_history_${stamp}.csv`);
    const lines = [COLUMNS.join(',')];
    for (const r of raw) {
      lines.push(COLUMNS.map((c) => esc(r[c])).join(','));
    }
    const csv = `${lines.join('\n')}\n`;
    fs.writeFileSync(csvPath, csv, 'utf8');
    const sha256 = crypto.createHash('sha256').update(csv, 'utf8')
      .digest('hex');

    const manifest = {
      artifact: 'v1-signal-history-export',
      purpose: 'SIG-TM2 research replay of the V1 paper champion entries',
      engine: ACTIVE_ENGINE,
      scope: {
        userId,
        brokerConnectionId: connectionId,
        brokerId: 'paper-broker',
        snapshotAt: snapshotAt.toISOString(),
      },
      selection: "status='CLOSED' AND realised_pnl IS NOT NULL AND " +
        "fill_price IS NOT NULL AND ti.status='EXECUTED' AND " +
        "signal_source='EXTERNAL_PROVIDER' AND " +
        `external_provider_code='${ACTIVE_ENGINE}'`,
      rows: n,
      firstOpenedAt: first,
      lastOpenedAt: last,
      byInstrument,
      byDirection,
      columns: COLUMNS,
      csv: path.basename(csvPath),
      csvSha256: sha256,
      csvBytes: Buffer.byteLength(csv, 'utf8'),
      generatedAt: new Date().toISOString(),
      readOnly: true,
      note: 'Frozen export for the research-only TM2 replay. Never feeds ' +
        'execution, orders or production decisions.',
    };
    const manifestPath = path.join(
      outDir, `v1_signal_history_${stamp}.manifest.json`);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    console.log(`exported ${n} trades -> ${csvPath}`);
    console.log(`manifest -> ${manifestPath}`);
    console.log(`sha256 ${sha256}`);
    console.log('copy BOTH files to ' +
      '/home/z/my-project/data/v1-signal-history/ in the research sandbox');
  } finally {
    await client.end();
  }
}

main().catch((err) => fail('EXPORT_ERROR', err.message));
