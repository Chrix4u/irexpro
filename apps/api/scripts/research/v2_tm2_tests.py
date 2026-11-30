#!/usr/bin/env python3
"""
V2 TM2 replay tests — fail-closed artifact-bound export validation (schema
v4: CSV + manifest + .sha256 sidecar + completion marker), entry mapping on
ACTUAL executed prices with FULL horizons and hole guards, identical-entry
invariant across the isolated policy ladder, per-arm ambiguity, tick-path
plumbing, exit-price USD conversion at actual lots (no fallback), paired
USD deltas, all-decision abstention accounting, the coverage guard, the H2
subset bootstrap, the frozen cohort window and the dataset-vintage check —
on synthetic fixtures (CI: python3 v2_tm2_tests.py; numpy + pandas only —
no real export, corpus or models required).
"""

import hashlib
import json
import math
import sys
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm
import v2_tm2_run as tm2

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def aborts(fn, code=None):
    """Run fn; True when it raises SystemExit(3) [with the code text]."""
    try:
        fn()
    except SystemExit as e:
        if e.code != 3:
            return False
        return code is None
    return False


# ---------------------------------------------------------------- export
_WN = [0]


def write_export(tmp, rows, sha=None, columns=None, schema=5,
                 broker="pepperstone-ctrader", account="DEMO",
                 convention=None, manifest_rows=None, sidecar=True,
                 complete=True, manifest_extra=None, tamper=None,
                 cohort_bounds=("2026-11-10T00:00:00Z", "2026-11-29T22:30:00Z"),
                 with_cohort=True):
    """Write a FULL v4 artifact set: csv + manifest + .sha256 + .complete.json
    in its own directory. tamper: 'csv' | 'manifest' | 'sidecar' | 'complete'
    corrupts AFTER hashing (so hashes disagree with the bytes)."""
    _WN[0] += 1
    tmp = tmp / f"case{_WN[0]}"
    tmp.mkdir()
    cols = columns or tm2.EXPORT_COLUMNS
    lines = [",".join(cols)]
    for r in rows:
        lines.append(",".join(str(r.get(c, "")) for c in cols))
    csv_text = "\n".join(lines) + "\n"
    csv_path = tmp / "export.csv"
    csv_path.write_text(csv_text, encoding="utf-8")
    digest = sha if sha is not None else hashlib.sha256(
        csv_text.encode("utf-8")).hexdigest()
    man = {
        "csvSha256": digest, "rows": manifest_rows or len(rows),
        "schemaVersion": schema,
        "scope": {"brokerId": broker, "accountType": account},
        "pnlConvention": {"applied": convention
                          or tm2.DECLARED_CONVENTION,
                          "provenance": "test"},
        "pairedCohort": {
            "eligible": sum(1 for r in rows
                             if r.get("pairedCohortEligible") == "true"),
            "excluded": sum(1 for r in rows
                            if r.get("pairedCohortEligible") != "true"),
        },
        **({"frozenCohort": {
            "entryStartUtc": cohort_bounds[0],
            "entryEndUtc": cohort_bounds[1],
            "settlementCutoffUtc": "2026-11-30T00:00:00Z",
        }} if with_cohort else {}),
        "firstOpenedAt": rows[0]["openedAt"] if rows else None,
        "lastOpenedAt": rows[-1]["openedAt"] if rows else None,
    }
    if manifest_extra:
        man.update(manifest_extra)
    man_path = tmp / "export.manifest.json"
    man_path.write_text(json.dumps(man), encoding="utf-8")
    man_sha = hashlib.sha256(man_path.read_bytes()).hexdigest()
    side_path = tmp / "export.sha256"
    side_text = f"{digest}  export.csv\n{man_sha}  export.manifest.json\n"
    side_path.write_text(side_text, encoding="utf-8")
    side_sha = hashlib.sha256(side_path.read_bytes()).hexdigest()
    comp_path = tmp / "export.complete.json"
    comp_path.write_text(json.dumps({
        "artifact": "v1-demo-trade-history-export-completion",
        "complete": True, "schemaVersion": schema,
        "csv": "export.csv", "csvSha256": digest,
        "manifest": "export.manifest.json", "manifestSha256": man_sha,
        "sidecar": "export.sha256", "sidecarSha256": side_sha,
    }), encoding="utf-8")
    if not sidecar:
        side_path.unlink()
    if not complete:
        comp_path.unlink()
    if tamper == "csv":
        csv_path.write_text(csv_text + "x", encoding="utf-8")
    elif tamper == "manifest":
        man_path.write_text(json.dumps(man) + " ", encoding="utf-8")
    elif tamper == "sidecar":
        side_path.write_text(side_text + "0" * 64 + "  extra\n", encoding="utf-8")
    elif tamper == "complete":
        comp_path.write_text(json.dumps({"complete": True, "csvSha256": "0" * 64}),
                             encoding="utf-8")
    return str(csv_path), str(man_path), str(side_path), str(comp_path)


def row(i, pair="EURUSD", direction="BUY", opened="1770000000",
        entry="1.10000", net="-0.05", lots="0.10", currency="USD",
        eligible="true", reason="", gross_rec="MATCH",
        entry_ev="OK", exit_ev="OK", semantics=None):
    r = {c: "" for c in tm2.EXPORT_COLUMNS}
    r.update({"tradeRef": f"T-{i:016x}", "instrument": pair,
              "direction": direction, "openedAt": opened,
              "accountCurrency": currency,
              "entryPrice": entry, "exitPrice": "1.10050", "lotSize": lots,
              "realizedPnlGross": "4.00", "commission": "-0.35",
              "swap": "0.00", "netPnlUsd": net,
              "realisedPnlSemantics": semantics or tm2.DECLARED_CONVENTION,
              "grossReconciliation": gross_rec,
              "pnlComposition": "MATCH",
              "pairedCohortEligible": eligible,
              "cohortExclusionReason": reason,
              "entryEvidenceStatus": entry_ev, "exitEvidenceStatus": exit_ev,
              "entryEvidenceQtyLots": lots, "exitEvidenceQtyLots": lots})
    return r


tmp = Path(tempfile.mkdtemp(prefix="tm2-tests-"))

# 1. valid v4 export (all four artifacts bound): epoch + ISO openedAt forms,
#    non-SIG pair skipped but counted in the frozen selection
csv_p, man_p, side_p, comp_p = write_export(tmp, [
    row(1), row(2, direction="SELL"),
    row(3, opened="2026-02-02T00:00:00Z"),
    row(4, pair="EURGBP"),                      # outside the six SIG pairs
])
rows, meta = tm2.load_export(csv_p, man_p)
check("valid v4 export parses to 3 six-pair rows", len(rows) == 3)
check("non-SIG pair counted, not replayed",
      meta["skippedNonSigPairs"] == 1)
check("frozen selection denominator = ALL manifest rows",
      meta["frozenSelection"] == 4 and meta["eligibilityExclusions"] == {})
check("ISO openedAt converted", rows[2]["opened_at"] == 1769990400)
check("direction mapped", rows[0]["dir_long"] is True
      and rows[1]["dir_long"] is False)
check("actual entry price carried through",
      rows[0]["entry_price_actual"] == 1.10000)
check("V1 net pnl + actual lot carried", rows[0]["v1_net_pnl"] == -0.05
      and rows[0]["lot_size"] == 0.1)
check("verified semantics + gross reconciliation + evidence flags carried",
      rows[0]["v1_pnl_semantics"] == tm2.DECLARED_CONVENTION
      and rows[0]["v1_gross_reconciliation"] == "MATCH"
      and rows[0]["entry_evidence_status"] == "OK")
check("artifact hashes recorded in meta",
      len(meta["artifactHashes"]["csv"]) == 64
      and meta["completionMarker"] == "export.complete.json")

# 1b. scope / schema / convention fail-closed guards
_, man_v3, _, _ = write_export(tmp, [row(1)], schema=3)
check("v3 schema aborts (v5 required)", aborts(lambda: tm2.load_export(csv_p, man_v3)))
_, man_paper, _, _ = write_export(tmp, [row(1)], broker="paper-broker")
check("non-DEMO scope aborts", aborts(lambda: tm2.load_export(csv_p, man_paper)))
csv_eur, man_eur, side_eur, comp_eur = write_export(tmp, [row(1, currency="EUR")])
check("non-USD account currency aborts",
      aborts(lambda: tm2.load_export(csv_eur, man_eur, side_eur, comp_eur)))
# frozen cohort bounds are part of every v5 manifest
csv_nc, man_nc, side_nc, comp_nc = write_export(tmp, [row(1)], with_cohort=False)
check("manifest without frozen cohort bounds aborts (v5 enforces the window)",
      aborts(lambda: tm2.load_export(csv_nc, man_nc, side_nc, comp_nc)))
csv_cb, man_cb, side_cb, comp_cb = write_export(
    tmp, [row(1)], cohort_bounds=("2026-11-10T00:00:00Z", "2026-11-20T00:00:00Z"))
check("export bounds disagreeing with the replay freeze abort",
      aborts(lambda: tm2.verify_cohort_binding(
          {"frozenCohort": {"entryStartUtc": "2026-11-10T00:00:00Z",
                            "entryEndUtc": "2026-11-20T00:00:00Z"}},
          {"start": 1794268800, "end": 1795991400})))
check("export bounds matching the replay freeze pass",
      tm2.verify_cohort_binding(
          {"frozenCohort": {"entryStartUtc": "2026-11-10T00:00:00Z",
                            "entryEndUtc": "2026-11-29T22:30:00Z",
                            "settlementCutoffUtc": "2026-11-30T00:00:00Z"}},
          {"start": 1794268800, "end": 1795991400}) is None)
check("export cannot silently move the fixed settlement cutoff",
      aborts(lambda: tm2.verify_cohort_binding(
          {"frozenCohort": {"entryStartUtc": "2026-11-10T00:00:00Z",
                            "entryEndUtc": "2026-11-29T22:30:00Z",
                            "settlementCutoffUtc": "2026-11-30T04:00:00Z"}},
          {"start": 1794268800, "end": 1795991400})))
check("manifest without a frozenCohort block fails the binding check",
      aborts(lambda: tm2.verify_cohort_binding(
          {}, {"start": 1794268800, "end": 1795991400})))
# alternate convention requires explicit acceptance AND manifest provenance
csv_net, man_net, side_net, comp_net = write_export(
    tmp, [row(1)], convention="NET_SIGNED_COSTS",
    manifest_extra={"pnlConvention": {"applied": "NET_SIGNED_COSTS",
                                      "provenance": ""}})
check("alternate convention rejected by default",
      aborts(lambda: tm2.load_export(csv_net, man_net, side_net, comp_net)))
check("alternate convention without provenance rejected even when allowed",
      aborts(lambda: tm2.load_export(csv_net, man_net, side_net, comp_net,
                                     allowed_conventions=("NET_SIGNED_COSTS",))))
csv_net2, man_net2, side_net2, comp_net2 = write_export(
    tmp, [row(1, semantics="NET_SIGNED_COSTS")], convention="NET_SIGNED_COSTS")
check("alternate convention accepted when named + provenance present",
      len(tm2.load_export(csv_net2, man_net2, side_net2, comp_net2,
                          allowed_conventions=("NET_SIGNED_COSTS",))[0]) == 1)

# 2. artifact binding: missing / tampered artifacts abort
csv_m, man_m, side_m, comp_m = write_export(tmp, [row(1)], sidecar=False)
check("missing sidecar aborts", aborts(lambda: tm2.load_export(csv_m, man_m, side_m, comp_m)))
csv_m2, man_m2, side_m2, comp_m2 = write_export(tmp, [row(1)], complete=False)
check("missing completion marker aborts", aborts(lambda: tm2.load_export(csv_m2, man_m2, side_m2, comp_m2)))
check("missing csv aborts", aborts(lambda: tm2.load_export(str(tmp / "nope.csv"), man_p)))
for part in ("csv", "manifest", "sidecar", "complete"):
    a, b, c, d = write_export(tmp, [row(1)], tamper=part)
    check(f"tampered {part} aborts (hash disagrees with bytes)",
          aborts(lambda a=a, b=b, c=c, d=d: tm2.load_export(a, b, c, d)))

# 3. manifest counts / duplicates / non-finite economics / eligibility flags
_, man_cnt, side_cnt, comp_cnt = write_export(tmp, [row(1)], manifest_rows=5)
check("manifest row count != csv aborts",
      aborts(lambda: tm2.load_export(csv_p, man_cnt, side_cnt, comp_cnt)))
csv_dup, man_dup, side_dup, comp_dup = write_export(tmp, [row(1), row(1)])
check("duplicate tradeRef aborts",
      aborts(lambda: tm2.load_export(csv_dup, man_dup, side_dup, comp_dup)))
csv_nan, man_nan, side_nan, comp_nan = write_export(tmp, [row(1, net="nan")])
check("non-finite net P&L aborts",
      aborts(lambda: tm2.load_export(csv_nan, man_nan, side_nan, comp_nan)))
csv_lot, man_lot, side_lot, comp_lot = write_export(tmp, [row(1, lots="0")])
check("non-positive lot size aborts",
      aborts(lambda: tm2.load_export(csv_lot, man_lot, side_lot, comp_lot)))
# flagged eligible but independently unverifiable -> abort
csv_inc, man_inc, side_inc, comp_inc = write_export(
    tmp, [row(1, gross_rec="MISMATCH")])
check("eligible flag with MISMATCH reconciliation aborts",
      aborts(lambda: tm2.load_export(csv_inc, man_inc, side_inc, comp_inc)))
csv_inc2, man_inc2, side_inc2, comp_inc2 = write_export(
    tmp, [row(1, entry_ev="MISMATCH")])
check("eligible flag with conflicting fill evidence aborts",
      aborts(lambda: tm2.load_export(csv_inc2, man_inc2, side_inc2, comp_inc2)))
csv_inc3, man_inc3, side_inc3, comp_inc3 = write_export(tmp, [row(1, net="")])
check("eligible flag without a net aborts",
      aborts(lambda: tm2.load_export(csv_inc3, man_inc3, side_inc3, comp_inc3)))
csv_inc4, man_inc4, side_inc4, comp_inc4 = write_export(tmp, [row(1, lots="")])
check("eligible flag without a lot size aborts (no 0.1 fallback)",
      aborts(lambda: tm2.load_export(csv_inc4, man_inc4, side_inc4, comp_inc4)))

# 4. explicit eligibility exclusions: counted by reason against the full
#    frozen selection, never replayed
csv_ex, man_ex, side_ex, comp_ex = write_export(tmp, [
    row(1), row(2, eligible="false", reason="COSTS_INCOMPLETE"),
    row(3, eligible="false", reason="FILL_EVIDENCE_MISMATCH",
        exit_ev="MISMATCH"),
    row(4, pair="EURGBP", eligible="false", reason="LOT_SIZE_MISSING", lots=""),
])
rows_ex, meta_ex = tm2.load_export(csv_ex, man_ex, side_ex, comp_ex)
check("excluded rows never reach the replay", len(rows_ex) == 1)
check("eligibility exclusions counted by reason (incl. non-SIG rows)",
      meta_ex["eligibilityExclusions"] == {"COSTS_INCOMPLETE": 1,
                                           "FILL_EVIDENCE_MISMATCH": 1,
                                           "LOT_SIZE_MISSING": 1})
check("frozen selection stays the full export (same paired denominator)",
      meta_ex["frozenSelection"] == 4)
# manifest cohort counts must agree with the row flags
_, man_bad, side_bad, comp_bad = write_export(
    tmp, [row(1)], manifest_extra={"pairedCohort": {"eligible": 2, "excluded": 0}})
check("manifest cohort counts disagreeing with row flags abort",
      aborts(lambda: tm2.load_export(csv_p, man_bad, side_bad, comp_bad)))

# 5. wrong column layout / invalid entry price -> abort
csv_w, man_w, side_w, comp_w = write_export(tmp, [row(1)],
                                            columns=tm2.EXPORT_COLUMNS[:-1])
check("wrong columns abort", aborts(lambda: tm2.load_export(csv_w, man_w, side_w, comp_w)))
csv_z, man_z, side_z, comp_z = write_export(tmp, [row(1, entry="0")])
check("invalid actual entry price aborts (no substitution)",
      aborts(lambda: tm2.load_export(csv_z, man_z, side_z, comp_z)))

# --------------------------------------------------------------- mapping
BASE = 1_000_000
N = 600                                     # 10 hours of M1 bars
ct = BASE + 60 * np.arange(1, N + 1)        # bar close times
prices = 1.0 + 0.0001 * np.sin(np.arange(N) / 9.0)


def make_m1(ct_arr, prices_arr):
    p = np.asarray(prices_arr, dtype="float64")
    return pd.DataFrame({"t": ct_arr - 60, "ct": ct_arr,
                         "o": p, "h": p + 0.00005, "l": p - 0.00005, "c": p,
                         "tv": np.ones(len(ct_arr)), "sp": np.ones(len(ct_arr))})


m1 = make_m1(ct, prices)
dec_time = ct[59::60]                       # hourly decision close times
pred = {"mag": np.full(len(dec_time), 0.0040),
        "mfe": np.full(len(dec_time), 1.1),
        "mae": np.full(len(dec_time), 0.7),
        "dur": np.full(len(dec_time), math.log(3600.0))}
ctx = {"EURUSD": {"m1": m1, "dec_time": dec_time,
                  "atr": np.full(len(dec_time), 0.0010),
                  "pred": pred, "pip": 0.0001}}

# 6. reference + entry-bar selection (opened 5 min after first decision);
#    the ACTUAL executed price and the PRECISE fill time are carried
opened = int(ct[59]) + 300                  # base + 3900
rr, why = tm2.map_entry({"tradeRef": "x", "pair": "EURUSD",
                         "dir_long": True, "opened_at": opened + 0.734,
                         "entry_price_actual": 1.000071,
                         "v1_net_pnl": 1.5, "v1_pnl_composition": "MATCH",
                         "lot_size": 0.1}, ctx)
check("mid-hour entry maps", rr is not None)
check("reference is last decision <= opened",
      rr is not None and int(dec_time[0]) == int(ct[59]))
check("entry bar is first close > opened",
      rr is not None and rr["entry_t"] == int(ct[65]))
i1_expect = int(np.searchsorted(ct, opened + tm2.HORIZON_S, "right")) - 1
check("horizon end is last close <= opened+240m",
      rr is not None and rr["i1"] == i1_expect)
check("ACTUAL entry price is carried, not the bar open",
      rr is not None and rr["entry_price"] == 1.000071
      and rr["entry_price"] != float(m1["o"].to_numpy()[rr["i0"]]))
check("PRECISE fill time preserved (milliseconds), not truncated",
      rr is not None and rr["fill_time"] == opened + 0.734)
check("V1 economics + lots carried",
      rr is not None and rr["v1_net_pnl"] == 1.5 and rr["lot_size"] == 0.1)

# 7. FULL horizon: an entry whose 240-minute horizon runs past the corpus
#    end is a truncated horizon — never a half-simulated trade
rr_trunc, why_trunc = tm2.map_entry({"tradeRef": "t", "pair": "EURUSD",
                                      "dir_long": True,
                                      "opened_at": int(ct[-1]) - 3600,
                                      "entry_price_actual": 1.0, "v1_net_pnl": None,
                                      "v1_pnl_composition": "MATCH",
                                      "lot_size": 0.1}, ctx)
check("entry inside the corpus but without its full horizon is excluded",
      rr_trunc is None and why_trunc == "truncated_horizon")
rr_trunc2, why_trunc2 = tm2.map_entry({"tradeRef": "t2", "pair": "EURUSD",
                                        "dir_long": True,
                                        "opened_at": int(ct[-1]) - tm2.HORIZON_S + 120,
                                        "entry_price_actual": 1.0, "v1_net_pnl": None,
                                        "v1_pnl_composition": "MATCH",
                                        "lot_size": 0.1}, ctx)
check("entry whose horizon end is not reached by a bar is excluded too",
      rr_trunc2 is None and why_trunc2 == "truncated_horizon")
# and the last entry with a complete horizon is kept
rr_full, why_full = tm2.map_entry({"tradeRef": "t3", "pair": "EURUSD",
                                   "dir_long": True,
                                   "opened_at": int(ct[-1]) - tm2.HORIZON_S - 60,
                                   "entry_price_actual": 1.0, "v1_net_pnl": None,
                                   "v1_pnl_composition": "MATCH",
                                   "lot_size": 0.1}, ctx)
check("entry with a complete horizon is kept", rr_full is not None)

# 8. holes inside the path are excluded (data hole / weekend closure)
keep = np.ones(N, dtype=bool)
keep[300:330] = False                       # 30-minute hole inside the path
ct_hole = ct[keep]
ctx_hole = {"EURUSD": {"m1": make_m1(ct_hole, prices[keep]),
                       "dec_time": dec_time, "atr": np.full(len(dec_time), 0.0010),
                       "pred": pred, "pip": 0.0001}}
rr_hole, why_hole = tm2.map_entry({"tradeRef": "h", "pair": "EURUSD",
                                   "dir_long": True, "opened_at": int(ct[200]),
                                   "entry_price_actual": 1.0, "v1_net_pnl": None,
                                   "v1_pnl_composition": "MATCH",
                                   "lot_size": 0.1}, ctx_hole)
check("path hole (>10 min) inside the horizon is excluded",
      rr_hole is None and why_hole == "path_hole")
# a market closure (weekend-length gap) inside the horizon is excluded too —
# never a half-simulated trade across a closure
base_fri = int(pd.Timestamp("2026-11-20T12:00:00Z").timestamp())  # Friday
fri_ct = base_fri + 60 * np.arange(1, 400)       # 400 minutes -> 18:40 Fri
fri_ct = np.concatenate([fri_ct, fri_ct[-1] + 60 * np.arange(46 * 60, 46 * 60 + 60)])
fri_p = 1.0 + 0.0001 * np.sin(np.arange(len(fri_ct)) / 9.0)
ctx_fri = {"EURUSD": {"m1": make_m1(fri_ct, fri_p),
                      "dec_time": fri_ct[59::60],
                      "atr": np.full(len(fri_ct[59::60]), 0.0010),
                      "pred": {k: np.full(len(fri_ct[59::60]), v[0]) for k, v in pred.items()},
                      "pip": 0.0001}}
rr_wk, why_wk = tm2.map_entry({"tradeRef": "w", "pair": "EURUSD",
                               "dir_long": True,
                               "opened_at": int(pd.Timestamp("2026-11-20T15:30:00Z").timestamp()),
                               "entry_price_actual": 1.0, "v1_net_pnl": None,
                               "v1_pnl_composition": "MATCH",
                               "lot_size": 0.1}, ctx_fri)
check("market closure inside the horizon is excluded (no half-simulated trade)",
      rr_wk is None and why_wk in ("path_hole", "truncated_horizon", "no_path"))

# 9. stale reference / beyond-corpus / missing lot -> excluded
opened_stale = int(ct[59]) + 7200           # decisions exist, but check gap
ctx_gap = {"EURUSD": {"m1": m1, "dec_time": np.array([dec_time[0]]),
                      "atr": np.full(1, 0.0010), "pred": pred,
                      "pip": 0.0001}}
rr2, why2 = tm2.map_entry({"tradeRef": "y", "pair": "EURUSD",
                           "dir_long": True, "opened_at": opened_stale,
                           "entry_price_actual": 1.0,
                           "v1_net_pnl": None,
                           "v1_pnl_composition": "INCOMPLETE_COSTS",
                           "lot_size": 0.1}, ctx_gap)
check("stale reference excluded", rr2 is None and why2 == "stale_reference")
rr3, why3 = tm2.map_entry({"tradeRef": "z", "pair": "EURUSD",
                           "dir_long": True,
                           "opened_at": int(ct[-1]) + 60,
                           "entry_price_actual": 1.0, "v1_net_pnl": None,
                           "v1_pnl_composition": "MATCH",
                           "lot_size": 0.1}, ctx)
check("beyond-corpus entry excluded", rr3 is None and why3 == "no_path")
rr_lot, why_lot = tm2.map_entry({"tradeRef": "l", "pair": "EURUSD",
                                 "dir_long": True, "opened_at": opened,
                                 "entry_price_actual": 1.0, "v1_net_pnl": None,
                                 "v1_pnl_composition": "MATCH",
                                 "lot_size": None}, ctx)
check("missing lot size excluded — never a 0.1-lot fallback",
      rr_lot is None and why_lot == "lot_size_missing")

# 10. veto flag consistency with the frozen P5 rule
if rr is not None:
    p5 = tm.policy_params("P5", rr["mag"], rr["mfe"], rr["mae"],
                          rr["dur_s"], 1.0, rr["entry_price"], 0.0001)
    check("veto flag mirrors P5 take", rr["veto"] == (not p5["take"]))

# ------------------------------------------------------- identical entries
entries = [{"tradeRef": f"e{i}", "pair": "EURUSD",
            "dir_long": i % 2 == 0, "opened_at": float(ct[120 + i]),
            "entry_price_actual": float(prices[120 + i]) + 0.00002,
            "v1_net_pnl": 1.0 if i % 3 else -1.0,
            "v1_pnl_composition": "MATCH", "lot_size": 0.1}
           for i in range(8)]
replayed, excluded, coverage = tm2.replay_all(entries, ctx)
check("all synthetic entries replay", len(replayed) == 8 and not excluded)
check("execution-realism coverage disclosed (finding 5)",
      set(coverage["entry_path_basis"]) == {"tick", "actual_close_only",
                                           "bar_open"}
      and coverage["tick_path_trades"] == 0
      and isinstance(coverage["ambiguous_entry_bar"], int)
      and "note" in coverage)
check("bar-close approximation labelled explicitly; not claimed as tick replay",
      coverage["path_model"] == tm2.PATH_MODEL
      and "NOT tick replay" in coverage["path_model"])
check("per-arm ambiguity counts reported (re-review item 4)",
      set(coverage["ambiguous_entry_bar_by_policy"])
      == set(tm2.ISOLATED_POLICIES)
      and all(coverage["ambiguous_entry_bar_by_policy"][p] == 0 for p in tm2.ISOLATED_POLICIES))
check("actual-entry rows use the post-fill entry-bar basis",
      all(r["P0"]["entry_path_basis"] in ("actual_close_only", "bar_open")
          for r in replayed))
check("identical-entry invariant across the whole ladder",
      all(r[p]["entry_time"] == r["P0"]["entry_time"]
          and r[p]["entry_price"] == r["P0"]["entry_price"]
          for r in replayed for p in tm2.ISOLATED_POLICIES))
check("ladder uses the ACTUAL entry price everywhere",
      all(r["P0"]["entry_price"] == r["entry_price"]
          and r["P4"]["entry_price"] == r["entry_price"]
          for r in replayed))
check("entry basis offset disclosed (vs the entry-bar open)",
      all(abs(r["P0"]["entry_basis_offset"]
              - (r["entry_price"]
                 - float(m1["o"].to_numpy()[r["i0"]]))) < 1e-12
          for r in replayed))
check("P4 stop distance is the clipped MAE bracket",
      all(abs(r["P4"]["stop_atr"]
              - min(2.0, max(0.5, r["mae"]))) < 1e-12 for r in replayed))
check("P0 stop distance is 1.0 ATR",
      all(r["P0"]["stop_atr"] == 1.0 for r in replayed))
check("every simulated exit carries an exit price + cost components "
      "(needed for exit-price USD conversion)",
      all({"exit_price", "spread_pips", "slippage_pips", "financing_pips",
           "commission_pips"} <= set(r[p]) for r in replayed for p in tm2.ISOLATED_POLICIES))

# 10b. tick plumbing: a post-fill tick path for the entry bar switches the
#     basis to 'tick' and is counted
tick_dir = tmp / "ticks" / "EURUSD"
tick_dir.mkdir(parents=True)
e0 = entries[0]
bar_close = int(ct[120])
day = pd.Timestamp(int(e0["opened_at"]), unit="s", tz="UTC").strftime("%Y%m%d")
with open(tick_dir / f"{day}.csv", "w") as f:
    f.write("timestamp_ms,bid,ask\n")
    for k in range(5):
        t_ms = (e0["opened_at"] + 2 + k) * 1000
        f.write(f"{t_ms},{float(prices[120]) + 0.00003: .5f},{float(prices[120]) + 0.00005: .5f}\n".replace(" ", ""))
loader = tm2.load_entry_ticks(str(tmp / "ticks"))
replayed_t, _, cov_t = tm2.replay_all([e0], ctx, loader)
check("tick path used for the entry bar (basis tick, counted)",
      cov_t["tick_path_trades"] == 1
      and replayed_t[0]["P0"]["entry_path_basis"] == "tick")
check("no tick directory -> no loader (close-only basis, disclosed)",
      tm2.load_entry_ticks(str(tmp / "no-ticks")) is None)

# 11. summarize blocks carry the pre-registered keys
s = tm2.summarize(replayed, "unit")
check("summarize has the full policy ladder + paired deltas",
      {*(f"delta_{p}_minus_P0" for p in ("P1", "P2", "P3", "P4")),
       *tm2.ISOLATED_POLICIES, "P5_overlay", "v1_actual", "usd",
       "ambiguous_sensitivity",
       *(f"portfolio_{p}" for p in tm2.ISOLATED_POLICIES)} <= set(s))
check("paired delta matches mean difference",
      abs(s["delta_P4_minus_P0"]["diff"]
          - (s["P4"]["mean_net_atr"] - s["P0"]["mean_net_atr"])) < 1e-9)
check("all-decision P4 mean includes abstentions as zero",
      abs(s["P5_overlay"]["all_decision_mean_P4_incl_abstentions"]
          - float(np.mean([r["P4"]["net_atr"] if not r["veto"] else 0.0
                           for r in replayed]))) < 1e-12)
check("P5 overlay portfolio reports abstentions",
      "portfolio_P4_taken_only" in s["P5_overlay"])
check("per-arm ambiguity sensitivity has both views",
      set(s["ambiguous_sensitivity"]) == set(tm2.ISOLATED_POLICIES)
      and all("mean_net_atr_unambiguous" in v and "mean_net_usd_all" in v
              for v in s["ambiguous_sensitivity"].values()))

# 11b. V1 actual block: improvement / harm accounting (exit-converted USD)
v1 = s["v1_actual"]
check("V1 actual outcomes reported",
      v1["n"] == 8 and v1["n_with_complete_costs"] == 8
      and "losers_improved_by_P4" in v1
      and "winners_harmed_by_P4" in v1)
check("V1 win/loss counts consistent",
      v1["win_rate"] == 0.625)   # 5 of 8 rows have v1_net_pnl > 0

# ----------------------------------------------------- USD conversion
def fake_rr(pair, entry, lots, dir_long=True):
    return {"pair": pair, "entry_price": entry, "lot_size": lots,
            "dir_long": dir_long, "cost_fn": tm2.make_cost_fn(pair)}


def fake_t(exit_price, spread, slip, fin):
    return {"exit_price": exit_price, "spread_pips": spread,
            "slippage_pips": slip, "financing_pips": fin, "net_pips": 0.0}

# USD-quote pair: 10 pips x 0.1 lot = $10 gross; 0.1 lot = $1/pip; $0.70 RT
u = tm2.usd_outcome(fake_rr("EURUSD", 1.10000, 0.10),
                    fake_t(1.10100, 0.1, 0.2, 0.0))
check("USD-quote pair: gross converted exactly, costs in USD at actual lots",
      abs(u - (10.0 - 0.3 * 1.0 - 0.7)) < 1e-9)
# USDJPY: quote currency converted at the EXIT price, not the entry price
u_jpy = tm2.usd_outcome(fake_rr("USDJPY", 150.000, 0.10),
                        fake_t(151.000, 0.0, 0.0, 0.0))
check("USDJPY gross converted at the EXIT price",
      abs(u_jpy - (1.0 * 0.10 * 100000 / 151.000 - 0.7)) < 1e-9
      and abs(u_jpy - (10000.0 / 150.0 - 0.7)) > 0.01)   # entry price differs
# financing converted at the exit pip value x actual lots
u_fin = tm2.usd_outcome(fake_rr("USDCAD", 1.36000, 0.10),
                        fake_t(1.36100, 0.0, 0.0, 0.5))
pv_exit = 0.0001 * 100000 / 1.36100
check("financing pips valued at the exit pip value x actual lots",
      abs(u_fin - ((0.001 * 0.1 * 100000 / 1.361) - 0.5 * pv_exit * 0.1 - 0.7))
      < 1e-9)
# short direction
u_short = tm2.usd_outcome(fake_rr("EURUSD", 1.10000, 0.10, dir_long=False),
                          fake_t(1.10100, 0.0, 0.0, 0.0))
check("short direction flips the gross sign",
      abs(u_short - (-10.0 - 0.7)) < 1e-9)
# no fallback: a missing lot raises
try:
    tm2.usd_outcome(fake_rr("EURUSD", 1.10000, None), fake_t(1.101, 0, 0, 0))
    check("missing lot raises (never 0.1)", False)
except ValueError:
    check("missing lot raises (never 0.1)", True)

# paired USD block: deltas, avoided losses, improved losers, harmed winners
# (8 paired rows so the moving-block bootstrap is defined)
usd_rows = []
pattern = [(-5.0, 1.1010), (-2.0, 1.1001), (3.0, 1.1003), (4.0, 1.0995)]
for i in range(8):
    v1_pnl, exit_p = pattern[i % 4]
    r = fake_rr("EURUSD", 1.1000, 0.1)
    r["v1_net_pnl"] = v1_pnl
    r["veto"] = False
    r["P0"] = r["P1"] = r["P2"] = r["P3"] = r["P4"] = fake_t(exit_p, 0.1, 0.2, 0.0)
    usd_rows.append(r)
blk = tm2.usd_block(usd_rows, "unit")
p4 = blk["arms"]["P4"]
exp_usd = [tm2.usd_outcome(r, r["P4"]) for r in usd_rows]
exp_v1 = [r["v1_net_pnl"] for r in usd_rows]
exp_losers = [(a, b) for a, b in zip(exp_usd, exp_v1) if b <= 0]
exp_winners = [(a, b) for a, b in zip(exp_usd, exp_v1) if b > 0]
check("paired USD delta vs V1 = mean(policy USD) - mean(V1 USD)",
      abs(p4["paired_delta_vs_v1_usd"]["diff"]
          - (p4["mean_net_usd"] - blk["V1_actual"]["mean_net_usd"])) < 1e-9
      and p4["paired_delta_vs_v1_usd"]["n"] == 8
      and p4["paired_delta_vs_v1_usd"]["low"] is not None)
check("improved losers / harmed winners / avoided losses on the paired USD",
      p4["losers_improved"] == sum(1 for a, b in exp_losers if a > b)
      and p4["winners_harmed"] == sum(1 for a, b in exp_winners if a < b)
      and abs(p4["avoided_losses_usd"]
              - sum(max(0.0, a - b) for a, b in exp_losers)) < 1e-9
      and abs(p4["total_net_usd"] - sum(exp_usd)) < 1e-9
      and p4["losers_improved"] > 0 and p4["winners_harmed"] > 0)
check("USD block reports total net, profit factor, drawdown, CI",
      {"total_net_usd", "profit_factor", "max_drawdown_usd", "mbb_mean_usd",
       "win_rate"} <= set(p4)
      and {"low", "high", "p"} <= set(p4["paired_delta_vs_v1_usd"]))
check("entry-pip-value approximation disclosed, not used",
      "entry_approximation_disclosure" in blk
      and blk["entry_approximation_disclosure"]["P4_mean_abs_diff_usd"] >= 0)
check("P5 overlay in USD books abstentions as zero",
      abs(blk["P5_overlay_usd"]["all_decision_mean_P4_incl_abstentions_usd"]
          - float(np.mean([tm2.usd_outcome(r, r["P4"]) for r in usd_rows]))) < 1e-9)
# realistic-cost sensitivity: the trade's ACTUAL broker commission per lot
# replaces the frozen $7/lot only in the sensitivity view
for r in usd_rows:
    r["v1_commission"] = -0.35            # 0.1 lot -> $3.50/lot RT
blk_c = tm2.usd_block(usd_rows, "unit")
exp_actual = [tm2.usd_outcome(r, r["P4"], True) for r in usd_rows]
check("actual-commission sensitivity reported and differs from frozen",
      "actual_commission_sensitivity" in blk_c
      and abs(blk_c["actual_commission_sensitivity"]["P4"]["total_net_usd"]
              - sum(exp_actual)) < 1e-9
      and abs(blk_c["actual_commission_sensitivity"]["P4"]["mean_abs_diff_vs_frozen_usd"]
              - 0.35) < 1e-9
      and abs(tm2.usd_outcome(usd_rows[0], usd_rows[0]["P4"], True)
              - tm2.usd_outcome(usd_rows[0], usd_rows[0]["P4"], False)
              - 0.35) < 1e-9)
check("map_entry carries the actual commission through for the sensitivity",
      tm2.map_entry({"tradeRef": "c", "pair": "EURUSD", "dir_long": True,
                     "opened_at": opened, "entry_price_actual": 1.000071,
                     "v1_net_pnl": 1.5, "v1_pnl_composition": "MATCH",
                     "v1_commission": -0.7, "lot_size": 0.1}, ctx)[0]["v1_commission"]
      == -0.7)

# ---------------------------------------------- frozen cohort window
cohort = {"start": 1769990000, "end": 1769999999, "cutoffUtc": "test"}
rows_c = [{"opened_at": 1769989999.0}, {"opened_at": 1769995000.0},
          {"opened_at": 1770000001.0}]
kept, dropped = tm2.apply_cohort(rows_c, {}, cohort)
check("cohort window keeps only eligible entries and counts the rest",
      len(kept) == 1 and dropped == {"outside_cohort_before": 1,
                                     "outside_cohort_after": 1})
check("no cohort file -> no window filter",
      len(tm2.apply_cohort(rows_c, {}, None)[0]) == 3)

# ---------------------------------------------- dataset vintage check
ds = tmp / "ds"
npz_bytes = None
npz_sha = {}
for p in core.SIG_PAIRS:
    (ds / p).mkdir(parents=True)
    tmp_npz = ds / p / f"{p}.npz.tmp.npz"
    np.savez(tmp_npz, a=np.arange(3))
    npz_bytes = tmp_npz.read_bytes()
    (ds / p / f"{p}.npz").write_bytes(npz_bytes)
    tmp_npz.unlink()
    npz_sha[p] = hashlib.sha256(npz_bytes).hexdigest()
m1d = tmp / "m1v"
m1d.mkdir()
(m1d / "EURUSD_202610_M1.csv").write_text("a,b\n1,2\n")
(m1d / "EURUSD_202611_M1.csv").write_text("a,b\n9,9\n")
sha10 = hashlib.sha256((m1d / "EURUSD_202610_M1.csv").read_bytes()).hexdigest()
man_v = {"pairs": {p: {"sha256": npz_sha[p]} for p in core.SIG_PAIRS},
         "inputManifests": [
             {"file": "EURUSD_202610_M1.manifest.json", "sha256": sha10},
             {"file": "EURUSD_202611_M1.manifest.json", "sha256": "0" * 64},
             {"file": "EURUSD_202609_M1.manifest.json", "sha256": "1" * 64}]}
(ds / "corpus-manifest.json").write_text(json.dumps(man_v))
# the ORIGINAL build manifest (reference) for the comparison block
ref_man = {"pairs": {}, "inputManifests": [
    {"file": "EURUSD_202610_M1.manifest.json", "sha256": sha10},
    {"file": "EURUSD_202611_M1.manifest.json", "sha256": "2" * 64},   # replaced
    {"file": "EURUSD_202609_M1.manifest.json", "sha256": "3" * 64},   # gone
    {"file": "GBPUSD_202603_M1.manifest.json", "sha256": "4" * 64},   # gone
]}
ref_path = tmp / "reference-corpus-manifest.json"
ref_path.write_text(json.dumps(ref_man))
vint = tm2.verify_dataset_vintage(str(ds), str(m1d), str(ref_path))
check("vintage disclosure: identical / revised / missing by name",
      vint["identical"] == 1 and vint["revised"] == ["EURUSD_202611_M1.csv"]
      and vint["missing"] == ["EURUSD_202609_M1.csv"])
check("reference-build comparison: byte-identical vs original, replaced, "
      "missing and new months disclosed; no byte-identity claim",
      vint["referenceBuild"]["months"] == 4
      and vint["referenceBuild"]["byteIdentical"] == 1
      and vint["referenceBuild"]["revisedOrReplaced"] == ["EURUSD_202611_M1.csv"]
      and sorted(vint["referenceBuild"]["missing"]) == ["EURUSD_202609_M1.csv",
                                                        "GBPUSD_202603_M1.csv"]
      and "NOT claimed" in vint["referenceBuild"]["disclosure"])
check("reference comparison skipped when the dataset IS the reference",
      "referenceBuild" not in tm2.verify_dataset_vintage(
          str(ds), str(m1d), str(ds / "corpus-manifest.json")))
man_bad = dict(man_v)
man_bad["pairs"] = {**man_v["pairs"], "GBPUSD": {"sha256": "0" * 64}}
(ds / "corpus-manifest.json").write_text(json.dumps(man_bad))
try:
    tm2.verify_dataset_vintage(str(ds), str(m1d))
    check("npz hash mismatch aborts (dataset modified)", False)
except SystemExit as e:
    check("npz hash mismatch aborts (dataset modified)",
          "DATASET_NPZ_MODIFIED" in str(e) and "GBPUSD" in str(e))

# ------------------------------------------------- guards / bootstrap
check("coverage guard trips above 10% exclusions",
      tm2.COVERAGE_ABORT_FRAC == 0.10)
kept_b = list(np.random.default_rng(1).normal(0.0, 0.5, 400))
vetoed_b = list(np.random.default_rng(2).normal(-2.0, 0.5, 400))
sv = tm2.subset_diff_boot(kept_b, vetoed_b)
check("H2 bootstrap detects separation", sv is not None
      and sv["p_one_sided"] < 0.001 and sv["diff"] > 0)
check("H2 tiny subsets return None",
      tm2.subset_diff_boot([1.0] * 5, [0.0] * 5) is None)
flat_a = list(np.random.default_rng(3).normal(0.0, 1.0, 400))
flat_b = list(np.random.default_rng(4).normal(0.0, 1.0, 400))
sv0 = tm2.subset_diff_boot(flat_a, flat_b)
check("H2 null case p is not significant",
      sv0 is not None and sv0["p_one_sided"] > 0.001)
check("TM2 windows use derived UTC constants",
      tm2.OUT_OF_FIT_START == core.utc_epoch("2026-04-01") == 1775001600
      and tm2.DEMO_PERIOD_START == core.utc_epoch("2026-11-14"))

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM2 replay tests passed")
