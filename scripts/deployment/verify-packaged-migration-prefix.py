#!/usr/bin/env python3
"""Compare exact compiled migrations in authenticated staged packages."""
import hashlib
import re
import sys
from pathlib import Path


def migrations(root: Path):
    directory = root / "api/dist/database/migrations"
    records = []
    for path in directory.rglob("*.js"):
        name = str(path.relative_to(directory))
        match = re.fullmatch(r"([0-9]{13})-[^/]+\.js", name)
        if not match or not path.is_file() or path.is_symlink():
            raise ValueError("unexpected compiled migration: " + name)
        records.append((match[1], name, hashlib.sha256(path.read_bytes()).hexdigest()))
    records.sort()
    if len(records) < 20:
        raise ValueError("incomplete compiled migration inventory")
    return records


def verify_prefix(prior: Path, candidate: Path):
    before, after = migrations(prior), migrations(candidate)
    if before != after[:len(before)]:
        raise ValueError("prior compiled migrations are not an unchanged candidate prefix")
    suffix = after[len(before):]
    # Preserve historical same-timestamp files by exact name and bytes. New
    # migrations must be strictly later and cannot introduce timestamp ties.
    if suffix and suffix[0][0] <= before[-1][0]:
        raise ValueError("new compiled migrations must follow predecessor timestamps")
    if len({r[0] for r in suffix}) != len(suffix):
        raise ValueError("ambiguous new compiled migration timestamps")
    return len(before), len(after)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: verify-packaged-migration-prefix.py PRIOR CANDIDATE")
    before, after = verify_prefix(Path(sys.argv[1]), Path(sys.argv[2]))
    print(f"Authenticated compiled migration prefix PASS: {before} -> {after}")
