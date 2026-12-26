/**
 * IREX-ATI-001 §4 — MHPE training-feature dumper (TS side of the parity
 * contract).
 *
 * Emits decision-time market-feature snapshots from the continuous M1 corpus
 * using the EXACT runtime builder (mhpe/market-features.ts). The Python
 * trainer (services/ai-engine/app/domain/training/ati_mhpe_train.py) joins
 * its future-window labels onto this dump by (instrument, observedAtISO) —
 * features are NEVER re-implemented in Python (zero feature drift).
 *
 * Sampling: every Nth minute (default 5) where >= 20 closed history bars
 * exist for the feature view and >= 120 future bars exist for complete
 * horizon labels (all horizons up to 120 min).
 *
 * Usage:
 *   npx ts-node --transpile-only -O '{"module":"commonjs"}' scripts/ati-mhpe-dump-features.ts \
 *     --corpus-dir /path/to/ati-corpus --out features.jsonl \
 *     [--from 2026-11-16] [--to 2026-12-11] [--sample-every 5]
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  ATI_MHPE_FEATURE_NAMES,
  buildAtiMarketFeatureSnapshot,
} from '../src/modules/trading/ati/mhpe/market-features';
import { ATI_MHPE_FEATURE_SCHEMA_VERSION } from '../src/modules/trading/ati/ati-contracts';

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

interface CorpusCandle {
  openTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
  spread?: number;
}

function main() {
  const corpusDir = flag('corpus-dir') ?? '';
  const out = flag('out') ?? '';
  const from = flag('from');
  const to = flag('to');
  const sampleEvery = Number(flag('sample-every') ?? '5');
  if (!corpusDir || !out) {
    console.error(
      'usage: --corpus-dir DIR --out FILE [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--sample-every N]',
    );
    process.exit(2);
  }

  const fd = fs.openSync(out, 'w');
  let emitted = 0;
  const instruments: string[] = [];
  for (const file of fs.readdirSync(corpusDir)) {
    const m = file.match(/^([A-Za-z]+)-m1\.jsonl$/);
    if (!m) continue;
    const instrument = m[1].toUpperCase();
    instruments.push(instrument);
    const rows: CorpusCandle[] = [];
    for (const line of fs.readFileSync(path.join(corpusDir, file), 'utf-8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as CorpusCandle);
    }
    rows.sort((a, b) => a.openTime.localeCompare(b.openTime));

    for (let i = 240; i < rows.length - 120; i += sampleEvery) {
      const t = rows[i].openTime;
      if (from && t < from) continue;
      if (to && t > `${to}T23:59:59Z`) continue;
      const view = rows.slice(i - 239, i + 1).map((r) => ({
        bucketTime: new Date(r.openTime),
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        spreadClose: r.spread ?? null,
        sampleCount: 12,
        positiveQuoteSampleCount: 12,
        lastQuoteSampleAt: new Date(r.openTime),
        source: 'corpus',
      }));
      // Decision minute: the bucket END of the last closed bar.
      const observedAtISO = new Date(new Date(t).getTime() + 60_000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      const snap = buildAtiMarketFeatureSnapshot(instrument, view, observedAtISO);
      if (!snap) continue;
      fs.writeSync(
        fd,
        JSON.stringify({
          instrument,
          observedAtISO,
          decisionBarISO: t, // the decision bar's own openTime (label join key)
          schemaVersion: ATI_MHPE_FEATURE_SCHEMA_VERSION,
          features: snap.features,
          atr15: snap.atr15,
          price: snap.price,
        }) + '\n',
      );
      emitted += 1;
    }
  }
  fs.closeSync(fd);
  console.log(
    `emitted ${emitted} snapshots across ${instruments.length} instruments (${instruments.join(',')})`,
  );
  console.log(
    `feature schema: ${ATI_MHPE_FEATURE_SCHEMA_VERSION} (${ATI_MHPE_FEATURE_NAMES.length} features)`,
  );
}

main();
