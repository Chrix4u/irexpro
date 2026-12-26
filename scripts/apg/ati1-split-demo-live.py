#!/usr/bin/env python3
"""IREX-APG-006 §3 — split an actual-trade export into DEMO and LIVE datasets.

Reads a JSONL produced by ati1-actual-trade-forensics-export.sql (or
apg4-actual-trade-replay-export.sql) and writes, next to it:

  <stem>-demo.jsonl   every lifecycle with accountType == 'DEMO'
  <stem>-live.jsonl   every lifecycle with accountType == 'LIVE'
  <stem>-split.sha256 checksums of both outputs

DEMO and LIVE remain independently analyzable (the forensic analyzer's ACTUAL
mode splits the same way); this helper exists so the operator can hand over
the two datasets separately if required. Rows with any other accountType are
counted and reported but not written (the export only produces DEMO/LIVE).

Usage:
  python3 scripts/apg/ati1-split-demo-live.py /tmp/ati1-actual-lifecycles.jsonl
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    src = Path(sys.argv[1])
    if not src.is_file():
        print(f'ERROR: no such file: {src}', file=sys.stderr)
        return 2

    counts = {'DEMO': 0, 'LIVE': 0, 'OTHER': 0}
    outs = {
        'DEMO': open(f'{src.with_suffix("")}-demo.jsonl', 'w'),
        'LIVE': open(f'{src.with_suffix("")}-live.jsonl', 'w'),
    }
    try:
        with open(src) as f:
            for ln, line in enumerate(f, 1):
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError as e:
                    print(f'ERROR: line {ln} does not parse: {e}', file=sys.stderr)
                    return 1
                kind = row.get('accountType')
                if kind in outs:
                    counts[kind] += 1
                    outs[kind].write(json.dumps(row, separators=(',', ':')) + '\n')
                else:
                    counts['OTHER'] += 1
                    print(f'WARNING: line {ln} accountType={kind!r} (not DEMO/LIVE) — skipped',
                          file=sys.stderr)
    finally:
        for fh in outs.values():
            fh.close()

    lines = []
    for kind in ('DEMO', 'LIVE'):
        p = Path(f'{src.with_suffix("")}-{kind.lower()}.jsonl')
        digest = sha256_of(p)
        lines.append(f'{digest}  {p.name}')
        print(f'{kind}: {counts[kind]} lifecycles -> {p} (sha256 {digest[:16]}…)')
    if counts['OTHER']:
        print(f'WARNING: {counts["OTHER"]} rows with unknown accountType were skipped')
    checksum_file = Path(f'{src.with_suffix("")}-split.sha256')
    checksum_file.write_text('\n'.join(lines) + '\n')
    print(f'checksums -> {checksum_file}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
