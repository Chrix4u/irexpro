#!/usr/bin/env python3
"""
V2 TM2 — replay the frozen TM management layer on the V1 Champion's
ACTUAL Pepperstone cTrader DEMO entries (SIG-TM2 pre-registration +
Amendments #2-#4:
docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md,
docs/research/AI_ENGINE_V2_TM2_AMENDMENT2_20261130.md,
docs/research/AI_ENGINE_V2_TM2_AMENDMENT4_20261130.md).

Arms compared on IDENTICAL actual entries:
  V1  — the actual broker outcomes recorded in the export (realized
        net, descriptive);
  P0  — identical-entry naive management baseline (SL/TP 1 ATR, 240 min);
  P1/P2/P3 — individually isolated exit-management enhancements
        (adaptive barriers / duration exits / trailing only);
  P4  — full AI management;
  P5  — cost-aware veto overlay (per-entry flag + all-decision
        accounting incl. abstentions).

Entries use the ACTUAL executed entry prices from the export (never
silently substituted bar opens — the basis offset is recorded and
reported). Single-shot: runs once on the frozen export; any re-run
requires a new pre-registration.

Export binding (Amendment #4, re-review item 4): the CSV, manifest, .sha256
sidecar and atomic completion marker are bound together (every hash cross-
checked against the actual file bytes); manifest row counts must equal the
CSV; duplicate refs, non-finite economics and conflicting fill flags abort;
eligibility exclusions and data-coverage exclusions are counted against the
FULL frozen selection (manifest.rows) — the same paired denominator.

Path model: M1 BAR-CLOSE APPROXIMATION. Intrabar sequences are inferred
from OHLC extremes; this is NOT tick replay. When a post-fill tick path is
available for the entry bar it is used (basis 'tick'); otherwise the entry
bar contributes only its close. Ambiguous entry-bar barrier crossings are
flagged PER ARM and the per-arm unambiguous subset is reported as a
sensitivity — never silently resolved.

Monetary outcomes: converted at the EXIT price with the ACTUAL lot size and
the frozen cost components (spread + slippage + financing converted at the
exit pip value, commission in USD). There is no 0.1-lot fallback; a row
without an actual lot size is excluded by name.

Usage:
  python3 v2_tm2_run.py --export-csv CSV --export-manifest JSON
      [--sidecar SHA256] [--complete JSON] [--tick-dir DIR] [--out FILE]
      [--cohort-freeze JSON]

Exit codes: 0 ok (or INSUFFICIENT_N recorded) · 3 export/coverage
failure. Research-only. Never order authority. No production imports.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm

# v2_tm_run imports sklearn at module level; the CI test environment
# installs only numpy+pandas, so it is imported lazily at the (non-CI)
# use sites instead of at module level.

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
OUT = f"{RUNS}/sig-tm2-replay.json"
# Decision grid on the NEW corpus vintage (Amendment #4 §7): rebuilt with
# the frozen feature builder + frozen models, alignment-guarded; the
# original dataset-beyond-20261130 build is the reference for the vintage
# disclosure. Env overrides TM2_EVAL_DS / TM2_EVAL_M1.
EVAL_DS = f"{RUNS}/dataset-tm2-20261130"
EVAL_M1 = "/home/z/my-project/data/m1-tm2-replay-20261130"
REFERENCE_BUILD_MANIFEST = f"{RUNS}/dataset-beyond-20261130/corpus-manifest.json"
HORIZON_S = 240 * 60
MAX_REFERENCE_AGE_S = 3600   # stale hourly reference => data gap => exclude
MAX_PATH_GAP_S = 600         # >10 min hole inside a trade path => exclude
MIN_N = 100                  # Amendment #2: DEMO-scale INSUFFICIENT_N guard
COVERAGE_ABORT_FRAC = 0.10   # >10% exclusions => DATA_COVERAGE abort
ISOLATED_POLICIES = ("P0", "P1", "P2", "P3", "P4")
PREREG = "docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md"
AMENDMENT2 = "docs/research/AI_ENGINE_V2_TM2_AMENDMENT2_20261130.md"
AMENDMENT4 = "docs/research/AI_ENGINE_V2_TM2_AMENDMENT4_20261130.md"
EXPORT_SCHEMA_VERSION = 5
DECLARED_CONVENTION = "GROSS_SEPARATE_SIGNED_COSTS"
PATH_MODEL = ("M1 BAR-CLOSE APPROXIMATION — intrabar sequence inferred from "
              "OHLC extremes; NOT tick replay")
USD_QUOTE_PAIRS = ("EURUSD", "GBPUSD", "AUDUSD")

# Derived UTC boundary (review finding 1; was hand-typed 1793577600 =
# 2026-11-02T00:00Z, not the documented 2026-11-01). The DEMO evidence
# window (post 2026-11-14) is classified per Amendment #2: SIG-out-of-fit
# and beyond the HX sealed-test window, but within the HX corpus
# collection range — provenance disclosed, never labelled 'untouched'.
OUT_OF_FIT_START = core.utc_epoch("2026-04-01")
DEMO_PERIOD_START = core.utc_epoch("2026-11-14")

# Export schema v5 (v1_signal_history_export.cjs, schemaVersion 5 —
# re-review items 1-2 + follow-up: verified gross under ONE convention,
# fill quantities IN LOTS (production unit), explicit paired-cohort
# eligibility, frozen cohort bounds enforced at export, broker-report
# reconciliation on the identical selected trade set).
EXPORT_COLUMNS = [
    "tradeRef", "instrument", "direction", "openedAt", "closedAt",
    "accountCurrency", "entryPrice", "exitPrice", "lotSize",
    "realizedPnlGross", "realisedPnlSemantics", "grossReconciliation",
    "commission", "swap", "netPnlUsd", "priceImpliedGrossPnlUsd",
    "pnlComposition", "pairedCohortEligible", "cohortExclusionReason",
    "maxFavorablePnl", "maxAdversePnl", "mfeMaeSource",
    "pathObservationCount", "pathLastObservedAt", "closeReason",
    "stopLoss", "takeProfit", "trailingStopPips", "entryEvidenceFills",
    "entryEvidenceQtyLots", "entryEvidenceVwap", "entryEvidenceStatus",
    "exitEvidenceFills", "exitEvidenceQtyLots", "exitEvidenceVwap",
    "exitEvidenceStatus", "signalSource",
    "externalProviderCode", "executionAuthorityPath", "strategyRoute",
    "decisionPolicyVersion", "modelVersion", "timeframe",
    "preEntryDecisionRoute", "preEntryDecisionAt", "preEntryDecisionLink",
]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: str) -> str:
    return core.sha256_file(path)


def parse_ts(v: str) -> float:
    """Epoch seconds (float — milliseconds preserved) from ISO-8601 UTC or
    epoch-seconds strings."""
    if not v:
        return float("nan")
    if v.replace(".", "", 1).isdigit():
        return float(v)
    return datetime.fromisoformat(v.replace("Z", "+00:00")) \
        .astimezone(timezone.utc).timestamp()


def _abort(code: str, detail: str = ""):
    print(f"{code}: {detail}" if detail else code)
    raise SystemExit(3)


def _parse_sidecar(text: str) -> dict:
    out = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and len(parts[0]) == 64:
            out[parts[1]] = parts[0]
    return out


def _finite(v) -> bool:
    try:
        return math.isfinite(float(v))
    except (TypeError, ValueError):
        return False


def load_export(csv_path: str, manifest_path: str, sidecar_path: str | None = None,
                complete_path: str | None = None,
                allowed_conventions: tuple = (DECLARED_CONVENTION,)):
    """Load + fail-closed validate the frozen V1 DEMO export (schema v5).

    Binds ALL artifacts: CSV + manifest + .sha256 sidecar + atomic
    completion marker, every hash cross-checked against the actual bytes;
    manifest row count must equal the CSV; duplicate refs, non-finite
    economics and eligibility-flag inconsistencies abort. Rows the exporter
    excluded from the paired cohort are counted (by reason) against the
    FULL frozen selection and never replayed. Returns (rows, meta)."""
    sidecar_path = sidecar_path or (csv_path[:-4] + ".sha256"
                                    if csv_path.endswith(".csv") else None)
    complete_path = complete_path or (csv_path[:-4] + ".complete.json"
                                      if csv_path.endswith(".csv") else None)
    for label, p in (("CSV", csv_path), ("MANIFEST", manifest_path),
                     ("SIDECAR", sidecar_path), ("COMPLETION", complete_path)):
        if not p or not Path(p).exists():
            _abort("EXPORT_ARTIFACT_MISSING",
                   f"{label} artifact missing: {p} (an export is complete "
                   f"only with its .sha256 sidecar and .complete.json marker)")
    try:
        text = open(csv_path, encoding="utf-8").read()
        meta = json.load(open(manifest_path, encoding="utf-8"))
        sidecar = _parse_sidecar(open(sidecar_path, encoding="utf-8").read())
        complete = json.load(open(complete_path, encoding="utf-8"))
    except (OSError, ValueError) as e:
        _abort("EXPORT_UNREADABLE", type(e).__name__)
    csv_name = Path(csv_path).name
    man_name = Path(manifest_path).name
    csv_sha = sha256_file(csv_path)
    man_sha = sha256_file(manifest_path)
    side_sha = sha256_file(sidecar_path)
    if meta.get("schemaVersion") != EXPORT_SCHEMA_VERSION:
        _abort("EXPORT_WRONG_SCHEMA", f"expected v{EXPORT_SCHEMA_VERSION}, got "
               f"{meta.get('schemaVersion')}")
    if complete.get("complete") is not True \
            or complete.get("schemaVersion") != EXPORT_SCHEMA_VERSION:
        _abort("EXPORT_INCOMPLETE", "completion marker is not a complete v4 export")
    # every hash must agree with the actual file bytes
    if meta.get("csvSha256") != csv_sha or sidecar.get(csv_name) != csv_sha \
            or complete.get("csvSha256") != csv_sha:
        _abort("EXPORT_TAMPERED", "csv sha256 disagrees across artifacts")
    if sidecar.get(man_name) != man_sha or complete.get("manifestSha256") != man_sha:
        _abort("EXPORT_TAMPERED", "manifest sha256 disagrees across artifacts")
    if complete.get("sidecarSha256") != side_sha:
        _abort("EXPORT_TAMPERED", "sidecar sha256 disagrees with the completion marker")
    scope = meta.get("scope", {})
    if scope.get("brokerId") != "pepperstone-ctrader" or scope.get("accountType") != "DEMO":
        _abort("EXPORT_WRONG_SCOPE", "not a pepperstone-ctrader DEMO export")
    if not meta.get("frozenCohort"):
        _abort("EXPORT_COHORT_BOUNDS_MISSING",
               "the manifest carries no frozenCohort block — schema v5 "
               "exports are bounded to the frozen cohort at export time")
    applied = (meta.get("pnlConvention") or {}).get("applied")
    if applied not in allowed_conventions:
        _abort("EXPORT_WRONG_CONVENTION",
               f"export applied {applied!r}; this replay accepts "
               f"{allowed_conventions} (an alternate convention must be named "
               f"explicitly AND carry provenance in the manifest)")
    if applied != DECLARED_CONVENTION and not (meta.get("pnlConvention") or {}).get("provenance"):
        _abort("EXPORT_CONVENTION_NO_PROVENANCE", applied)
    reader = csv.DictReader(text.splitlines())
    if reader.fieldnames != EXPORT_COLUMNS:
        _abort("EXPORT_INVALID_COLUMNS", f"{len(reader.fieldnames or [])} columns")
    rows, n_total = [], 0
    seen = set()
    skipped_non_sig = 0
    eligibility_exclusions: dict = {}
    elig_non_sig = excl_non_sig = 0
    for r in reader:
        n_total += 1
        ref = r["tradeRef"]
        if not ref or ref in seen:
            _abort("EXPORT_DUPLICATE_TRADE_REF", "blank or duplicate tradeRef")
        seen.add(ref)
        opened = parse_ts(r["openedAt"])
        if not math.isfinite(opened):
            _abort("EXPORT_INVALID_OPENED_AT", "non-finite openedAt")
        if r["direction"] not in ("BUY", "SELL"):
            _abort("EXPORT_INVALID_DIRECTION", r["direction"])
        if r["accountCurrency"] != "USD":
            _abort("EXPORT_WRONG_ACCOUNT_CURRENCY", r["accountCurrency"])
        entry_price = float(r["entryPrice"]) if r["entryPrice"] else None
        if entry_price is None or not (entry_price > 0) or not math.isfinite(entry_price):
            _abort("EXPORT_INVALID_ENTRY_PRICE", "entry price must be finite and > 0")
        lot = float(r["lotSize"]) if r["lotSize"] else None
        if lot is not None and not (lot > 0 and math.isfinite(lot)):
            _abort("EXPORT_INVALID_LOT_SIZE", "lot size must be finite and > 0")
        net = float(r["netPnlUsd"]) if r["netPnlUsd"] else None
        gross = float(r["realizedPnlGross"]) if r["realizedPnlGross"] else None
        for label, v in (("netPnlUsd", net), ("realizedPnlGross", gross)):
            if v is not None and not math.isfinite(v):
                _abort("EXPORT_NON_FINITE_ECONOMICS", label)
        # independent re-verification of the exporter's eligibility flag
        indep_ok = (
            r["grossReconciliation"] == "MATCH"
            and r["realisedPnlSemantics"] == applied
            and r["entryEvidenceStatus"] != "MISMATCH"
            and r["exitEvidenceStatus"] != "MISMATCH"
            and net is not None and math.isfinite(net)
            and lot is not None and lot > 0)
        flagged = r["pairedCohortEligible"] == "true"
        if flagged and not indep_ok:
            _abort("EXPORT_ELIGIBILITY_INCONSISTENT",
                   "a row flagged eligible fails independent re-verification "
                   "(convention/costs/lot/fill evidence)")
        if r["instrument"] not in core.SIG_PAIRS:
            skipped_non_sig += 1          # counted against the full selection
            if flagged:
                elig_non_sig += 1
            else:
                excl_non_sig += 1
                reason = r["cohortExclusionReason"] or "UNSPECIFIED"
                eligibility_exclusions[reason] = eligibility_exclusions.get(reason, 0) + 1
            continue
        if not flagged:
            reason = r["cohortExclusionReason"] or "UNSPECIFIED"
            eligibility_exclusions[reason] = eligibility_exclusions.get(reason, 0) + 1
            continue
        rows.append({
            "tradeRef": ref, "pair": r["instrument"],
            "dir_long": r["direction"] == "BUY",
            "opened_at": float(opened),                 # precise fill time (s)
            "opened_at_iso": r["openedAt"],
            "entry_price_actual": entry_price,
            "lot_size": lot,
            "v1_net_pnl": net,
            "v1_gross_pnl": gross,
            "v1_commission": float(r["commission"]) if r["commission"] else None,
            "v1_swap": float(r["swap"]) if r["swap"] else None,
            "v1_close_reason": r["closeReason"],
            "v1_pnl_composition": r["pnlComposition"],
            "v1_pnl_semantics": r["realisedPnlSemantics"],
            "v1_gross_reconciliation": r["grossReconciliation"],
            "entry_evidence_status": r["entryEvidenceStatus"],
            "exit_evidence_status": r["exitEvidenceStatus"],
            "decision_link": r["preEntryDecisionLink"],
        })
    if n_total != meta.get("rows"):
        _abort("EXPORT_MANIFEST_ROWS_MISMATCH",
               f"manifest rows={meta.get('rows')} but csv has {n_total}")
    cohort = meta.get("pairedCohort") or {}
    n_excl = sum(eligibility_exclusions.values())
    if cohort.get("eligible") is not None \
            and cohort["eligible"] != len(rows) + elig_non_sig:
        _abort("EXPORT_COHORT_COUNTS_MISMATCH",
               f"manifest eligible={cohort['eligible']} but rows carry "
               f"{len(rows) + elig_non_sig} eligible flags")
    if cohort.get("excluded") is not None and cohort["excluded"] != n_excl:
        _abort("EXPORT_COHORT_COUNTS_MISMATCH",
               f"manifest excluded={cohort['excluded']} but rows carry "
               f"{n_excl} exclusion flags")
    meta.update({
        "skippedNonSigPairs": skipped_non_sig,
        "frozenSelection": n_total,
        "eligibilityExclusions": eligibility_exclusions,
        "appliedConvention": applied,
        "artifactHashes": {"csv": csv_sha, "manifest": man_sha,
                           "sidecar": side_sha},
        "completionMarker": Path(complete_path).name,
    })
    return rows, meta


def verify_cohort_binding(meta, cohort_freeze):
    """The export must have been bounded to the SAME frozen cohort the
    replay uses (follow-up review): the exporter enforces --cohort-start/
    --cohort-end/--settlement-cutoff in SQL, so every exported row already
    lies inside the window; a replay whose freeze file disagrees with the
    export's bounds aborts rather than double-filtering silently."""
    fc = (meta.get("frozenCohort") or {})
    if not fc:
        _abort("EXPORT_COHORT_BOUNDS_MISSING",
               "the manifest carries no frozenCohort block — the exporter "
               "must be run with --cohort-start/--cohort-end (schema v5)")
    def _ms(v):
        return int(v) if isinstance(v, (int, float)) else int(parse_ts(v))
    exp = (_ms(fc["entryStartUtc"]), _ms(fc["entryEndUtc"]))
    got = (int(cohort_freeze["start"]), int(cohort_freeze["end"]))
    if exp != got:
        _abort("EXPORT_COHORT_MISMATCH",
               f"export bounds {exp} != cohort-freeze bounds {got}; re-export "
               "with the frozen cohort bounds or use the matching freeze file")
    # Existing November freeze predates explicit settlement binding. Its
    # documented fixed cutoff is the SQL regression/runbook fixture, not
    # the wall clock. A different cohort must pre-register its own cutoff.
    fixed = cohort_freeze.get("settlementCutoffUtc")
    if fixed is None and got == (1794268800, 1795991400):
        fixed = "2026-11-30T00:00:00Z"
    if not fixed or not fc.get("settlementCutoffUtc"):
        _abort("EXPORT_SETTLEMENT_CUTOFF_MISSING",
               "freeze and export require a fixed settlement cutoff")
    if _ms(fc["settlementCutoffUtc"]) != _ms(fixed) or _ms(fixed) < got[1]:
        _abort("EXPORT_SETTLEMENT_CUTOFF_MISMATCH",
               "manifest settlement cutoff disagrees with the frozen cutoff")


# ── dataset vintage (Amendment #4: bind the decision grid to its corpus)
def verify_dataset_vintage(ds_dir: str, m1_dir: str,
                          reference_manifest: str | None = None) -> dict:
    """Independently verify the frozen eval dataset against its corpus:
    every npz hash must match the dataset's own corpus-manifest, and every
    input month's CSV hash is compared with the hash recorded at build time.
    With reference_manifest (the ORIGINAL dataset build's corpus-manifest),
    the same CSVs are also compared against the original build so provider
    revisions, new vintages and missing months are disclosed by name.
    Returns a disclosure block. The decision-grid alignment guard
    (core.verify_corpus_alignment) remains the fail-closed gate on the data
    itself; this block reports provenance honestly and never claims byte
    identity it cannot prove."""
    man_path = Path(ds_dir) / "corpus-manifest.json"
    if not man_path.exists():
        raise SystemExit(f"DATASET_MANIFEST_MISSING: {man_path}")
    man = json.load(open(man_path, encoding="utf-8"))
    npz_ok = 0
    for pair in core.SIG_PAIRS:
        p = Path(ds_dir) / pair / f"{pair}.npz"
        rec = (man.get("pairs") or {}).get(pair)
        if not p.exists() or not rec:
            raise SystemExit(f"DATASET_NPZ_MISSING: {pair}")
        if sha256_file(str(p)) != rec.get("sha256"):
            raise SystemExit(f"DATASET_NPZ_MODIFIED: {pair}")
        npz_ok += 1
    identical, revised, missing = [], [], []
    for x in man.get("inputManifests", []):
        fn = x["file"].replace(".manifest.json", ".csv")
        p = Path(m1_dir) / fn
        if not p.exists():
            missing.append(fn)
        elif sha256_file(str(p)) == x.get("sha256"):
            identical.append(fn)
        else:
            revised.append(fn)
    out = {
        "datasetDir": str(ds_dir), "m1Dir": str(m1_dir),
        "npzVerified": f"{npz_ok}/{len(core.SIG_PAIRS)}",
        "inputMonths": len(identical) + len(revised) + len(missing),
        "identical": len(identical), "revised": revised, "missing": missing,
    }
    # Comparison against the ORIGINAL frozen build (the dataset the TM
    # campaign used): which months are byte-identical to it, which were
    # revised by the provider / replaced by a new vintage, which are gone.
    ref = reference_manifest or REFERENCE_BUILD_MANIFEST
    if reference_manifest is not False and Path(ref).exists() \
            and Path(ref).resolve() != man_path.resolve():
        rman = json.load(open(ref, encoding="utf-8"))
        ref_ident, ref_rev, ref_miss, new_files = [], [], [], []
        ref_set = set()
        for x in rman.get("inputManifests", []):
            fn = x["file"].replace(".manifest.json", ".csv")
            ref_set.add(fn)
            p = Path(m1_dir) / fn
            if not p.exists():
                ref_miss.append(fn)
            elif sha256_file(str(p)) == x.get("sha256"):
                ref_ident.append(fn)
            else:
                ref_rev.append(fn)
        for x in man.get("inputManifests", []):
            fn = x["file"].replace(".manifest.json", ".csv")
            if fn not in ref_set:
                new_files.append(fn)
        out["referenceBuild"] = {
            "manifest": str(ref),
            "months": len(ref_set),
            "byteIdentical": len(ref_ident),
            "revisedOrReplaced": ref_rev,
            "missing": ref_miss,
            "newInThisBuild": new_files,
            "disclosure": "byte-identical months are proven by sha256 "
                          "against the ORIGINAL build manifest; revised "
                          "months (provider revision / clock "
                          "transformation), replaced vintages and missing "
                          "months are disclosed by name. Original byte "
                          "identity and complete restoration are NOT "
                          "claimed. The decision grid was rebuilt on this "
                          "corpus vintage with the frozen feature builder "
                          "and the frozen models — no retraining on any "
                          "test-period row.",
        }
    return out


def build_pair_context(models, eval_ds=None, eval_m1=None):
    """Per-pair frozen context: M1 corpus, hourly decision times, model
    predictions and ATR risk units — identical sources to the TM
    campaign (frozen models, frozen eval dataset)."""
    import v2_tm_run as tmr
    eval_ds = eval_ds or os.environ.get("TM2_EVAL_DS", EVAL_DS)
    eval_m1 = eval_m1 or os.environ.get("TM2_EVAL_M1", EVAL_M1)
    vintage = verify_dataset_vintage(eval_ds, eval_m1, REFERENCE_BUILD_MANIFEST)
    ctx = {}
    for pair in core.SIG_PAIRS:
        d, names = tmr.load_npz(eval_ds, pair)
        X = np.column_stack([d[n] for n in names])
        pred = {k: models[k].predict(X) for k in models}
        m1 = core.load_pair_m1(eval_m1, pair)
        tmr.verify_corpus_alignment(m1, d, pair)
        ctx[pair] = {
            "m1": m1,
            "dec_time": d[f"L{tmr.HORIZON}_dec_time"].astype("int64"),
            "atr": d["atr24h"].astype("float64"),
            "pred": pred,
            "pip": core.SIG_PIP_SIZE[pair],
        }
        print(f"[ctx {pair}] {len(ctx[pair]['dec_time'])} decisions",
              flush=True)
    return ctx, vintage


def make_cost_fn(pair: str):
    def cost_fn(entry, entry_t, exit_t):
        r = core.pepperstone_cost_pips(pair, float(entry),
                                       entry_time=int(entry_t),
                                       exit_time=int(exit_t))
        r["pip"] = core.SIG_PIP_SIZE[pair]
        return r
    return cost_fn


def map_entry(row: dict, ctx: dict):
    """Map one actual V1 DEMO entry onto the frozen context. Returns
    (replay_row | None, reason). Pure — fully unit-tested.

    The ACTUAL executed entry price and the PRECISE fill time (float
    epoch seconds, milliseconds preserved) are carried through; the entry
    bar is the first M1 bar closing after the entry moment. The FULL
    240-minute horizon must exist in the corpus (a corpus that ends before
    opened+HORIZON_S is a truncated horizon, never a half-simulated trade)
    and the path must contain no unexpected holes (>10 min inside the
    horizon — a data hole or a market closure)."""
    pair = row["pair"]
    c = ctx.get(pair)
    if c is None:
        return None, "pair_not_in_corpus"
    opened = float(row["opened_at"])
    dec_time = c["dec_time"]
    m1 = c["m1"]
    ct = m1["ct"].to_numpy()

    j = int(np.searchsorted(dec_time, opened, side="right")) - 1
    if j < 0:
        return None, "no_reference"
    if opened - int(dec_time[j]) > MAX_REFERENCE_AGE_S:
        return None, "stale_reference"
    i0 = int(np.searchsorted(ct, opened, side="right"))
    if i0 >= len(ct):
        return None, "no_path"
    horizon_end = opened + HORIZON_S
    # the FULL horizon must be present: the corpus must reach opened+240m
    if int(ct[-1]) < horizon_end:
        return None, "truncated_horizon"
    i1 = int(np.searchsorted(ct, horizon_end, side="right")) - 1
    if i1 <= i0:
        return None, "no_path"
    # the path must REACH the horizon end: the last bar inside the window
    # must lie within the minor-gap tolerance of opened+240m (otherwise the
    # trade would be time-exited early across an unseen closure)
    if horizon_end - int(ct[i1]) > MAX_PATH_GAP_S:
        return None, "truncated_horizon"
    seg = ct[i0:i1 + 1].astype("int64")
    gaps = np.diff(seg)
    if len(gaps) and int(gaps.max()) > MAX_PATH_GAP_S:
        return None, "path_hole"       # data hole or closure inside the path
    atr = float(c["atr"][j])
    if not np.isfinite(atr) or atr <= 0:
        return None, "no_atr"
    lot = row.get("lot_size")
    if lot is None or not (lot > 0 and math.isfinite(lot)):
        return None, "lot_size_missing"      # never a 0.1-lot fallback

    entry_price = float(row["entry_price_actual"])
    rt_cost = make_cost_fn(pair)(entry_price, int(ct[i0]), int(ct[i0]))[
        "roundTripPips"]
    pred = {k: float(c["pred"][k][j]) for k in ("mag", "mfe", "mae")}
    # the dur model predicts log-seconds-to-barrier; same clip as the TM run
    dur_s = float(np.clip(np.exp(float(c["pred"]["dur"][j])),
                          1800.0, HORIZON_S))
    veto = not tm.policy_params(
        "P5", pred["mag"], pred["mfe"], pred["mae"], dur_s, rt_cost,
        entry_price, c["pip"])["take"]

    return {
        "tradeRef": row["tradeRef"], "pair": pair, "dec_time": opened,
        "fill_time": opened, "fill_time_iso": row.get("opened_at_iso"),
        "i0": i0, "i1": i1, "dir_long": bool(row["dir_long"]),
        "atr": atr, "entry_price": entry_price, "entry_t": int(ct[i0]),
        "entry_bar_close": int(ct[i0]),
        "mag": pred["mag"], "mfe": pred["mfe"], "mae": pred["mae"],
        "dur_s": dur_s, "veto": veto, "cost_fn": make_cost_fn(pair),
        "v1_net_pnl": row["v1_net_pnl"],
        "v1_gross_pnl": row.get("v1_gross_pnl"),
        "v1_commission": row.get("v1_commission"),
        "v1_swap": row.get("v1_swap"),
        "v1_pnl_composition": row["v1_pnl_composition"],
        "lot_size": lot,
        "v1_close_reason": row.get("v1_close_reason"),
    }, None


def load_entry_ticks(tick_dir: str):
    """Return a tick loader for post-fill entry-bar paths, or None when no
    tick directory exists. Format (research sandbox, derived from the
    Dukascopy tick feed, MID basis): <tick_dir>/<PAIR>/<YYYYMMDD>.csv with
    columns timestamp_ms,bid,ask (UTC). The loader returns the mids with
    fill_time < t < entry_bar_close (strictly post-fill, pre-close)."""
    if not tick_dir or not Path(tick_dir).exists():
        return None

    def loader(pair: str, fill_time: float, bar_close: int):
        day = datetime.fromtimestamp(int(fill_time), tz=timezone.utc) \
            .strftime("%Y%m%d")
        p = Path(tick_dir) / pair / f"{day}.csv"
        if not p.exists():
            return None
        ts, mids = [], []
        with open(p, encoding="utf-8") as fh:
            for line in fh:
                parts = line.strip().split(",")
                if len(parts) < 3:
                    continue
                try:
                    t = float(parts[0]) / 1000.0
                    b, a = float(parts[1]), float(parts[2])
                except ValueError:
                    continue                    # header / malformed line
                if not (math.isfinite(t) and math.isfinite(b) and math.isfinite(a)):
                    continue
                ts.append(t)
                mids.append((a + b) / 2.0)
        if not ts:
            return None
        t_arr = np.asarray(ts, dtype="float64")
        mid = np.asarray(mids, dtype="float64")
        m = (t_arr > fill_time) & (t_arr < bar_close)
        return mid[m] if m.any() else None

    return loader


def replay_all(export_rows, ctx_by_pair, tick_loader=None):
    """Map every V1 entry and simulate the policy ladder on identical
    actual entries. Returns (replay_rows, exclusions, coverage).

    coverage (review finding 5 + re-review item 4): entry path basis
    distribution (tick / actual_close_only / bar_open), ambiguous-entry-
    bar count PER ARM (each arm has its own barriers), tick path trades and
    the explicit bar-close-approximation label."""
    out, excluded = [], {}
    basis_counts = {"tick": 0, "actual_close_only": 0, "bar_open": 0}
    ambiguous_by_policy = {p: 0 for p in ISOLATED_POLICIES}
    tick_trades = 0
    for row in export_rows:
        rr, reason = map_entry(row, ctx_by_pair)
        if rr is None:
            excluded[reason] = excluded.get(reason, 0) + 1
            continue
        m1 = ctx_by_pair[rr["pair"]]["m1"]
        pip = core.SIG_PIP_SIZE[rr["pair"]]
        ticks = None
        if tick_loader is not None:
            ticks = tick_loader(rr["pair"], rr["fill_time"], rr["entry_bar_close"])
        if ticks is not None and len(ticks):
            tick_trades += 1
        else:
            ticks = None
        for pol in ISOLATED_POLICIES:
            pp = tm.policy_params(pol, rr["mag"], rr["mfe"], rr["mae"],
                                  rr["dur_s"], 0.0, rr["entry_price"], pip)
            t = tm.simulate_trade(m1, rr["i0"], rr["i1"], rr["dir_long"],
                                  rr["atr"], pp, rr["cost_fn"],
                                  rr["dec_time"],
                                  entry_price=rr["entry_price"],
                                  entry_tick_path=ticks)
            if t is None:
                excluded["simulation_none"] = \
                    excluded.get("simulation_none", 0) + 1
                break
            rr[pol] = t
        else:
            basis = rr["P0"]["entry_path_basis"]
            basis_counts[basis] = basis_counts.get(basis, 0) + 1
            for pol in ISOLATED_POLICIES:
                if rr[pol]["ambiguous_entry_bar"]:
                    ambiguous_by_policy[pol] += 1
            out.append(rr)
    coverage = {
        "entry_path_basis": basis_counts,
        "ambiguous_entry_bar": ambiguous_by_policy["P0"],
        "ambiguous_entry_bar_by_policy": ambiguous_by_policy,
        "tick_path_trades": tick_trades,
        "path_model": PATH_MODEL,
        "fill_time_precision": "millisecond ISO-8601 from the export; "
                               "simulation references the entry-bar close",
        "note": "intraminute actual fills: the entry bar is represented "
                "by post-fill observations only (ticks when available, "
                "otherwise the entry-bar close); entry-bar extremes that "
                "crossed a barrier are counted as ambiguous PER ARM, never "
                "booked; the unambiguous subset is reported as sensitivity",
    }
    return out, excluded, coverage


def usd_outcome(rr: dict, t: dict, actual_commission: bool = False) -> float:
    """Monetary outcome of a simulated exit at the ACTUAL lot size.

    Gross is converted at the EXIT price (quote -> USD for USDJPY/USDCAD/
    USDCHF); costs are the frozen components: spread + slippage + financing
    in pips at the exit pip value, commission in USD ($7 per lot round
    trip). No lot-size fallback: a missing lot raises (the loader already
    excludes such rows by name). With actual_commission=True the frozen
    commission is replaced by the trade's ACTUAL broker commission from the
    export (per lot) — a sensitivity view, never the primary."""
    pair = rr["pair"]
    lots = rr.get("lot_size")
    if lots is None or not (lots > 0 and math.isfinite(lots)):
        raise ValueError("LOT_SIZE_MISSING")
    entry, exit_ = float(rr["entry_price"]), float(t["exit_price"])
    s = 1.0 if rr["dir_long"] else -1.0
    gross_quote = (exit_ - entry) * s * lots * 100000.0
    usd_quote = pair in USD_QUOTE_PAIRS
    gross_usd = gross_quote if usd_quote else gross_quote / exit_
    pip = core.SIG_PIP_SIZE[pair]
    pip_value_exit = pip * 100000.0 if usd_quote else pip * 100000.0 / exit_
    comm_per_lot = core.SIG_COMMISSION_USD_RT
    vc = rr.get("v1_commission")
    if actual_commission and vc is not None and math.isfinite(vc) \
            and -vc >= 0:
        comm_per_lot = -float(vc) / lots        # signed negative = cost
    # per-LOT pip value; the frozen cost components are in pips per unit
    costs_usd = ((t["spread_pips"] + t["slippage_pips"] + t["financing_pips"])
                 * pip_value_exit + comm_per_lot) * lots
    return gross_usd - costs_usd


def usd_entry_approx(rr: dict, t: dict) -> float:
    """DISCLOSURE ONLY — the previous entry-pip-value approximation
    (net pips x entry pip value x lots). Reported so the exit-conversion
    correction can be quantified, never used for any claim."""
    pv = core.pepperstone_cost_pips(rr["pair"], float(rr["entry_price"]))["pipValueUsd"]
    return float(t["net_pips"]) * pv * float(rr["lot_size"])


def usd_stats(series) -> dict:
    v = np.asarray([x for x in series if x is not None and math.isfinite(x)],
                   dtype="float64")
    if not len(v):
        return {"n": 0}
    blk = tm.block_boot_mean(v, n_boot=9999, seed=core.SIG_SEED)
    wins, losses = v[v > 0], v[v <= 0]
    eq = np.cumsum(v)
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:]
    dd = float(np.max(peak - eq)) if len(eq) else 0.0
    return {
        "n": int(len(v)), "total_net_usd": float(v.sum()),
        "mean_net_usd": float(v.mean()),
        "mbb_mean_usd": {k: blk[k] for k in ("low", "high", "p")},
        "win_rate": float(len(wins) / len(v)),
        "profit_factor": float(wins.sum() / abs(losses.sum()))
        if losses.sum() != 0 else None,
        "max_drawdown_usd": dd,           # absolute USD, exit order
        "avg_win_usd": float(wins.mean()) if len(wins) else None,
        "avg_loss_usd": float(losses.mean()) if len(losses) else None,
    }


def usd_block(rows, label: str) -> dict:
    """Paired monetary comparison: every arm against the ACTUAL V1 outcome
    on identical entries, actual lot sizes, realistic broker costs. Reports
    total net, avoided losses, improved losers, harmed winners, profit
    factor, drawdown and the paired USD delta with a moving-block CI."""
    v1 = [r["v1_net_pnl"] for r in rows]
    out = {"label": label, "n": len(rows),
           "conversion": "gross converted at the EXIT price; spread + "
                         "slippage + financing pips at the exit pip value; "
                         "commission $7/lot RT; actual lot size, no fallback",
           "V1_actual": usd_stats(v1), "arms": {}}
    approx_diffs = []
    for pol in ISOLATED_POLICIES:
        usd = [usd_outcome(r, r[pol]) for r in rows]
        if pol == "P4":
            approx_diffs = [abs(usd_outcome(r, r[pol]) - usd_entry_approx(r, r[pol]))
                            for r in rows]
        pairs = [(a, b) for a, b in zip(usd, v1)]
        losers = [(a, b) for a, b in pairs if b <= 0]
        winners = [(a, b) for a, b in pairs if b > 0]
        out["arms"][pol] = {
            **usd_stats(usd),
            "paired_delta_vs_v1_usd": tm.paired_boot_diff(
                usd, v1, n_boot=9999, seed=core.SIG_SEED),
            "losers_improved": int(sum(1 for a, b in losers if a > b)),
            "avoided_losses_usd": float(sum(max(0.0, a - b) for a, b in losers)),
            "winners_harmed": int(sum(1 for a, b in winners if a < b)),
            "harm_to_winners_usd": float(sum(min(0.0, a - b) for a, b in winners)),
        }
    if approx_diffs:
        out["entry_approximation_disclosure"] = {
            "P4_mean_abs_diff_usd": float(np.mean(approx_diffs)),
            "P4_max_abs_diff_usd": float(np.max(approx_diffs)),
            "note": "difference between the former entry-pip-value "
                    "approximation and the exit-price conversion on the "
                    "same exits (USDJPY/USDCAD/USDCHF differ most); the "
                    "approximation is reported for disclosure only",
        }
    # Realistic-cost sensitivity: the frozen $7/lot commission replaced by
    # each trade's ACTUAL broker commission (per lot) from the export.
    if any(r.get("v1_commission") is not None for r in rows):
        out["actual_commission_sensitivity"] = {
            pol: {
                "total_net_usd": usd_stats(
                    [usd_outcome(r, r[pol], True) for r in rows])["total_net_usd"],
                "mean_abs_diff_vs_frozen_usd": float(np.mean(
                    [abs(usd_outcome(r, r[pol], True)
                         - usd_outcome(r, r[pol], False)) for r in rows])),
            } for pol in ISOLATED_POLICIES}
    kept = [r for r in rows if not r["veto"]]
    vetoed = [r for r in rows if r["veto"]]
    out["P5_overlay_usd"] = {
        "n_kept": len(kept), "n_vetoed": len(vetoed),
        "vetoed_actual_v1_net_usd": float(sum(r["v1_net_pnl"] for r in vetoed)),
        "P4_taken_only": usd_stats([usd_outcome(r, r["P4"]) for r in kept]),
        "all_decision_mean_P4_incl_abstentions_usd": float(np.mean(
            [usd_outcome(r, r["P4"]) if not r["veto"] else 0.0 for r in rows]))
        if rows else None,
    }
    return out


def summarize(rows, label):
    """Stats block for the policy ladder on one set of rows."""
    def block(key):
        net = np.array([r[key]["net_atr"] for r in rows], dtype="float64")
        if not len(net):
            return {"n": 0}
        blk = tm.block_boot_mean(net, n_boot=9999, seed=core.SIG_SEED)
        wins, losses = net[net > 0], net[net <= 0]
        mfe = np.array([r[key]["mfe_exit_atr"] for r in rows])
        m = mfe > 0.1
        return {
            "n": len(net), "mean_net_atr": float(net.mean()),
            "mbb": {k: blk[k] for k in ("low", "high", "p")},
            "win_rate": float(len(wins) / len(net)),
            "avg_win": float(wins.mean()) if len(wins) else None,
            "avg_loss": float(losses.mean()) if len(losses) else None,
            "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
            if losses.sum() != 0 else None,
            "retention": float(np.mean(net[m] / mfe[m])) if m.any() else None,
            "mean_hold_hours": float(np.mean(
                [r[key]["hold_s"] for r in rows]) / 3600.0),
            "mean_cost_pips": float(np.mean(
                [r[key]["cost_pips"] for r in rows])),
        }
    res = {"label": label, "n": len(rows),
           **{k: block(k) for k in ISOLATED_POLICIES}}
    if rows:
        for pol in ISOLATED_POLICIES[1:]:
            xs = [r[pol]["net_atr"] for r in rows]
            ys = [r["P0"]["net_atr"] for r in rows]
            res[f"delta_{pol}_minus_P0"] = tm.paired_boot_diff(
                xs, ys, n_boot=9999, seed=core.SIG_SEED)
        for pol in ISOLATED_POLICIES:
            trades = []
            for r in rows:
                t = dict(r[pol])
                t["pair"] = r["pair"]
                trades.append(t)   # stop_atr comes from simulate_trade
            res[f"portfolio_{pol}"] = tm.portfolio(trades)
        # Ambiguity sensitivity (re-review item 4): each arm re-reported on
        # its own unambiguous subset; the ambiguous rows are never silently
        # resolved — the delta between the two views is the bound.
        sens = {}
        for pol in ISOLATED_POLICIES:
            unamb = [r for r in rows if not r[pol]["ambiguous_entry_bar"]]
            amb = len(rows) - len(unamb)
            sens[pol] = {
                "ambiguous_n": amb,
                "mean_net_atr_all": float(np.mean([r[pol]["net_atr"] for r in rows])),
                "mean_net_atr_unambiguous": float(np.mean(
                    [r[pol]["net_atr"] for r in unamb])) if unamb else None,
                "mean_net_usd_all": usd_stats([usd_outcome(r, r[pol]) for r in rows])["total_net_usd"],
                "mean_net_usd_unambiguous": usd_stats(
                    [usd_outcome(r, r[pol]) for r in unamb])["total_net_usd"] if unamb else None,
            }
        res["ambiguous_sensitivity"] = sens
        # All-decision accounting for the P5 overlay (review finding 6):
        # vetoed entries are abstentions — the unconditional per-decision
        # expectation books 0 for them, so selection cannot masquerade
        # as edge.
        kept = [r for r in rows if not r["veto"]]
        vetoed = [r for r in rows if r["veto"]]
        all_dec_p4 = [r["P4"]["net_atr"] if not r["veto"] else 0.0
                      for r in rows]
        res["P5_overlay"] = {
            "n_kept": len(kept), "n_vetoed": len(vetoed),
            "veto_rate": float(len(vetoed) / len(rows)),
            "P0_mean_kept": float(np.mean([r["P0"]["net_atr"]
                                           for r in kept])) if kept else None,
            "P0_mean_vetoed": float(np.mean([r["P0"]["net_atr"]
                                             for r in vetoed]))
            if vetoed else None,
            "all_decision_mean_P4_incl_abstentions":
                float(np.mean(all_dec_p4)),
            "portfolio_P4_taken_only": tm.portfolio(
                [dict(r["P4"], pair=r["pair"]) for r in kept]),
        }
        if kept and vetoed:
            res["P5_overlay"]["selection_value_boot"] = subset_diff_boot(
                [r["P0"]["net_atr"] for r in kept],
                [r["P0"]["net_atr"] for r in vetoed])
        res["v1_actual"] = v1_block(rows)
        res["usd"] = usd_block(rows, label)
    return res


def v1_block(rows):
    """The actual V1 broker outcomes (descriptive, from the export)."""
    nets = [r["v1_net_pnl"] for r in rows]
    have = [x for x in nets if x is not None]
    out = {
        "n": len(rows), "n_with_complete_costs": len(have),
        "pnl_composition": {},
    }
    for r in rows:
        k = r["v1_pnl_composition"] or "UNKNOWN"
        out["pnl_composition"][k] = out["pnl_composition"].get(k, 0) + 1
    if have:
        arr = np.asarray(have, dtype="float64")
        wins, losses = arr[arr > 0], arr[arr <= 0]
        out.update({
            "mean_net_usd": float(arr.mean()),
            "total_net_usd": float(arr.sum()),
            "win_rate": float(len(wins) / len(arr)),
            "avg_win_usd": float(wins.mean()) if len(wins) else None,
            "avg_loss_usd": float(losses.mean()) if len(losses) else None,
            "profit_factor": float(wins.sum() / abs(losses.sum()))
            if losses.sum() != 0 else None,
        })
        # improvement / harm accounting vs the P4 arm (Amendment #2): exit-
        # converted USD at the ACTUAL lot size — never a 0.1-lot fallback.
        improved_losers = 0
        harmed_winners = 0
        p4_usds = []
        for r in rows:
            if r["v1_net_pnl"] is None:
                continue
            p4_usd = usd_outcome(r, r["P4"])
            p4_usds.append(p4_usd)
            if r["v1_net_pnl"] <= 0 and p4_usd > r["v1_net_pnl"]:
                improved_losers += 1
            if r["v1_net_pnl"] > 0 and p4_usd < r["v1_net_pnl"]:
                harmed_winners += 1
        out["losers_improved_by_P4"] = improved_losers
        out["winners_harmed_by_P4"] = harmed_winners
        out["P4_mean_net_usd_at_actual_lots"] = float(np.mean(p4_usds))
    return out


def subset_diff_boot(kept, vetoed, n_boot=9999, seed=core.SIG_SEED):
    """H3: two-subset moving-block bootstrap of mean(kept) -
    mean(vetoed); one-sided p = P(diff <= 0). Returns None when either
    subset is too small for a block bootstrap (pre-registered guard)."""
    a = np.asarray(kept, dtype="float64")
    b = np.asarray(vetoed, dtype="float64")
    a, b = a[np.isfinite(a)], b[np.isfinite(b)]
    if len(a) < 16 or len(b) < 16:
        return None

    def mbb_sample(v, rng):
        n = len(v)
        blk = core.choose_block_length(n, core.lag1_autocorr(v))
        nblocks = int(np.ceil(n / blk))
        starts = rng.integers(0, n - blk + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(blk)[None, :]).ravel()[:n]
        return v[idx].mean()

    rng = np.random.default_rng(seed)
    diffs = np.empty(n_boot)
    for i in range(n_boot):
        diffs[i] = mbb_sample(a, rng) - mbb_sample(b, rng)
    lo, hi = np.quantile(diffs, [0.025, 0.975])
    return {
        "diff": float(a.mean() - b.mean()),
        "low": float(lo), "high": float(hi),
        "p_one_sided": float((np.count_nonzero(diffs <= 0) + 1)
                             / (n_boot + 1)),
    }


def apply_cohort(rows, meta, cohort):
    """Apply the FROZEN cohort window (Amendment #4, pre-registered from
    the corpus vintage BEFORE any performance result). Entries opened
    outside [start, end] are excluded and counted against the full frozen
    selection; the cohort is never chosen after seeing outcomes."""
    if not cohort:
        return rows, {}
    start, end = cohort["start"], cohort["end"]
    kept, dropped = [], {"outside_cohort_before": 0, "outside_cohort_after": 0}
    for r in rows:
        if r["opened_at"] < start:
            dropped["outside_cohort_before"] += 1
        elif r["opened_at"] > end:
            dropped["outside_cohort_after"] += 1
        else:
            kept.append(r)
    meta["cohortWindow"] = cohort
    meta["cohortExclusions"] = dropped
    return kept, dropped


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--export-csv", required=True)
    ap.add_argument("--export-manifest", required=True)
    ap.add_argument("--sidecar", default=None)
    ap.add_argument("--complete", default=None)
    ap.add_argument("--tick-dir", default=None)
    ap.add_argument("--cohort-freeze", default=None,
                    help="frozen cohort JSON (Amendment #4): start/end epoch "
                         "of eligible entries, derived from the corpus vintage")
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    t0 = time.time()
    export_rows, meta = load_export(args.export_csv, args.export_manifest,
                                    args.sidecar, args.complete)
    frozen = meta["frozenSelection"]
    print(f"export: {frozen} frozen rows, {len(export_rows)} eligible "
          f"six-pair rows, eligibility exclusions="
          f"{meta['eligibilityExclusions']} "
          f"(non-SIG pairs skipped: {meta['skippedNonSigPairs']})", flush=True)
    cohort = None
    if args.cohort_freeze:
        cohort = json.load(open(args.cohort_freeze, encoding="utf-8"))
        verify_cohort_binding(meta, cohort)
        export_rows, cohort_dropped = apply_cohort(export_rows, meta, cohort)
        print(f"cohort window {cohort['start']}..{cohort['end']}: kept "
              f"{len(export_rows)}, outside window {cohort_dropped}", flush=True)

    import v2_tm_run as tmr
    models = tmr.frozen_models()
    ctx, vintage = build_pair_context(models)
    ref = vintage.get("referenceBuild") or {}
    print(f"dataset vintage: own build {vintage['npzVerified']} npz verified, "
          f"{vintage['inputMonths']} months bound; vs ORIGINAL build: "
          f"{ref.get('byteIdentical')}/{ref.get('months')} byte-identical, "
          f"revised/replaced={len(ref.get('revisedOrReplaced', []))}, "
          f"missing={ref.get('missing')}", flush=True)
    tick_loader = load_entry_ticks(args.tick_dir)
    rows, excluded, coverage = replay_all(export_rows, ctx, tick_loader)
    n_excluded = sum(excluded.values())
    print(f"replay: {len(rows)} evaluable entries, excluded={excluded} "
          f"({time.time()-t0:.0f}s)", flush=True)
    print(f"execution realism: {coverage['entry_path_basis']} "
          f"ambiguous_entry_bar={coverage['ambiguous_entry_bar']}",
          flush=True)

    # Fail-closed data-coverage guard (Amendment #2, denominator = the FULL
    # frozen selection per Amendment #4): silently replaying a biased subset
    # of the DEMO window is forbidden; >10% of the frozen selection lost to
    # eligibility OR data exclusions aborts the campaign.
    n_elig_excl = sum(meta["eligibilityExclusions"].values())
    cohort_excl = sum(v for v in meta.get("cohortExclusions", {}).values())
    excluded_total = n_elig_excl + n_excluded + cohort_excl
    if frozen and excluded_total / frozen > COVERAGE_ABORT_FRAC:
        print(f"DATA_COVERAGE_INSUFFICIENT: {excluded_total}/{frozen} frozen "
              f"rows excluded (eligibility={meta['eligibilityExclusions']}, "
              f"data={excluded}, cohort={meta.get('cohortExclusions')}); "
              f"acquire the matching historical market data before replaying")
        with open(args.out, "w") as f:
            json.dump({
                "scenario": "SIG_TM2_V1_DEMO_ENTRY_REPLAY",
                "status": "DATA_COVERAGE_INSUFFICIENT",
                "preregistration": PREREG, "amendment2": AMENDMENT2,
                "amendment4": AMENDMENT4,
                "export": {"csv": args.export_csv,
                           "csvSha256": meta.get("csvSha256"),
                           "rows": frozen},
                "denominator": frozen,
                "eligibilityExclusions": meta["eligibilityExclusions"],
                "dataExclusions": excluded,
                "cohortExclusions": meta.get("cohortExclusions"),
                "evaluable": len(rows),
            }, f, indent=1)
        return 3

    demo_period = [r for r in rows if r["dec_time"] >= DEMO_PERIOD_START]
    earlier_out_of_fit = [r for r in rows
                          if OUT_OF_FIT_START <= r["dec_time"]
                          < DEMO_PERIOD_START]
    res = {
        "scenario": "SIG_TM2_V1_DEMO_ENTRY_REPLAY",
        "preregistration": PREREG,
        "amendment2": AMENDMENT2,
        "amendment4": AMENDMENT4,
        "engine_corrections": "derived UTC windows; event-time portfolio; "
                              "executable-price trailing/SL booking; "
                              "actual-entry-price simulation; "
                              "entry-locked monetary additive settlement; "
                              "intraminute post-fill entry bars; "
                              "artifact-bound export; full-horizon + hole "
                              "guards; per-arm ambiguity; exit-price USD "
                              "conversion at actual lots",
        "execution_realism": coverage,
        "export": {"csv": args.export_csv,
                   "csvSha256": meta.get("csvSha256"),
                   "manifestSha256": meta["artifactHashes"]["manifest"],
                   "sidecarSha256": meta["artifactHashes"]["sidecar"],
                   "completionMarker": meta["completionMarker"],
                   "appliedConvention": meta["appliedConvention"],
                   "rowsFrozen": frozen,
                   "rowsEligible": len(export_rows),
                   "eligibilityExclusions": meta["eligibilityExclusions"],
                   "skippedNonSigPairs": meta["skippedNonSigPairs"],
                   "frozenCohort": meta.get("frozenCohort"),
                   "cohortWindow": meta.get("cohortWindow"),
                   "cohortExclusions": meta.get("cohortExclusions"),
                   "first": meta.get("firstOpenedAt"),
                   "last": meta.get("lastOpenedAt"),
                   "scope": meta.get("scope")},
        "datasetVintage": vintage,
        "windows": {
            "demo_period": {"start": DEMO_PERIOD_START,
                            "classification": "SIG-out-of-fit; beyond the "
                                              "HX sealed-test window; "
                                              "within HX corpus collection "
                                              "range (provenance "
                                              "disclosed)"},
        },
        "denominator": frozen,
        "brokerReportReconciliation": meta.get("brokerReportReconciliation"),
        "privateBrokerEvidenceComparison": meta.get("privateBrokerEvidenceComparison"),
        # The legacy schema-v5 flag was inferred from aggregate totals alone.
        # Do not propagate that claim even for hash-valid legacy exports.
        "certifiedPairedClaim": {
            "eligible": False,
            "reason": "INDEPENDENT_SOURCE_AUTHENTICITY_REVIEW_REQUIRED",
            "sourceManifestClaim": meta.get("certifiedPairedClaim"),
        },
        "researchOnly": True,
        "excluded": excluded,
        "sufficient_n": len(rows) >= MIN_N,
        "min_n": MIN_N,
        "full_set": summarize(rows, "full"),
    }
    if demo_period:
        res["demo_period"] = summarize(demo_period, "demo_period")
    if earlier_out_of_fit:
        res["earlier_out_of_fit"] = summarize(earlier_out_of_fit,
                                              "earlier_out_of_fit")

    # Holm across the pre-registered family (only if sufficient n)
    if res["sufficient_n"]:
        pvals = {}
        d = res["full_set"].get("delta_P4_minus_P0") or {}
        if d.get("p") is not None:
            pvals["H1_full_management_delta"] = d["p"]
        sv = (res["full_set"].get("P5_overlay") or {}).get(
            "selection_value_boot")
        if sv is not None:
            pvals["H2_veto_selection"] = sv["p_one_sided"]
        res["holm"] = core.holm_adjust(pvals) if pvals else None
    else:
        res["status"] = "INSUFFICIENT_N"
        res["note"] = (f"fewer than {MIN_N} evaluable entries; no claims "
                       "are made (pre-registered guard)")

    with open(args.out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", args.out, flush=True)
    print("status:", res.get("status", "EVALUATED"), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
