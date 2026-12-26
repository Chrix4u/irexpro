#!/usr/bin/env python3
"""IREX-ATI-001 R3 / F6B pre-registration — FREEZE a fresh-window corpus.

Writes a sha256 manifest pinning EVERY input to the pre-registered F6B
fresh-window confirmation BEFORE the single run: raw M1 data, built
lifecycles, the deterministic builder, the fetcher and the replay engine
itself. Append-only evidence — verification re-hashes and compares
(same discipline as the APG-002/003/004 freeze manifests).

Usage:
  python3 scripts/apg/ati1-r3-freeze-fresh.py \
    --data-dir /home/z/my-project/scripts/replay-data-fresh-r3 \
    --lifecycles /home/z/my-project/scripts/replay-data-fresh-r3/lifecycles.jsonl \
    --out /home/z/my-project/download/ati1-r3-fresh-window/FREEZE-MANIFEST.json \
    --label "F6B-W1" --note "week 1 of the pre-registered 2026-12-28+ accumulation"
"""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser(description='freeze a fresh-window corpus')
    ap.add_argument('--data-dir', required=True)
    ap.add_argument('--lifecycles', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--label', required=True)
    ap.add_argument('--note', default='')
    args = ap.parse_args()

    data_dir = Path(args.data_dir)
    lifecycles_path = Path(args.lifecycles)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    files = {}
    for pair_file in sorted(data_dir.glob('*-m1.jsonl')):
        files[str(pair_file.relative_to(data_dir))] = sha256(pair_file)
    files['lifecycles.jsonl'] = sha256(lifecycles_path)
    files['scripts/apg/build-replay-lifecycles.py'] = sha256(
        REPO / 'scripts/apg/build-replay-lifecycles.py')
    files['scripts/apg/ati1-r3-fetch-fresh.py'] = sha256(
        REPO / 'scripts/apg/ati1-r3-fetch-fresh.py')
    files['apps/api/scripts/apg-replay-v2.ts'] = sha256(
        REPO / 'apps/api/scripts/apg-replay-v2.ts')
    files['docs/research/apg/19-ati001-r3-f6b-fresh-window-pre-registration.md'] = sha256(
        REPO / 'docs/research/apg/19-ati001-r3-f6b-fresh-window-pre-registration.md')

    n = sum(1 for line in lifecycles_path.open() if line.strip())
    manifest = {
        'irex': 'IREX-ATI-001-R3',
        'window': args.label,
        'frozenAtUtc': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'purpose': ('pre-registered F6B fresh-window confirmation (doc 19) — '
                    'frozen BEFORE the single replay; no tuning against it; '
                    'no interim evaluation'),
        'note': args.note,
        'lifecycles': n,
        'algorithm': 'sha256',
        'files': files,
    }
    out_path.write_text(json.dumps(manifest, indent=2) + '\n')
    print(f'froze {n} lifecycles, {len(files)} pinned files -> {out_path}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
