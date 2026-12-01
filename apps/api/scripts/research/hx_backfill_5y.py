#!/usr/bin/env python3
"""Re-fetch and import the missing HistData pair-months for the HX corpus.

Restores the five-year six-pair corpus (202111..202610 per pair + the fresh
202611 segment) after sandbox-side data losses. For every missing
(pair, month):

  1. GET the HistData month page (Generic ASCII, Tick Data quotes) and
     extract its one-shot `tk` token;
  2. POST to /get.php to download HISTDATA_COM_ASCII_{PAIR}_T{YYYYMM}.zip;
  3. import it via the in-repo fail-closed importer
     (import_histdata_ticks) which verifies/repairs provider label clocks
     and writes the canonical CSV + manifest;
  4. delete the zip (source SHA-256 provenance is recorded in the manifest);
  5. log every step to a per-pair JSON log.

Usage: python3 hx_backfill_5y.py [--pair EURUSD] [--data DIR] [--zips DIR]
Without --pair it inventories all pairs and reports what is missing.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import requests

REPO = Path("/home/z/my-project/repo")
TRAINING = REPO / "services/ai-engine/app/domain/training"
sys.path.insert(0, str(TRAINING))

from import_histdata_ticks import import_histdata_ticks  # noqa: E402

PAIRS = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"]
PRICE_DIGITS = {"EURUSD": 5, "GBPUSD": 5, "USDJPY": 3, "AUDUSD": 5, "USDCAD": 5, "USDCHF": 5}
BASE = "https://www.histdata.com"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
TIMEOUT = (15, 300)


def month_iter():
    y, m = 2021, 11
    for _ in range(61):  # 202111 .. 202611
        yield f"{y:04d}{m:02d}"
        m += 1
        if m == 13:
            y, m = y + 1, 1


def months_on_disk(data_dir: Path, pair: str) -> set[str]:
    have = set()
    for f in data_dir.glob(f"{pair}_*_M1.csv"):
        m = re.match(rf"{pair}_(\d{{6}})_M1\.csv$", f.name)
        if m:
            have.add(m.group(1))
    return have


def fetch_zip(session: requests.Session, pair: str, month: str, zips_dir: Path) -> tuple[Path, int]:
    year = month[:4]
    month_i = int(month[4:])
    url = f"{BASE}/download-free-forex-historical-data/?/ascii/tick-data-quotes/{quote(pair.lower())}/{year}/{month_i}"
    r = session.get(url, timeout=TIMEOUT, headers={"User-Agent": UA})
    r.raise_for_status()
    m = re.search(r'name="tk"[^>]*value="([0-9a-f]+)"', r.text)
    if not m:
        raise RuntimeError(f"no tk token on month page {url}")
    tk = m.group(1)
    payload = {
        "tk": tk,
        "date": year,
        "datemonth": month,
        "platform": "ASCII",
        "timeframe": "T",
        "fxpair": pair,
    }
    r2 = session.post(
        f"{BASE}/get.php",
        data=payload,
        timeout=TIMEOUT,
        headers={"User-Agent": UA, "Referer": url},
    )
    r2.raise_for_status()
    if r2.headers.get("Content-Type") != "application/octet-stream":
        raise RuntimeError(f"non-zip response for {pair} {month}: {r2.headers.get('Content-Type')}")
    zip_path = zips_dir / f"HISTDATA_COM_ASCII_{pair}_T{month}.zip"
    zip_path.write_bytes(r2.content)
    return zip_path, len(r2.content)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pair", default=None)
    ap.add_argument("--months", default=None, help="comma-separated YYYYMM list to process for --pair")
    ap.add_argument("--data", default="/home/z/my-project/data/m1")
    ap.add_argument("--zips", default="/tmp/histdata-zips")
    ap.add_argument("--sleep", type=float, default=1.5)
    ap.add_argument("--max-minutes", type=float, default=8.0,
                    help="exit cleanly after this many minutes (resumable)")
    args = ap.parse_args()

    budget_s = args.max_minutes * 60.0
    started = time.time()
    resume_marker = (args.pair or "ALL") + (args.months or "")

    data_dir = Path(args.data)
    zips_dir = Path(args.zips)
    zips_dir.mkdir(parents=True, exist_ok=True)

    if args.pair and args.months:
        jobs = [(args.pair, args.months.split(","))]
    else:
        targets = [args.pair] if args.pair else PAIRS
        jobs = []
        for pair in targets:
            missing = [mm for mm in month_iter() if mm not in months_on_disk(data_dir, pair)]
            if missing:
                jobs.append((pair, missing))
            else:
                print(f"[backfill] {pair}: nothing missing on disk")

    session = requests.Session()
    done_any = False
    for pair, missing in jobs:
        log_path = Path(f"/home/z/my-project/data/hx-backfill-{pair}-20261130.json")
        log = {"started_utc": datetime.now(timezone.utc).isoformat(),
               "resume_marker": resume_marker, "results": []}
        print(f"[backfill] {pair}: {len(missing)} missing months: {missing}",
              flush=True)
        for month in missing:
            if time.time() - started > budget_s:
                print(f"[backfill] time budget exhausted; exiting cleanly "
                      f"(resume by re-running)", flush=True)
                log["finished_utc"] = datetime.now(timezone.utc).isoformat()
                log_path.write_text(json.dumps(log, indent=1), encoding="utf-8")
                return
            entry = {"pair": pair, "month": month}
            try:
                zip_path, nbytes = fetch_zip(session, pair, month, zips_dir)
                entry["zip_bytes"] = nbytes
                entry["zip_sha256"] = subprocess.run(
                    ["sha256sum", str(zip_path)], capture_output=True, text=True, check=True
                ).stdout.split()[0]
                out_csv = data_dir / f"{pair}_{month}_M1.csv"
                manifest = import_histdata_ticks(
                    zip_path,
                    out_csv,
                    instrument=pair,
                    price_digits=PRICE_DIGITS[pair],
                    label_clock_policy="repair",
                )
                entry["row_count"] = manifest["row_count"]
                entry["start_timestamp"] = manifest["start_timestamp"]
                entry["end_timestamp"] = manifest["end_timestamp"]
                v = manifest["label_clock_verification"]
                entry["clock_defect_found"] = v["defect_found"]
                entry["clock_shifted_segments"] = v["shifted_segments"]
                entry["clock_anchor_summary"] = [
                    {"anchor": s.get("anchor"), "offset": s.get("offset_hours"),
                     "votes": s.get("votes"), "dissent": s.get("dissent")}
                    for s in v["segments"]
                ]
                zip_path.unlink()  # provenance (sha256) recorded in manifest
                entry["status"] = "ok"
                done_any = True
                print(f"[backfill] {pair} {month}: imported {manifest['row_count']} rows "
                      f"(defect={v['defect_found']}, shifted={v['shifted_segments']})",
                      flush=True)
            except Exception as exc:  # noqa: BLE001 - logged, never silent
                entry["status"] = "failed"
                entry["error"] = f"{type(exc).__name__}: {exc}"
                print(f"[backfill] {pair} {month}: FAILED {entry['error']}",
                      flush=True)
            log["results"].append(entry)
            log_path.write_text(json.dumps(log, indent=1), encoding="utf-8")
            time.sleep(args.sleep)
        log["finished_utc"] = datetime.now(timezone.utc).isoformat()
        log_path.write_text(json.dumps(log, indent=1), encoding="utf-8")
    print(f"[backfill] done (any imported this run: {done_any}).", flush=True)


if __name__ == "__main__":
    main()
