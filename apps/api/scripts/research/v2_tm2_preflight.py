#!/usr/bin/env python3
"""SIG-TM2 replay PRE-FLIGHT — everything that can be verified BEFORE the
operator export exists (Amendment #4 execution order, step 2).

Checks, without any private data:
  1. decision-grid dataset npz hashes vs its own corpus manifest;
  2. decision grid alignment vs the rebuilt corpus (fail-closed guard);
  3. vintage disclosure vs the ORIGINAL dataset build (identical / revised /
     missing by name);
  4. frozen cohort artifact present, derived from the corpus vintage, and
     the November coverage report for the frozen window passes;
  5. optional: export artifacts present + bound (hashes/counts) when the
     operator export has been copied into the sandbox;
  6. tick directory presence (close-only basis disclosed otherwise).

Exit 0 = READY (or READY_WITH_DISCLOSURES), 2 = BLOCKED (export missing),
3 = a fail-closed check failed. Prints a machine-readable JSON block.
Research-only. Never order authority.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm2_run as tm2

NOV_DIR = Path("/home/z/my-project/data/m1-november-20261130")
EXPORT_DIR = Path("/home/z/my-project/data/v1-demo-trade-history")


def preflight(export_dir: Path | None, tick_dir: Path | None) -> dict:
    out = {"artifact": "sig-tm2-preflight", "checks": {}, "blockers": [],
           "disclosures": []}
    checks = out["checks"]

    def ok(name, cond, detail=None):
        checks[name] = {"ok": bool(cond), "detail": detail}
        if not cond:
            out["blockers"].append(name)

    # 1-3. dataset vintage + alignment (needs the frozen models only for
    # predictions; alignment itself is dataset-vs-corpus)
    try:
        vint = tm2.verify_dataset_vintage(tm2.EVAL_DS, tm2.EVAL_M1,
                                         tm2.REFERENCE_BUILD_MANIFEST)
        ok("dataset_npz_hashes", vint["npzVerified"] == f"6/{len(core.SIG_PAIRS)}")
        ok("dataset_corpus_binding", not vint["missing"] and not vint["revised"])
        ref = vint.get("referenceBuild") or {}
        out["vintage"] = {"inputMonths": vint["inputMonths"],
                          "byteIdenticalToOriginalBuild": ref.get("byteIdentical"),
                          "originalMonths": ref.get("months"),
                          "revisedOrReplaced": ref.get("revisedOrReplaced"),
                          "missing": ref.get("missing")}
        if ref.get("missing"):
            out["disclosures"].append(
                f"months missing vs the original build (not in the November "
                f"window): {ref['missing']}")
        if ref.get("revisedOrReplaced"):
            out["disclosures"].append(
                f"months revised/replaced vs the original build: "
                f"{ref['revisedOrReplaced']}")
        import v2_tm_run as tmr
        import numpy as np
        aligned = True
        rows = {}
        for pair in core.SIG_PAIRS:
            d, _ = tmr.load_npz(tm2.EVAL_DS, pair)
            m1 = core.load_pair_m1(tm2.EVAL_M1, pair)
            try:
                tmr.verify_corpus_alignment(m1, d, pair)
            except SystemExit:
                aligned = False
            dt = d[f"L{tmr.HORIZON}_dec_time"].astype("int64")
            rows[pair] = {"decisions": int(len(dt)),
                          "first": int(dt.min()), "last": int(dt.max())}
        ok("decision_grid_alignment", aligned, rows)
    except SystemExit as e:
        ok("dataset_vintage", False, str(e))
    except FileNotFoundError as e:
        ok("dataset_present", False, str(e))

    # 4. frozen cohort + coverage for the frozen window
    freeze_path = NOV_DIR / "cohort-freeze.json"
    cov_path = NOV_DIR / "coverage-report-frozen-cohort.json"
    if freeze_path.exists():
        fz = json.load(open(freeze_path))
        ok("cohort_freeze_present", fz.get("frozenBeforeReplay") is True,
           {"start": fz.get("startUtc"), "end": fz.get("endUtc")})
        cov_ok = False
        if cov_path.exists():
            cov = json.load(open(cov_path))
            cov_ok = bool(cov.get("pass")) \
                and cov["required_window"]["last_entry"] == fz["end"]
        ok("coverage_frozen_window_pass", cov_ok)
        # the corpus vintage recorded at freeze time must be the one on disk
        import hashlib
        vintage_ok = all(
            (NOV_DIR / name).exists()
            and hashlib.sha256((NOV_DIR / name).read_bytes()).hexdigest() == h
            for name, h in fz["corpusVintage"].items())
        ok("november_vintage_unchanged_since_freeze", vintage_ok)
    else:
        ok("cohort_freeze_present", False, str(freeze_path))

    # 5. export artifacts (operator-run; absent until performed)
    export = None
    if export_dir and export_dir.exists():
        csvs = sorted(export_dir.glob("v1_demo_trade_history_*.csv"))
        if csvs:
            csv_p = csvs[0]
            try:
                rows, meta = tm2.load_export(str(csv_p), str(csv_p)[:-4] + ".manifest.json",
                                             str(csv_p)[:-4] + ".sha256",
                                             str(csv_p)[:-4] + ".complete.json")
                export = {"rowsFrozen": meta["frozenSelection"],
                           "rowsEligible": len(rows),
                           "eligibilityExclusions": meta["eligibilityExclusions"],
                           "first": meta.get("firstOpenedAt"),
                           "last": meta.get("lastOpenedAt"),
                           "convention": meta["appliedConvention"],
                           "frozenCohort": meta.get("frozenCohort")}
                ok("export_bound", True, export)
                # export bounds must match the freeze file (follow-up review)
                fz = json.load(open(freeze_path))
                try:
                    tm2.verify_cohort_binding(meta, fz)
                    ok("export_cohort_matches_freeze", True,
                       meta.get("frozenCohort"))
                except SystemExit as e:
                    ok("export_cohort_matches_freeze", False, str(e))
                recon = meta.get("brokerReportReconciliation")
                cert = meta.get("certifiedPairedClaim") or {}
                # Aggregate reconciliation is a descriptive cross-check,
                # not proof of exact independent deal identity.
                ok("broker_report_reconciliation_present",
                   recon is not None and recon.get("net", {}).get("pass") is True
                   and recon.get("gross", {}).get("pass") is True,
                   cert.get("reason"))
                out["disclosures"].append(
                    "UNVERIFIED_INDEPENDENT_DEAL_IDENTITY: descriptive "
                    "research only; no certified paired performance claim")
            except SystemExit as e:
                ok("export_bound", False, str(e))
    if export is None:
        out["blockers"].append("OPERATOR_EXPORT_NOT_PERFORMED")
    elif not out["checks"].get("broker_report_reconciliation_present", {}).get("ok"):
        out["disclosures"].append(
            "no passing broker-report reconciliation on the export: the "
            "replay may run descriptively but NO certified paired "
            "performance claim may be made. Gross and net totals plus "
            "independent deal-identity matching are required.")
    # entries after the frozen cutoff will be cohort-excluded (disclosed)
    if export and export.get("last"):
        from datetime import datetime, timezone
        try:
            last_t = datetime.fromisoformat(export["last"].replace("Z", "+00:00")).timestamp()
            if last_t > json.load(open(freeze_path))["end"]:
                out["disclosures"].append(
                    "export contains entries after the frozen cohort end; "
                    "they are excluded and counted against the full "
                    "frozen selection")
        except (ValueError, KeyError):
            pass
    # 6. tick paths
    out["tickDir"] = str(tick_dir) if tick_dir and Path(tick_dir).exists() else None
    if not out["tickDir"]:
        out["disclosures"].append(
            "no tick directory: entry bars use the conservative close-only "
            "basis; the path model is an M1 bar-close approximation, NOT "
            "tick replay")
    out["status"] = ("BLOCKED" if any(b != "OPERATOR_EXPORT_NOT_PERFORMED"
                                      for b in out["blockers"])
                    else "BLOCKED_ON_EXPORT" if out["blockers"]
                    else "READY" if not out["disclosures"]
                    else "READY_WITH_DISCLOSURES")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--export-dir", default=str(EXPORT_DIR))
    ap.add_argument("--tick-dir", default=None)
    args = ap.parse_args()
    res = preflight(Path(args.export_dir), Path(args.tick_dir)
                    if args.tick_dir else None)
    print(json.dumps(res, indent=1, default=str))
    return 2 if res["status"] == "BLOCKED_ON_EXPORT" else \
        3 if res["status"] == "BLOCKED" else 0


if __name__ == "__main__":
    sys.exit(main())
