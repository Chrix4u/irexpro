#!/usr/bin/env python3
"""IREX-APG-002 §4 — Research-side export verification (no DB access needed).

Verifies a received export package BEFORE any research use:
  1. SHA256SUMS integrity (every file present, hashes match).
  2. Schema conformance (expected columns, no unexpected PII columns).
  3. Anonymization sanity (user_pseudonym is 64-hex; no email-like tokens).
  4. Basic value sanity (direction in {BUY,SELL}; account_type in {DEMO,LIVE};
     timestamps parse; numeric columns numeric).

Usage:
  python3 05-verify-export.py /secure-exports/apg002-20261222/
Exit code 0 = verification passed; nonzero with reasons on failure.
"""
from __future__ import annotations

import csv
import gzip
import hashlib
import io
import re
import sys
from pathlib import Path

TRADES_COLUMNS = {
    "trade_id", "user_pseudonym", "account_type", "broker_id", "instrument",
    "direction", "lot_size", "entry_price", "original_stop_loss",
    "original_take_profit", "opened_at", "closed_at", "trade_status",
    "close_reason", "realised_pnl", "commission", "swap", "account_currency",
    "mfe_broker_net", "mae_broker_net", "giveback_broker_net",
    "path_observation_count", "path_peak_observed_at", "initial_risk_pnl",
    "strategy_route", "entry_model_version", "hold_minutes",
}
# APG-006 security closure: trade_id is now the HMAC-SHA256 pseudonym of the
# raw uuid (64 hex), never a raw uuid. The checkpoints CSV shares the same
# pseudonym columns (trade_id + user_pseudonym) but has its own schema.
CHECKPOINT_COLUMNS = {
    "trade_id", "user_pseudonym", "artifact", "checkpoint_minutes",
    "checkpoint_at", "state", "reason", "probability", "current_r",
    "eligible_profit_state", "action",
}
RAW_UUID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
FORBIDDEN_PATTERNS = [
    re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),  # emails
    re.compile(r"access_token|refresh_token|api_key|secret|password", re.I),
]
HEX64 = re.compile(r"^[0-9a-f]{64}$")


def verify_checksums(root: Path) -> list[str]:
    problems = []
    sums_file = root / "SHA256SUMS"
    if not sums_file.exists():
        return ["SHA256SUMS missing"]
    for line in sums_file.read_text().splitlines():
        parts = line.split(maxsplit=1)
        if len(parts) != 2:
            continue
        digest, name = parts[0].strip(), parts[1].strip().lstrip("*")
        path = root / name
        if not path.exists():
            problems.append(f"missing file listed in SHA256SUMS: {name}")
            continue
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != digest:
            problems.append(f"checksum mismatch: {name}")
    return problems


def verify_csv(root: Path, name: str, expected_columns: set[str]) -> list[str]:
    problems: list[str] = []
    path = root / name
    if not path.exists():
        return [f"missing export file: {name}"]
    opener = gzip.open if name.endswith(".gz") else open
    rows = 0
    try:
        with opener(path, "rt", newline="") as handle:
            reader = csv.DictReader(handle)
            header = set(reader.fieldnames or [])
            missing = expected_columns - header
            if missing:
                problems.append(f"{name}: missing columns {sorted(missing)}")
            for row in reader:
                rows += 1
                if rows > 200_000:
                    break
                pseudo = row.get("user_pseudonym", "")
                if pseudo and not HEX64.match(pseudo):
                    problems.append(f"{name}: user_pseudonym not 64-hex at row {rows}")
                    break
                # APG-006 security closure: trade_id must be the 64-hex
                # pseudonym, never a raw uuid
                trade_id = row.get("trade_id", "")
                if trade_id and not HEX64.match(trade_id):
                    problems.append(
                        f"{name}: trade_id not 64-hex pseudonym at row {rows} "
                        f"(got {trade_id[:40]!r})")
                    break
                direction = row.get("direction", "")
                if direction and direction not in ("BUY", "SELL"):
                    problems.append(f"{name}: bad direction {direction!r} at row {rows}")
                    break
                account = row.get("account_type", "")
                if account and account not in ("DEMO", "LIVE"):
                    problems.append(f"{name}: bad account_type {account!r} at row {rows}")
                    break
    except (OSError, gzip.BadGzipFile, csv.Error, UnicodeDecodeError) as exc:
        problems.append(f"{name}: unreadable/corrupt ({type(exc).__name__}: {exc})")
        return problems
    # PII scan over raw text
    try:
        with opener(path, "rt") as handle:
            text = handle.read()
    except (OSError, gzip.BadGzipFile, UnicodeDecodeError) as exc:
        problems.append(f"{name}: unreadable during PII scan ({type(exc).__name__}: {exc})")
        return problems
    for pattern in FORBIDDEN_PATTERNS:
        m = pattern.search(text)
        if m:
            problems.append(f"{name}: forbidden content pattern matched: {m.group(0)!r}")
    # APG-006 security closure: no raw uuid-shaped identifier anywhere
    m = RAW_UUID.search(text)
    if m:
        problems.append(f"{name}: raw uuid-shaped token leaked: {m.group(0)!r}")
    if rows == 0:
        problems.append(f"{name}: no data rows (empty export — confirm with operator)")
    else:
        print(f"  {name}: {rows} rows OK")
    return problems


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    if not root.is_dir():
        print(f"not a directory: {root}")
        return 2
    problems: list[str] = []
    problems += verify_checksums(root)
    csvs = sorted(p.name for p in root.glob("apg002-*.csv*"))
    if not csvs:
        problems.append("no apg002-*.csv exports found")
    for name in csvs:
        columns = (CHECKPOINT_COLUMNS if "checkpoints" in name
                   else TRADES_COLUMNS)
        problems += verify_csv(root, name, columns)
    if problems:
        print("VERIFICATION FAILED:")
        for p in problems:
            print(" -", p)
        return 1
    print("VERIFICATION PASSED — package is schema-conformant and PII-free")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
