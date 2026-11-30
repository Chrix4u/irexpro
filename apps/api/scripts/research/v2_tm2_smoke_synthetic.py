#!/usr/bin/env python3
"""SYNTHETIC end-to-end smoke test of the TM2 replay pipeline (NOT a result).

Builds a schema-v4 export set (CSV + manifest + .sha256 + completion marker,
correctly hashed) from SYNTHETIC entries placed on real November M1 bars
inside the frozen cohort window, runs v2_tm2_run.main() end-to-end (models,
decision grid, mapping, ladder, USD block) and checks the artifact structure.
The output is written under /tmp and is NEVER a research result: it carries
status SYNTHETIC_SMOKE and must not be committed or cited.

  python3 v2_tm2_smoke_synthetic.py
"""
import csv
import hashlib
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core

REPO = Path("/home/z/my-project/repo")
CORPUS = Path("/home/z/my-project/data/m1-november-20261130")
FREEZE = json.load(open(CORPUS / "cohort-freeze.json"))
OUT = Path("/tmp/tm2-synthetic-smoke")
OUT.mkdir(exist_ok=True)
failures = []


def check(name, cond):
    print(("ok  " if cond else "FAIL ") + name)
    if not cond:
        failures.append(name)


# synthetic entries: every 7th hourly bar of each pair inside the window
import v2_tm2_run as tm2
rows = []
n = 0
for pair in core.SIG_PAIRS:
    files = sorted(CORPUS.glob(f"{pair}_*_M1.csv"))
    import pandas as pd
    df = pd.read_csv(files[0], usecols=["timestamp", "close"])
    ts = pd.to_datetime(df["timestamp"], utc=True, format="ISO8601")
    epoch = ((ts - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta(seconds=1)).astype("int64").to_numpy()
    m = (epoch >= FREEZE["start"]) & (epoch <= FREEZE["end"])
    idx = np.flatnonzero(m)[::97][:8]
    for i in idx:
        n += 1
        t = int(epoch[i])
        price = float(df["close"].to_numpy()[i])
        r = {c: "" for c in tm2.EXPORT_COLUMNS}
        r.update({
            "tradeRef": f"S-{n:016x}", "instrument": pair,
            "direction": "BUY" if n % 2 else "SELL",
            "openedAt": datetime.fromtimestamp(t + 7, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
            "closedAt": datetime.fromtimestamp(t + 3600, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
            "accountCurrency": "USD", "entryPrice": f"{price:.5f}",
            "exitPrice": f"{price * 1.0005:.5f}", "lotSize": "0.10",
            "realizedPnlGross": "5.00", "commission": "-0.70", "swap": "0.00",
            "netPnlUsd": "4.30", "realisedPnlSemantics": tm2.DECLARED_CONVENTION,
            "grossReconciliation": "MATCH", "pnlComposition": "MATCH",
            "pairedCohortEligible": "true", "cohortExclusionReason": "",
            "entryEvidenceFills": "1", "entryEvidenceQtyLots": "0.10",
            "entryEvidenceVwap": f"{price:.5f}", "entryEvidenceStatus": "OK",
            "exitEvidenceFills": "1", "exitEvidenceQtyLots": "0.10",
            "exitEvidenceVwap": f"{price * 1.0005:.5f}", "exitEvidenceStatus": "OK",
        })
        rows.append(r)
lines = [",".join(tm2.EXPORT_COLUMNS)]
for r in rows:
    lines.append(",".join(str(r.get(c, "")) for c in tm2.EXPORT_COLUMNS))
csv_text = "\n".join(lines) + "\n"
csv_path = OUT / "SYNTHETIC.csv"
csv_path.write_text(csv_text)
csv_sha = hashlib.sha256(csv_text.encode()).hexdigest()
man_path = OUT / "SYNTHETIC.manifest.json"
man_path.write_text(json.dumps({
    "schemaVersion": 5, "csvSha256": csv_sha, "rows": len(rows),
    "scope": {"brokerId": "pepperstone-ctrader", "accountType": "DEMO"},
    "pnlConvention": {"applied": tm2.DECLARED_CONVENTION, "provenance": "synthetic"},
    "pairedCohort": {"eligible": len(rows), "excluded": 0},
    "frozenCohort": {"entryStartUtc": FREEZE["startUtc"],
                     "entryEndUtc": FREEZE["endUtc"],
                     "settlementCutoffUtc": "2026-11-30T00:00:00Z"},
    "brokerReportReconciliation": {"net": {"pass": True}},
    "certifiedPairedClaim": {"eligible": True, "reason": "synthetic"},
    "note": "SYNTHETIC SMOKE — not evidence",
}))
man_sha = hashlib.sha256(man_path.read_bytes()).hexdigest()
side = OUT / "SYNTHETIC.sha256"
side.write_text(f"{csv_sha}  SYNTHETIC.csv\n{man_sha}  SYNTHETIC.manifest.json\n")
comp = OUT / "SYNTHETIC.complete.json"
comp.write_text(json.dumps({"complete": True, "schemaVersion": 5, "csvSha256": csv_sha,
                           "manifestSha256": man_sha,
                           "sidecarSha256": hashlib.sha256(side.read_bytes()).hexdigest()}))
print(f"synthetic export: {len(rows)} rows across {len(core.SIG_PAIRS)} pairs")

res_path = OUT / "SYNTHETIC-result.json"
p = subprocess.run([sys.executable, str(REPO / "apps/api/scripts/research/v2_tm2_run.py"),
                    "--export-csv", str(csv_path), "--export-manifest", str(man_path),
                    "--cohort-freeze", str(CORPUS / "cohort-freeze.json"),
                    "--out", str(res_path)],
                   capture_output=True, text=True)
tail = "\n".join(p.stdout.strip().splitlines()[-6:])
print(tail)
check("replay main() runs end-to-end on the rebuilt decision grid", p.returncode in (0, 3))
check("artifact written", res_path.exists())
if res_path.exists():
    res = json.load(open(res_path))
    check("status INSUFFICIENT_N on the synthetic 48-row set (no claims)", res.get("status") == "INSUFFICIENT_N")
    check("denominator = frozen selection", res.get("denominator") == len(rows))
    fs = res["full_set"]
    check("full ladder + v1 + usd + ambiguity sensitivity present",
          {"P0", "P4", "v1_actual", "usd", "ambiguous_sensitivity", "P5_overlay"} <= set(fs))
    usd = fs["usd"]
    check("USD block: V1 actual + every arm with paired delta CI, improved losers, harmed winners",
          {"V1_actual", "arms", "actual_commission_sensitivity", "entry_approximation_disclosure"} <= set(usd)
          and set(usd["arms"]) == set(tm2.ISOLATED_POLICIES)
          and all({"total_net_usd", "profit_factor", "max_drawdown_usd",
                   "paired_delta_vs_v1_usd", "losers_improved", "avoided_losses_usd",
                   "winners_harmed", "mbb_mean_usd"} <= set(v) for v in usd["arms"].values()))
    check("execution realism labelled (bar-close approximation, per-arm ambiguity)",
          res["execution_realism"]["path_model"] == tm2.PATH_MODEL
          and "ambiguous_entry_bar_by_policy" in res["execution_realism"])
    check("dataset vintage disclosure present with the reference-build comparison",
          "referenceBuild" in res["datasetVintage"]
          and res["datasetVintage"]["referenceBuild"]["byteIdentical"] == 64)
    check("cohort window applied, export bounds BOUND to the freeze",
          res["export"]["cohortWindow"]["end"] == FREEZE["end"]
          and res["export"]["frozenCohort"]["entryEndUtc"] == FREEZE["endUtc"])
    check("broker-report reconciliation + certified flag carried through",
          res["brokerReportReconciliation"]["net"]["pass"] is True
          and res["certifiedPairedClaim"]["eligible"] is True)
    # the SYNTHETIC artifact is never a result: mark + remove
    res_path.unlink()
    print("synthetic result artifact deleted (never a research result)")
print()
print("FAILED: " + str(failures) if failures else "all synthetic smoke checks passed")
sys.exit(1 if failures else 0)
