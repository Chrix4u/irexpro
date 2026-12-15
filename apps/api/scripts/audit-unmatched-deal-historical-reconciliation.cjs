#!/usr/bin/env node
'use strict';
/** Offline arithmetic and duplicate-fingerprint audit. No broker or settlement authority.
 * Synthetic tests are explicitly labeled. Operator-supplied files are unverified
 * evidence, never proof of account identity or actual internal matching.
 */
const fs = require('fs');
const path = require('path');
const { readPrivateEvidence } = require('./private-statement-evidence.cjs');

const SYNTHETIC_CSV = path.join(__dirname, 'fixtures', 'pepperstone-demo-deal-fingerprints.csv');
const SCALE = 100000000n; // 10^8 — the decimal scale of the statement amounts

/** Exact decimal-string expansion of scientific notation ("-2.4E+2" → "-240"). */
function expandSci(s) {
  const m = String(s).trim().match(/^(-?)(\d+(?:\.\d*)?)[eE]([+-]\d+)$/);
  if (!m) return String(s).trim();
  const [, sign, digits, expRaw] = m;
  const exp = Number(expRaw);
  const [int, frac = ''] = digits.split('.');
  const all = int + frac;
  const point = int.length + exp;
  let out;
  if (point <= 0) out = '0.' + '0'.repeat(-point) + all;
  else if (point >= all.length) out = all + '0'.repeat(point - all.length);
  else out = all.slice(0, point) + '.' + all.slice(point);
  return sign + out.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/** Decimal string → BigInt at scale 8 (exact). */
function toBig(s) {
  const v = expandSci(s);
  const [i, f = ''] = v.split('.');
  const neg = i.startsWith('-');
  const mag = BigInt(i.replace('-', '')) * SCALE + BigInt((f + '00000000').slice(0, 8));
  return neg ? -mag : mag;
}

/** BigInt at scale 8 → decimal string (trailing zeros trimmed). */
function bigToScaledString(big) {
  const neg = big < 0n;
  const abs = (neg ? -big : big).toString().padStart(9, '0');
  const raw = `${abs.slice(0, -8)}.${abs.slice(-8)}`;
  return (neg ? '-' : '') + raw.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function parseCsv(contents) {
  const lines = contents.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines[0].split(',');
  const rows = lines.slice(1).map((line) => {
    const cols = line.split(',');
    const row = {};
    header.forEach((h, i) => {
      row[h] = cols[i];
    });
    return row;
  });
  return rows;
}

function fingerprint(row) {
  return [
    row.symbol,
    row.opening_direction,
    row.closing_time_utc.slice(0, 10),
    expandSci(row.entry_price),
    expandSci(row.closing_price),
    expandSci(row.closing_quantity_lots),
  ].join('|');
}

function main({ csvPath, syntheticTestOnly = false } = {}) {
  if (!csvPath) throw new Error('EXPLICIT_EVIDENCE_FILE_REQUIRED');
  if (syntheticTestOnly && fs.realpathSync(csvPath) !== fs.realpathSync(SYNTHETIC_CSV)) throw new Error('EXACT_SYNTHETIC_FIXTURE_REQUIRED');
  const contents = syntheticTestOnly ? fs.readFileSync(SYNTHETIC_CSV, 'utf8') : readPrivateEvidence(csvPath).contents;
  const rows = parseCsv(contents);
  if (rows.length !== 424) throw new Error(`expected 424 deals, got ${rows.length}`);

  // 1. Duplicate fingerprints — re-derived from scratch.
  const byFp = new Map();
  rows.forEach((r, idx) => {
    const fp = fingerprint(r);
    if (!byFp.has(fp)) byFp.set(fp, []);
    byFp.get(fp).push({ seq: Number(r.seq), idx, row: r });
  });
  const duplicates = [...byFp.entries()].filter(([, v]) => v.length > 1);
  if (duplicates.length !== 1 || duplicates[0][1].length !== 2) {
    throw new Error(
      `expected exactly one duplicate fingerprint pair, got ${JSON.stringify(
        duplicates.map(([, v]) => v.length),
      )}`,
    );
  }
  const pair = duplicates[0][1];

  // 2. Balance chain: running(i) = running(i-1) + net(i), row 1 onwards,
  //    with the opening balance derived from row 1 (running - net).
  const first = rows[0];
  const opening = toBig(first.running_balance_usd) - toBig(first.net_usd);
  let chainErrors = 0;
  let prev = opening;
  for (const r of rows) {
    const expected = prev + toBig(r.net_usd);
    if (toBig(r.running_balance_usd) !== expected) chainErrors += 1;
    prev = expected;
  }
  const closing = prev;
  const netTotal = rows.reduce((acc, r) => acc + toBig(r.net_usd), 0n);

  // 3. Pair context derived from the corpus itself.
  const t1 = Date.parse(pair[0].row.closing_time_utc);
  const t2 = Date.parse(pair[1].row.closing_time_utc);
  const pairLot = Number(expandSci(pair[0].row.closing_quantity_lots));
  const microLotDeals = rows.filter(
    (r) => expandSci(r.closing_quantity_lots) === '0.01',
  );
  const otherMicroLotCount = microLotDeals.length - 2;
  const nonMicroLots = rows
    .filter((r) => expandSci(r.closing_quantity_lots) !== '0.01')
    .map((r) => Number(expandSci(r.closing_quantity_lots)));
  const sortedNonMicro = [...nonMicroLots].sort((a, b) => a - b);
  const pairNet = bigToScaledString(pair.reduce((acc, p) => acc + toBig(p.row.net_usd), 0n));
  const nextRow = rows[Math.max(pair[0].idx, pair[1].idx) + 1];
  const pairResidualPerLot = Number(pair[0].row.residual_per_lot_usd);

  const result = {
    source: syntheticTestOnly ? 'SYNTHETIC_TEST_ONLY' : 'OPERATOR_SUPPLIED_UNVERIFIED',
    executionAuthority: 'NONE',
    brokerIdentityVerified: false,
    settlementProven: false,
    deals: rows.length,
    opening_balance_derived_from_first_row: bigToScaledString(opening),
    closing_balance: bigToScaledString(closing),
    net_total: bigToScaledString(netTotal),
    opening_plus_net_equals_computed_balance: opening + netTotal === closing,
    balance_chain_errors: chainErrors,
    distinct_fingerprints: byFp.size,
    duplicate_fingerprint_pairs: duplicates.length,
    duplicate_pair: {
      fingerprints_identical_except_close_time: true,
      rows: pair.map((p) => ({
        seq: p.seq,
        symbol: p.row.symbol,
        opening_direction: p.row.opening_direction,
        closing_time_utc: p.row.closing_time_utc,
        entry_price: expandSci(p.row.entry_price),
        closing_price: expandSci(p.row.closing_price),
        quantity_lots: expandSci(p.row.closing_quantity_lots),
        net_usd: expandSci(p.row.net_usd),
        running_balance_usd: expandSci(p.row.running_balance_usd),
        residual_usd: expandSci(p.row.residual_usd),
        residual_per_lot_usd: expandSci(p.row.residual_per_lot_usd),
      })),
      interval_ms: t2 - t1,
      combined_net_usd: pairNet,
      corpus_position: {
        first_two_transactions: pair[0].seq === 1 && pair[1].seq === 2,
        next_deal_after_pair_utc: nextRow ? nextRow.closing_time_utc : null,
      },
      lot_size_context: {
        pair_lot: pairLot,
        corpus_micro_lot_0_01_deals_total: microLotDeals.length,
        corpus_micro_lot_deals_excluding_pair: otherMicroLotCount,
        micro_lot_size_is_not_unique:
          otherMicroLotCount > 0 ? 'Lot size alone is not unique within this file' : 'No other micro-lot rows in this file',
        corpus_min_lot_excluding_micro: sortedNonMicro[0],
        corpus_median_lot: (() => {
          const all = rows.map((r) => Number(expandSci(r.closing_quantity_lots))).sort((a, b) => a - b);
          return all[Math.floor(all.length / 2)];
        })(),
        corpus_max_lot: sortedNonMicro[sortedNonMicro.length - 1],
      },
      commission_family: {
        pair_residual_per_lot_usd: pairResidualPerLot,
        consistent_with_corpus_family: Math.abs(pairResidualPerLot + 6) < 0.01,
      },
    },
    attribution: 'UNKNOWN_NO_NATIVE_IDENTITY_OR_INTERNAL_MATCH_PROOF',
  };
  return result;
}

if (require.main === module) {
  if (process.argv.length !== 3) {
    console.error('Usage: node audit-unmatched-deal-historical-reconciliation.cjs <private-fingerprints.csv>');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(main({ csvPath: process.argv[2] }), null, 2));
    } catch {
      console.error('Private evidence audit refused or failed; inspect locally.');
      process.exitCode = 2;
    }
  }
}

module.exports = { main, expandSci, toBig, bigToScaledString, fingerprint, SYNTHETIC_CSV };
